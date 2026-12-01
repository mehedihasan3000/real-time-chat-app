export {
  RECOVERY_KEY_BYTES,
  RECOVERY_KEY_PREFIX,
  confirmRecoveryKey,
  decodeBase58,
  deriveRecoveryKeyId,
  encodeBase58,
  formatRecoveryKey,
  generateRecoveryKey,
  parseRecoveryKey,
  type ParsedRecoveryKey,
  type RecoveryKeyErrorCode,
  type RecoveryKeyResult,
} from "./recovery-key.js";

export {
  canonicalizeKeyBackupManifest,
  computeMessageRanges,
  openRecoveryArchive,
  sealRecoveryArchive,
  type OpenRecoveryArchiveInput,
  type OpenedRecoveryArchive,
  type RecoveryArchiveErrorCode,
  type RecoveryArchiveMessage,
  type RecoveryArchivePayload,
  type RecoveryArchiveResult,
  type SealRecoveryArchiveInput,
  type SealedRecoveryArchive,
} from "./archive.js";
