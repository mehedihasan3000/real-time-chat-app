export {
  KNOWN_DOWNGRADED_PROTOCOL_VERSIONS,
  inspectEnvelopeIntegrity,
  isDowngradedProtocolVersion,
  isPermanentIntegrityFailureState,
  type EnvelopeIntegrityCheckOptions,
  type EnvelopeIntegrityResult,
  type EnvelopeIntegrityValid,
  type EnvelopeIntegrityViolation,
  type EnvelopeIntegrityViolationKind,
} from "./integrity.js";
export {
  decryptReceivedEnvelope,
  extractEnvelopeRecipientDeviceId,
  isRecoverableFailureState,
  type DecryptCapableDevice,
  type DecryptedReceivedMessage,
  type FailedReceivedMessage,
  type ReceiveEnvelopeContext,
  type ReceivedEncryptedMessageInput,
  type ReceivedMessageDecryptResult,
} from "./receive.js";
