import {
  KEY_BACKUP_ARCHIVE_FORMAT,
  KEY_BACKUP_IV_BYTES,
  KEY_BACKUP_SALT_BYTES,
  KEY_BACKUP_SCHEMA_VERSION,
  validateKeyBackupManifest,
  type KeyBackupArchiveMessageRange,
  type KeyBackupManifest,
  type KeyBackupRecordView,
  type KeyBackupUploadRequest,
} from "@chat/contracts";

import { RECOVERY_KEY_BYTES, deriveRecoveryKeyId } from "./recovery-key.js";

/**
 * Client-side AES-256-GCM + HKDF-SHA-256 encrypted history archive (`P2-17`,
 * `DEC-003` §4.2, `FR-SEC-011`, `FR-SEC-012`).
 *
 * Security invariants:
 * - Archive key is derived per-backup from the 256-bit recovery key with
 *   HKDF-SHA-256 + 32-byte random salt + domain-separated `info`, yielding a
 *   non-extractable AES-256-GCM Web Crypto key.
 * - The canonical JSON manifest (`userId`, `deviceId`, `schemaVersion`,
 *   `archiveVersion`, `format`, `kid`, `createdAt`, `messageRanges`) is bound
 *   as AES-256-GCM Additional Authenticated Data (AAD), so tampering with any
 *   manifest or version field fails authentication tag verification.
 * - Archive payload stores ONLY backed-up message history (never Olm account,
 *   ratchet, or private key state — restore MUST create a brand-new device
 *   identity and revoke the old device per `DEC-003` §5).
 * - Wrong recovery key, tampered ciphertext/AAD/manifest, user mismatch,
 *   unsupported format, or archive rollback (`archiveVersion < minExpectedVersion`)
 *   all fail closed with explicit typed outcomes.
 */

const ARCHIVE_HKDF_INFO = "chat.recovery.archive.aes256gcm.v1";

const FORBIDDEN_ARCHIVE_KEYS = new Set([
  "olmAccount",
  "olmSession",
  "olmSessions",
  "ratchet",
  "privateKey",
  "privateKeys",
  "identityPrivateKey",
  "recoveryKey",
  "storageKey",
]);

export interface RecoveryArchiveMessage {
  messageId: string;
  conversationId: string;
  seq: number;
  senderUserId: string;
  senderDeviceId: string;
  committedAt: string;
  plaintext: string;
}

export interface RecoveryArchivePayload {
  schemaVersion: typeof KEY_BACKUP_SCHEMA_VERSION;
  userId: string;
  messages: RecoveryArchiveMessage[];
}

export type RecoveryArchiveErrorCode =
  | "INVALID_INPUT"
  | "CRYPTO_UNAVAILABLE"
  | "UNSUPPORTED_FORMAT"
  | "ROLLBACK_DETECTED"
  | "TAMPERED_ARCHIVE"
  | "MANIFEST_MISMATCH"
  | "USER_MISMATCH"
  | "WRONG_RECOVERY_KEY"
  | "AUTHENTICATION_FAILED"
  | "FORBIDDEN_PROTOCOL_STATE";

export type RecoveryArchiveResult<T> =
  { ok: true; value: T } | { ok: false; code: RecoveryArchiveErrorCode; message: string };

export interface SealRecoveryArchiveInput {
  recoveryKey: Uint8Array;
  userId: string;
  deviceId: string;
  archiveVersion: number;
  backupId?: string;
  messages: readonly RecoveryArchiveMessage[];
  now?: Date;
}

export interface SealedRecoveryArchive {
  uploadRequest: KeyBackupUploadRequest;
  manifest: KeyBackupManifest;
  ciphertextBytes: number;
}

export interface OpenRecoveryArchiveInput {
  recoveryKey: Uint8Array;
  archive: Pick<
    KeyBackupRecordView,
    | "backupId"
    | "kid"
    | "deviceId"
    | "format"
    | "archiveVersion"
    | "salt"
    | "iv"
    | "manifestCanonical"
    | "ciphertext"
    | "manifestSha256"
  >;
  expectedUserId: string;
  minExpectedVersion?: number;
}

export interface OpenedRecoveryArchive {
  backupId: string;
  manifest: KeyBackupManifest;
  messages: RecoveryArchiveMessage[];
}

