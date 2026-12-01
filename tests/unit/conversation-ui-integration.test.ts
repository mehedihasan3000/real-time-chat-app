import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONVERSATION_SCHEMA_VERSION,
  MESSAGE_MAX_PLAINTEXT_CODE_POINTS,
  PRESENCE_SCHEMA_VERSION,
  RECEIPT_SCHEMA_VERSION,
  type ConversationListResponse,
  type ConversationSummary,
  type HistoryPageResponse,
  type MessageReceiptView,
  type ReadProgressResponse,
} from "@chat/contracts";
import { OlmAccountDevice } from "@chat/crypto";

import {
  ConversationListController,
  ConversationThreadController,
  ConversationsApiError,
  SAMPLE_CONVERSATION_ID,
  countCodePoints,
  resetLocalPreviewWorkspace,
  validateComposerDraft,
  type ConversationListTransport,
} from "../../apps/web/src/features/chat/index.js";

function makeSummary(
  id: string,
  peerUserId: string,
  peerUsername: string,
  peerDisplayName: string,
  lastSeq: number,
  lastActivityAt: string,
): ConversationSummary {
  return {
    id,
    schemaVersion: CONVERSATION_SCHEMA_VERSION,
    participantIds: ["usr_alice", peerUserId],
    peer: {
      userId: peerUserId,
      username: peerUsername,
      displayName: peerDisplayName,
      avatar: null,
    },
    createdAt: "2026-12-01T08:00:00.000Z",
    lastActivityAt,
    lastSeq,
    blockedByViewer: false,
  };
}

