import { isDeviceId, isOpaqueId } from "@chat/contracts";
import { base64UrlDecode } from "../device/encoding.js";
import {
  MAX_ENCRYPTED_ENVELOPE_BYTES,
  OLM_ENVELOPE_SCHEMA_VERSION,
  OLM_PROTOCOL_VERSION,
  findEnvelopeForbiddenField,
  validateOlmEnvelopePayload,
  type OlmEnvelopePayload,
  type OlmProtocolVersion,
} from "../olm/envelope.js";
import { failureStateForCode, type OlmErrorCode, type OlmFailureState } from "../olm/errors.js";
import type { ReceivedEncryptedMessageInput } from "./receive.js";

/**
 * Envelope format, protocol-version downgrade, and outer/inner structural
 * integrity hardening (`P2-18`, `DATA-004`, `FR-CHAT-014`, `NFR-REC-002`,
 * `TC-SEC-002`, `DEC-018`).
 *
 * Pure, key-free verification executed before touching Olm ratchet state:
 * - Rejects legacy/downgraded/unknown protocol versions (`dev-webcrypto-v0`,
 *   `olm-v0`, `plaintext`, `none`, `v0`, or any value !== `olm-vodozemac-v1`).
 * - Rejects unsupported envelope `schemaVersion` values without guessing.
 * - Rejects any forbidden plaintext or private-key field at outer or inner layers.
 * - Rejects invalid/missing message metadata (`seq < 1`, invalid IDs/timestamp)
 *   and optional cross-conversation / cross-sender transplant mismatches.
 * - Rejects oversized (> 16 KiB), non-base64url, truncated, malformed JSON,
 *   or outer/inner `senderDeviceId` mismatched envelopes fail-closed.
 */

export const KNOWN_DOWNGRADED_PROTOCOL_VERSIONS = [
  "dev-webcrypto-v0",
  "olm-v0",
  "plaintext",
  "unencrypted",
  "none",
  "v0",
] as const;

export type EnvelopeIntegrityViolationKind =
  | "forbidden_field"
  | "version_downgrade"
  | "invalid_metadata"
  | "oversized_payload"
  | "malformed_envelope"
  | "tampered_envelope";

export interface EnvelopeIntegrityCheckOptions {
  expectedConversationId?: string;
  expectedSenderUserId?: string;
}

export interface EnvelopeIntegrityValid {
  ok: true;
  protocolVersion: OlmProtocolVersion;
  envelopeBytes: number;
  header: OlmEnvelopePayload;
}

export interface EnvelopeIntegrityViolation {
  ok: false;
  kind: EnvelopeIntegrityViolationKind;
  code: OlmErrorCode;
  failureState: OlmFailureState;
  message: string;
  recoverable: false;
}

export type EnvelopeIntegrityResult = EnvelopeIntegrityValid | EnvelopeIntegrityViolation;

/**
 * Returns `true` when `state` represents a permanent corruption/integrity
 * violation (not recoverable merely by restoring keys) that must remain
 * explicitly visible and never advance delivery or read state (`FR-CHAT-014`,
 * `NFR-REC-002`).
 */
export function isPermanentIntegrityFailureState(state: OlmFailureState): boolean {
  return (
    state === "tampered-envelope" ||
    state === "unsupported-version" ||
    state === "replayed-message" ||
    state === "invalid-payload"
  );
}

/**
 * Returns `true` if `version` is explicitly recognized as a downgraded,
 * provisional, or plaintext protocol label (`DATA-004`, `TC-SEC-002`).
 */
export function isDowngradedProtocolVersion(version: unknown): boolean {
  return typeof version !== "string" || version !== OLM_PROTOCOL_VERSION;
}

function violation(
  kind: EnvelopeIntegrityViolationKind,
  code: OlmErrorCode,
  message: string,
): EnvelopeIntegrityViolation {
  return {
    ok: false,
    kind,
    code,
    failureState: failureStateForCode(code),
    message,
    recoverable: false,
  };
}

/**
 * Inspect outer wire metadata and inner base64url Olm envelope structure before
 * attempting cryptographic decryption. Never accesses private keys and never
 * returns plaintext or permits plaintext fallback.
 */
