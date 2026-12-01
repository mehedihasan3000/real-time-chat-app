/**
 * Encrypted key-backup and recovery archive contracts v0 (`P2-17`, `DEC-002`,
 * `DEC-003`, `DEC-004`, `FR-SEC-011`, `FR-SEC-012`, `FR-PRIV-002`).
 *
 * Security invariants:
 * - The 256-bit recovery key NEVER appears in any request or response.
 * - The server stores ONLY opaque client-side AES-256-GCM ciphertext + per-archive
 *   HKDF-SHA-256 salt + IV + canonical authenticated manifest (AAD) + version metadata.
 * - Forbidden secret, plaintext, password, and Olm ratchet/session fields are
 *   strictly rejected at contract validation time.
 */
import { KEY_BACKUP_ARCHIVE_FORMAT, isDeviceId } from "./device-keys-v0.js";
import { checkSchemaVersion, type ValidationResult } from "./v0.js";

export const KEY_BACKUP_SCHEMA_VERSION = 1 as const;
export const KEY_BACKUP_MAX_RETAINED_VERSIONS = 5;
export const KEY_BACKUP_ARCHIVE_MAX_BYTES = 24 * 1024;
export const KEY_BACKUP_MANIFEST_MAX_BYTES = 4 * 1024;
export const KEY_BACKUP_SALT_BYTES = 32;
export const KEY_BACKUP_IV_BYTES = 12;
export const KEY_BACKUP_SHA256_BYTES = 32;

const BACKUP_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const BACKUP_KID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export const KEY_BACKUP_FORBIDDEN_FIELDS = [
  "recoveryKey",
  "recovery_key",
  "rawKey",
  "aesKey",
  "privateKey",
  "privateKeys",
  "secretKey",
  "seed",
  "plaintext",
  "messages",
  "body",
  "text",
  "olmSession",
  "olmAccount",
  "ratchet",
  "password",
  "passphrase",
] as const;

export interface KeyBackupArchiveMessageRange {
  conversationId: string;
  firstSeq: number;
  lastSeq: number;
  messageCount: number;
}

/**
 * Authenticated metadata manifest bound as AES-256-GCM Additional Authenticated
 * Data (AAD) (`DEC-003` §4.2). Contains structural metadata only — never message
 * plaintext, recovery keys, or Olm session/private key material.
 */
export interface KeyBackupManifest {
  schemaVersion: typeof KEY_BACKUP_SCHEMA_VERSION;
  archiveVersion: number;
  format: typeof KEY_BACKUP_ARCHIVE_FORMAT;
  userId: string;
  deviceId: string;
  kid: string;
  createdAt: string;
  messageRanges: KeyBackupArchiveMessageRange[];
}

/** Client-to-server opaque archive upload payload (`POST /api/v1/key-backups`). */
export interface KeyBackupUploadRequest {
  schemaVersion: typeof KEY_BACKUP_SCHEMA_VERSION;
  backupId: string;
  kid: string;
  deviceId: string;
  format: typeof KEY_BACKUP_ARCHIVE_FORMAT;
  archiveVersion: number;
  salt: string;
  iv: string;
  manifestCanonical: string;
  ciphertext: string;
  manifestSha256: string;
}

/** Owner-visible version metadata (`GET /api/v1/key-backups`). */
export interface KeyBackupVersionSummary {
  id: string;
  backupId: string;
  kid: string;
  deviceId: string;
  format: typeof KEY_BACKUP_ARCHIVE_FORMAT;
  archiveVersion: number;
  schemaVersion: typeof KEY_BACKUP_SCHEMA_VERSION;
  manifestSha256: string;
  ciphertextBytes: number;
  createdAt: string;
}

/** Owner-visible full opaque archive record (`GET /api/v1/key-backups/:id`). */
export interface KeyBackupRecordView extends KeyBackupVersionSummary {
  salt: string;
  iv: string;
  manifestCanonical: string;
  ciphertext: string;
}

export interface KeyBackupVersionListResponse {
  items: KeyBackupVersionSummary[];
  latestVersion: number;
  maxRetainedVersions: number;
}

