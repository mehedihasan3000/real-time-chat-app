import {
  KEY_BACKUP_ARCHIVE_FORMAT,
  isErrorCode,
  validateKeyBackupRecordView,
  validateKeyBackupVersionListResponse,
  type ErrorCode,
  type KeyBackupDeleteResponse,
  type KeyBackupRecordView,
  type KeyBackupUploadRequest,
  type KeyBackupUploadResponse,
  type KeyBackupVersionListResponse,
  type KeyBackupVersionSummary,
} from "@chat/contracts";
import {
  confirmRecoveryKey,
  generateRecoveryKey,
  openRecoveryArchive,
  parseRecoveryKey,
  sealRecoveryArchive,
  type ParsedRecoveryKey,
  type RecoveryArchiveErrorCode,
  type RecoveryArchiveMessage,
  type RecoveryKeyErrorCode,
} from "@chat/crypto";

/**
 * Web key-backup and recovery controller (`P2-17`, `DEC-002`, `DEC-003`,
 * `DEC-004`, `DEC-018`, `FR-PRIV-002`, `FR-SEC-006`, `FR-SEC-011`, `FR-SEC-012`).
 *
 * Security & privacy invariants:
 * - The 256-bit recovery key is generated in memory, displayed ONCE for user
 *   confirmation before backup is enabled, and NEVER sent to the server, logged,
 *   or persisted to `localStorage`/`sessionStorage`.
 * - Password reset NEVER bypasses encryption, decrypts history, or silently
 *   enrolls/replaces a device.
 * - Restore verifies the canonical manifest and AES-256-GCM authentication tag
 *   locally, imports ONLY backed-up history, creates a BRAND-NEW Olm device
 *   identity, and revokes the old device (never restoring old ratchet state).
 * - Wrong key, tampered ciphertext/AAD, rollback, and unavailable storage all
 *   fail closed with explicit outcomes.
 * - `ERR-003` epoch isolation wipes all in-memory recovery material immediately
 *   on account switch or dispose.
 */

export class KeyBackupApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | "NETWORK_ERROR" | "INVALID_RESPONSE";
  readonly retryable: boolean;
  readonly requestId?: string;

  constructor(
    status: number,
    code: ErrorCode | "NETWORK_ERROR" | "INVALID_RESPONSE",
    retryable: boolean,
    requestId?: string,
  ) {
    super(`Key backup API error (${status}): ${code}`);
    this.name = "KeyBackupApiError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.requestId = requestId;
  }
}

export interface KeyBackupClient {
  listBackups(options?: { limit?: number }): Promise<KeyBackupVersionListResponse>;
  getBackup(backupId: string): Promise<KeyBackupRecordView>;
  uploadBackup(request: KeyBackupUploadRequest): Promise<KeyBackupUploadResponse>;
  deleteBackup(backupId: string): Promise<KeyBackupDeleteResponse>;
  linkDeviceBackup?(input: {
    deviceId: string;
    backupId: string;
    kid: string;
    archiveFormat: typeof KEY_BACKUP_ARCHIVE_FORMAT;
  }): Promise<void>;
}

export interface HttpKeyBackupClientOptions {
  apiOrigin: string;
  getToken: () => Promise<string> | string;
  fetchImpl?: typeof fetch;
}

interface WireEnvelope {
  ok?: unknown;
  requestId?: unknown;
  data?: unknown;
  error?: {
    code?: unknown;
    retryable?: unknown;
  };
}

function parseApiError(status: number, body: unknown): KeyBackupApiError {
  const env = (typeof body === "object" && body !== null ? body : {}) as WireEnvelope;
  const rawCode = env.error?.code;
  const code: ErrorCode | "INVALID_RESPONSE" = isErrorCode(rawCode)
    ? rawCode
    : status === 401
      ? "UNAUTHENTICATED"
      : status === 403
        ? "FORBIDDEN"
        : status === 404
          ? "NOT_FOUND"
          : status === 409
            ? "IDEMPOTENCY_CONFLICT"
            : "INTERNAL_ERROR";
  const retryable = typeof env.error?.retryable === "boolean" ? env.error.retryable : status >= 500;
  const requestId = typeof env.requestId === "string" ? env.requestId : undefined;
  return new KeyBackupApiError(status, code, retryable, requestId);
}

