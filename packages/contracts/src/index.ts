/**
 * Shared, transport-agnostic contracts between the web client and the API.
 *
 * This package is intentionally minimal in the scaffold. Canonical message,
 * auth, and conversation contracts are gated by DEC-023 and land with the
 * tasks that implement them.
 */

export const contractsVersion = "0.1.0";

/**
 * The approved interface languages. Locale persistence is a profile preference
 * under DEC-023; the web preview currently stores only the non-sensitive
 * interface choice in browser localStorage.
 */
export const supportedLocales = ["en", "bn"] as const;

export type Locale = (typeof supportedLocales)[number];

export const defaultLocale: Locale = "en";

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (supportedLocales as readonly string[]).includes(value);
}

/**
 * Stable client-facing error codes from DEC-023 §8.3. The full error envelope
 * and its HTTP status mapping remain release-gated; clients must branch on
 * these codes and never display raw provider or database text.
 */
export const errorCodes = [
  "INVALID_REQUEST",
  "INVALID_CURSOR",
  "UNAUTHENTICATED",
  "SESSION_REVOKED",
  "FORBIDDEN",
  "BLOCKED",
  "UNAVAILABLE",
  "DEVICE_REVOKED",
  "NOT_FOUND",
  "USER_UNAVAILABLE",
  "IDEMPOTENCY_CONFLICT",
  "DEVICE_REPLACEMENT_REQUIRED",
  "PAYLOAD_TOO_LARGE",
  "RATE_LIMITED",
  "UNSUPPORTED_SCHEMA_VERSION",
  "CLIENT_UPGRADE_REQUIRED",
  "TEMPORARILY_UNAVAILABLE",
  "INTERNAL_ERROR",
] as const;

export type ErrorCode = (typeof errorCodes)[number];

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && (errorCodes as readonly string[]).includes(value);
}

export interface HealthResponse {
  status: "ok";
  service: "api";
  contractsVersion: string;
}

export { dataCollections, pageBounds, releaseGatedFields, schemaVersion } from "./data-schema.js";

export {
  BODY_MAX_BYTES,
  ENVELOPE_MAX_BYTES,
  ERROR_HTTP_STATUS,
  PAGE_DEFAULT,
  PAGE_MAX,
  SCHEMA_VERSION,
  SOCKET_EVENTS,
  checkSchemaVersion,
  decodeCursor,
  encodeCursor,
  failureEnvelope,
  isRequestId,
  newRequestId,
  successEnvelope,
  validateHistoryQuery,
  validatePageLimit,
  validateSendMessageRequest,
  validateSocketPayload,
  type Cursor,
  type Envelope,
  type FailureEnvelope,
  type HistoryQuery,
  type PageBounds,
  type SocketEvent,
  type SocketPayload,
  type SuccessEnvelope,
  type ValidationResult,
} from "./v0.js";

export {
  FRESH_SESSION_SECONDS,
  JWT_LIFETIME_SECONDS,
  PASSWORD_MAX,
  PASSWORD_MIN,
  RECOVERY_ADMIN_BYPASS,
  RECOVERY_EMAIL_ONLY,
  RECOVERY_SMS_ENABLED,
  SESSION_ABSOLUTE_DAYS,
  SESSION_CACHE_SECONDS,
  SESSION_DEFAULT_DAYS,
  SESSION_REMEMBER_DAYS,
  exceedsAbsoluteCap,
  isFreshSession,
  validatePassword,
} from "./auth-v0.js";

export {
  CONNECTION_LIMIT_PER_MINUTE,
  RECONNECT_BACKOFF_SCHEDULE_MS,
  RECONNECT_JITTER_RATIO,
  REFRESH_MAX_INTERVAL_MS,
  SOCKET_CLIENT_EVENTS,
  SOCKET_ERROR,
  SOCKET_EVENT_LIMIT_PER_MINUTE,
  SOCKET_NAMESPACE,
  SOCKET_SESSION_EXPIRED,
  SOCKET_SUBSCRIBE_EVENT,
  SOCKET_SYNC_REQUEST_EVENT,
  SOCKET_UNSUBSCRIBE_EVENT,
  TYPING_COALESCE_MS,
  conversationRoom,
  userRoom,
  validateConversationSubscribePayload,
  type ConversationSubscribeAck,
  type ConversationSubscribePayload,
  type SocketClientEvent,
} from "./socket-v0.js";