export interface KeyBackupDetailResponse {
  backup: KeyBackupRecordView;
}

export interface KeyBackupUploadResponse {
  backup: KeyBackupRecordView;
  prunedBackupIds: string[];
}

export interface KeyBackupDeleteResponse {
  deleted: boolean;
  backupId: string;
}

function invalid(message: string): ValidationResult<never> {
  return { ok: false, code: "INVALID_REQUEST", message, retryable: false };
}

function findForbiddenBackupField(value: unknown, depth = 0): string | null {
  if (depth > 8 || typeof value !== "object" || value === null) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenBackupField(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if ((KEY_BACKUP_FORBIDDEN_FIELDS as readonly string[]).includes(key)) {
      return key;
    }
    const nested = findForbiddenBackupField(obj[key], depth + 1);
    if (nested) return nested;
  }
  return null;
}

function decodeBase64UrlBytes(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
  if (value.length % 4 === 1) return null;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    const withPad = padded + "=".repeat((4 - (padded.length % 4)) % 4);
    const bin = globalThis.atob(withPad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(obj).every((k) => allowed.includes(k));
}

export function validateKeyBackupManifest(input: unknown): ValidationResult<KeyBackupManifest> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return invalid("Manifest must be a JSON object.");
  }
  const forbidden = findForbiddenBackupField(input);
  if (forbidden) {
    return invalid(`Field '${forbidden}' is forbidden in a key backup manifest.`);
  }
  const obj = input as Record<string, unknown>;
  if (
    !hasOnlyKeys(obj, [
      "schemaVersion",
      "archiveVersion",
      "format",
      "userId",
      "deviceId",
      "kid",
      "createdAt",
      "messageRanges",
    ])
  ) {
    return invalid("Manifest contains undocumented fields.");
  }
  const versionCheck = checkSchemaVersion(obj.schemaVersion);
  if (!versionCheck.ok) {
    return {
      ok: false,
      code: "UNSUPPORTED_SCHEMA_VERSION",
      message: `Unsupported manifest schemaVersion. Expected ${KEY_BACKUP_SCHEMA_VERSION}.`,
      retryable: false,
    };
  }
  if (
    typeof obj.archiveVersion !== "number" ||
    !Number.isInteger(obj.archiveVersion) ||
    obj.archiveVersion < 1
  ) {
    return invalid("archiveVersion must be a positive integer.");
  }
  if (obj.format !== KEY_BACKUP_ARCHIVE_FORMAT) {
    return invalid(`format must be '${KEY_BACKUP_ARCHIVE_FORMAT}'.`);
  }
  if (typeof obj.userId !== "string" || obj.userId.trim().length === 0 || obj.userId.length > 128) {
    return invalid("userId must be a non-empty string.");
  }
  if (!isDeviceId(obj.deviceId)) {
    return invalid("deviceId must be a valid opaque device ID.");
  }
  if (typeof obj.kid !== "string" || !BACKUP_KID_RE.test(obj.kid)) {
    return invalid("kid must be a valid key identifier.");
  }
  if (typeof obj.createdAt !== "string" || !ISO_DATE_RE.test(obj.createdAt)) {
    return invalid("createdAt must be an ISO-8601 UTC timestamp.");
  }
  if (!Array.isArray(obj.messageRanges) || obj.messageRanges.length > 200) {
    return invalid("messageRanges must be an array of at most 200 conversation ranges.");
  }
  const ranges: KeyBackupArchiveMessageRange[] = [];
  for (const raw of obj.messageRanges) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return invalid("Each message range must be an object.");
    }
    const r = raw as Record<string, unknown>;
    if (!hasOnlyKeys(r, ["conversationId", "firstSeq", "lastSeq", "messageCount"])) {
      return invalid("Message range contains undocumented fields.");
    }
    if (
      typeof r.conversationId !== "string" ||
      r.conversationId.trim().length === 0 ||
      r.conversationId.length > 128
    ) {
      return invalid("conversationId is required in messageRanges.");
    }
    if (
      typeof r.firstSeq !== "number" ||
      !Number.isInteger(r.firstSeq) ||
      r.firstSeq < 1 ||
      typeof r.lastSeq !== "number" ||
      !Number.isInteger(r.lastSeq) ||
      r.lastSeq < r.firstSeq ||
      typeof r.messageCount !== "number" ||
      !Number.isInteger(r.messageCount) ||
      r.messageCount < 1
    ) {
      return invalid("messageRanges sequence bounds and counts must be valid positive integers.");
    }
    ranges.push({
      conversationId: r.conversationId,
      firstSeq: r.firstSeq,
      lastSeq: r.lastSeq,
      messageCount: r.messageCount,
    });
  }

  return {
    ok: true,
    value: {
      schemaVersion: KEY_BACKUP_SCHEMA_VERSION,
      archiveVersion: obj.archiveVersion,
      format: KEY_BACKUP_ARCHIVE_FORMAT,
      userId: obj.userId,
      deviceId: obj.deviceId,
      kid: obj.kid,
      createdAt: obj.createdAt,
      messageRanges: ranges,
    },
  };
}