export class HttpKeyBackupClient implements KeyBackupClient {
  private readonly apiOrigin: string;
  private readonly getToken: () => Promise<string> | string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpKeyBackupClientOptions) {
    this.apiOrigin = options.apiOrigin.replace(/\/+$/, "");
    this.getToken = options.getToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private async requestJson(
    path: string,
    init: { method: "GET" | "POST" | "DELETE"; body?: unknown },
  ): Promise<unknown> {
    const token = await this.getToken();
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    };
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiOrigin}${path}`, {
        method: init.method,
        headers,
        credentials: "omit",
        cache: "no-store",
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch {
      throw new KeyBackupApiError(0, "NETWORK_ERROR", true);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new KeyBackupApiError(response.status, "INVALID_RESPONSE", response.status >= 500);
    }

    const env = (typeof parsed === "object" && parsed !== null ? parsed : {}) as WireEnvelope;
    if (!response.ok || env.ok !== true) {
      throw parseApiError(response.status, parsed);
    }
    return env.data;
  }

  async listBackups(options?: { limit?: number }): Promise<KeyBackupVersionListResponse> {
    const query =
      typeof options?.limit === "number" ? `?limit=${encodeURIComponent(options.limit)}` : "";
    const data = await this.requestJson(`/api/v1/key-backups${query}`, { method: "GET" });
    const validated = validateKeyBackupVersionListResponse(data);
    if (!validated.ok) {
      throw new KeyBackupApiError(500, "INVALID_RESPONSE", false);
    }
    return validated.value;
  }

  async getBackup(backupId: string): Promise<KeyBackupRecordView> {
    const data = await this.requestJson(`/api/v1/key-backups/${encodeURIComponent(backupId)}`, {
      method: "GET",
    });
    const obj = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
    const validated = validateKeyBackupRecordView(obj.backup);
    if (!validated.ok) {
      throw new KeyBackupApiError(500, "INVALID_RESPONSE", false);
    }
    return validated.value;
  }

  async uploadBackup(request: KeyBackupUploadRequest): Promise<KeyBackupUploadResponse> {
    const data = await this.requestJson("/api/v1/key-backups", {
      method: "POST",
      body: request,
    });
    const obj = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
    const validated = validateKeyBackupRecordView(obj.backup);
    if (!validated.ok || !Array.isArray(obj.prunedBackupIds)) {
      throw new KeyBackupApiError(500, "INVALID_RESPONSE", false);
    }
    return {
      backup: validated.value,
      prunedBackupIds: obj.prunedBackupIds.filter((v): v is string => typeof v === "string"),
    };
  }

  async deleteBackup(backupId: string): Promise<KeyBackupDeleteResponse> {
    const data = await this.requestJson(`/api/v1/key-backups/${encodeURIComponent(backupId)}`, {
      method: "DELETE",
    });
    const obj = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
    if (typeof obj.deleted !== "boolean" || typeof obj.backupId !== "string") {
      throw new KeyBackupApiError(500, "INVALID_RESPONSE", false);
    }
    return { deleted: obj.deleted, backupId: obj.backupId };
  }

  async linkDeviceBackup(input: {
    deviceId: string;
    backupId: string;
    kid: string;
    archiveFormat: typeof KEY_BACKUP_ARCHIVE_FORMAT;
  }): Promise<void> {
    await this.requestJson("/api/v1/key-backups/link", {
      method: "POST",
      body: {
        schemaVersion: 1,
        deviceId: input.deviceId,
        backupId: input.backupId,
        kid: input.kid,
        archiveFormat: input.archiveFormat,
      },
    });
  }
}

export type KeyRecoveryPhase =
  | "unconfigured"
  | "awaiting_confirmation"
  | "enabled"
  | "restored"
  | "reset_history_lost"
  | "storage_unavailable";

export type KeyRecoveryOutcomeCode =
  | RecoveryKeyErrorCode
  | RecoveryArchiveErrorCode
  | "CONFIRMATION_MISMATCH"
  | "NO_BACKUP_FOUND"
  | "STORAGE_UNAVAILABLE"
  | "HISTORY_LOSS_ACK_REQUIRED"
  | "PASSWORD_RESET_NO_BYPASS"
  | "API_ERROR";

export interface KeyRecoverySnapshot {
  accountId: string;
  activeDeviceId: string;
  revokedDeviceIds: readonly string[];
  phase: KeyRecoveryPhase;
  /** Displayed ONCE during `awaiting_confirmation`, cleared immediately on confirm or switch. */
  oneTimeDisplayKey: string | null;
  backupEnabled: boolean;
  recoveryKeyKid: string | null;
  versions: readonly KeyBackupVersionSummary[];
  latestVersion: number;
  restoredMessages: readonly RecoveryArchiveMessage[];
  restoredFromBackupId: string | null;
  restoredFromVersion: number | null;
  lastErrorCode: KeyRecoveryOutcomeCode | null;
  storageAvailable: boolean;
  /** Always true per DEC-003: password reset never unlocks encrypted history. */
  passwordResetCannotRecoverHistory: true;
}

export type KeyRecoveryListener = (snapshot: KeyRecoverySnapshot) => void;

export interface KeyRecoveryControllerOptions {
  accountId: string;
  activeDeviceId: string;
  client: KeyBackupClient;
  storageAvailable?: boolean;
  now?: () => Date;
}

export interface RestoreDeviceReplacementHandler {
  createAndReplaceDevice(input: {
    previousDeviceId: string;
    mode: "restore" | "reset";
  }): Promise<{ newDeviceId: string; revokedDeviceId: string }>;
}

export class KeyRecoveryController {
  private accountId: string;
  private activeDeviceId: string;
  private readonly client: KeyBackupClient;
  private readonly now: () => Date;
  private storageAvailable: boolean;

  private epoch = 0;
  private disposed = false;
  private phase: KeyRecoveryPhase = "unconfigured";
  private pendingKey: ParsedRecoveryKey | null = null;
  private confirmedKey: ParsedRecoveryKey | null = null;
  private versions: KeyBackupVersionSummary[] = [];
  private latestVersion = 0;
  private revokedDeviceIds: string[] = [];
  private restoredMessages: RecoveryArchiveMessage[] = [];
  private restoredFromBackupId: string | null = null;
  private restoredFromVersion: number | null = null;
  private lastErrorCode: KeyRecoveryOutcomeCode | null = null;

  private readonly listeners = new Set<KeyRecoveryListener>();

  constructor(options: KeyRecoveryControllerOptions) {
    this.accountId = options.accountId;
    this.activeDeviceId = options.activeDeviceId;
    this.client = options.client;
    this.storageAvailable = options.storageAvailable ?? true;
    this.now = options.now ?? (() => new Date());
    if (!this.storageAvailable) {
      this.phase = "storage_unavailable";
      this.lastErrorCode = "STORAGE_UNAVAILABLE";
    }
  }

  subscribe(listener: KeyRecoveryListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): KeyRecoverySnapshot {
    return {
      accountId: this.accountId,
      activeDeviceId: this.activeDeviceId,
      revokedDeviceIds: [...this.revokedDeviceIds],
      phase: this.phase,
      oneTimeDisplayKey:
        this.phase === "awaiting_confirmation" ? (this.pendingKey?.formatted ?? null) : null,
      backupEnabled: this.confirmedKey !== null,
      recoveryKeyKid: this.confirmedKey?.kid ?? this.pendingKey?.kid ?? null,
      versions: [...this.versions],
      latestVersion: this.latestVersion,
      restoredMessages: [...this.restoredMessages],
      restoredFromBackupId: this.restoredFromBackupId,
      restoredFromVersion: this.restoredFromVersion,
      lastErrorCode: this.lastErrorCode,
      storageAvailable: this.storageAvailable,
      passwordResetCannotRecoverHistory: true,
    };
  }

  private emit(): void {
    if (this.disposed) return;
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  setStorageAvailable(available: boolean): void {
    this.storageAvailable = available;
    if (!available) {
      this.phase = "storage_unavailable";
      this.lastErrorCode = "STORAGE_UNAVAILABLE";
    } else if (this.phase === "storage_unavailable") {
      this.phase = this.confirmedKey ? "enabled" : "unconfigured";
      this.lastErrorCode = null;
    }
    this.emit();
  }

  async refreshVersions(): Promise<KeyBackupVersionListResponse | null> {
    if (this.disposed) return null;
    const capturedEpoch = this.epoch;
    try {
      const list = await this.client.listBackups();
      if (this.disposed || this.epoch !== capturedEpoch) return null;
      this.versions = [...list.items];
      this.latestVersion = list.latestVersion;
      this.emit();
      return list;
    } catch {
      if (this.disposed || this.epoch !== capturedEpoch) return null;
      this.lastErrorCode = "API_ERROR";
      this.emit();
      return null;
    }
  }

  /**
   * Step 1 of DEC-003 setup: generate a 256-bit recovery key locally and display
   * it once for user transcription/confirmation before enabling backups.
   */
  async beginSetup(): Promise<
    { ok: true; formattedKey: string; kid: string } | { ok: false; code: KeyRecoveryOutcomeCode }
  > {
    if (this.disposed) return { ok: false, code: "STORAGE_UNAVAILABLE" };
    if (!this.storageAvailable) {
      this.phase = "storage_unavailable";
      this.lastErrorCode = "STORAGE_UNAVAILABLE";
      this.emit();
      return { ok: false, code: "STORAGE_UNAVAILABLE" };
    }
    const generated = await generateRecoveryKey();
    this.pendingKey = generated;
    this.phase = "awaiting_confirmation";
    this.lastErrorCode = null;
    this.emit();
    return { ok: true, formattedKey: generated.formatted, kid: generated.kid };
  }

  /**
   * Step 2 of DEC-003 setup: require user confirmation of the recovery key before
   * enabling backup. Once confirmed, `oneTimeDisplayKey` is cleared from display.
   */
  async confirmSetup(
    userEnteredKey: string,
  ): Promise<{ ok: boolean; code?: KeyRecoveryOutcomeCode }> {
    if (this.disposed || !this.pendingKey) {
      return { ok: false, code: "INVALID_RECOVERY_KEY" };
    }
    const matched = await confirmRecoveryKey(this.pendingKey.formatted, userEnteredKey);
    if (!matched) {
      this.lastErrorCode = "CONFIRMATION_MISMATCH";
      this.emit();
      return { ok: false, code: "CONFIRMATION_MISMATCH" };
    }
    this.confirmedKey = this.pendingKey;
    this.pendingKey = null;
    this.phase = "enabled";
    this.lastErrorCode = null;
    this.emit();
    return { ok: true };
  }

  /**
   * Encrypt local history client-side with AES-256-GCM + HKDF-SHA-256 + manifest AAD
   * and upload the opaque archive as the next monotonic version (`DEC-003` §4.2).
   */
  async createAndUploadBackup(
    messages: readonly RecoveryArchiveMessage[],
  ): Promise<
    { ok: true; upload: KeyBackupUploadResponse } | { ok: false; code: KeyRecoveryOutcomeCode }
  > {
    if (this.disposed || !this.storageAvailable) {
      this.lastErrorCode = "STORAGE_UNAVAILABLE";
      this.emit();
      return { ok: false, code: "STORAGE_UNAVAILABLE" };
    }
    if (!this.confirmedKey) {
      this.lastErrorCode = "INVALID_RECOVERY_KEY";
      this.emit();
      return { ok: false, code: "INVALID_RECOVERY_KEY" };
    }

    const capturedEpoch = this.epoch;
    const nextVersion = this.latestVersion + 1;
    const sealed = await sealRecoveryArchive({
      recoveryKey: this.confirmedKey.rawKey,
      userId: this.accountId,
      deviceId: this.activeDeviceId,
      archiveVersion: nextVersion,
      messages,
      now: this.now(),
    });
    if (!sealed.ok) {
      this.lastErrorCode = sealed.code;
      this.emit();
      return { ok: false, code: sealed.code };
    }

    try {
      const upload = await this.client.uploadBackup(sealed.value.uploadRequest);
      if (this.disposed || this.epoch !== capturedEpoch) {
        return { ok: false, code: "API_ERROR" };
      }
      if (this.client.linkDeviceBackup) {
        await this.client.linkDeviceBackup({
          deviceId: this.activeDeviceId,
          backupId: upload.backup.backupId,
          kid: upload.backup.kid,
          archiveFormat: KEY_BACKUP_ARCHIVE_FORMAT,
        });
      }
      const list = await this.client.listBackups();
      if (this.disposed || this.epoch !== capturedEpoch) {
        return { ok: false, code: "API_ERROR" };
      }
      this.versions = [...list.items];
      this.latestVersion = list.latestVersion;
      this.lastErrorCode = null;
      this.emit();
      return { ok: true, upload };
    } catch {
      if (this.disposed || this.epoch !== capturedEpoch) {
        return { ok: false, code: "API_ERROR" };
      }
      this.lastErrorCode = "API_ERROR";
      this.emit();
      return { ok: false, code: "API_ERROR" };
    }
  }

  /**
   * Restore from an encrypted backup (`DEC-002` + `DEC-003` §4.2, `FR-SEC-012`):
   * - Validates recovery key syntax & checksum.
   * - Downloads target (or latest) opaque archive from server.
   * - Verifies manifest, version monotonicity (`minExpectedVersion`), and GCM tag locally.
   * - On verified decrypt ONLY: creates a brand-new Olm device identity and revokes
   *   the old device; imports ONLY backed-up history (never restores old ratchet state).
   */
  async restoreFromBackup(input: {
    enteredRecoveryKey: string;
    backupId?: string;
    minExpectedVersion?: number;
    deviceReplacement: RestoreDeviceReplacementHandler;
  }): Promise<
    | {
        ok: true;
        backupId: string;
        archiveVersion: number;
        restoredMessages: RecoveryArchiveMessage[];
        newDeviceId: string;
        revokedDeviceId: string;
      }
    | { ok: false; code: KeyRecoveryOutcomeCode }
  > {
    if (this.disposed || !this.storageAvailable) {
      this.lastErrorCode = "STORAGE_UNAVAILABLE";
      this.emit();
      return { ok: false, code: "STORAGE_UNAVAILABLE" };
    }

    const parsedKey = await parseRecoveryKey(input.enteredRecoveryKey);
    if (!parsedKey.ok) {
      this.lastErrorCode = parsedKey.code;
      this.emit();
      return { ok: false, code: parsedKey.code };
    }

    const capturedEpoch = this.epoch;
    let targetBackupId = input.backupId;
    try {
      const list = await this.client.listBackups();
      if (this.disposed || this.epoch !== capturedEpoch) {
        return { ok: false, code: "API_ERROR" };
      }
      this.versions = [...list.items];
      this.latestVersion = list.latestVersion;
      if (!targetBackupId) {
        targetBackupId = list.items[0]?.backupId;
      }
      if (!targetBackupId) {
        this.lastErrorCode = "NO_BACKUP_FOUND";
        this.emit();
        return { ok: false, code: "NO_BACKUP_FOUND" };
      }
      const archive = await this.client.getBackup(targetBackupId);
      if (this.disposed || this.epoch !== capturedEpoch) {
        return { ok: false, code: "API_ERROR" };
      }

      const opened = await openRecoveryArchive({
        recoveryKey: parsedKey.value.rawKey,
        archive,
        expectedUserId: this.accountId,
        minExpectedVersion: input.minExpectedVersion,
      });
      if (!opened.ok) {
        this.lastErrorCode = opened.code;
        this.emit();
        return { ok: false, code: opened.code };
      }

      // Decryption & manifest verification succeeded: create new device identity
      // and revoke old device (`DEC-002`, `DEC-003` §4.2).
      const replacement = await input.deviceReplacement.createAndReplaceDevice({
        previousDeviceId: this.activeDeviceId,
        mode: "restore",
      });
      if (this.disposed || this.epoch !== capturedEpoch) {
        return { ok: false, code: "API_ERROR" };
      }

      this.revokedDeviceIds = [...this.revokedDeviceIds, replacement.revokedDeviceId];
      this.activeDeviceId = replacement.newDeviceId;
      this.confirmedKey = parsedKey.value;
      this.pendingKey = null;
      this.restoredMessages = [...opened.value.messages];
      this.restoredFromBackupId = opened.value.backupId;
      this.restoredFromVersion = opened.value.manifest.archiveVersion;
      this.phase = "restored";
      this.lastErrorCode = null;
      this.emit();

      return {
        ok: true,
        backupId: opened.value.backupId,
        archiveVersion: opened.value.manifest.archiveVersion,
        restoredMessages: [...opened.value.messages],
        newDeviceId: replacement.newDeviceId,
        revokedDeviceId: replacement.revokedDeviceId,
      };
    } catch {
      if (this.disposed || this.epoch !== capturedEpoch) {
        return { ok: false, code: "API_ERROR" };
      }
      this.lastErrorCode = "API_ERROR";
      this.emit();
      return { ok: false, code: "API_ERROR" };
    }
  }

  /**
   * Unrecoverable key loss / explicit encryption reset (`DEC-002` §4.1, `DEC-003` §4.2,
   * `FR-SEC-012`): requires explicit acknowledgement that old history is permanently
   * inaccessible, creates a brand-new device identity, and revokes the old device.
   */
  async resetEncryptionWithoutRecoveryKey(input: {
    acknowledgePermanentHistoryLoss: boolean;
    deviceReplacement: RestoreDeviceReplacementHandler;
  }): Promise<
    | { ok: true; newDeviceId: string; revokedDeviceId: string }
    | { ok: false; code: KeyRecoveryOutcomeCode }
  > {
    if (!input.acknowledgePermanentHistoryLoss) {
      this.lastErrorCode = "HISTORY_LOSS_ACK_REQUIRED";
      this.emit();
      return { ok: false, code: "HISTORY_LOSS_ACK_REQUIRED" };
    }
    const replacement = await input.deviceReplacement.createAndReplaceDevice({
      previousDeviceId: this.activeDeviceId,
      mode: "reset",
    });
    this.revokedDeviceIds = [...this.revokedDeviceIds, replacement.revokedDeviceId];
    this.activeDeviceId = replacement.newDeviceId;
    this.confirmedKey = null;
    this.pendingKey = null;
    this.restoredMessages = [];
    this.restoredFromBackupId = null;
    this.restoredFromVersion = null;
    this.phase = "reset_history_lost";
    this.lastErrorCode = null;
    this.emit();
    return {
      ok: true,
      newDeviceId: replacement.newDeviceId,
      revokedDeviceId: replacement.revokedDeviceId,
    };
  }

  /**
   * Explicit non-bypass assertion (`FR-SEC-012`, `DEC-003`): password reset revokes
   * authentication sessions only and NEVER unlocks encrypted backup history or
   * replaces the active E2EE device.
   */
  rejectPasswordResetHistoryRecovery(): { ok: false; code: "PASSWORD_RESET_NO_BYPASS" } {
    this.lastErrorCode = "PASSWORD_RESET_NO_BYPASS";
    this.emit();
    return { ok: false, code: "PASSWORD_RESET_NO_BYPASS" };
  }

  /** `ERR-003` account isolation: wipe all in-memory key material on account switch. */
  switchAccount(nextAccountId: string, nextDeviceId: string): void {
    this.epoch += 1;
    this.accountId = nextAccountId;
    this.activeDeviceId = nextDeviceId;
    this.pendingKey = null;
    this.confirmedKey = null;
    this.versions = [];
    this.latestVersion = 0;
    this.revokedDeviceIds = [];
    this.restoredMessages = [];
    this.restoredFromBackupId = null;
    this.restoredFromVersion = null;
    this.lastErrorCode = null;
    this.phase = this.storageAvailable ? "unconfigured" : "storage_unavailable";
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    this.epoch += 1;
    this.pendingKey = null;
    this.confirmedKey = null;
    this.versions = [];
    this.restoredMessages = [];
    this.listeners.clear();
  }
}