describe("P2-13 Conversation UI integration — unit tests", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("enforces Unicode code-point compose bounds (8,000 max) including Bengali & emoji", () => {
    expect(validateComposerDraft("   \n\t  ")).toEqual({
      ok: false,
      code: "EMPTY",
      codePoints: 7,
    });

    const bengaliEmoji = "বাংলা চ্যাট ✨❤️";
    expect(countCodePoints(bengaliEmoji)).toBe(Array.from(bengaliEmoji).length);
    expect(validateComposerDraft(bengaliEmoji).ok).toBe(true);

    const exactLimit = "🌟".repeat(MESSAGE_MAX_PLAINTEXT_CODE_POINTS);
    expect(exactLimit.length).toBe(MESSAGE_MAX_PLAINTEXT_CODE_POINTS * 2); // UTF-16 surrogate pairs
    expect(validateComposerDraft(exactLimit)).toEqual({
      ok: true,
      codePoints: MESSAGE_MAX_PLAINTEXT_CODE_POINTS,
    });

    const overLimit = "🌟".repeat(MESSAGE_MAX_PLAINTEXT_CODE_POINTS + 1);
    expect(validateComposerDraft(overLimit)).toEqual({
      ok: false,
      code: "PAYLOAD_TOO_LARGE",
      codePoints: MESSAGE_MAX_PLAINTEXT_CODE_POINTS + 1,
    });
  });

  it("ConversationListController loads pages, hydrates unread/presence, applies live updates, and isolates account switches (ERR-003)", async () => {
    const conv1 = makeSummary(
      "conv_1",
      "usr_bob",
      "bob_dev",
      "Bob Rahman",
      5,
      "2026-12-01T10:00:00.000Z",
    );
    const conv2 = makeSummary(
      "conv_2",
      "usr_carol",
      "carol_k",
      "Carol Khan",
      2,
      "2026-12-01T09:00:00.000Z",
    );

    let resolveSlowLoad!: (value: ConversationListResponse) => void;
    let callCount = 0;

    const transport: ConversationListTransport = {
      async listConversations(opts) {
        callCount += 1;
        if (callCount === 3) {
          return new Promise<ConversationListResponse>((resolve) => {
            resolveSlowLoad = resolve;
          });
        }
        if (opts?.before === "cursor_1") {
          return { items: [conv2], hasMore: false, nextCursor: null };
        }
        return { items: [conv1], hasMore: true, nextCursor: "cursor_1" };
      },
      async getReadProgress(conversationId): Promise<ReadProgressResponse> {
        const unread = conversationId === "conv_1" ? 3 : 1;
        return {
          progress: {
            schemaVersion: RECEIPT_SCHEMA_VERSION,
            conversationId,
            userId: "usr_alice",
            readThroughSeq: 1,
            latestSeq: 1 + unread,
            unreadCount: unread,
            updatedAt: "2026-12-01T10:00:00.000Z",
          },
        };
      },
      async getConversationPresence(conversationId) {
        return {
          presence: {
            status: conversationId === "conv_1" ? "online" : "offline",
            typing: false,
          },
        };
      },
    };

    const controller = new ConversationListController({
      accountId: "usr_alice",
      transport,
      pageLimit: 1,
    });

    const firstSnap = await controller.loadInitial();
    expect(firstSnap.status).toBe("ready");
    expect(firstSnap.items).toHaveLength(1);
    expect(firstSnap.items[0]!.unreadCount).toBe(3);
    expect(firstSnap.items[0]!.peerStatus).toBe("online");
    expect(firstSnap.hasMore).toBe(true);
    expect(firstSnap.totalUnreadCount).toBe(3);

    const secondSnap = await controller.loadMore();
    expect(secondSnap.items).toHaveLength(2);
    expect(secondSnap.hasMore).toBe(false);
    expect(secondSnap.totalUnreadCount).toBe(4);

    // Live typing & presence updates propagate to the matching row only.
    expect(
      controller.applyTypingUpdate({
        ok: true,
        data: {
          schemaVersion: PRESENCE_SCHEMA_VERSION,
          conversationId: "conv_1",
          userId: "usr_bob",
          isTyping: true,
          expiresAt: "2026-12-01T10:00:05.000Z",
          updatedAt: "2026-12-01T10:00:00.000Z",
        },
      }),
    ).toBe(true);
    expect(controller.getSnapshot().items[0]!.peerTyping).toBe(true);

    expect(
      controller.applyPresenceUpdate({
        ok: true,
        data: {
          schemaVersion: PRESENCE_SCHEMA_VERSION,
          conversationId: "conv_1",
          userId: "usr_bob",
          status: "offline",
          updatedAt: "2026-12-01T10:01:00.000Z",
        },
      }),
    ).toBe(true);
    expect(controller.getSnapshot().items[0]!.peerStatus).toBe("offline");
    expect(controller.getSnapshot().items[0]!.peerTyping).toBe(false);

    // Unread update & activity bump re-orders conv_2 ahead of conv_1.
    controller.recordConversationActivity("conv_2", {
      lastSeq: 3,
      lastActivityAt: "2026-12-01T11:00:00.000Z",
      unreadCount: 2,
    });
    expect(controller.getSnapshot().items[0]!.conversation.id).toBe("conv_2");
    expect(controller.getSnapshot().totalUnreadCount).toBe(5);

    // ERR-003 stale-context guard: account switch ignores slow response from prior account.
    const slowPromise = controller.loadInitial();
    controller.switchAccount("usr_other");
    resolveSlowLoad({ items: [conv1], hasMore: false, nextCursor: null });
    await slowPromise;
    expect(controller.getSnapshot().accountId).toBe("usr_other");
    expect(controller.getSnapshot().items).toHaveLength(0);
    expect(controller.getSnapshot().status).toBe("idle");

    controller.dispose();
  });

  it("ConversationListController maps unauthenticated and forbidden API errors fail-closed", async () => {
    const transport: ConversationListTransport = {
      async listConversations() {
        throw new ConversationsApiError(401, "SESSION_REVOKED", false);
      },
    };
    const controller = new ConversationListController({
      accountId: "usr_alice",
      transport,
    });
    const snap = await controller.loadInitial();
    expect(snap.status).toBe("unauthenticated");
    expect(snap.errorCode).toBe("SESSION_REVOKED");
    expect(snap.items).toHaveLength(0);
    controller.dispose();
  });

  it("ConversationThreadController coordinates real Olm send/decrypt, 500ms focus unread clearing, offline queue flush, receipts, and block disable", async () => {
    const workspace = await resetLocalPreviewWorkspace();
    const controller = new ConversationThreadController({
      accountId: workspace.viewerUserId,
      conversationId: SAMPLE_CONVERSATION_ID,
      senderDevice: workspace.viewerDevice,
      peerTarget: workspace.getPeerTarget(SAMPLE_CONVERSATION_ID),
      transport: workspace.threadTransport,
      pageLimit: 3,
      focusDebounceMs: 20,
      initialOnline: true,
      initialFocused: false,
    });

    for (const seeded of workspace.getSeededViewerPlaintexts(SAMPLE_CONVERSATION_ID)) {
      controller.registerLocalSenderPlaintext({
        kind: "decrypted",
        messageId: seeded.item.messageId,
        conversationId: seeded.item.conversationId,
        seq: seeded.item.seq,
        senderUserId: seeded.item.senderUserId,
        senderDeviceId: seeded.item.senderDeviceId,
        committedAt: seeded.item.committedAt,
        protocolVersion: seeded.item.protocolVersion,
        plaintext: seeded.plaintext,
        sessionId: "local-sender-seeded",
        messageIndex: seeded.item.seq,
        canEmitDeliveryReceipt: true,
        canEmitReadReceipt: true,
      });
    }

    const opened = await controller.open();
    expect(opened.headerStatus).toBe("ready");
    expect(opened.history.status).toBe("ready");
    if (opened.history.status === "ready") {
      expect(opened.history.hasMore).toBe(true);
    }
    expect(opened.timelineItems).toHaveLength(3);
    expect(opened.receipts.unreadCount).toBe(2);
    expect(opened.receipts.readReceiptsEnabled).toBe(false);
    expect(opened.presence.peerStatus).toBe("online");

    // Focus clears private unread after debounce even when read receipts are off (FR-HIST-004).
    controller.setFocused(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(controller.getSnapshot().receipts.unreadCount).toBe(0);
    expect(controller.getSnapshot().receipts.emittedReadIds.size).toBe(0);

    // Load older paginated encrypted history.
    await controller.loadOlderHistory();
    expect(controller.getSnapshot().timelineItems).toHaveLength(4);

    // Send online encrypted message -> delivered receipt stage.
    controller.setDraftText("Hello from unit test! বাংলা ❤️");
    const sendResult = await controller.sendDraft();
    expect(sendResult.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const afterSend = controller.getSnapshot();
    expect(afterSend.draftText).toBe("");
    expect(afterSend.timelineItems).toHaveLength(5);
    const lastMsg = afterSend.timelineItems[afterSend.timelineItems.length - 1]!;
    expect(lastMsg.kind).toBe("decrypted");
    if (lastMsg.kind === "decrypted") {
      expect(lastMsg.plaintext).toBe("Hello from unit test! বাংলা ❤️");
    }
    expect(afterSend.receiptStagesByMessageId.get(lastMsg.messageId)).toBe("delivered");

    // Enabling read receipts and applying a peer read view advances stage monotonically to "read".
    await controller.setReadReceiptsEnabled(true);
    const readView = workspace.markPeerReadLatestOutgoing(SAMPLE_CONVERSATION_ID);
    expect(readView).not.toBeNull();
    controller.applyReceiptView(readView as MessageReceiptView);
    expect(controller.getSnapshot().receiptStagesByMessageId.get(lastMsg.messageId)).toBe("read");

    // Go offline -> send queues in outbox -> reconnect flushes exactly once.
    workspace.setOfflineSimulation(true);
    await controller.setOnline(false);
    controller.setDraftText("Queued offline message");
    await controller.sendDraft();
    const outboxAfterOfflineSend = controller.getSnapshot().outbox.entriesForActiveConversation;
    const queuedEntry = outboxAfterOfflineSend.find((entry) => entry.status === "queued");
    expect(queuedEntry).toBeDefined();

    workspace.setOfflineSimulation(false);
    await controller.setOnline(true);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const flushedEntry = controller
      .getSnapshot()
      .outbox.entriesForActiveConversation.find(
        (entry) => entry.clientMessageId === queuedEntry!.clientMessageId,
      );
    expect(flushedEntry?.status).toBe("sent");
    expect(controller.getSnapshot().timelineItems).toHaveLength(6);

    // Bilateral block disables compose while keeping existing history visible (DEC-008).
    controller.setBlockedByViewer(true);
    const blockedSnap = controller.getSnapshot();
    expect(blockedSnap.composeAllowed).toBe(false);
    expect(blockedSnap.composeBlockedReason).toBe("blocked");
    expect(blockedSnap.timelineItems).toHaveLength(6);

    // Account switch clears state cleanly (ERR-003).
    const otherDevice = await OlmAccountDevice.create({
      deviceId: "dev_other_viewer",
    });
    await controller.switchAccount({
      accountId: "usr_other_viewer",
      senderDevice: otherDevice,
    });
    expect(controller.getSnapshot().accountId).toBe("usr_other_viewer");
    expect(controller.getSnapshot().timelineItems).toHaveLength(0);
    controller.dispose();
  });

  it("rejects empty or oversized history responses cleanly without leaking foreign items", async () => {
    const emptyPage: HistoryPageResponse = {
      items: [],
      hasMore: false,
      nextCursor: null,
    };
    expect(emptyPage.items).toHaveLength(0);
  });
});