export function validateKeyBackupUploadRequest(input: unknown): ValidationResult<{
  request: KeyBackupUploadRequest;
  manifest: KeyBackupManifest;
  ciphertextBytes: number;
}> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return invalid("Request body must be a JSON object.");
  }
  const forbidden = findForbiddenBackupField(input);
  if (forbidden) {
    return invalid(`Field '${forbidden}' is forbidden in key backup uploads.`);
  }
  const obj = input as Record<string, unknown>;
  if (
    !hasOnlyKeys(obj, [
      "schemaVersion",
      "backupId",
      "kid",
      "deviceId",
      "format",
      "archiveVersion",
      "salt",
      "iv",
      "manifestCanonical",
      "ciphertext",
      "manifestSha256",
    ])
  ) {
    return invalid("Key backup upload contains undocumented fields.");
  }
  const versionCheck = checkSchemaVersion(obj.schemaVersion);
  if (!versionCheck.ok) {
    return {
      ok: false,
      code: "UNSUPPORTED_SCHEMA_VERSION",
      message: `Unsupported schemaVersion. Expected ${KEY_BACKUP_SCHEMA_VERSION}.`,
      retryable: false,
    };
  }
  if (typeof obj.backupId !== "string" || !BACKUP_ID_RE.test(obj.backupId)) {
    return invalid("backupId must be an opaque identifier (8–128 chars).");
  }
  if (typeof obj.kid !== "string" || !BACKUP_KID_RE.test(obj.kid)) {
    return invalid("kid must be an opaque key identifier (8–64 chars).");
  }
  if (!isDeviceId(obj.deviceId)) {
    return invalid("deviceId must be a valid opaque device ID.");
  }
  if (obj.format !== KEY_BACKUP_ARCHIVE_FORMAT) {
    return invalid(`format must be '${KEY_BACKUP_ARCHIVE_FORMAT}'.`);
  }
  if (
    typeof obj.archiveVersion !== "number" ||
    !Number.isInteger(obj.archiveVersion) ||
    obj.archiveVersion < 1
  ) {
    return invalid("archiveVersion must be a positive integer.");
  }

  const saltBytes = decodeBase64UrlBytes(obj.salt);
  if (!saltBytes || saltBytes.length !== KEY_BACKUP_SALT_BYTES) {
    return invalid(`salt must be ${KEY_BACKUP_SALT_BYTES} base64url bytes.`);
  }
  const ivBytes = decodeBase64UrlBytes(obj.iv);
  if (!ivBytes || ivBytes.length !== KEY_BACKUP_IV_BYTES) {
    return invalid(`iv must be ${KEY_BACKUP_IV_BYTES} base64url bytes.`);
  }
  const shaBytes = decodeBase64UrlBytes(obj.manifestSha256);
  if (!shaBytes || shaBytes.length !== KEY_BACKUP_SHA256_BYTES) {
    return invalid(`manifestSha256 must be ${KEY_BACKUP_SHA256_BYTES} base64url bytes.`);
  }

  const manifestBytes = decodeBase64UrlBytes(obj.manifestCanonical);
  if (!manifestBytes || manifestBytes.length === 0) {
    return invalid("manifestCanonical must be non-empty base64url.");
  }
  if (manifestBytes.length > KEY_BACKUP_MANIFEST_MAX_BYTES) {
    return {
      ok: false,
      code: "PAYLOAD_TOO_LARGE",
      message: "Manifest exceeds maximum size.",
      retryable: false,
    };
  }

  let parsedManifestRaw: unknown;
  try {
    const manifestJson = new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes);
    parsedManifestRaw = JSON.parse(manifestJson);
  } catch {
    return invalid("manifestCanonical must decode to valid UTF-8 JSON.");
  }
  const validatedManifest = validateKeyBackupManifest(parsedManifestRaw);
  if (!validatedManifest.ok) {
    return validatedManifest;
  }
  const manifest = validatedManifest.value;
  if (
    manifest.archiveVersion !== obj.archiveVersion ||
    manifest.deviceId !== obj.deviceId ||
    manifest.kid !== obj.kid ||
    manifest.format !== obj.format
  ) {
    return invalid("Manifest fields must match outer backup metadata.");
  }

  const ctBytes = decodeBase64UrlBytes(obj.ciphertext);
  if (!ctBytes || ctBytes.length < 17) {
    return invalid("ciphertext must be valid base64url AES-256-GCM output.");
  }
  if (ctBytes.length > KEY_BACKUP_ARCHIVE_MAX_BYTES) {
    return {
      ok: false,
      code: "PAYLOAD_TOO_LARGE",
      message: "Encrypted archive exceeds maximum size.",
      retryable: false,
    };
  }

  return {
    ok: true,
    value: {
      request: {
        schemaVersion: KEY_BACKUP_SCHEMA_VERSION,
        backupId: obj.backupId,
        kid: obj.kid,
        deviceId: obj.deviceId,
        format: KEY_BACKUP_ARCHIVE_FORMAT,
        archiveVersion: obj.archiveVersion,
        salt: obj.salt as string,
        iv: obj.iv as string,
        manifestCanonical: obj.manifestCanonical as string,
        ciphertext: obj.ciphertext as string,
        manifestSha256: obj.manifestSha256 as string,
      },
      manifest,
      ciphertextBytes: ctBytes.length,
    },
  };
}

