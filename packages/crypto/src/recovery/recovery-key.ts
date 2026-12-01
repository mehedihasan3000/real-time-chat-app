/**
 * 256-bit Recovery Key generation, grouped base58+checksum encoding, parsing,
 * and confirmation (`P2-17`, `DEC-003` §4.2, `FR-SEC-011`, `FR-SEC-012`).
 *
 * Security invariants:
 * - Uses Web Crypto CSPRNG (`crypto.getRandomValues`) for 32 random bytes (256 bits).
 * - Encoded in Bitcoin Base58 (omitting 0/O/I/l) with 4-byte `"ERK\x01"` header
 *   and 4-byte double-SHA-256 checksum, grouped in 4-character blocks prefixed by
 *   `"ERK1-"` for reliable human transcription.
 * - Derives a non-reversible public `kid` (`rkid_<hex>`) via domain-separated
 *   SHA-256 so the server can index backup versions without ever learning any bit
 *   of the recovery key.
 * - The raw key and formatted string MUST NEVER be sent to the server, logged,
 *   or persisted to `localStorage`.
 */

export const RECOVERY_KEY_BYTES = 32;
export const RECOVERY_KEY_PREFIX = "ERK1";

const HEADER_BYTES = new Uint8Array([0x45, 0x52, 0x4b, 0x01]); // "ERK\x01"
const CHECKSUM_BYTES = 4;
const PAYLOAD_TOTAL_BYTES = HEADER_BYTES.length + RECOVERY_KEY_BYTES + CHECKSUM_BYTES; // 40 bytes
const KID_DOMAIN = "chat.recovery.kid.v1";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map<string, number>();
for (let i = 0; i < BASE58_ALPHABET.length; i += 1) {
  BASE58_MAP.set(BASE58_ALPHABET[i]!, i);
}

export type RecoveryKeyErrorCode =
  "INVALID_RECOVERY_KEY" | "CHECKSUM_MISMATCH" | "UNSUPPORTED_PREFIX" | "CRYPTO_UNAVAILABLE";

export type RecoveryKeyResult<T> =
  { ok: true; value: T } | { ok: false; code: RecoveryKeyErrorCode; message: string };

export interface ParsedRecoveryKey {
  rawKey: Uint8Array;
  formatted: string;
  kid: string;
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

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const cryptoApi = getWebCrypto();
  const digest = await cryptoApi.subtle.digest("SHA-256", toArrayBuffer(bytes));
  return new Uint8Array(digest);
}

async function doubleSha256Checksum(bytes: Uint8Array): Promise<Uint8Array> {
  const first = await sha256(bytes);
  const second = await sha256(first);
  return second.slice(0, CHECKSUM_BYTES);
}

export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros += 1;
  }

  const digits: number[] = [0];
  for (let i = leadingZeros; i < bytes.length; i += 1) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }

  let out = "1".repeat(leadingZeros);
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    out += BASE58_ALPHABET[digits[i]!]!;
  }
  return out;
}

export function decodeBase58(input: string): Uint8Array | null {
  if (input.length === 0) return null;
  let leadingOnes = 0;
  while (leadingOnes < input.length && input[leadingOnes] === "1") {
    leadingOnes += 1;
  }

  const bytes: number[] = [0];
  for (let i = leadingOnes; i < input.length; i += 1) {
    const val = BASE58_MAP.get(input[i]!);
    if (val === undefined) return null;
    let carry = val;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }

  // Strip any leading zero byte if the non-leading part was empty.
  while (bytes.length > 1 && bytes[bytes.length - 1] === 0) {
    bytes.pop();
  }
  const hasNonZero = leadingOnes < input.length;
  const bodyLen = hasNonZero ? bytes.length : 0;
  const result = new Uint8Array(leadingOnes + bodyLen);
  for (let i = 0; i < bodyLen; i += 1) {
    result[leadingOnes + i] = bytes[bodyLen - 1 - i]!;
  }
  return result;
}

function groupBase58(encoded: string): string {
  const groups: string[] = [];
  for (let i = 0; i < encoded.length; i += 4) {
    groups.push(encoded.slice(i, i + 4));
  }
  return `${RECOVERY_KEY_PREFIX}-${groups.join("-")}`;
}

