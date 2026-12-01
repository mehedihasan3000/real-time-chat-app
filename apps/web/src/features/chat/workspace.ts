import {
  MESSAGE_MAX_PLAINTEXT_CODE_POINTS,
  type ConversationListResponse,
  type ConversationSummary,
  type ErrorCode,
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
} from "@chat/contracts";
import type { DecryptCapableDevice, OlmAccountDevice, OlmPeerTarget } from "@chat/crypto";

import type { ErrorCopy } from "../../i18n/errors";
import {
  SendOutboxCoordinator,
  type OutboxSnapshot,
  type PreparedMessageSender,
} from "../../lib/outbox/coordinator";
import type { OutboxStorageAdapter } from "../../lib/outbox/storage";
import type { RealtimeClientSnapshot, RealtimeConnectionStatus } from "../../lib/realtime/client";
import {
  HttpBlockingClient,
  parseBlockEventEnvelope,
  resolveConversationBlockViewState,
  type BlockingClient,
  type ConversationBlockViewState,
} from "../blocking";
import {
  HttpPresenceClient,
  PresenceAndTypingController,
  parsePresenceUpdateEventEnvelope,
  parseTypingUpdateEventEnvelope,
  type PresenceClient,
  type PresenceControllerSnapshot,
} from "../presence";

import {
  ConversationsClient,
  mapConversationListError,
  mapConversationOpenError,
  type ConversationListState,
} from "./conversations";
import {
  HistoryClient,
  HistoryController,
  mergeHistoryMessages,
  type HistoryPageFetcher,
  type HistoryViewState,
} from "./history";
import {
  ReceiptsAndUnreadController,
  ReceiptsClient,
  type ReceiptsControllerSnapshot,
} from "./receipts";
import type { ReceivedTimelineMessage } from "./receive";
import { MessageSendClient, prepareEncryptedSend } from "./send";
import type { OutboxActionKind } from "./send-state";

/**
 * Unified conversation list and thread controllers (`P2-13`, `FR-HIST-001`,
 * `FR-HIST-004`, `FR-CHAT-001`–`014`, `FR-PRES-001`–`004`, `DATA-013`, `ERR-003`).
 *
 * Provisional under Release-gated `DEC-023`:
 * - Composes the existing `P2-03`–`P2-12` contracts, HTTP clients, outbox
 *   coordinator, history pagination, receipts/unread, and presence/typing modules
 *   behind clean transport interfaces.
 * - Keeps decrypted plaintext and composer drafts strictly in memory (`DATA-013`).
 * - Enforces `ERR-003` epoch isolation across conversation and account switches.
 */

export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

export type DraftValidationError = "EMPTY" | "PAYLOAD_TOO_LARGE";

export function validateComposerDraft(
  text: string,
):
  { ok: true; codePoints: number } | { ok: false; code: DraftValidationError; codePoints: number } {
  const codePoints = countCodePoints(text);
  if (text.trim().length === 0) {
    return { ok: false, code: "EMPTY", codePoints };
  }
  if (codePoints > MESSAGE_MAX_PLAINTEXT_CODE_POINTS) {
    return { ok: false, code: "PAYLOAD_TOO_LARGE", codePoints };
  }
  return { ok: true, codePoints };
}

export interface ConversationListTransport {
  listConversations(options?: {
    limit?: number;
    before?: string;
  }): Promise<ConversationListResponse>;
  getReadProgress?(conversationId: string): Promise<ReadProgressResponse>;
  getConversationPresence?(
    conversationId: string,
  ): Promise<{ presence: { status: PresenceState; typing: boolean } }>;
}

export interface ConversationListItemViewModel {
  conversation: ConversationSummary;
  unreadCount: number;
  peerStatus: PresenceState;
  peerTyping: boolean;
}

export interface ConversationListControllerSnapshot {
  accountId: string;
  status: "idle" | "loading" | "empty" | "ready" | "unauthenticated" | "forbidden" | "error";
  items: readonly ConversationListItemViewModel[];
  hasMore: boolean;
  nextCursor: string | null;
  loadingMore: boolean;
  totalUnreadCount: number;
  errorCode: ErrorCode | null;
  errorCopy: ErrorCopy | null;
}

export type ConversationListListener = (snapshot: ConversationListControllerSnapshot) => void;

export interface ConversationListControllerOptions {
  accountId: string;
  transport: ConversationListTransport;
  pageLimit?: number;
}

