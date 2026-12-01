import {
  CONVERSATION_SCHEMA_VERSION,
  MESSAGE_ALLOWED_PROTOCOL_VERSION,
  MESSAGE_SCHEMA_VERSION,
  PRESENCE_SCHEMA_VERSION,
  RECEIPT_SCHEMA_VERSION,
  TYPING_EXPIRY_MS,
  computeUnreadCount,
  mergeMonotonicReceiptStage,
  type ActivityPreferencesView,
  type ConversationListResponse,
  type ConversationPresenceResponse,
  type ConversationSummary,
  type HistoryMessageItem,
  type HistoryPageResponse,
  type MessageNewEvent,
  type MessageReceiptView,
  type MessageSendResponse,
  type PresenceState,
  type ReadProgressResponse,
  type ReceiptPreferencesView,
  type ReceiptStage,
  type ReceiptSubmitType,
  type SubmitMessageReceiptResponse,
  type TypingSignalResponse,
} from "@chat/contracts";
import {
  OlmAccountDevice,
  decryptReceivedEnvelope,
  type DecryptCapableDevice,
  type OlmDecryptedMessage,
  type OlmPeerTarget,
  type OlmResult,
} from "@chat/crypto";

import type { PresenceClient } from "../presence";

import { ConversationsApiError } from "./conversations";
import type { HistoryFetchPageInput } from "./history";
import { MessageSendApiError, type PreparedEncryptedSend } from "./send";
import type {
  ConversationListTransport,
  ConversationThreadTransport,
  ThreadReceiptsTransport,
} from "./workspace";

/**
 * Self-contained in-browser WASM Olm preview workspace (`P2-13`, `DATA-013`).
 *
 * Used by `/conversations` and `/conversations/[conversationId]` when no live
 * backend origin is configured (`DEC-017` / `DEC-023` honest disclosure).
 *
 * Security & honesty invariants:
 * - Zero `localStorage` / `sessionStorage` writes and zero cross-origin network calls.
 * - Messages are genuinely Olm-encrypted and decrypted in browser memory using
 *   `vodozemac` `OlmAccountDevice` instances.
 * - Preserves shared state (unread counts, sent messages, receipts, presence,
 *   typing, and offline status) in memory across client-side `<Link>` transitions
 *   between `/conversations` and `/conversations/[conversationId]`.
 */

export const LOCAL_PREVIEW_VIEWER_USER_ID = "usr_local_viewer";
export const LOCAL_PREVIEW_VIEWER_DEVICE_ID = "dev_local_viewer";

export const SAMPLE_CONVERSATION_ID = "sample-conversation";
export const SECONDARY_CONVERSATION_ID = "sample-conversation-rafiq";

interface StoredLocalMessage {
  item: HistoryMessageItem;
  /** Plaintext kept only for sender-owned seeded messages so viewer sees own history. */
  viewerOwnPlaintext?: string;
}

interface LocalThreadState {
  summary: ConversationSummary;
  peerUserId: string;
  peerDevice: OlmAccountDevice;
  peerTarget: OlmPeerTarget;
  viewerTargetForPeer: OlmPeerTarget;
  messages: StoredLocalMessage[];
  readThroughSeq: number;
  peerStatus: PresenceState;
  peerTyping: boolean;
  peerTypingExpiresAt: string | null;
  /** Server-side-only peer block flag (NEVER exposed on `ConversationSummary.blockedByViewer`). */
  peerBlockedViewer: boolean;
  receiptsByMessageId: Map<string, MessageReceiptView>;
  idempotencyMap: Map<string, MessageSendResponse>;
}