function constantTimeEquals(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/**
 * Derive a non-reversible public identifier (`rkid_<24 hex chars>`) for the
 * recovery key so the server can correlate backup versions without learning
 * any secret bits.
 */
export async function deriveRecoveryKeyId(rawKey: Uint8Array): Promise<string> {
  if (rawKey.length !== RECOVERY_KEY_BYTES) {
    throw new Error("Recovery key must be exactly 32 bytes.");
  }
  const domainBytes = new TextEncoder().encode(KID_DOMAIN);
  const combined = new Uint8Array(domainBytes.length + rawKey.length);
  combined.set(domainBytes, 0);
  combined.set(rawKey, domainBytes.length);
  const digest = await sha256(combined);
  let hex = "";
  for (let i = 0; i < 12; i += 1) {
    hex += digest[i]!.toString(16).padStart(2, "0");
  }
  return `rkid_${hex}`;
}

export async function formatRecoveryKey(rawKey: Uint8Array): Promise<ParsedRecoveryKey> {
  if (rawKey.length !== RECOVERY_KEY_BYTES) {
    throw new Error("Recovery key must be exactly 32 bytes.");
  }
  const headerAndKey = new Uint8Array(HEADER_BYTES.length + RECOVERY_KEY_BYTES);
  headerAndKey.set(HEADER_BYTES, 0);
  headerAndKey.set(rawKey, HEADER_BYTES.length);
  const checksum = await doubleSha256Checksum(headerAndKey);

  const payload = new Uint8Array(PAYLOAD_TOTAL_BYTES);
  payload.set(headerAndKey, 0);
  payload.set(checksum, headerAndKey.length);

  const encoded = encodeBase58(payload);
  const kid = await deriveRecoveryKeyId(rawKey);
  return {
    rawKey: new Uint8Array(rawKey),
    formatted: groupBase58(encoded),
    kid,
  };
}

/**
 * Generate a fresh 256-bit recovery key using Web Crypto CSPRNG (`DEC-003` §4.2).
 */
export async function generateRecoveryKey(): Promise<ParsedRecoveryKey> {
  const cryptoApi = getWebCrypto();
  const rawKey = new Uint8Array(RECOVERY_KEY_BYTES);
  cryptoApi.getRandomValues(rawKey);
  return formatRecoveryKey(rawKey);
}

/**
 * Parse and validate a user-entered recovery key string (case-sensitive Base58,
 * tolerant of hyphens and whitespace). Verifies prefix, exact length, and 4-byte
 * double-SHA-256 checksum.
 */
export async function parseRecoveryKey(
  input: string,
): Promise<RecoveryKeyResult<ParsedRecoveryKey>> {
  if (typeof input !== "string" || input.trim().length === 0) {
    return {
      ok: false,
      code: "INVALID_RECOVERY_KEY",
      message: "Recovery key is required.",
    };
  }
  const cleaned = input.trim().replace(/[\s-]+/g, "");
  if (!cleaned.startsWith(RECOVERY_KEY_PREFIX)) {
    return {
      ok: false,
      code: "UNSUPPORTED_PREFIX",
      message: `Recovery key must start with ${RECOVERY_KEY_PREFIX}.`,
    };
  }
  const body = cleaned.slice(RECOVERY_KEY_PREFIX.length);
  const decoded = decodeBase58(body);
  if (!decoded || decoded.length !== PAYLOAD_TOTAL_BYTES) {
    return {
      ok: false,
      code: "INVALID_RECOVERY_KEY",
      message: "Recovery key format or length is invalid.",
    };
  }

  const header = decoded.slice(0, HEADER_BYTES.length);
  if (!constantTimeEquals(header, HEADER_BYTES)) {
    return {
      ok: false,
      code: "UNSUPPORTED_PREFIX",
      message: "Recovery key version header is unsupported.",
    };
  }

  const headerAndKey = decoded.slice(0, HEADER_BYTES.length + RECOVERY_KEY_BYTES);
  const providedChecksum = decoded.slice(HEADER_BYTES.length + RECOVERY_KEY_BYTES);
  let expectedChecksum: Uint8Array;
  try {
    expectedChecksum = await doubleSha256Checksum(headerAndKey);
  } catch {
    return {
      ok: false,
      code: "CRYPTO_UNAVAILABLE",
      message: "Web Crypto API is unavailable.",
    };
  }

  if (!constantTimeEquals(providedChecksum, expectedChecksum)) {
    return {
      ok: false,
      code: "CHECKSUM_MISMATCH",
      message: "Recovery key checksum failed. Check for transcription typos.",
    };
  }

  const rawKey = decoded.slice(HEADER_BYTES.length, HEADER_BYTES.length + RECOVERY_KEY_BYTES);
  const kid = await deriveRecoveryKeyId(rawKey);
  return {
    ok: true,
    value: {
      rawKey,
      formatted: groupBase58(body),
      kid,
    },
  };
}

/**
 * Confirm that the user accurately transcribed their generated recovery key
 * before enabling encrypted backups (`DEC-003` §4.2).
 */
export async function confirmRecoveryKey(
  expectedFormatted: string,
  userEntered: string,
): Promise<boolean> {
  const [expected, entered] = await Promise.all([
    parseRecoveryKey(expectedFormatted),
    parseRecoveryKey(userEntered),
  ]);
  if (!expected.ok || !entered.ok) return false;
  return constantTimeEquals(expected.value.rawKey, entered.value.rawKey);
}