function sortConversationItems(
  items: readonly ConversationListItemViewModel[],
): ConversationListItemViewModel[] {
  return [...items].sort((a, b) => {
    const timeDiff =
      Date.parse(b.conversation.lastActivityAt) - Date.parse(a.conversation.lastActivityAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.conversation.id.localeCompare(b.conversation.id);
  });
}

export class ConversationListController {
  private accountId: string;
  private readonly transport: ConversationListTransport;
  private readonly pageLimit?: number;
  private epoch = 0;
  private disposed = false;
  private itemsById = new Map<string, ConversationListItemViewModel>();
  private status: ConversationListControllerSnapshot["status"] = "idle";
  private hasMore = false;
  private nextCursor: string | null = null;
  private loadingMore = false;
  private errorCode: ErrorCode | null = null;
  private errorCopy: ErrorCopy | null = null;
  private readonly listeners = new Set<ConversationListListener>();

  constructor(options: ConversationListControllerOptions) {
    this.accountId = options.accountId;
    this.transport = options.transport;
    this.pageLimit = options.pageLimit;
  }

  subscribe(listener: ConversationListListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): ConversationListControllerSnapshot {
    const items = sortConversationItems([...this.itemsById.values()]);
    let totalUnreadCount = 0;
    for (const item of items) {
      totalUnreadCount += item.unreadCount;
    }
    return {
      accountId: this.accountId,
      status: this.status,
      items,
      hasMore: this.hasMore,
      nextCursor: this.nextCursor,
      loadingMore: this.loadingMore,
      totalUnreadCount,
      errorCode: this.errorCode,
      errorCopy: this.errorCopy,
    };
  }

  private emit(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private applyMappedError(mapped: ConversationListState): void {
    if (mapped.status === "unauthenticated") {
      this.status = "unauthenticated";
      this.errorCode = mapped.code;
      this.errorCopy = mapped.copy;
      this.itemsById.clear();
    } else if (mapped.status === "forbidden") {
      this.status = "forbidden";
      this.errorCode = mapped.code;
      this.errorCopy = mapped.copy;
      this.itemsById.clear();
    } else if (mapped.status === "error") {
      this.status = "error";
      this.errorCode = mapped.code;
      this.errorCopy = mapped.copy;
    }
  }

  private async hydrateRowMetadata(
    conversations: readonly ConversationSummary[],
    capturedEpoch: number,
    capturedAccount: string,
  ): Promise<void> {
    await Promise.all(
      conversations.map(async (conversation) => {
        const existing = this.itemsById.get(conversation.id);
        let unreadCount = existing?.unreadCount ?? 0;
        let peerStatus: PresenceState = existing?.peerStatus ?? "unknown";
        let peerTyping = existing?.peerTyping ?? false;

        if (this.transport.getReadProgress) {
          try {
            const progressRes = await this.transport.getReadProgress(conversation.id);
            unreadCount = progressRes.progress.unreadCount;
          } catch {
            // Preserve existing/default unread count on transient metadata failure.
          }
        }
        if (this.transport.getConversationPresence) {
          try {
            const presenceRes = await this.transport.getConversationPresence(conversation.id);
            peerStatus = presenceRes.presence.status;
            peerTyping = presenceRes.presence.status === "online" && presenceRes.presence.typing;
          } catch {
            // Preserve unknown presence on transient metadata failure.
          }
        }

        if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
          return;
        }
        this.itemsById.set(conversation.id, {
          conversation,
          unreadCount,
          peerStatus,
          peerTyping,
        });
      }),
    );
  }

  async loadInitial(): Promise<ConversationListControllerSnapshot> {
    if (this.disposed) return this.getSnapshot();
    this.epoch += 1;
    const capturedEpoch = this.epoch;
    const capturedAccount = this.accountId;

    this.status = "loading";
    this.errorCode = null;
    this.errorCopy = null;
    this.loadingMore = false;
    this.emit();

    try {
      const response = await this.transport.listConversations(
        this.pageLimit !== undefined ? { limit: this.pageLimit } : undefined,
      );
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return this.getSnapshot();
      }
      this.itemsById.clear();
      for (const conversation of response.items) {
        this.itemsById.set(conversation.id, {
          conversation,
          unreadCount: 0,
          peerStatus: "unknown",
          peerTyping: false,
        });
      }
      await this.hydrateRowMetadata(response.items, capturedEpoch, capturedAccount);
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return this.getSnapshot();
      }
      this.hasMore = response.hasMore;
      this.nextCursor = response.nextCursor;
      this.status = response.items.length === 0 ? "empty" : "ready";
      this.emit();
    } catch (error) {
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return this.getSnapshot();
      }
      this.applyMappedError(mapConversationListError(error));
      this.emit();
    }
    return this.getSnapshot();
  }

  async loadMore(): Promise<ConversationListControllerSnapshot> {
    if (
      this.disposed ||
      this.status !== "ready" ||
      !this.hasMore ||
      !this.nextCursor ||
      this.loadingMore
    ) {
      return this.getSnapshot();
    }
    const capturedEpoch = this.epoch;
    const capturedAccount = this.accountId;
    const cursor = this.nextCursor;

    this.loadingMore = true;
    this.emit();

    try {
      const response = await this.transport.listConversations({
        before: cursor,
        ...(this.pageLimit !== undefined ? { limit: this.pageLimit } : {}),
      });
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return this.getSnapshot();
      }
      for (const conversation of response.items) {
        if (!this.itemsById.has(conversation.id)) {
          this.itemsById.set(conversation.id, {
            conversation,
            unreadCount: 0,
            peerStatus: "unknown",
            peerTyping: false,
          });
        }
      }
      await this.hydrateRowMetadata(response.items, capturedEpoch, capturedAccount);
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return this.getSnapshot();
      }
      this.hasMore = response.hasMore;
      this.nextCursor = response.nextCursor;
      this.loadingMore = false;
      this.emit();
    } catch (error) {
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return this.getSnapshot();
      }
      this.loadingMore = false;
      const mapped = mapConversationListError(error);
      if (mapped.status === "unauthenticated" || mapped.status === "forbidden") {
        this.applyMappedError(mapped);
      } else if (mapped.status === "error") {
        this.errorCode = mapped.code;
        this.errorCopy = mapped.copy;
      }
      this.emit();
    }
    return this.getSnapshot();
  }

  applyPresenceUpdate(rawPayload: unknown): boolean {
    if (this.disposed) return false;
    const parsed = parsePresenceUpdateEventEnvelope(rawPayload);
    if (!parsed.ok) return false;
    const item = this.itemsById.get(parsed.event.conversationId);
    if (!item || item.conversation.peer.userId !== parsed.event.userId) return false;
    this.itemsById.set(parsed.event.conversationId, {
      ...item,
      peerStatus: parsed.event.status,
      peerTyping: parsed.event.status === "online" ? item.peerTyping : false,
    });
    this.emit();
    return true;
  }

  applyTypingUpdate(rawPayload: unknown): boolean {
    if (this.disposed) return false;
    const parsed = parseTypingUpdateEventEnvelope(rawPayload);
    if (!parsed.ok) return false;
    const item = this.itemsById.get(parsed.event.conversationId);
    if (!item || item.conversation.peer.userId !== parsed.event.userId) return false;
    this.itemsById.set(parsed.event.conversationId, {
      ...item,
      peerTyping: item.peerStatus !== "offline" && parsed.event.isTyping,
    });
    this.emit();
    return true;
  }

  updateUnreadCount(conversationId: string, unreadCount: number): void {
    if (this.disposed) return;
    const item = this.itemsById.get(conversationId);
    if (!item) return;
    const nextUnread = Math.max(0, Math.floor(unreadCount));
    if (item.unreadCount === nextUnread) return;
    this.itemsById.set(conversationId, { ...item, unreadCount: nextUnread });
    this.emit();
  }

  recordConversationActivity(
    conversationId: string,
    update: { lastSeq?: number; lastActivityAt?: string; unreadCount?: number },
  ): void {
    if (this.disposed) return;
    const item = this.itemsById.get(conversationId);
    if (!item) return;
    this.itemsById.set(conversationId, {
      ...item,
      unreadCount:
        update.unreadCount !== undefined ? Math.max(0, update.unreadCount) : item.unreadCount,
      conversation: {
        ...item.conversation,
        lastSeq:
          update.lastSeq !== undefined
            ? Math.max(item.conversation.lastSeq, update.lastSeq)
            : item.conversation.lastSeq,
        lastActivityAt: update.lastActivityAt ?? item.conversation.lastActivityAt,
      },
    });
    this.emit();
  }

  switchAccount(accountId: string): void {
    this.epoch += 1;
    this.accountId = accountId;
    this.itemsById.clear();
    this.status = "idle";
    this.hasMore = false;
    this.nextCursor = null;
    this.loadingMore = false;
    this.errorCode = null;
    this.errorCopy = null;
    this.emit();
  }

  /**
   * Apply a blocker-scoped Socket.IO `"block:created"` or `"block:removed"`
   * event to update local list rows immediately across the blocker's tabs (`DEC-008` §6).
   */
  applyBlockSocketEvent(rawPayload: unknown): boolean {
    if (this.disposed) return false;
    const event = parseBlockEventEnvelope(rawPayload);
    if (!event) return false;
    let changed = false;
    for (const [conversationId, item] of this.itemsById.entries()) {
      if (item.conversation.peer.userId === event.blockedUserId) {
        this.itemsById.set(conversationId, {
          ...item,
          conversation: {
            ...item.conversation,
            blockedByViewer: event.blocked,
          },
          peerStatus: event.blocked ? "unknown" : item.peerStatus,
          peerTyping: event.blocked ? false : item.peerTyping,
        });
        changed = true;
      }
    }
    if (changed) {
      this.emit();
    }
    return changed;
  }

  dispose(): void {
    this.disposed = true;
    this.epoch += 1;
    this.itemsById.clear();
    this.listeners.clear();
  }
}