export interface LocalPreviewWorkspace {
  readonly viewerUserId: string;
  readonly viewerDevice: Pick<OlmAccountDevice, "encryptForPeer" | "deviceId"> &
    DecryptCapableDevice;
  readonly listTransport: ConversationListTransport;
  readonly threadTransport: ConversationThreadTransport;
  hasConversation(conversationId: string): boolean;
  getConversationSummary(conversationId: string): ConversationSummary | null;
  getPeerTarget(conversationId: string): OlmPeerTarget | null;
  getSeededViewerPlaintexts(conversationId: string): Array<{
    item: HistoryMessageItem;
    plaintext: string;
  }>;
  setConversationBlocked(conversationId: string, blocked: boolean): void;
  setPeerUnavailable(conversationId: string, unavailable: boolean): void;
  isPeerUnavailable(conversationId: string): boolean;
  setPeerStatus(conversationId: string, status: PresenceState): void;
  setPeerTyping(
    conversationId: string,
    isTyping: boolean,
  ): {
    event: {
      schemaVersion: typeof PRESENCE_SCHEMA_VERSION;
      conversationId: string;
      userId: string;
      isTyping: boolean;
      expiresAt: string | null;
      updatedAt: string;
    };
  };
  simulatePeerIncomingMessage(conversationId: string, plaintext: string): Promise<MessageNewEvent>;
  markPeerReadLatestOutgoing(conversationId: string): MessageReceiptView | null;
  isActivitySharingEnabled(): boolean;
  isReadReceiptsEnabled(): boolean;
  setOfflineSimulation(offline: boolean): void;
  isOfflineSimulation(): boolean;
}

function makeCursor(seq: number): string {
  return `local_seq_${seq}`;
}

function parseCursor(cursor: string | undefined): number | null {
  if (!cursor) return null;
  const match = /^local_seq_(\d+)$/.exec(cursor);
  if (!match) return null;
  return Number.parseInt(match[1]!, 10);
}

function makeTarget(userId: string, device: OlmAccountDevice): OlmPeerTarget {
  const bundle = device.toPublicKeyBundle();
  return {
    peerUserId: userId,
    peerDeviceId: bundle.deviceId,
    peerIdentityKey: bundle.identityKey,
    peerSenderKey: bundle.senderKey,
    peerOneTimeOrFallbackKey: bundle.oneTimeKeys[0]?.key ?? bundle.fallbackKey.key,
  };
}