export function validateKeyBackupVersionSummary(
  input: unknown,
): ValidationResult<KeyBackupVersionSummary> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return invalid("Backup summary must be an object.");
  }
  const forbidden = findForbiddenBackupField(input);
  if (forbidden) {
    return invalid(`Field '${forbidden}' is forbidden in backup summaries.`);
  }
  const obj = input as Record<string, unknown>;
  if (
    !hasOnlyKeys(obj, [
      "id",
      "backupId",
      "kid",
      "deviceId",
      "format",
      "archiveVersion",
      "schemaVersion",
      "manifestSha256",
      "ciphertextBytes",
      "createdAt",
    ])
  ) {
    return invalid("Backup summary contains undocumented fields.");
  }
  if (
    typeof obj.id !== "string" ||
    typeof obj.backupId !== "string" ||
    obj.id !== obj.backupId ||
    !BACKUP_ID_RE.test(obj.backupId)
  ) {
    return invalid("id and backupId must match.");
  }
  if (typeof obj.kid !== "string" || !BACKUP_KID_RE.test(obj.kid)) {
    return invalid("Invalid kid.");
  }
  if (!isDeviceId(obj.deviceId)) {
    return invalid("Invalid deviceId.");
  }
  if (obj.format !== KEY_BACKUP_ARCHIVE_FORMAT || obj.schemaVersion !== KEY_BACKUP_SCHEMA_VERSION) {
    return invalid("Invalid backup format or schemaVersion.");
  }
  if (
    typeof obj.archiveVersion !== "number" ||
    !Number.isInteger(obj.archiveVersion) ||
    obj.archiveVersion < 1 ||
    typeof obj.ciphertextBytes !== "number" ||
    !Number.isInteger(obj.ciphertextBytes) ||
    obj.ciphertextBytes < 17
  ) {
    return invalid("Invalid archiveVersion or ciphertextBytes.");
  }
  if (typeof obj.manifestSha256 !== "string" || typeof obj.createdAt !== "string") {
    return invalid("Missing manifestSha256 or createdAt.");
  }
  return {
    ok: true,
    value: {
      id: obj.id,
      backupId: obj.backupId,
      kid: obj.kid,
      deviceId: obj.deviceId,
      format: KEY_BACKUP_ARCHIVE_FORMAT,
      archiveVersion: obj.archiveVersion,
      schemaVersion: KEY_BACKUP_SCHEMA_VERSION,
      manifestSha256: obj.manifestSha256,
      ciphertextBytes: obj.ciphertextBytes,
      createdAt: obj.createdAt,
    },
  };
}