export function inspectEnvelopeIntegrity(
  input: ReceivedEncryptedMessageInput,
  options: EnvelopeIntegrityCheckOptions = {},
): EnvelopeIntegrityResult {
  const forbidden = findEnvelopeForbiddenField(input);
  if (forbidden) {
    return violation(
      "forbidden_field",
      "FORBIDDEN_FIELD",
      `Forbidden field "${forbidden}" present on received encrypted message record.`,
    );
  }

  if (input.schemaVersion !== OLM_ENVELOPE_SCHEMA_VERSION) {
    return violation(
      "version_downgrade",
      "UNSUPPORTED_PROTOCOL_VERSION",
      `Unsupported message schemaVersion: ${String(input.schemaVersion)}.`,
    );
  }

  if (input.protocolVersion !== OLM_PROTOCOL_VERSION) {
    return violation(
      "version_downgrade",
      "UNSUPPORTED_PROTOCOL_VERSION",
      `Unsupported or downgraded E2EE protocol version: ${String(input.protocolVersion)}.`,
    );
  }

  if (!isOpaqueId(input.messageId)) {
    return violation(
      "invalid_metadata",
      "INVALID_ENVELOPE",
      "Received message carries an invalid messageId.",
    );
  }
  if (!isOpaqueId(input.conversationId)) {
    return violation(
      "invalid_metadata",
      "INVALID_ENVELOPE",
      "Received message carries an invalid conversationId.",
    );
  }
  if (
    options.expectedConversationId !== undefined &&
    input.conversationId !== options.expectedConversationId
  ) {
    return violation(
      "tampered_envelope",
      "TAMPERED_ENVELOPE",
      "Received message conversationId does not match the active conversation scope.",
    );
  }
  if (typeof input.seq !== "number" || !Number.isSafeInteger(input.seq) || input.seq < 1) {
    return violation(
      "invalid_metadata",
      "INVALID_ENVELOPE",
      "Received message carries an invalid server seq.",
    );
  }
  if (!isOpaqueId(input.senderUserId)) {
    return violation(
      "invalid_metadata",
      "INVALID_ENVELOPE",
      "Received message carries an invalid senderUserId.",
    );
  }
  if (
    options.expectedSenderUserId !== undefined &&
    input.senderUserId !== options.expectedSenderUserId
  ) {
    return violation(
      "tampered_envelope",
      "TAMPERED_ENVELOPE",
      "Received message senderUserId does not match expected sender identity.",
    );
  }
  if (!isDeviceId(input.senderDeviceId)) {
    return violation(
      "invalid_metadata",
      "INVALID_ENVELOPE",
      "Received message carries an invalid senderDeviceId.",
    );
  }
  if (typeof input.committedAt !== "string" || Number.isNaN(Date.parse(input.committedAt))) {
    return violation(
      "invalid_metadata",
      "INVALID_ENVELOPE",
      "Received message carries an invalid committedAt UTC timestamp.",
    );
  }

  if (typeof input.encryptedEnvelope !== "string" || input.encryptedEnvelope.length === 0) {
    return violation(
      "tampered_envelope",
      "TAMPERED_ENVELOPE",
      "Encrypted envelope bytes are missing.",
    );
  }

  let decodedBytes: Uint8Array;
  try {
    decodedBytes = base64UrlDecode(input.encryptedEnvelope);
  } catch {
    return violation(
      "tampered_envelope",
      "TAMPERED_ENVELOPE",
      "Encrypted envelope is not valid base64url.",
    );
  }

  if (decodedBytes.byteLength === 0) {
    return violation("tampered_envelope", "TAMPERED_ENVELOPE", "Encrypted envelope is empty.");
  }
  if (decodedBytes.byteLength > MAX_ENCRYPTED_ENVELOPE_BYTES) {
    return violation(
      "oversized_payload",
      "PAYLOAD_TOO_LARGE",
      `Decoded encrypted envelope (${decodedBytes.byteLength} bytes) exceeds 16 KiB limit.`,
    );
  }

  let parsedInner: unknown;
  try {
    parsedInner = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decodedBytes));
  } catch {
    return violation(
      "tampered_envelope",
      "TAMPERED_ENVELOPE",
      "Encrypted envelope inner JSON payload is corrupted or truncated.",
    );
  }

  const innerResult = validateOlmEnvelopePayload(parsedInner);
  if (!innerResult.ok) {
    const kind: EnvelopeIntegrityViolationKind =
      innerResult.code === "FORBIDDEN_FIELD"
        ? "forbidden_field"
        : innerResult.code === "UNSUPPORTED_PROTOCOL_VERSION"
          ? "version_downgrade"
          : innerResult.code === "PAYLOAD_TOO_LARGE"
            ? "oversized_payload"
            : innerResult.code === "TAMPERED_ENVELOPE"
              ? "tampered_envelope"
              : "malformed_envelope";
    return violation(kind, innerResult.code, innerResult.message);
  }

  const inner = innerResult.value;
  if (inner.senderDeviceId !== input.senderDeviceId) {
    return violation(
      "tampered_envelope",
      "TAMPERED_ENVELOPE",
      "Outer senderDeviceId does not match authenticated inner Olm envelope header.",
    );
  }

  return {
    ok: true,
    protocolVersion: OLM_PROTOCOL_VERSION,
    envelopeBytes: decodedBytes.byteLength,
    header: inner,
  };
}