function getWebCrypto(): Crypto {
  if (
    typeof globalThis.crypto === "undefined" ||
    typeof globalThis.crypto.getRandomValues !== "function" ||
    typeof globalThis.crypto.subtle === "undefined"
  ) {
    throw new Error("Web Crypto API is unavailable.");
  }
  return globalThis.crypto;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return globalThis.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(value: string): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
  if (value.length % 4 === 1) return null;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    const withPad = padded + "=".repeat((4 - (padded.length % 4)) % 4);
    const binary = globalThis.atob(withPad);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function constantTimeEquals(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function computeMessageRanges(
  messages: readonly RecoveryArchiveMessage[],
): KeyBackupArchiveMessageRange[] {
  const grouped = new Map<string, { firstSeq: number; lastSeq: number; count: number }>();
  for (const msg of messages) {
    const prev = grouped.get(msg.conversationId);
    if (!prev) {
      grouped.set(msg.conversationId, { firstSeq: msg.seq, lastSeq: msg.seq, count: 1 });
    } else {
      prev.firstSeq = Math.min(prev.firstSeq, msg.seq);
      prev.lastSeq = Math.max(prev.lastSeq, msg.seq);
      prev.count += 1;
    }
  }
  return Array.from(grouped.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([conversationId, stats]) => ({
      conversationId,
      firstSeq: stats.firstSeq,
      lastSeq: stats.lastSeq,
      messageCount: stats.count,
    }));
}

export function canonicalizeKeyBackupManifest(manifest: KeyBackupManifest): string {
  const ordered: KeyBackupManifest = {
    schemaVersion: manifest.schemaVersion,
    archiveVersion: manifest.archiveVersion,
    format: manifest.format,
    userId: manifest.userId,
    deviceId: manifest.deviceId,
    kid: manifest.kid,
    createdAt: manifest.createdAt,
    messageRanges: [...manifest.messageRanges]
      .sort((a, b) => a.conversationId.localeCompare(b.conversationId))
      .map((r) => ({
        conversationId: r.conversationId,
        firstSeq: r.firstSeq,
        lastSeq: r.lastSeq,
        messageCount: r.messageCount,
      })),
  };
  return JSON.stringify(ordered);
}

async function deriveArchiveAesKey(
  rawRecoveryKey: Uint8Array,
  salt: Uint8Array,
): Promise<CryptoKey> {
  const cryptoApi = getWebCrypto();
  const baseKey = await cryptoApi.subtle.importKey(
    "raw",
    toArrayBuffer(rawRecoveryKey),
    { name: "HKDF" },
    false,
    ["deriveKey"],
  );
  const infoBytes = new TextEncoder().encode(ARCHIVE_HKDF_INFO);
  return cryptoApi.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(salt),
      info: toArrayBuffer(infoBytes),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function hasForbiddenProtocolStateKey(value: unknown, depth = 0): boolean {
  if (depth > 6 || typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) {
    return value.some((v) => hasForbiddenProtocolStateKey(v, depth + 1));
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_ARCHIVE_KEYS.has(k)) return true;
    if (hasForbiddenProtocolStateKey(v, depth + 1)) return true;
  }
  return false;
}

/**
 * Encrypt backed-up history locally with AES-256-GCM + HKDF-SHA-256, binding
 * the versioned manifest as Additional Authenticated Data (`DEC-003` §4.2).
 */
export async function sealRecoveryArchive(
  input: SealRecoveryArchiveInput,
): Promise<RecoveryArchiveResult<SealedRecoveryArchive>> {
  if (
    !(input.recoveryKey instanceof Uint8Array) ||
    input.recoveryKey.length !== RECOVERY_KEY_BYTES
  ) {
    return { ok: false, code: "INVALID_INPUT", message: "Recovery key must be 32 bytes." };
  }
  if (
    !input.userId ||
    !input.deviceId ||
    !Number.isInteger(input.archiveVersion) ||
    input.archiveVersion < 1
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Valid userId, deviceId, and positive archiveVersion are required.",
    };
  }
  if (hasForbiddenProtocolStateKey(input.messages)) {
    return {
      ok: false,
      code: "FORBIDDEN_PROTOCOL_STATE",
      message: "Recovery archive must not include Olm ratchet or private key state.",
    };
  }

  let cryptoApi: Crypto;
  try {
    cryptoApi = getWebCrypto();
  } catch {
    return { ok: false, code: "CRYPTO_UNAVAILABLE", message: "Web Crypto API is unavailable." };
  }

  const kid = await deriveRecoveryKeyId(input.recoveryKey);
  const createdAt = (input.now ?? new Date()).toISOString();
  const sortedMessages = [...input.messages].sort((a, b) => {
    const convCmp = a.conversationId.localeCompare(b.conversationId);
    if (convCmp !== 0) return convCmp;
    return a.seq - b.seq;
  });

  const manifest: KeyBackupManifest = {
    schemaVersion: KEY_BACKUP_SCHEMA_VERSION,
    archiveVersion: input.archiveVersion,
    format: KEY_BACKUP_ARCHIVE_FORMAT,
    userId: input.userId,
    deviceId: input.deviceId,
    kid,
    createdAt,
    messageRanges: computeMessageRanges(sortedMessages),
  };

  const manifestJson = canonicalizeKeyBackupManifest(manifest);
  const manifestUtf8 = new TextEncoder().encode(manifestJson);
  const manifestCanonical = bytesToBase64Url(manifestUtf8);
  const manifestDigest = new Uint8Array(
    await cryptoApi.subtle.digest("SHA-256", toArrayBuffer(manifestUtf8)),
  );
  const manifestSha256 = bytesToBase64Url(manifestDigest);

  const salt = new Uint8Array(KEY_BACKUP_SALT_BYTES);
  const iv = new Uint8Array(KEY_BACKUP_IV_BYTES);
  cryptoApi.getRandomValues(salt);
  cryptoApi.getRandomValues(iv);

  const payload: RecoveryArchivePayload = {
    schemaVersion: KEY_BACKUP_SCHEMA_VERSION,
    userId: input.userId,
    messages: sortedMessages,
  };
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));

  const aesKey = await deriveArchiveAesKey(input.recoveryKey, salt);
  const cipherBuffer = await cryptoApi.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(manifestUtf8),
    },
    aesKey,
    toArrayBuffer(payloadBytes),
  );
  const ciphertextBytes = new Uint8Array(cipherBuffer);

  const backupId =
    input.backupId ?? `bak_${input.archiveVersion}_${cryptoApi.randomUUID().replace(/-/g, "")}`;

  return {
    ok: true,
    value: {
      manifest,
      ciphertextBytes: ciphertextBytes.length,
      uploadRequest: {
        schemaVersion: KEY_BACKUP_SCHEMA_VERSION,
        backupId,
        kid,
        deviceId: input.deviceId,
        format: KEY_BACKUP_ARCHIVE_FORMAT,
        archiveVersion: input.archiveVersion,
        salt: bytesToBase64Url(salt),
        iv: bytesToBase64Url(iv),
        manifestCanonical,
        ciphertext: bytesToBase64Url(ciphertextBytes),
        manifestSha256,
      },
    },
  };
}