export {
  APPEAL_WINDOW_DAYS,
  BLOCK_CREATED_EVENT,
  BLOCK_FORBIDDEN_FIELDS,
  BLOCK_MAX,
  BLOCK_REMOVED_EVENT,
  BLOCK_SCHEMA_VERSION,
  DISPOSITIONS,
  EXCERPT_CODEPOINT_MAX,
  REPORTS_PER_DAY,
  REPORT_DEDUPE_HOURS,
  REPORT_EXCERPTS_MAX,
  REPORT_REFERENCES_MAX,
  REPORT_STATUSES,
  REPORT_TTL_DAYS,
  reportExpiresAt,
  validateBlockCreate,
  validateBlockCreateResponse,
  validateBlockListResponse,
  validateBlockRemoveResponse,
  validateBlockStateEvent,
  validateDisposition,
  validateReportCreate,
  type AppealRecord,
  type AuditEntry,
  type BlockRecord,
  type BlockStateEvent,
  type Disposition,
  type ReportCreateInput,
  type ReportRecord,
  type ReportStatus,
} from "./moderation-v0.js";

export {
  DISPLAY_NAME_MAX,
  DISPLAY_NAME_MIN,
  PROFILE_PUBLIC_FIELDS,
  RESERVED_USERNAMES,
  USERNAME_MAX,
  USERNAME_MIN,
  generatedAvatar,
  normalizeUsername,
  validateDisplayName,
  validateUsername,
  type GeneratedAvatar,
  type ProfileResponse,
  type PublicProfile,
} from "./profiles-v0.js";

export {
  AI_FEATURES,
  PLACEHOLDER_MESSAGE,
  PUBLIC_FIELDS,
  REPORT_REASONS,
  hasOnlyFields,
  validateDiscoveryUsername,
  validateReportReason,
  type AiFeature,
  type BlockListResponse,
  type BlockSummary,
  type CallListResponse,
  type CallSummary,
  type DiscoveryResponse,
  type DiscoveryUser,
  type HistoryResponse,
  type KeyBackupListResponse,
  type KeyBackupSummary,
  type MeResponse,
  type ReadyResponse,
  type ReportListResponse,
  type ReportReason,
  type ReportSummary,
} from "./api-skeleton.js";

export {
  CONVERSATION_CREATE_LIMIT_PER_DAY,
  CONVERSATION_CREATE_LIMIT_PER_HOUR,
  CONVERSATION_FORBIDDEN_FIELDS,
  CONVERSATION_SCHEMA_VERSION,
  OPAQUE_ID_RE,
  canonicalConversationPair,
  decodeConversationCursor,
  encodeConversationCursor,
  isOpaqueId,
  validateConversationCreateResponse,
  validateConversationDetailResponse,
  validateConversationListQuery,
  validateConversationListResponse,
  validateConversationSummary,
  validateCreateConversationRequest,
  type ConversationCreateResponse,
  type ConversationDetailResponse,
  type ConversationListCursor,
  type ConversationListQuery,
  type ConversationListResponse,
  type ConversationPeerSummary,
  type ConversationSummary,
  type CreateConversationRequest,
} from "./conversations-v0.js";

export {
  MESSAGE_ALLOWED_PROTOCOL_VERSION,
  MESSAGE_ALLOWED_PROTOCOL_VERSIONS,
  MESSAGE_CLIENT_FORBIDDEN_FIELDS,
  MESSAGE_FORBIDDEN_FIELDS,
  MESSAGE_MAX_BODY_BYTES,
  MESSAGE_MAX_ENVELOPE_BYTES,
  MESSAGE_MAX_PLAINTEXT_CODE_POINTS,
  MESSAGE_MIN_CIPHERTEXT_BYTES,
  MESSAGE_SCHEMA_VERSION,
  MESSAGE_SEND_LIMIT_PER_DAY,
  MESSAGE_SEND_LIMIT_PER_HOUR,
  MESSAGE_SEND_LIMIT_PER_MINUTE,
  validateMessageAckSummary,
  validateMessageNewEvent,
  validateMessageSendRequest,
  validateMessageSendResponse,
  type DecodedMessageEnvelopeMetadata,
  type MessageAckSummary,
  type MessageNewEvent,
  type MessageProtocolVersion,
  type MessageSendInput,
  type MessageSendResponse,
  type ValidatedMessageSend,
} from "./messages-v0.js";