export interface ThreadReceiptsTransport {
  getPreferences(): Promise<ReceiptPreferencesView>;
  setPreferences(readReceiptsEnabled: boolean): Promise<ReceiptPreferencesView>;
  listConversationReceipts(
    conversationId: string,
  ): Promise<{ items: readonly MessageReceiptView[] }>;
  submitReceipt(input: {
    conversationId: string;
    messageId: string;
    type: ReceiptSubmitType;
    deviceId: string;
  }): Promise<SubmitMessageReceiptResponse>;
  getReadProgress(conversationId: string): Promise<ReadProgressResponse>;
  updateReadProgress(conversationId: string, readThroughSeq: number): Promise<ReadProgressResponse>;
}

export interface ConversationThreadTransport {
  getConversation(conversationId: string): Promise<{ conversation: ConversationSummary }>;
  history: HistoryPageFetcher;
  sender: PreparedMessageSender;
  receipts: ThreadReceiptsTransport;
  presence: PresenceClient;
  blocking?: BlockingClient;
}

export interface ConversationThreadControllerOptions {
  accountId: string;
  conversationId: string;
  senderDevice:
    (Pick<OlmAccountDevice, "encryptForPeer" | "deviceId"> & DecryptCapableDevice) | null;
  peerTarget: OlmPeerTarget | null;
  transport: ConversationThreadTransport;
  outboxStorage?: OutboxStorageAdapter;
  pageLimit?: number;
  focusDebounceMs?: number;
  typingExpiryMs?: number;
  typingCoalesceMs?: number;
  initialOnline?: boolean;
  initialConnectionStatus?: RealtimeConnectionStatus;
  initialFocused?: boolean;
  nowMs?: () => number;
  onUnreadCountChange?: (conversationId: string, unreadCount: number) => void;
  onConversationActivity?: (
    conversationId: string,
    update: { lastSeq: number; lastActivityAt: string; unreadCount: number },
  ) => void;
}

export type ConversationHeaderStatus =
  "idle" | "loading" | "ready" | "unavailable" | "forbidden" | "unauthenticated" | "error";

export interface ConversationThreadSnapshot {
  accountId: string;
  conversationId: string;
  headerStatus: ConversationHeaderStatus;
  conversation: ConversationSummary | null;
  headerErrorCopy: ErrorCopy | null;
  composeAllowed: boolean;
  composeBlockedReason: "blocked" | "reauth_required" | "not_ready" | null;
  blockViewState: ConversationBlockViewState;
  history: HistoryViewState;
  timelineItems: readonly ReceivedTimelineMessage[];
  outbox: OutboxSnapshot;
  receipts: ReceiptsControllerSnapshot;
  receiptStagesByMessageId: ReadonlyMap<string, ReceiptStage>;
  presence: PresenceControllerSnapshot;
  realtime: RealtimeClientSnapshot;
  draftText: string;
  draftCodePoints: number;
  draftErrorCode: "EMPTY" | "PAYLOAD_TOO_LARGE" | "CRYPTO_FAILED" | null;
  sendingDraft: boolean;
}

export type ConversationThreadListener = (snapshot: ConversationThreadSnapshot) => void;

function createInitialRealtimeSnapshot(
  accountId: string,
  conversationId: string,
  connectionStatus: RealtimeConnectionStatus,
): RealtimeClientSnapshot {
  return {
    connectionStatus,
    reconnectAttempt: 0,
    nextRetryDelayMs: null,
    activeConversationId: conversationId,
    subscribedConversationId: connectionStatus === "connected" ? conversationId : null,
    protectedActionsBlocked: connectionStatus === "reauth_required",
    reauthReason: null,
    lastError: null,
    sync: {
      accountId,
      conversationId,
      phase: connectionStatus === "connected" ? "synced" : "idle",
      lastAppliedSeq: 0,
      bufferedCount: 0,
      items: [],
      lastError: null,
      catchUpRuns: 0,
      gapRecoveries: 0,
    },
  };
}