/**
 * Decrypt and verify an opaque recovery archive locally (`DEC-003` §4.2,
 * `FR-SEC-011`, `FR-SEC-012`). Fails closed on wrong recovery key, tampered
 * ciphertext/IV/salt/AAD/manifest, version rollback, user mismatch, or
 * forbidden protocol-state injection.
 */
export async function openRecoveryArchive(
  input: OpenRecoveryArchiveInput,
): Promise<RecoveryArchiveResult<OpenedRecoveryArchive>> {
  if (
    !(input.recoveryKey instanceof Uint8Array) ||
    input.recoveryKey.length !== RECOVERY_KEY_BYTES
  ) {
    return { ok: false, code: "WRONG_RECOVERY_KEY", message: "Recovery key must be 32 bytes." };
  }
  const { archive } = input;
  if (archive.format !== KEY_BACKUP_ARCHIVE_FORMAT) {
    return {
      ok: false,
      code: "UNSUPPORTED_FORMAT",
      message: `Unsupported backup archive format '${archive.format}'.`,
    };
  }
  if (
    typeof input.minExpectedVersion === "number" &&
    archive.archiveVersion < input.minExpectedVersion
  ) {
    return {
      ok: false,
      code: "ROLLBACK_DETECTED",
      message: `Archive version ${archive.archiveVersion} is older than required version ${input.minExpectedVersion}.`,
    };
  }

  let cryptoApi: Crypto;
  try {
    cryptoApi = getWebCrypto();
  } catch {
    return { ok: false, code: "CRYPTO_UNAVAILABLE", message: "Web Crypto API is unavailable." };
  }

  const manifestUtf8 = base64UrlToBytes(archive.manifestCanonical);
  const providedSha = base64UrlToBytes(archive.manifestSha256);
  const salt = base64UrlToBytes(archive.salt);
  const iv = base64UrlToBytes(archive.iv);
  const ciphertext = base64UrlToBytes(archive.ciphertext);

  if (
    !manifestUtf8 ||
    !providedSha ||
    !salt ||
    salt.length !== KEY_BACKUP_SALT_BYTES ||
    !iv ||
    iv.length !== KEY_BACKUP_IV_BYTES ||
    !ciphertext ||
    ciphertext.length < 17
  ) {
    return {
      ok: false,
      code: "TAMPERED_ARCHIVE",
      message: "Archive encoding or cryptographic parameters are malformed.",
    };
  }

  const computedSha = new Uint8Array(
    await cryptoApi.subtle.digest("SHA-256", toArrayBuffer(manifestUtf8)),
  );
  if (!constantTimeEquals(computedSha, providedSha)) {
    return {
      ok: false,
      code: "TAMPERED_ARCHIVE",
      message: "Archive manifest checksum verification failed.",
    };
  }

  let parsedManifestRaw: unknown;
  try {
    parsedManifestRaw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestUtf8));
  } catch {
    return {
      ok: false,
      code: "TAMPERED_ARCHIVE",
      message: "Archive manifest is not valid UTF-8 JSON.",
    };
  }

  const validatedManifest = validateKeyBackupManifest(parsedManifestRaw);
  if (!validatedManifest.ok) {
    return {
      ok: false,
      code: "MANIFEST_MISMATCH",
      message: validatedManifest.message,
    };
  }
  const manifest = validatedManifest.value;

  if (
    manifest.archiveVersion !== archive.archiveVersion ||
    manifest.deviceId !== archive.deviceId ||
    manifest.kid !== archive.kid ||
    manifest.format !== archive.format
  ) {
    return {
      ok: false,
      code: "MANIFEST_MISMATCH",
      message: "Archive manifest metadata does not match envelope metadata.",
    };
  }
  if (manifest.userId !== input.expectedUserId) {
    return {
      ok: false,
      code: "USER_MISMATCH",
      message: "Archive belongs to a different account.",
    };
  }
  if (
    typeof input.minExpectedVersion === "number" &&
    manifest.archiveVersion < input.minExpectedVersion
  ) {
    return {
      ok: false,
      code: "ROLLBACK_DETECTED",
      message: "Manifest archive version is older than the minimum expected version.",
    };
  }

  const derivedKid = await deriveRecoveryKeyId(input.recoveryKey);
  if (derivedKid !== manifest.kid) {
    return {
      ok: false,
      code: "WRONG_RECOVERY_KEY",
      message: "The recovery key does not match this backup archive.",
    };
  }

  let decryptedBytes: Uint8Array;
  try {
    const aesKey = await deriveArchiveAesKey(input.recoveryKey, salt);
    const plainBuffer = await cryptoApi.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(manifestUtf8),
      },
      aesKey,
      toArrayBuffer(ciphertext),
    );
    decryptedBytes = new Uint8Array(plainBuffer);
  } catch {
    return {
      ok: false,
      code: "AUTHENTICATION_FAILED",
      message: "Archive decryption or GCM authentication tag verification failed.",
    };
  }

  let payloadRaw: unknown;
  try {
    payloadRaw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decryptedBytes));
  } catch {
    return {
      ok: false,
      code: "TAMPERED_ARCHIVE",
      message: "Decrypted archive payload is malformed.",
    };
  }

  if (hasForbiddenProtocolStateKey(payloadRaw)) {
    return {
      ok: false,
      code: "FORBIDDEN_PROTOCOL_STATE",
      message: "Restored archive illegally contained protocol ratchet or private key state.",
    };
  }

  if (typeof payloadRaw !== "object" || payloadRaw === null || Array.isArray(payloadRaw)) {
    return { ok: false, code: "TAMPERED_ARCHIVE", message: "Decrypted payload must be an object." };
  }
  const payload = payloadRaw as Record<string, unknown>;
  if (
    payload.schemaVersion !== KEY_BACKUP_SCHEMA_VERSION ||
    payload.userId !== input.expectedUserId ||
    !Array.isArray(payload.messages)
  ) {
    return {
      ok: false,
      code: "MANIFEST_MISMATCH",
      message: "Decrypted payload account or schema version does not match manifest.",
    };
  }

  const messages: RecoveryArchiveMessage[] = [];
  for (const item of payload.messages) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, code: "TAMPERED_ARCHIVE", message: "Invalid message entry in archive." };
    }
    const m = item as Record<string, unknown>;
    if (
      typeof m.messageId !== "string" ||
      typeof m.conversationId !== "string" ||
      typeof m.seq !== "number" ||
      !Number.isInteger(m.seq) ||
      m.seq < 1 ||
      typeof m.senderUserId !== "string" ||
      typeof m.senderDeviceId !== "string" ||
      typeof m.committedAt !== "string" ||
      typeof m.plaintext !== "string"
    ) {
      return {
        ok: false,
        code: "TAMPERED_ARCHIVE",
        message: "Malformed message entry in archive.",
      };
    }
    messages.push({
      messageId: m.messageId,
      conversationId: m.conversationId,
      seq: m.seq,
      senderUserId: m.senderUserId,
      senderDeviceId: m.senderDeviceId,
      committedAt: m.committedAt,
      plaintext: m.plaintext,
    });
  }

  // Verify decrypted message ranges match the authenticated manifest ranges exactly.
  const actualRanges = computeMessageRanges(messages);
  if (JSON.stringify(actualRanges) !== JSON.stringify(manifest.messageRanges)) {
    return {
      ok: false,
      code: "MANIFEST_MISMATCH",
      message: "Decrypted message ranges do not match authenticated manifest.",
    };
  }

  return {
    ok: true,
    value: {
      backupId: archive.backupId,
      manifest,
      messages,
    },
  };
}