export function validateKeyBackupRecordView(input: unknown): ValidationResult<KeyBackupRecordView> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return invalid("Backup record must be an object.");
  }
  const forbidden = findForbiddenBackupField(input);
  if (forbidden) {
    return invalid(`Field '${forbidden}' is forbidden in backup records.`);
  }
  const obj = input as Record<string, unknown>;
  if (
    !hasOnlyKeys(obj, [
      "id",
      "backupId",
      "kid",
      "deviceId",
      "format",
      "archiveVersion",
      "schemaVersion",
      "manifestSha256",
      "ciphertextBytes",
      "createdAt",
      "salt",
      "iv",
      "manifestCanonical",
      "ciphertext",
    ])
  ) {
    return invalid("Backup record contains undocumented fields.");
  }
  const summaryRes = validateKeyBackupVersionSummary({
    id: obj.id,
    backupId: obj.backupId,
    kid: obj.kid,
    deviceId: obj.deviceId,
    format: obj.format,
    archiveVersion: obj.archiveVersion,
    schemaVersion: obj.schemaVersion,
    manifestSha256: obj.manifestSha256,
    ciphertextBytes: obj.ciphertextBytes,
    createdAt: obj.createdAt,
  });
  if (!summaryRes.ok) return summaryRes;

  if (
    typeof obj.salt !== "string" ||
    typeof obj.iv !== "string" ||
    typeof obj.manifestCanonical !== "string" ||
    typeof obj.ciphertext !== "string"
  ) {
    return invalid("Opaque archive payload fields are required.");
  }
  return {
    ok: true,
    value: {
      ...summaryRes.value,
      salt: obj.salt,
      iv: obj.iv,
      manifestCanonical: obj.manifestCanonical,
      ciphertext: obj.ciphertext,
    },
  };
}

export function validateKeyBackupVersionListResponse(
  input: unknown,
): ValidationResult<KeyBackupVersionListResponse> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return invalid("Key backup list response must be an object.");
  }
  const obj = input as Record<string, unknown>;
  if (!hasOnlyKeys(obj, ["items", "latestVersion", "maxRetainedVersions"])) {
    return invalid("Key backup list response contains undocumented fields.");
  }
  if (!Array.isArray(obj.items)) {
    return invalid("items must be an array.");
  }
  const items: KeyBackupVersionSummary[] = [];
  for (const raw of obj.items) {
    const res = validateKeyBackupVersionSummary(raw);
    if (!res.ok) return res;
    items.push(res.value);
  }
  if (
    typeof obj.latestVersion !== "number" ||
    !Number.isInteger(obj.latestVersion) ||
    obj.latestVersion < 0 ||
    typeof obj.maxRetainedVersions !== "number" ||
    !Number.isInteger(obj.maxRetainedVersions) ||
    obj.maxRetainedVersions < 1
  ) {
    return invalid("Invalid latestVersion or maxRetainedVersions.");
  }
  return {
    ok: true,
    value: {
      items,
      latestVersion: obj.latestVersion,
      maxRetainedVersions: obj.maxRetainedVersions,
    },
  };
}