async function createSeededLocalWorkspace(): Promise<LocalPreviewWorkspace> {
  const viewerDeviceRaw = await OlmAccountDevice.create({
    deviceId: LOCAL_PREVIEW_VIEWER_DEVICE_ID,
  });
  const decryptedEnvelopeCache = new Map<string, OlmResult<OlmDecryptedMessage>>();
  const viewerDevice: Pick<OlmAccountDevice, "encryptForPeer" | "deviceId"> & DecryptCapableDevice =
    {
      deviceId: viewerDeviceRaw.deviceId,
      encryptForPeer: (target, plaintext) => viewerDeviceRaw.encryptForPeer(target, plaintext),
      async decryptEnvelope(encryptedEnvelope, context) {
        const wireKey =
          typeof encryptedEnvelope === "string"
            ? encryptedEnvelope
            : JSON.stringify(encryptedEnvelope);
        const cacheKey = `${context?.peerUserId ?? ""}:${wireKey}`;
        const cached = decryptedEnvelopeCache.get(cacheKey);
        if (cached) {
          return cached;
        }
        const result = await viewerDeviceRaw.decryptEnvelope(encryptedEnvelope, context);
        if (result.ok) {
          decryptedEnvelopeCache.set(cacheKey, result);
        }
        return result;
      },
    };

  const nusratUserId = "usr_nusrat_jahan";
  const nusratDevice = await OlmAccountDevice.create({
    deviceId: "dev_nusrat_phone",
  });
  const rafiqUserId = "usr_rafiqul_islam";
  const rafiqDevice = await OlmAccountDevice.create({
    deviceId: "dev_rafiq_laptop",
  });

  const nusratTarget = makeTarget(nusratUserId, nusratDevice);
  const viewerTargetForNusrat = makeTarget(LOCAL_PREVIEW_VIEWER_USER_ID, viewerDeviceRaw);
  const rafiqTarget = makeTarget(rafiqUserId, rafiqDevice);
  const viewerTargetForRafiq = makeTarget(LOCAL_PREVIEW_VIEWER_USER_ID, viewerDeviceRaw);

  let readReceiptsEnabled = false;
  let activitySharingEnabled = true;
  let simulatedOffline = false;
  let seqCounterSeed = 0;

  const encryptFromPeerToViewer = async (
    conversationId: string,
    peerUserId: string,
    peerDevice: OlmAccountDevice,
    viewerTarget: OlmPeerTarget,
    seq: number,
    plaintext: string,
    committedAt: string,
  ): Promise<StoredLocalMessage> => {
    const encrypted = await peerDevice.encryptForPeer(viewerTarget, plaintext);
    if (!encrypted.ok) {
      throw new Error(`Failed to seed peer message: ${encrypted.code}`);
    }
    return {
      item: {
        schemaVersion: MESSAGE_SCHEMA_VERSION,
        messageId: `msg_${conversationId}_${seq}`,
        conversationId,
        seq,
        senderUserId: peerUserId,
        senderDeviceId: peerDevice.deviceId,
        clientMessageId: `seed_peer_${conversationId}_${seq}`,
        protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
        encryptedEnvelope: encrypted.value.encryptedEnvelope,
        committedAt,
      },
    };
  };

  const encryptFromViewerToPeer = async (
    conversationId: string,
    peerTarget: OlmPeerTarget,
    seq: number,
    plaintext: string,
    committedAt: string,
  ): Promise<StoredLocalMessage> => {
    const encrypted = await viewerDevice.encryptForPeer(peerTarget, plaintext);
    if (!encrypted.ok) {
      throw new Error(`Failed to seed viewer message: ${encrypted.code}`);
    }
    return {
      item: {
        schemaVersion: MESSAGE_SCHEMA_VERSION,
        messageId: `msg_${conversationId}_${seq}`,
        conversationId,
        seq,
        senderUserId: LOCAL_PREVIEW_VIEWER_USER_ID,
        senderDeviceId: viewerDevice.deviceId,
        clientMessageId: `seed_viewer_${conversationId}_${seq}`,
        protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
        encryptedEnvelope: encrypted.value.encryptedEnvelope,
        committedAt,
      },
      viewerOwnPlaintext: plaintext,
    };
  };

  // Seed 4 encrypted messages for sample-conversation (pageSize 3 -> 1 older page + 2 unread incoming).
  const nusratMessages: StoredLocalMessage[] = [
    await encryptFromPeerToViewer(
      SAMPLE_CONVERSATION_ID,
      nusratUserId,
      nusratDevice,
      viewerTargetForNusrat,
      1,
      "Welcome! This older message lives on page 1 of encrypted history. বাংলা টেক্সটও নিরাপদে এনক্রিপ্টেড।",
      "2026-12-01T09:10:00.000Z",
    ),
    await encryptFromViewerToPeer(
      SAMPLE_CONVERSATION_ID,
      nusratTarget,
      2,
      "Thanks Nusrat — confirming end-to-end encrypted thread integration works in English and বাংলা।",
      "2026-12-01T09:14:00.000Z",
    ),
    await encryptFromPeerToViewer(
      SAMPLE_CONVERSATION_ID,
      nusratUserId,
      nusratDevice,
      viewerTargetForNusrat,
      3,
      "Can we verify unread badges, typing indicators, and delivery receipts together today?",
      "2026-12-01T09:22:00.000Z",
    ),
    await encryptFromPeerToViewer(
      SAMPLE_CONVERSATION_ID,
      nusratUserId,
      nusratDevice,
      viewerTargetForNusrat,
      4,
      "আজকের বিকেলের মিটিংয়ের আগে এই চ্যাট স্ক্রিনটি পরীক্ষা করে দেখি। ✨",
      "2026-12-01T09:26:00.000Z",
    ),
  ];

  // Establish Nusrat's inbound ratchet with the seeded viewer PreKey message so
  // subsequent live messages sent by viewer decrypt cleanly on Nusrat's device.
  const seededNusratDecrypt = await decryptReceivedEnvelope(nusratDevice, nusratMessages[1]!.item, {
    peerUserId: LOCAL_PREVIEW_VIEWER_USER_ID,
    expectedPeerIdentityKey: viewerDeviceRaw.identityKey,
    expectedPeerSenderKey: viewerDeviceRaw.senderKey,
  });
  if (!seededNusratDecrypt.ok) {
    throw new Error(`Failed to establish seeded Nusrat ratchet: ${seededNusratDecrypt.code}`);
  }

  const nusratReceipts = new Map<string, MessageReceiptView>([
    [
      `msg_${SAMPLE_CONVERSATION_ID}_2`,
      {
        schemaVersion: RECEIPT_SCHEMA_VERSION,
        messageId: `msg_${SAMPLE_CONVERSATION_ID}_2`,
        conversationId: SAMPLE_CONVERSATION_ID,
        seq: 2,
        recipientUserId: nusratUserId,
        recipientDeviceId: nusratDevice.deviceId,
        stage: "delivered",
        deliveredAt: "2026-12-01T09:14:04.000Z",
        readAt: null,
        updatedAt: "2026-12-01T09:14:04.000Z",
      },
    ],
  ]);

  const rafiqMessages: StoredLocalMessage[] = [
    await encryptFromViewerToPeer(
      SECONDARY_CONVERSATION_ID,
      rafiqTarget,
      1,
      "Hey Rafiq, let me know once you review the mobile layout at 320px.",
      "2026-12-01T08:40:00.000Z",
    ),
    await encryptFromPeerToViewer(
      SECONDARY_CONVERSATION_ID,
      rafiqUserId,
      rafiqDevice,
      viewerTargetForRafiq,
      2,
      "Checked on a narrow screen — everything wraps cleanly without horizontal scroll!",
      "2026-12-01T08:55:00.000Z",
    ),
  ];

  const seededRafiqDecrypt = await decryptReceivedEnvelope(rafiqDevice, rafiqMessages[0]!.item, {
    peerUserId: LOCAL_PREVIEW_VIEWER_USER_ID,
    expectedPeerIdentityKey: viewerDeviceRaw.identityKey,
    expectedPeerSenderKey: viewerDeviceRaw.senderKey,
  });
  if (!seededRafiqDecrypt.ok) {
    throw new Error(`Failed to establish seeded Rafiq ratchet: ${seededRafiqDecrypt.code}`);
  }

  const threads = new Map<string, LocalThreadState>([
    [
      SAMPLE_CONVERSATION_ID,
      {
        summary: {
          id: SAMPLE_CONVERSATION_ID,
          schemaVersion: CONVERSATION_SCHEMA_VERSION,
          participantIds: [LOCAL_PREVIEW_VIEWER_USER_ID, nusratUserId],
          peer: {
            userId: nusratUserId,
            username: "nusrat_j",
            displayName: "Nusrat Jahan",
            avatar: null,
          },
          createdAt: "2026-12-01T09:00:00.000Z",
          lastActivityAt: "2026-12-01T09:26:00.000Z",
          lastSeq: 4,
          blockedByViewer: false,
        },
        peerUserId: nusratUserId,
        peerDevice: nusratDevice,
        peerTarget: nusratTarget,
        viewerTargetForPeer: viewerTargetForNusrat,
        messages: nusratMessages,
        readThroughSeq: 2,
        peerStatus: "online",
        peerTyping: false,
        peerTypingExpiresAt: null,
        peerBlockedViewer: false,
        receiptsByMessageId: nusratReceipts,
        idempotencyMap: new Map(),
      },
    ],
    [
      SECONDARY_CONVERSATION_ID,
      {
        summary: {
          id: SECONDARY_CONVERSATION_ID,
          schemaVersion: CONVERSATION_SCHEMA_VERSION,
          participantIds: [LOCAL_PREVIEW_VIEWER_USER_ID, rafiqUserId],
          peer: {
            userId: rafiqUserId,
            username: "rafiq_dev",
            displayName: "Rafiqul Islam",
            avatar: null,
          },
          createdAt: "2026-12-01T08:30:00.000Z",
          lastActivityAt: "2026-12-01T08:55:00.000Z",
          lastSeq: 2,
          blockedByViewer: false,
        },
        peerUserId: rafiqUserId,
        peerDevice: rafiqDevice,
        peerTarget: rafiqTarget,
        viewerTargetForPeer: viewerTargetForRafiq,
        messages: rafiqMessages,
        readThroughSeq: 1,
        peerStatus: "offline",
        peerTyping: false,
        peerTypingExpiresAt: null,
        peerBlockedViewer: false,
        receiptsByMessageId: new Map(),
        idempotencyMap: new Map(),
      },
    ],
  ]);

  const getThreadOrThrow = (conversationId: string): LocalThreadState => {
    const thread = threads.get(conversationId);
    if (!thread) {
      throw new ConversationsApiError(404, "NOT_FOUND", false);
    }
    return thread;
  };

  const presenceClient: PresenceClient = {
    async getActivityPreferences(): Promise<ActivityPreferencesView> {
      return {
        schemaVersion: PRESENCE_SCHEMA_VERSION,
        userId: LOCAL_PREVIEW_VIEWER_USER_ID,
        activitySharingEnabled,
        updatedAt: new Date().toISOString(),
      };
    },
    async setActivityPreferences(enabled: boolean): Promise<ActivityPreferencesView> {
      activitySharingEnabled = enabled;
      return {
        schemaVersion: PRESENCE_SCHEMA_VERSION,
        userId: LOCAL_PREVIEW_VIEWER_USER_ID,
        activitySharingEnabled,
        updatedAt: new Date().toISOString(),
      };
    },
    async getConversationPresence(conversationId: string): Promise<ConversationPresenceResponse> {
      const thread = getThreadOrThrow(conversationId);
      const bilaterallyBlocked = thread.summary.blockedByViewer || thread.peerBlockedViewer;
      const visible = activitySharingEnabled && !bilaterallyBlocked;
      return {
        presence: {
          schemaVersion: PRESENCE_SCHEMA_VERSION,
          conversationId,
          peerUserId: thread.summary.peer.userId,
          status: visible ? thread.peerStatus : "unknown",
          typing: visible && thread.peerStatus === "online" ? thread.peerTyping : false,
          typingExpiresAt:
            visible && thread.peerStatus === "online" && thread.peerTyping
              ? thread.peerTypingExpiresAt
              : null,
          updatedAt: new Date().toISOString(),
        },
      };
    },
    async sendTypingSignal(
      conversationId: string,
      isTyping: boolean,
    ): Promise<TypingSignalResponse> {
      const thread = getThreadOrThrow(conversationId);
      const nowIso = new Date().toISOString();
      const bilaterallyBlocked = thread.summary.blockedByViewer || thread.peerBlockedViewer;
      const suppressed = !activitySharingEnabled || bilaterallyBlocked;
      return {
        typing: {
          schemaVersion: PRESENCE_SCHEMA_VERSION,
          conversationId,
          userId: LOCAL_PREVIEW_VIEWER_USER_ID,
          isTyping: !suppressed && isTyping,
          accepted: !suppressed,
          coalesced: false,
          suppressed,
          expiresAt:
            !suppressed && isTyping ? new Date(Date.now() + TYPING_EXPIRY_MS).toISOString() : null,
          updatedAt: nowIso,
        },
      };
    },
  };

  const receiptsTransport: ThreadReceiptsTransport = {
    async getPreferences(): Promise<ReceiptPreferencesView> {
      return {
        schemaVersion: RECEIPT_SCHEMA_VERSION,
        userId: LOCAL_PREVIEW_VIEWER_USER_ID,
        readReceiptsEnabled,
        updatedAt: new Date().toISOString(),
      };
    },
    async setPreferences(enabled: boolean): Promise<ReceiptPreferencesView> {
      readReceiptsEnabled = enabled;
      return {
        schemaVersion: RECEIPT_SCHEMA_VERSION,
        userId: LOCAL_PREVIEW_VIEWER_USER_ID,
        readReceiptsEnabled,
        updatedAt: new Date().toISOString(),
      };
    },
    async listConversationReceipts(conversationId: string) {
      const thread = getThreadOrThrow(conversationId);
      return {
        items: [...thread.receiptsByMessageId.values()],
      };
    },
    async submitReceipt(input: {
      conversationId: string;
      messageId: string;
      type: ReceiptSubmitType;
      deviceId: string;
    }): Promise<SubmitMessageReceiptResponse> {
      const thread = getThreadOrThrow(input.conversationId);
      const bilaterallyBlocked = thread.summary.blockedByViewer || thread.peerBlockedViewer;
      const suppressedByPolicy =
        bilaterallyBlocked || (input.type === "read" && !readReceiptsEnabled);
      return {
        accepted: !suppressedByPolicy,
        suppressedReason: suppressedByPolicy ? "policy" : null,
        stage: input.type,
        recordedAt: suppressedByPolicy ? null : new Date().toISOString(),
      };
    },
    async getReadProgress(conversationId: string): Promise<ReadProgressResponse> {
      const thread = getThreadOrThrow(conversationId);
      const unreadCount = computeUnreadCount(thread.summary.lastSeq, thread.readThroughSeq);
      return {
        progress: {
          schemaVersion: RECEIPT_SCHEMA_VERSION,
          conversationId,
          userId: LOCAL_PREVIEW_VIEWER_USER_ID,
          readThroughSeq: thread.readThroughSeq,
          latestSeq: thread.summary.lastSeq,
          unreadCount,
          updatedAt: new Date().toISOString(),
        },
      };
    },
    async updateReadProgress(
      conversationId: string,
      readThroughSeq: number,
    ): Promise<ReadProgressResponse> {
      const thread = getThreadOrThrow(conversationId);
      thread.readThroughSeq = Math.max(
        thread.readThroughSeq,
        Math.min(readThroughSeq, thread.summary.lastSeq),
      );
      const unreadCount = computeUnreadCount(thread.summary.lastSeq, thread.readThroughSeq);
      return {
        progress: {
          schemaVersion: RECEIPT_SCHEMA_VERSION,
          conversationId,
          userId: LOCAL_PREVIEW_VIEWER_USER_ID,
          readThroughSeq: thread.readThroughSeq,
          latestSeq: thread.summary.lastSeq,
          unreadCount,
          updatedAt: new Date().toISOString(),
        },
      };
    },
  };

  const historyFetcher = {
    async fetchPage(input: HistoryFetchPageInput): Promise<HistoryPageResponse> {
      const thread = getThreadOrThrow(input.conversationId);
      const limit = input.limit ?? 3;
      const beforeSeq = parseCursor(input.before);
      const afterSeq = parseCursor(input.after);

      let slice: HistoryMessageItem[];
      let hasMore = false;
      let nextCursor: string | null = null;

      const sorted = [...thread.messages].map((m) => m.item).sort((a, b) => a.seq - b.seq);

      if (afterSeq !== null) {
        const filtered = sorted.filter((m) => m.seq > afterSeq);
        slice = filtered.slice(0, limit);
        hasMore = filtered.length > limit;
        nextCursor = hasMore && slice.length > 0 ? makeCursor(slice[slice.length - 1]!.seq) : null;
      } else {
        const filtered = beforeSeq !== null ? sorted.filter((m) => m.seq < beforeSeq) : sorted;
        const start = Math.max(0, filtered.length - limit);
        slice = filtered.slice(start);
        hasMore = start > 0;
        nextCursor = hasMore && slice.length > 0 ? makeCursor(slice[0]!.seq) : null;
      }

      return {
        items: slice,
        hasMore,
        nextCursor,
        latestSeq: thread.summary.lastSeq,
      };
    },
  };

  const sender = {
    async sendPrepared(prepared: PreparedEncryptedSend): Promise<MessageSendResponse> {
      if (simulatedOffline) {
        throw new MessageSendApiError(0, "NETWORK_ERROR", true, "unknown");
      }
      const thread = getThreadOrThrow(prepared.conversationId);
      if (thread.summary.blockedByViewer) {
        throw new MessageSendApiError(403, "BLOCKED", false, "failed");
      }
      if (thread.peerBlockedViewer) {
        // Silent bilateral block: neutral generic error, zero ciphertext persisted (DEC-008).
        throw new MessageSendApiError(403, "UNAVAILABLE", false, "failed");
      }

      const existing = thread.idempotencyMap.get(prepared.payload.clientMessageId);
      if (existing) {
        return { ...existing, idempotent: true };
      }

      const nextSeq = thread.summary.lastSeq + 1;
      const committedAt = new Date().toISOString();
      seqCounterSeed += 1;
      const messageId = `msg_${prepared.conversationId}_${nextSeq}_${seqCounterSeed}`;

      const item: HistoryMessageItem = {
        schemaVersion: MESSAGE_SCHEMA_VERSION,
        messageId,
        conversationId: prepared.conversationId,
        seq: nextSeq,
        senderUserId: LOCAL_PREVIEW_VIEWER_USER_ID,
        senderDeviceId: prepared.payload.senderDeviceId,
        clientMessageId: prepared.payload.clientMessageId,
        protocolVersion: prepared.payload.protocolVersion,
        encryptedEnvelope: prepared.payload.encryptedEnvelope,
        committedAt,
      };

      // Verify peer decryption in browser WASM and emit monotonic delivered/read receipt.
      const peerDecrypted = await decryptReceivedEnvelope(thread.peerDevice, item, {
        peerUserId: LOCAL_PREVIEW_VIEWER_USER_ID,
        expectedPeerIdentityKey: viewerDeviceRaw.identityKey,
        expectedPeerSenderKey: viewerDeviceRaw.senderKey,
      });
      if (!peerDecrypted.ok) {
        throw new MessageSendApiError(
          500,
          "INTERNAL_ERROR",
          false,
          "failed",
          `local_decrypt_${peerDecrypted.code}`,
        );
      }
      thread.messages.push({
        item,
        viewerOwnPlaintext: peerDecrypted.plaintext,
      });
      thread.summary = {
        ...thread.summary,
        lastSeq: nextSeq,
        lastActivityAt: committedAt,
      };
      // Sender's own message is already read by sender.
      thread.readThroughSeq = Math.max(thread.readThroughSeq, nextSeq);

      const deliveredIso = new Date().toISOString();
      const stage: ReceiptStage = readReceiptsEnabled ? "read" : "delivered";
      thread.receiptsByMessageId.set(messageId, {
        schemaVersion: RECEIPT_SCHEMA_VERSION,
        messageId,
        conversationId: prepared.conversationId,
        seq: nextSeq,
        recipientUserId: thread.peerUserId,
        recipientDeviceId: thread.peerDevice.deviceId,
        stage,
        deliveredAt: deliveredIso,
        readAt: stage === "read" ? deliveredIso : null,
        updatedAt: deliveredIso,
      });

      const response: MessageSendResponse = {
        idempotent: false,
        message: {
          schemaVersion: MESSAGE_SCHEMA_VERSION,
          messageId,
          conversationId: prepared.conversationId,
          seq: nextSeq,
          senderUserId: LOCAL_PREVIEW_VIEWER_USER_ID,
          senderDeviceId: prepared.payload.senderDeviceId,
          clientMessageId: prepared.payload.clientMessageId,
          protocolVersion: prepared.payload.protocolVersion,
          committedAt,
        },
      };
      thread.idempotencyMap.set(prepared.payload.clientMessageId, response);
      return response;
    },
  };

  const listTransport: ConversationListTransport = {
    async listConversations(): Promise<ConversationListResponse> {
      const items = [...threads.values()]
        .map((t) => ({ ...t.summary }))
        .sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt));
      return {
        items,
        hasMore: false,
        nextCursor: null,
      };
    },
    getReadProgress: (conversationId) => receiptsTransport.getReadProgress(conversationId),
    getConversationPresence: (conversationId) =>
      presenceClient.getConversationPresence(conversationId),
  };

  const threadTransport: ConversationThreadTransport = {
    async getConversation(conversationId: string) {
      const thread = getThreadOrThrow(conversationId);
      return { conversation: { ...thread.summary } };
    },
    history: historyFetcher,
    sender,
    receipts: receiptsTransport,
    presence: presenceClient,
  };

  return {
    viewerUserId: LOCAL_PREVIEW_VIEWER_USER_ID,
    viewerDevice,
    listTransport,
    threadTransport,
    hasConversation(conversationId: string): boolean {
      return threads.has(conversationId);
    },
    getConversationSummary(conversationId: string): ConversationSummary | null {
      const thread = threads.get(conversationId);
      return thread ? { ...thread.summary } : null;
    },
    getPeerTarget(conversationId: string): OlmPeerTarget | null {
      return threads.get(conversationId)?.peerTarget ?? null;
    },
    getSeededViewerPlaintexts(conversationId: string) {
      const thread = threads.get(conversationId);
      if (!thread) return [];
      return thread.messages
        .filter((entry) => entry.viewerOwnPlaintext !== undefined)
        .map((entry) => ({
          item: entry.item,
          plaintext: entry.viewerOwnPlaintext!,
        }));
    },
    setConversationBlocked(conversationId: string, blocked: boolean): void {
      const thread = threads.get(conversationId);
      if (!thread) return;
      thread.summary = { ...thread.summary, blockedByViewer: blocked };
      if (blocked) {
        thread.peerTyping = false;
        thread.peerTypingExpiresAt = null;
      }
    },
    setPeerUnavailable(conversationId: string, unavailable: boolean): void {
      const thread = threads.get(conversationId);
      if (!thread) return;
      thread.peerBlockedViewer = unavailable;
      if (unavailable) {
        thread.peerTyping = false;
        thread.peerTypingExpiresAt = null;
      }
    },
    isPeerUnavailable(conversationId: string): boolean {
      return threads.get(conversationId)?.peerBlockedViewer ?? false;
    },
    setPeerStatus(conversationId: string, status: PresenceState): void {
      const thread = threads.get(conversationId);
      if (!thread) return;
      thread.peerStatus = status;
      if (status !== "online") {
        thread.peerTyping = false;
        thread.peerTypingExpiresAt = null;
      }
    },
    setPeerTyping(conversationId: string, isTyping: boolean) {
      const thread = getThreadOrThrow(conversationId);
      const nowIso = new Date().toISOString();
      const expiresAt = isTyping ? new Date(Date.now() + TYPING_EXPIRY_MS).toISOString() : null;
      thread.peerTyping = isTyping && thread.peerStatus === "online";
      thread.peerTypingExpiresAt = thread.peerTyping ? expiresAt : null;
      return {
        event: {
          schemaVersion: PRESENCE_SCHEMA_VERSION,
          conversationId,
          userId: thread.summary.peer.userId,
          isTyping: thread.peerTyping,
          expiresAt: thread.peerTypingExpiresAt,
          updatedAt: nowIso,
        },
      };
    },
    async simulatePeerIncomingMessage(
      conversationId: string,
      plaintext: string,
    ): Promise<MessageNewEvent> {
      const thread = getThreadOrThrow(conversationId);
      const nextSeq = thread.summary.lastSeq + 1;
      const committedAt = new Date().toISOString();
      const stored = await encryptFromPeerToViewer(
        conversationId,
        thread.peerUserId,
        thread.peerDevice,
        thread.viewerTargetForPeer,
        nextSeq,
        plaintext,
        committedAt,
      );
      thread.messages.push(stored);
      thread.summary = {
        ...thread.summary,
        lastSeq: nextSeq,
        lastActivityAt: committedAt,
      };
      thread.peerTyping = false;
      thread.peerTypingExpiresAt = null;
      return stored.item;
    },
    markPeerReadLatestOutgoing(conversationId: string): MessageReceiptView | null {
      const thread = threads.get(conversationId);
      if (!thread || thread.summary.blockedByViewer || thread.peerBlockedViewer) return null;
      const outgoing = [...thread.messages]
        .reverse()
        .find((m) => m.item.senderUserId === LOCAL_PREVIEW_VIEWER_USER_ID);
      if (!outgoing) return null;
      const existing = thread.receiptsByMessageId.get(outgoing.item.messageId);
      const nowIso = new Date().toISOString();
      const nextStage = existing
        ? mergeMonotonicReceiptStage(existing.stage, readReceiptsEnabled ? "read" : "delivered")
        : readReceiptsEnabled
          ? "read"
          : "delivered";
      const view: MessageReceiptView = {
        schemaVersion: RECEIPT_SCHEMA_VERSION,
        messageId: outgoing.item.messageId,
        conversationId,
        seq: outgoing.item.seq,
        recipientUserId: thread.peerUserId,
        recipientDeviceId: thread.peerDevice.deviceId,
        stage: nextStage,
        deliveredAt: existing?.deliveredAt ?? nowIso,
        readAt: nextStage === "read" ? (existing?.readAt ?? nowIso) : null,
        updatedAt: nowIso,
      };
      thread.receiptsByMessageId.set(outgoing.item.messageId, view);
      return view;
    },
    isActivitySharingEnabled: () => activitySharingEnabled,
    isReadReceiptsEnabled: () => readReceiptsEnabled,
    setOfflineSimulation: (offline: boolean) => {
      simulatedOffline = offline;
    },
    isOfflineSimulation: () => simulatedOffline,
  };
}

let sharedWorkspacePromise: Promise<LocalPreviewWorkspace> | null = null;

export function getLocalPreviewWorkspace(): Promise<LocalPreviewWorkspace> {
  if (!sharedWorkspacePromise) {
    sharedWorkspacePromise = createSeededLocalWorkspace();
  }
  return sharedWorkspacePromise;
}

export function resetLocalPreviewWorkspace(): Promise<LocalPreviewWorkspace> {
  sharedWorkspacePromise = createSeededLocalWorkspace();
  return sharedWorkspacePromise;
}