export class ConversationThreadController {
  private accountId: string;
  private conversationId: string;
  private senderDevice: ConversationThreadControllerOptions["senderDevice"];
  private peerTarget: OlmPeerTarget | null;
  private readonly transport: ConversationThreadTransport;
  private readonly onUnreadCountChange?: (conversationId: string, unreadCount: number) => void;
  private readonly onConversationActivity?: ConversationThreadControllerOptions["onConversationActivity"];

  private epoch = 0;
  private disposed = false;
  private headerStatus: ConversationHeaderStatus = "idle";
  private conversation: ConversationSummary | null = null;
  private headerErrorCopy: ErrorCopy | null = null;

  private readonly historyController: HistoryController;
  private readonly outboxCoordinator: SendOutboxCoordinator;
  private readonly receiptsController: ReceiptsAndUnreadController;
  private readonly presenceController: PresenceAndTypingController;

  private realtimeSnapshot: RealtimeClientSnapshot;
  private draftText = "";
  private draftErrorCode: "EMPTY" | "PAYLOAD_TOO_LARGE" | "CRYPTO_FAILED" | null = null;
  private sendingDraft = false;

  /**
   * In-memory only (`DATA-013`) map from `clientMessageId` to the sender's own
   * plaintext so committed outgoing messages render immediately in the sender's
   * timeline even when the server stores only ciphertext encrypted for the peer.
   */
  private readonly pendingSenderPlaintext = new Map<string, string>();
  private readonly localSenderMessages = new Map<string, ReceivedTimelineMessage>();
  private readonly listeners = new Set<ConversationThreadListener>();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: ConversationThreadControllerOptions) {
    this.accountId = options.accountId;
    this.conversationId = options.conversationId;
    this.senderDevice = options.senderDevice;
    this.peerTarget = options.peerTarget;
    this.transport = options.transport;
    this.onUnreadCountChange = options.onUnreadCountChange;
    this.onConversationActivity = options.onConversationActivity;

    const initialConnectionStatus =
      options.initialConnectionStatus ??
      (options.initialOnline === false ? "disconnected" : "connected");
    this.realtimeSnapshot = createInitialRealtimeSnapshot(
      options.accountId,
      options.conversationId,
      initialConnectionStatus,
    );

    this.historyController = new HistoryController({
      accountId: options.accountId,
      conversationId: options.conversationId,
      device: options.senderDevice,
      client: options.transport.history,
      pageLimit: options.pageLimit,
    });

    const wrappedSender: PreparedMessageSender = {
      sendPrepared: async (prepared) => {
        const response = await options.transport.sender.sendPrepared(prepared);
        this.recordCommittedOutgoingMessage(response);
        return response;
      },
    };

    this.outboxCoordinator = new SendOutboxCoordinator({
      accountId: options.accountId,
      activeConversationId: options.conversationId,
      sender: wrappedSender,
      storage: options.outboxStorage,
      online: options.initialOnline ?? true,
      nowMs: options.nowMs,
    });

    this.receiptsController = new ReceiptsAndUnreadController({
      accountId: options.accountId,
      conversationId: options.conversationId,
      focused: options.initialFocused ?? false,
      focusDebounceMs: options.focusDebounceMs,
      onEmitReceipt: async (type, item) => {
        const deviceId = this.senderDevice?.deviceId ?? "dev_preview_local";
        await this.transport.receipts.submitReceipt({
          conversationId: this.conversationId,
          messageId: item.messageId,
          type,
          deviceId,
        });
      },
      onCommitReadProgress: async (readThroughSeq) => {
        await this.transport.receipts.updateReadProgress(this.conversationId, readThroughSeq);
      },
    });

    this.presenceController = new PresenceAndTypingController({
      conversationId: options.conversationId,
      currentUserId: options.accountId,
      peerUserId: options.peerTarget?.peerUserId ?? "usr_unknown",
      client: options.transport.presence,
      typingExpiryMs: options.typingExpiryMs,
      typingCoalesceMs: options.typingCoalesceMs,
      now: options.nowMs,
      onStateChange: () => {
        this.emit();
      },
    });

    this.unsubscribers.push(
      this.historyController.subscribe(() => {
        this.emit();
      }),
      this.outboxCoordinator.subscribe(() => {
        this.emit();
      }),
      this.receiptsController.subscribe((snap) => {
        this.onUnreadCountChange?.(this.conversationId, snap.unreadCount);
        this.emit();
      }),
    );
  }

  subscribe(listener: ConversationThreadListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private getMergedTimelineItems(): ReceivedTimelineMessage[] {
    const historyState = this.historyController.getState();
    const baseItems = historyState.items;
    if (this.localSenderMessages.size === 0) {
      return [...baseItems];
    }
    return mergeHistoryMessages(
      baseItems,
      [...this.localSenderMessages.values()],
      this.conversationId,
    );
  }

  private computeReceiptStages(
    timelineItems: readonly ReceivedTimelineMessage[],
    receiptsSnap: ReceiptsControllerSnapshot,
  ): ReadonlyMap<string, ReceiptStage> {
    const map = new Map<string, ReceiptStage>();
    for (const item of timelineItems) {
      if (item.senderUserId === this.accountId) {
        const view = receiptsSnap.senderReceipts.get(item.messageId);
        map.set(item.messageId, view?.stage ?? "sent");
      }
    }
    return map;
  }

  private computeEffectiveHistoryState(
    rawHistory: HistoryViewState,
    timelineItems: readonly ReceivedTimelineMessage[],
  ): HistoryViewState {
    const hasKeyFailure = timelineItems.some(
      (item) =>
        item.kind === "decryption_failed" &&
        (item.failureState === "missing-key" ||
          item.failureState === "crypto-unavailable" ||
          item.failureState === "session-rollback"),
    );

    if (rawHistory.status === "ready") {
      return {
        ...rawHistory,
        items: timelineItems,
        keyUnavailableBanner: hasKeyFailure,
      };
    }

    if (rawHistory.status === "empty" && timelineItems.length > 0) {
      return {
        status: "ready",
        conversationId: rawHistory.conversationId,
        items: timelineItems,
        hasMore: false,
        nextCursor: null,
        loadingOlder: false,
        pageError: null,
        keyUnavailableBanner: hasKeyFailure,
      };
    }

    return rawHistory;
  }

  getSnapshot(): ConversationThreadSnapshot {
    const rawHistory = this.historyController.getState();
    const timelineItems = this.getMergedTimelineItems();
    const history = this.computeEffectiveHistoryState(rawHistory, timelineItems);
    const receipts = this.receiptsController.getSnapshot();
    const rawPresence = this.presenceController.getSnapshot();
    const presence = this.conversation?.blockedByViewer
      ? {
          ...rawPresence,
          peerStatus: "unknown" as const,
          peerTyping: false,
          peerTypingExpiresAt: null,
        }
      : rawPresence;
    const outbox = this.outboxCoordinator.getSnapshot();

    let composeBlockedReason: ConversationThreadSnapshot["composeBlockedReason"] = null;
    if (this.realtimeSnapshot.protectedActionsBlocked) {
      composeBlockedReason = "reauth_required";
    } else if (this.headerStatus !== "ready" || !this.conversation) {
      composeBlockedReason = "not_ready";
    } else if (this.conversation.blockedByViewer) {
      composeBlockedReason = "blocked";
    }

    let lastSendErrorCode: ErrorCode | null = null;
    for (let idx = outbox.entriesForActiveConversation.length - 1; idx >= 0; idx -= 1) {
      const entry = outbox.entriesForActiveConversation[idx];
      if (entry && entry.status === "failed" && entry.errorCode) {
        if (entry.errorCode === "UNAVAILABLE" || entry.errorCode === "BLOCKED") {
          lastSendErrorCode = entry.errorCode;
          break;
        }
      }
    }
    const blockViewState = resolveConversationBlockViewState({
      blockedByViewer: this.conversation?.blockedByViewer ?? false,
      lastSendErrorCode,
    });

    return {
      accountId: this.accountId,
      conversationId: this.conversationId,
      headerStatus: this.headerStatus,
      conversation: this.conversation,
      headerErrorCopy: this.headerErrorCopy,
      composeAllowed: composeBlockedReason === null,
      composeBlockedReason,
      blockViewState,
      history,
      timelineItems,
      outbox,
      receipts,
      receiptStagesByMessageId: this.computeReceiptStages(timelineItems, receipts),
      presence,
      realtime: this.realtimeSnapshot,
      draftText: this.draftText,
      draftCodePoints: countCodePoints(this.draftText),
      draftErrorCode: this.draftErrorCode,
      sendingDraft: this.sendingDraft,
    };
  }

  private emit(): void {
    if (this.disposed) return;
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private recordCommittedOutgoingMessage(response: MessageSendResponse): void {
    if (this.disposed || response.message.conversationId !== this.conversationId) return;
    const plaintext = this.pendingSenderPlaintext.get(response.message.clientMessageId);
    if (plaintext !== undefined) {
      this.pendingSenderPlaintext.delete(response.message.clientMessageId);
      const localItem: ReceivedTimelineMessage = {
        kind: "decrypted",
        messageId: response.message.messageId,
        conversationId: response.message.conversationId,
        seq: response.message.seq,
        senderUserId: response.message.senderUserId,
        senderDeviceId: response.message.senderDeviceId,
        clientMessageId: response.message.clientMessageId,
        committedAt: response.message.committedAt,
        protocolVersion: response.message.protocolVersion,
        plaintext,
        sessionId: "local-sender",
        messageIndex: response.message.seq,
        canEmitDeliveryReceipt: true,
        canEmitReadReceipt: true,
      };
      this.localSenderMessages.set(localItem.messageId, localItem);
    }

    const latestSeq = Math.max(this.realtimeSnapshot.sync.lastAppliedSeq, response.message.seq);
    const mergedAfterSend = this.getMergedTimelineItems();
    this.realtimeSnapshot = {
      ...this.realtimeSnapshot,
      sync: {
        ...this.realtimeSnapshot.sync,
        lastAppliedSeq: latestSeq,
        items: mergedAfterSend,
      },
    };
    if (this.conversation) {
      this.conversation = {
        ...this.conversation,
        lastSeq: Math.max(this.conversation.lastSeq, response.message.seq),
        lastActivityAt: response.message.committedAt,
      };
    }

    const timeline = this.getMergedTimelineItems();
    void this.receiptsController.syncTimeline(timeline, { latestSeq });
    void this.refreshConversationReceipts();
    this.onConversationActivity?.(this.conversationId, {
      lastSeq: latestSeq,
      lastActivityAt: response.message.committedAt,
      unreadCount: this.receiptsController.getSnapshot().unreadCount,
    });
    this.emit();
  }

  private async refreshConversationReceipts(): Promise<void> {
    const capturedEpoch = this.epoch;
    const capturedConversation = this.conversationId;
    try {
      const list = await this.transport.receipts.listConversationReceipts(capturedConversation);
      if (
        this.disposed ||
        this.epoch !== capturedEpoch ||
        this.conversationId !== capturedConversation
      ) {
        return;
      }
      for (const view of list.items) {
        this.receiptsController.applyReceiptView(view);
      }
    } catch {
      // Non-fatal: monotonic receipt views will converge on next live event or refresh.
    }
  }

  async open(): Promise<ConversationThreadSnapshot> {
    if (this.disposed) return this.getSnapshot();
    this.epoch += 1;
    const capturedEpoch = this.epoch;
    const capturedAccount = this.accountId;
    const capturedConversation = this.conversationId;

    this.headerStatus = "loading";
    this.headerErrorCopy = null;
    this.emit();

    try {
      const detail = await this.transport.getConversation(capturedConversation);
      if (
        this.disposed ||
        this.epoch !== capturedEpoch ||
        this.accountId !== capturedAccount ||
        this.conversationId !== capturedConversation
      ) {
        return this.getSnapshot();
      }
      this.conversation = detail.conversation;
      this.headerStatus = "ready";
      this.receiptsController.setBlocked(detail.conversation.blockedByViewer);
      this.presenceController.switchContext({
        conversationId: capturedConversation,
        currentUserId: capturedAccount,
        peerUserId: detail.conversation.peer.userId,
      });

      await this.outboxCoordinator.hydrate();
      const [historyState, prefs, receiptList, readProgress] = await Promise.all([
        this.historyController.loadInitial(),
        this.transport.receipts.getPreferences().catch(() => null),
        this.transport.receipts.listConversationReceipts(capturedConversation).catch(() => null),
        this.transport.receipts.getReadProgress(capturedConversation).catch(() => null),
        this.presenceController.loadInitialState(),
      ]);

      if (
        this.disposed ||
        this.epoch !== capturedEpoch ||
        this.accountId !== capturedAccount ||
        this.conversationId !== capturedConversation
      ) {
        return this.getSnapshot();
      }

      if (prefs) {
        this.receiptsController.setReadReceiptsEnabled(prefs.readReceiptsEnabled);
      }
      if (readProgress) {
        this.receiptsController.applyServerReadProgress(readProgress.progress);
      }
      if (receiptList) {
        for (const view of receiptList.items) {
          this.receiptsController.applyReceiptView(view);
        }
      }

      const merged = this.getMergedTimelineItems();
      const maxItemSeq = merged.reduce((acc, item) => Math.max(acc, item.seq), 0);
      const latestSeq = Math.max(detail.conversation.lastSeq, maxItemSeq);
      await this.receiptsController.syncTimeline(merged, { latestSeq });

      this.realtimeSnapshot = {
        ...this.realtimeSnapshot,
        sync: {
          ...this.realtimeSnapshot.sync,
          lastAppliedSeq: Math.max(this.realtimeSnapshot.sync.lastAppliedSeq, latestSeq),
          items: merged,
          phase:
            historyState.status === "ready" || historyState.status === "empty"
              ? this.realtimeSnapshot.connectionStatus === "connected"
                ? "synced"
                : this.realtimeSnapshot.sync.phase
              : this.realtimeSnapshot.sync.phase,
        },
      };
      this.emit();
    } catch (error) {
      if (
        this.disposed ||
        this.epoch !== capturedEpoch ||
        this.accountId !== capturedAccount ||
        this.conversationId !== capturedConversation
      ) {
        return this.getSnapshot();
      }
      const mapped = mapConversationOpenError(error);
      this.conversation = null;
      if (mapped.status === "unavailable") {
        this.headerStatus = "unavailable";
        this.headerErrorCopy = mapped.copy;
      } else if (mapped.status === "forbidden") {
        this.headerStatus = "forbidden";
        this.headerErrorCopy = mapped.copy;
      } else if (mapped.status === "unauthenticated") {
        this.headerStatus = "unauthenticated";
        this.headerErrorCopy = mapped.copy;
      } else if (mapped.status === "error") {
        this.headerStatus = "error";
        this.headerErrorCopy = mapped.copy;
      }
      this.emit();
    }

    return this.getSnapshot();
  }

  /**
   * Registers known plaintext for a sender's own historical message in memory
   * (used by local in-browser previews where history pages carry peer-targeted
   * Olm ciphertexts).
   */
  registerLocalSenderPlaintext(item: ReceivedTimelineMessage): void {
    if (this.disposed || item.conversationId !== this.conversationId) return;
    this.localSenderMessages.set(item.messageId, item);
    this.emit();
  }

  setDraftText(text: string): void {
    if (this.disposed) return;
    this.draftText = text;
    const codePoints = countCodePoints(text);
    if (codePoints > MESSAGE_MAX_PLAINTEXT_CODE_POINTS) {
      this.draftErrorCode = "PAYLOAD_TOO_LARGE";
    } else if (this.draftErrorCode !== null) {
      this.draftErrorCode = null;
    }

    const snap = this.getSnapshot();
    if (snap.composeAllowed && snap.outbox.online) {
      if (text.trim().length > 0) {
        void this.presenceController.notifyLocalComposerInput();
      } else {
        void this.presenceController.notifyLocalComposerStop();
      }
    }
    this.emit();
  }

  async sendDraft(options?: { clientMessageId?: string }): Promise<{ ok: boolean }> {
    if (this.disposed || this.sendingDraft) return { ok: false };
    const snap = this.getSnapshot();
    if (!snap.composeAllowed || !this.senderDevice || !this.peerTarget) {
      return { ok: false };
    }

    const validated = validateComposerDraft(this.draftText);
    if (!validated.ok) {
      this.draftErrorCode = validated.code;
      this.emit();
      return { ok: false };
    }

    const plaintext = this.draftText;
    this.sendingDraft = true;
    this.draftErrorCode = null;
    this.emit();

    await this.presenceController.notifyLocalComposerStop();

    const preparedResult = await prepareEncryptedSend({
      conversationId: this.conversationId,
      senderDevice: this.senderDevice,
      peerTarget: this.peerTarget,
      plaintext,
      clientMessageId: options?.clientMessageId,
    });

    if (!preparedResult.ok) {
      this.sendingDraft = false;
      this.draftErrorCode =
        preparedResult.failure.code === "PAYLOAD_TOO_LARGE" ? "PAYLOAD_TOO_LARGE" : "CRYPTO_FAILED";
      this.emit();
      return { ok: false };
    }

    this.pendingSenderPlaintext.set(preparedResult.prepared.payload.clientMessageId, plaintext);
    this.draftText = "";
    this.sendingDraft = false;
    this.emit();

    await this.outboxCoordinator.submitPrepared(preparedResult.prepared);
    return { ok: true };
  }

  async loadOlderHistory(): Promise<HistoryViewState> {
    const state = await this.historyController.loadOlder();
    if (state.status === "ready") {
      await this.receiptsController.syncTimeline(this.getMergedTimelineItems());
    }
    return state;
  }

  async retryHistory(): Promise<HistoryViewState> {
    const state = await this.historyController.retry();
    if (state.status === "ready") {
      await this.receiptsController.syncTimeline(this.getMergedTimelineItems());
    }
    return state;
  }

  async handleOutboxAction(clientMessageId: string, kind: OutboxActionKind): Promise<void> {
    if (kind === "manual_retry") {
      await this.outboxCoordinator.manualRetry(clientMessageId);
      return;
    }
    if (kind === "discard") {
      this.pendingSenderPlaintext.delete(clientMessageId);
      await this.outboxCoordinator.discard(clientMessageId);
    }
  }

  async ingestLiveMessage(event: MessageNewEvent): Promise<boolean> {
    if (this.disposed || event.conversationId !== this.conversationId) return false;
    const applied = await this.historyController.ingestLiveMessage(event);
    const merged = this.getMergedTimelineItems();
    const latestSeq = Math.max(
      this.realtimeSnapshot.sync.lastAppliedSeq,
      event.seq,
      merged.reduce((acc, item) => Math.max(acc, item.seq), 0),
    );
    await this.receiptsController.syncTimeline(merged, { latestSeq });

    if (this.conversation) {
      this.conversation = {
        ...this.conversation,
        lastSeq: Math.max(this.conversation.lastSeq, event.seq),
        lastActivityAt: event.committedAt,
      };
    }

    this.realtimeSnapshot = {
      ...this.realtimeSnapshot,
      sync: {
        ...this.realtimeSnapshot.sync,
        lastAppliedSeq: latestSeq,
        items: merged,
      },
    };
    this.onConversationActivity?.(this.conversationId, {
      lastSeq: latestSeq,
      lastActivityAt: event.committedAt,
      unreadCount: this.receiptsController.getSnapshot().unreadCount,
    });
    this.emit();
    return applied;
  }

  applySocketReceiptEvent(rawPayload: unknown): boolean {
    return this.receiptsController.applySocketReceiptEvent(rawPayload);
  }

  applyReceiptView(view: MessageReceiptView): ReceiptStage | null {
    return this.receiptsController.applyReceiptView(view);
  }

  applyPresenceUpdateEvent(rawPayload: unknown): boolean {
    return this.presenceController.applyPresenceUpdateEvent(rawPayload);
  }

  applyTypingUpdateEvent(rawPayload: unknown): boolean {
    return this.presenceController.applyTypingUpdateEvent(rawPayload);
  }

  setFocused(focused: boolean): void {
    this.receiptsController.setFocused(focused);
  }

  async flushFocusedReadNow(): Promise<void> {
    await this.receiptsController.flushFocusedRead();
  }

  async setReadReceiptsEnabled(enabled: boolean): Promise<void> {
    const updated = await this.transport.receipts.setPreferences(enabled);
    this.receiptsController.setReadReceiptsEnabled(updated.readReceiptsEnabled);
  }

  async setActivitySharing(enabled: boolean): Promise<void> {
    await this.presenceController.setActivitySharing(enabled);
  }

  setBlockedByViewer(blocked: boolean): void {
    if (this.conversation) {
      this.conversation = { ...this.conversation, blockedByViewer: blocked };
    }
    this.receiptsController.setBlocked(blocked);
    if (blocked) {
      this.presenceController.handleTransportDisconnect();
    }
    void this.presenceController.loadInitialState();
    this.emit();
  }

  async refreshPresence(): Promise<void> {
    if (this.disposed) return;
    await this.presenceController.loadInitialState();
    this.emit();
  }

  async blockPeer(): Promise<{ ok: boolean }> {
    if (this.disposed || !this.conversation) return { ok: false };
    const peerUserId = this.conversation.peer.userId;
    if (this.transport.blocking) {
      await this.transport.blocking.blockUser(peerUserId);
    }
    this.setBlockedByViewer(true);
    return { ok: true };
  }

  async unblockPeer(): Promise<{ ok: boolean }> {
    if (this.disposed || !this.conversation) return { ok: false };
    const peerUserId = this.conversation.peer.userId;
    if (this.transport.blocking) {
      await this.transport.blocking.unblockUser(peerUserId);
    }
    this.setBlockedByViewer(false);
    return { ok: true };
  }

  applyBlockSocketEvent(rawPayload: unknown): boolean {
    if (this.disposed || !this.conversation) return false;
    const event = parseBlockEventEnvelope(rawPayload);
    if (!event || event.blockedUserId !== this.conversation.peer.userId) {
      return false;
    }
    this.setBlockedByViewer(event.blocked);
    return true;
  }

  setRealtimeSnapshot(snapshot: RealtimeClientSnapshot): void {
    if (this.disposed) return;
    const prevStatus = this.realtimeSnapshot.connectionStatus;
    this.realtimeSnapshot = snapshot;
    if (
      snapshot.connectionStatus === "disconnected" ||
      snapshot.connectionStatus === "reconnecting" ||
      snapshot.connectionStatus === "reauth_required"
    ) {
      this.presenceController.handleTransportDisconnect();
    } else if (prevStatus !== "connected" && snapshot.connectionStatus === "connected") {
      void this.presenceController.handleTransportReconnect();
    }
    this.emit();
  }

  async setOnline(online: boolean): Promise<void> {
    if (this.disposed) return;
    if (!online) {
      this.presenceController.handleTransportDisconnect();
      this.realtimeSnapshot = {
        ...this.realtimeSnapshot,
        connectionStatus: "disconnected",
        subscribedConversationId: null,
        reconnectAttempt: 1,
        nextRetryDelayMs: 1_000,
        sync: {
          ...this.realtimeSnapshot.sync,
          phase: "idle",
        },
      };
      this.emit();
      await this.outboxCoordinator.setOnline(false);
      return;
    }

    this.realtimeSnapshot = {
      ...this.realtimeSnapshot,
      connectionStatus: "syncing",
      reconnectAttempt: 0,
      nextRetryDelayMs: null,
      sync: {
        ...this.realtimeSnapshot.sync,
        phase: "syncing",
      },
    };
    this.emit();

    await this.outboxCoordinator.setOnline(true);
    await this.presenceController.handleTransportReconnect();

    this.realtimeSnapshot = {
      ...this.realtimeSnapshot,
      connectionStatus: "connected",
      subscribedConversationId: this.conversationId,
      sync: {
        ...this.realtimeSnapshot.sync,
        phase: "synced",
        items: this.getMergedTimelineItems(),
      },
    };
    this.emit();
  }

  async switchConversation(next: {
    conversationId: string;
    peerTarget: OlmPeerTarget | null;
    autoOpen?: boolean;
  }): Promise<void> {
    this.epoch += 1;
    this.conversationId = next.conversationId;
    this.peerTarget = next.peerTarget;
    this.conversation = null;
    this.headerStatus = "idle";
    this.headerErrorCopy = null;
    this.draftText = "";
    this.draftErrorCode = null;
    this.sendingDraft = false;
    this.pendingSenderPlaintext.clear();
    this.localSenderMessages.clear();

    this.historyController.switchConversation(next.conversationId);
    this.outboxCoordinator.setActiveConversation(next.conversationId);
    this.receiptsController.switchContext({
      accountId: this.accountId,
      conversationId: next.conversationId,
      focused: false,
    });
    this.presenceController.switchContext({
      conversationId: next.conversationId,
      currentUserId: this.accountId,
      peerUserId: next.peerTarget?.peerUserId ?? "usr_unknown",
    });
    this.realtimeSnapshot = createInitialRealtimeSnapshot(
      this.accountId,
      next.conversationId,
      this.realtimeSnapshot.connectionStatus,
    );
    this.emit();

    if (next.autoOpen !== false) {
      await this.open();
    }
  }

  async switchAccount(next: {
    accountId: string;
    senderDevice: ConversationThreadControllerOptions["senderDevice"];
  }): Promise<void> {
    this.epoch += 1;
    this.accountId = next.accountId;
    this.senderDevice = next.senderDevice;
    this.conversation = null;
    this.headerStatus = "idle";
    this.headerErrorCopy = null;
    this.draftText = "";
    this.draftErrorCode = null;
    this.sendingDraft = false;
    this.pendingSenderPlaintext.clear();
    this.localSenderMessages.clear();

    this.historyController.switchAccount(next.accountId, next.senderDevice);
    await this.outboxCoordinator.switchAccount(next.accountId, null);
    this.receiptsController.switchContext({
      accountId: next.accountId,
      conversationId: this.conversationId,
      focused: false,
    });
    this.presenceController.switchContext({
      conversationId: this.conversationId,
      currentUserId: next.accountId,
      peerUserId: this.peerTarget?.peerUserId ?? "usr_unknown",
    });
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    this.epoch += 1;
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.historyController.dispose();
    this.outboxCoordinator.setActiveConversation(null);
    this.receiptsController.dispose();
    this.presenceController.dispose();
    this.pendingSenderPlaintext.clear();
    this.localSenderMessages.clear();
    this.listeners.clear();
  }
}

export interface HttpWorkspaceTransportOptions {
  apiOrigin: string;
  expectedUserId: string;
  expectedDeviceId: string;
  getToken: () => Promise<string> | string;
  fetchImpl?: typeof fetch;
  isOnline?: () => boolean;
}

/**
 * Wires the real HTTP clients (`P2-03`, `P2-04`, `P2-07`, `P2-11`, `P2-12`)
 * into `ConversationListTransport` and `ConversationThreadTransport`.
 */
export function createHttpConversationWorkspaceTransport(options: HttpWorkspaceTransportOptions): {
  listTransport: ConversationListTransport;
  threadTransport: ConversationThreadTransport;
  conversationsClient: ConversationsClient;
  historyClient: HistoryClient;
  sendClient: MessageSendClient;
  receiptsClient: ReceiptsClient;
  presenceClient: HttpPresenceClient;
  blockingClient: HttpBlockingClient;
} {
  const conversationsClient = new ConversationsClient({
    apiOrigin: options.apiOrigin,
    expectedUserId: options.expectedUserId,
    getToken: options.getToken,
    fetchImpl: options.fetchImpl,
  });
  const historyClient = new HistoryClient({
    apiOrigin: options.apiOrigin,
    getToken: options.getToken,
    fetchImpl: options.fetchImpl,
    isOnline: options.isOnline,
  });
  const sendClient = new MessageSendClient({
    apiOrigin: options.apiOrigin,
    expectedUserId: options.expectedUserId,
    expectedDeviceId: options.expectedDeviceId,
    getToken: options.getToken,
    fetchImpl: options.fetchImpl,
  });
  const receiptsClient = new ReceiptsClient({
    apiOrigin: options.apiOrigin,
    expectedUserId: options.expectedUserId,
    getToken: options.getToken,
    fetchImpl: options.fetchImpl,
  });
  const presenceClient = new HttpPresenceClient({
    apiOrigin: options.apiOrigin,
    expectedUserId: options.expectedUserId,
    getToken: options.getToken,
    fetchImpl: options.fetchImpl,
  });
  const blockingClient = new HttpBlockingClient({
    apiOrigin: options.apiOrigin,
    getToken: options.getToken,
    fetchImpl: options.fetchImpl,
  });

  const listTransport: ConversationListTransport = {
    listConversations: (opts) => conversationsClient.list(opts),
    getReadProgress: (conversationId) => receiptsClient.getReadProgress(conversationId),
    getConversationPresence: (conversationId) =>
      presenceClient.getConversationPresence(conversationId),
  };

  const threadTransport: ConversationThreadTransport = {
    getConversation: (conversationId) => conversationsClient.get(conversationId),
    history: historyClient,
    sender: sendClient,
    receipts: receiptsClient,
    presence: presenceClient,
    blocking: blockingClient,
  };

  return {
    listTransport,
    threadTransport,
    conversationsClient,
    historyClient,
    sendClient,
    receiptsClient,
    presenceClient,
    blockingClient,
  };
}

export type { HistoryPageResponse };