export {
  HISTORY_CURSOR_VERSION,
  HISTORY_PAGE_DEFAULT,
  HISTORY_PAGE_MAX,
  HISTORY_SCHEMA_VERSION,
  decodeHistoryAfterReference,
  decodeHistoryCursor,
  encodeHistoryCursor,
  validateConversationHistoryQuery,
  validateHistoryMessageItem,
  validateHistoryPageResponse,
  type ConversationHistoryQuery,
  type HistoryCursor,
  type HistoryMessageItem,
  type HistoryPageResponse,
  type HistoryPaginationMode,
} from "./history-v0.js";
export {
  DEFAULT_READ_RECEIPTS_ENABLED,
  READ_RECEIPT_FOCUS_DEBOUNCE_MS,
  RECEIPT_FORBIDDEN_FIELDS,
  RECEIPT_SCHEMA_VERSION,
  RECEIPT_STAGES,
  RECEIPT_SUBMIT_TYPES,
  RECEIPT_SUPPRESSED_REASONS,
  computeUnreadCount,
  isReceiptStage,
  isReceiptSubmitType,
  mergeMonotonicReadThroughSeq,
  mergeMonotonicReceiptStage,
  mergeMonotonicTimestamp,
  receiptStageRank,
  validateConversationReceiptListResponse,
  validateMessageReceiptDetailResponse,
  validateMessageReceiptEvent,
  validateMessageReceiptView,
  validateReadProgressResponse,
  validateReadProgressView,
  validateReceiptPreferencesView,
  validateSubmitMessageReceiptRequest,
  validateSubmitMessageReceiptResponse,
  validateUpdateReadProgressRequest,
  validateUpdateReceiptPreferencesRequest,
  type ConversationReceiptListResponse,
  type MessageReceiptDetailResponse,
  type MessageReceiptEvent,
  type MessageReceiptView,
  type ReadProgressResponse,
  type ReadProgressView,
  type ReceiptPreferencesView,
  type ReceiptStage,
  type ReceiptSubmitType,
  type ReceiptSuppressedReason,
  type SubmitMessageReceiptRequest,
  type SubmitMessageReceiptResponse,
  type UpdateReadProgressRequest,
  type UpdateReceiptPreferencesRequest,
} from "./receipts-v0.js";

export {
  DEVICE_FORBIDDEN_FIELDS,
  DEVICE_KEY_ALGORITHMS,
  DEVICE_KEY_SCHEMA_VERSION,
  DEVICE_REPLACEMENT_MODES,
  DEVICE_REVOCATION_REASONS,
  DEVICE_STATUSES,
  FALLBACK_KEY_MAX_AGE_DAYS,
  KEY_BACKUP_ARCHIVE_FORMAT,
  ONE_TIME_KEYS_MAX,
  ONE_TIME_KEYS_MIN,
  fallbackExpiry,
  isDeviceId,
  isDeviceKeyBundle,
  isKeyId,
  isPublicKey,
  validateDeviceDirectoryEntry,
  validateDeviceDirectoryResponse,
  validateDeviceEnrollmentRequest,
  validateDeviceEnrollmentResponse,
  validateDeviceKeyBundle,
  validateDeviceKeyResponse,
  validateDeviceListResponse,
  validateDevicePublicKeyBundle,
  validateDeviceRevocationRequest,
  validateDeviceRevocationResponse,
  validateDeviceSummary,
  validateKeyBackupLinkRequest,
  validateKeyBackupLinkResponse,
  type DeviceDirectoryEntry,
  type DeviceEnrollmentRequest,
  type DeviceEnrollmentResponse,
  type DeviceFallbackKeyState,
  type DeviceKeyAlgorithm,
  type DeviceKeyBundle,
  type DeviceKeyResponse,
  type DeviceListResponse,
  type DevicePublicKey,
  type DevicePublicKeyBundle,
  type DevicePublicKeysResponse,
  type DeviceReplacement,
  type DeviceReplacementMode,
  type DeviceRevocationReason,
  type DeviceRevocationRequest,
  type DeviceRevocationResponse,
  type DeviceStatus,
  type DeviceSummary,
  type KeyBackupLink,
  type KeyBackupLinkRequest,
  type KeyBackupLinkResponse,
} from "./device-keys-v0.js";

export {
  DEFAULT_ACTIVITY_SHARING_ENABLED,
  PRESENCE_FORBIDDEN_FIELDS,
  PRESENCE_LEASE_TTL_MS,
  PRESENCE_SCHEMA_VERSION,
  PRESENCE_STATES,
  TYPING_EXPIRY_MS,
  isPresenceState,
  validateActivityPreferencesView,
  validateConversationPresenceResponse,
  validateConversationPresenceView,
  validatePresenceUpdateEvent,
  validateTypingSignalRequest,
  validateTypingSignalResponse,
  validateTypingSignalResultView,
  validateTypingUpdateEvent,
  validateUpdateActivityPreferencesRequest,
  type ActivityPreferencesView,
  type ConversationPresenceResponse,
  type ConversationPresenceView,
  type PresenceState,
  type PresenceUpdateEvent,
  type TypingSignalRequest,
  type TypingSignalResponse,
  type TypingSignalResultView,
  type TypingUpdateEvent,
  type UpdateActivityPreferencesRequest,
} from "./presence-v0.js";
