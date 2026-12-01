"use client";

import { MESSAGE_MAX_PLAINTEXT_CODE_POINTS, type PresenceState } from "@chat/contracts";
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

import { PhoneIcon, SparklesIcon } from "@/components/icons";
import { ActionButton } from "@/components/ui/action-button";
import { ActionLink } from "@/components/ui/action-link";
import { GeneratedAvatar } from "@/components/ui/avatar";
import { PageHeader } from "@/components/ui/page-header";
import { PlaceholderNotice } from "@/components/ui/placeholder-notice";
import { StatePanel } from "@/components/ui/state-panel";
import surface from "@/components/ui/surface.module.css";
import {
  ConversationThreadController,
  SAMPLE_CONVERSATION_ID,
  getLocalPreviewWorkspace,
  type ConversationThreadSnapshot,
  type LocalPreviewWorkspace,
} from "@/src/features/chat";
import type { OutboxActionKind } from "@/src/features/chat/send-state";
import { DocumentTitle } from "@/src/i18n/document-title";
import { useI18n } from "@/src/i18n/provider";

import threadStyles from "@/app/(app)/conversations/[conversationId]/thread.module.css";

import styles from "./chat-workspace.module.css";
import { HistoryPanel } from "./history-panel";
import { RealtimeSyncBanner } from "./realtime-sync-banner";
import { SendStateList } from "./send-state-list";

function presenceLabelKey(status: PresenceState) {
  switch (status) {
    case "online":
      return "chatUi.list.presenceOnline" as const;
    case "offline":
      return "chatUi.list.presenceOffline" as const;
    case "unknown":
    default:
      return "chatUi.list.presenceUnknown" as const;
  }
}

function presenceToneClass(status: PresenceState) {
  switch (status) {
    case "online":
      return `${styles.presencePill} ${styles.presenceOnline}`;
    case "offline":
      return `${styles.presencePill} ${styles.presenceOffline}`;
    case "unknown":
    default:
      return `${styles.presencePill} ${styles.presenceUnknown}`;
  }
}

export function ConversationThreadWorkspace({ conversationId }: { conversationId: string }) {
  const { t, timeZone } = useI18n();
  const [snapshot, setSnapshot] = useState<ConversationThreadSnapshot | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [peerUnavailable, setPeerUnavailable] = useState(false);
  const controllerRef = useRef<ConversationThreadController | null>(null);
  const workspaceRef = useRef<LocalPreviewWorkspace | null>(null);

  useEffect(() => {
    let active = true;
    let instance: ConversationThreadController | null = null;
    let unsubscribe: (() => void) | null = null;

    const handleVisibilityOrFocus = () => {
      if (!instance) return;
      const focused =
        typeof document === "undefined" ? true : document.visibilityState === "visible";
      instance.setFocused(focused);
    };

    const handleBlur = () => {
      instance?.setFocused(false);
    };

    void (async () => {
      const workspace = await getLocalPreviewWorkspace();
      if (!active) return;
      workspaceRef.current = workspace;

      if (!workspace.hasConversation(conversationId)) {
        setNotFound(true);
        setSnapshot(null);
        return;
      }

      setNotFound(false);
      setPeerUnavailable(workspace.isPeerUnavailable(conversationId));
      const isOnline = !workspace.isOfflineSimulation();
      instance = new ConversationThreadController({
        accountId: workspace.viewerUserId,
        conversationId,
        senderDevice: workspace.viewerDevice,
        peerTarget: workspace.getPeerTarget(conversationId),
        transport: workspace.threadTransport,
        pageLimit: 3,
        initialOnline: isOnline,
        initialConnectionStatus: isOnline ? "connected" : "disconnected",
        initialFocused: true,
      });

      for (const seeded of workspace.getSeededViewerPlaintexts(conversationId)) {
        instance.registerLocalSenderPlaintext({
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

      controllerRef.current = instance;
      unsubscribe = instance.subscribe((nextSnap) => {
        if (active) setSnapshot(nextSnap);
      });

      await instance.open();

      if (typeof window !== "undefined") {
        window.addEventListener("focus", handleVisibilityOrFocus);
        window.addEventListener("blur", handleBlur);
        document.addEventListener("visibilitychange", handleVisibilityOrFocus);
      }
    })();

    return () => {
      active = false;
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleVisibilityOrFocus);
        window.removeEventListener("blur", handleBlur);
        document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      }
      unsubscribe?.();
      instance?.dispose();
      controllerRef.current = null;
    };
  }, [conversationId]);

  const handleSubmit = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void controllerRef.current?.sendDraft();
  }, []);

  const handleComposerKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void controllerRef.current?.sendDraft();
    }
  }, []);

  const handleOutboxAction = useCallback((clientMessageId: string, kind: OutboxActionKind) => {
    void controllerRef.current?.handleOutboxAction(clientMessageId, kind);
  }, []);

  const handleToggleReadReceipts = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl || !snapshot) return;
    void ctrl.setReadReceiptsEnabled(!snapshot.receipts.readReceiptsEnabled);
  }, [snapshot]);

  const handleToggleActivitySharing = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl || !snapshot) return;
    void ctrl.setActivitySharing(!snapshot.presence.activitySharingEnabled);
  }, [snapshot]);

  const handleToggleOffline = useCallback(() => {
    const ctrl = controllerRef.current;
    const ws = workspaceRef.current;
    if (!ctrl || !ws || !snapshot) return;
    const nextOnline = !snapshot.outbox.online;
    ws.setOfflineSimulation(!nextOnline);
    void ctrl.setOnline(nextOnline);
  }, [snapshot]);

  const handleSimulatePeerTyping = useCallback(() => {
    const ctrl = controllerRef.current;
    const ws = workspaceRef.current;
    if (!ctrl || !ws) return;
    ws.setPeerStatus(conversationId, "online");
    ctrl.applyPresenceUpdateEvent({
      ok: true,
      data: {
        schemaVersion: 1,
        conversationId,
        userId: ctrl.getSnapshot().presence.peerUserId,
        status: "online",
        updatedAt: new Date().toISOString(),
      },
    });
    const { event } = ws.setPeerTyping(conversationId, true);
    ctrl.applyTypingUpdateEvent({ ok: true, data: event });
  }, [conversationId]);

  const handleSimulatePeerReply = useCallback(() => {
    const ctrl = controllerRef.current;
    const ws = workspaceRef.current;
    if (!ctrl || !ws) return;
    void (async () => {
      const event = await ws.simulatePeerIncomingMessage(
        conversationId,
        t("chatUi.thread.simulatedReplyText"),
      );
      ctrl.applyTypingUpdateEvent({
        ok: true,
        data: {
          schemaVersion: 1,
          conversationId,
          userId: event.senderUserId,
          isTyping: false,
          expiresAt: null,
          updatedAt: event.committedAt,
        },
      });
      await ctrl.ingestLiveMessage(event);
    })();
  }, [conversationId, t]);

  const handleConfirmPeerRead = useCallback(() => {
    const ctrl = controllerRef.current;
    const ws = workspaceRef.current;
    if (!ctrl || !ws) return;
    const view = ws.markPeerReadLatestOutgoing(conversationId);
    if (view) {
      ctrl.applyReceiptView(view);
    }
  }, [conversationId]);

  const handleToggleBlock = useCallback(() => {
    const ctrl = controllerRef.current;
    const ws = workspaceRef.current;
    if (!ctrl || !ws || !snapshot?.conversation) return;
    const nextBlocked = !snapshot.conversation.blockedByViewer;
    ws.setConversationBlocked(conversationId, nextBlocked);
    ctrl.setBlockedByViewer(nextBlocked);
  }, [conversationId, snapshot]);

  const handleTogglePeerUnavailable = useCallback(() => {
    const ctrl = controllerRef.current;
    const ws = workspaceRef.current;
    if (!ctrl || !ws) return;
    const nextUnavailable = !ws.isPeerUnavailable(conversationId);
    ws.setPeerUnavailable(conversationId, nextUnavailable);
    setPeerUnavailable(nextUnavailable);
    void ctrl.refreshPresence();
  }, [conversationId]);

  if (notFound) {
    return (
      <div className="u-stack">
        <DocumentTitle titleKey="documentTitle.conversation" />
        <PageHeader
          eyebrow={t("thread.eyebrow")}
          title={t("thread.title")}
          description={t("thread.description")}
          actions={
            <ActionLink href="/conversations" variant="secondary">
              {t("common.backToChats")}
            </ActionLink>
          }
        />
        <StatePanel
          kind="empty"
          title={t("thread.noConversationTitle")}
          description={t("thread.noConversationDescription", { id: conversationId })}
          action={
            <ActionLink href={`/conversations/${SAMPLE_CONVERSATION_ID}`} variant="secondary">
              {t("thread.openSample")}
            </ActionLink>
          }
        />
      </div>
    );
  }

  if (!snapshot || !snapshot.conversation) {
    return (
      <div className="u-stack">
        <DocumentTitle titleKey="documentTitle.conversation" />
        <PageHeader
          eyebrow={t("thread.eyebrow")}
          title={t("thread.title")}
          description={t("thread.description")}
          actions={
            <ActionLink href="/conversations" variant="ghost">
              {t("common.backToChats")}
            </ActionLink>
          }
        />
        <StatePanel
          kind="loading"
          live
          title={t("history.loadingTitle")}
          description={t("history.loadingDescription")}
        />
      </div>
    );
  }

  const peer = snapshot.conversation.peer;
  const peerName = peer.displayName ?? peer.username ?? t("conversations.tombstoneUser");
  const peerUsername = peer.username ?? "unknown";
  const peerStatus = snapshot.presence.peerStatus;
  const isBlocked = snapshot.conversation.blockedByViewer;
  const hasOutboxItems =
    snapshot.outbox.entriesForActiveConversation.length > 0 ||
    !snapshot.outbox.online ||
    snapshot.outbox.storageNoticeCode !== null;

  const draftErrorText =
    snapshot.draftErrorCode === "EMPTY"
      ? t("chatUi.thread.composerErrorEmpty")
      : snapshot.draftErrorCode === "PAYLOAD_TOO_LARGE"
        ? t("chatUi.thread.composerErrorTooLong", { max: MESSAGE_MAX_PLAINTEXT_CODE_POINTS })
        : snapshot.draftErrorCode === "CRYPTO_FAILED"
          ? t("chatUi.thread.composerErrorCrypto")
          : null;

  return (
    <div className="u-stack" data-testid="conversation-thread-workspace">
      <DocumentTitle titleKey="documentTitle.conversation" />
      <PageHeader
        eyebrow={t("thread.sampleEyebrow")}
        title={peerName}
        description={t("thread.descriptionWithUsername", { username: peerUsername })}
        actions={
          <>
            <ActionLink href="/conversations" variant="ghost">
              {t("common.backToChats")}
            </ActionLink>
            <ActionLink href="/calls/sample-call" variant="secondary">
              {t("common.previewCall")}
            </ActionLink>
          </>
        }
      />

      <PlaceholderNotice title={t("thread.noticeTitle")} tone="warning">
        <p>{t("thread.noticeBody")}</p>
      </PlaceholderNotice>

      <div className={threadStyles.layout}>
        <section className={threadStyles.thread} aria-labelledby="thread-title">
          <header className={threadStyles.threadHeader}>
            <div className={threadStyles.person}>
              <GeneratedAvatar userId={peer.userId} name={peerName} size="md" />
              <div>
                <h2 className={threadStyles.threadTitle} id="thread-title">
                  {peerName}
                </h2>
                <p className={threadStyles.threadHandle}>
                  {t("thread.threadHandle", { username: peerUsername })}
                </p>
              </div>
            </div>
            <div className={threadStyles.threadBadges}>
              {isBlocked ? (
                <span className={surface.badge} data-testid="thread-blocked-badge">
                  {t("blocking.blockerBadge")}
                </span>
              ) : null}
              <span
                className={presenceToneClass(peerStatus)}
                data-testid="thread-presence-badge"
                data-presence-state={peerStatus}
              >
                {t(presenceLabelKey(peerStatus))}
              </span>
              <span
                className={
                  snapshot.receipts.unreadCount > 0 ? styles.unreadBadge : styles.caughtUpBadge
                }
                data-testid="thread-unread-count"
                data-unread-count={String(snapshot.receipts.unreadCount)}
              >
                {t("chatUi.thread.unreadCountLabel", { count: snapshot.receipts.unreadCount })}
              </span>
              <span className={surface.badge}>{t("chatUi.thread.localPreviewBadge")}</span>
              <span className={surface.badge}>{t("common.notConnected")}</span>
            </div>
          </header>

          <div className={threadStyles.threadActions}>
            <Link className={threadStyles.iconLink} href="/calls/sample-call">
              <PhoneIcon size={18} />
              {t("thread.callPreview")}
            </Link>
            <Link className={threadStyles.iconLink} href="/ai">
              <SparklesIcon size={18} />
              {t("common.aiAssist")}
            </Link>
            <span className={threadStyles.actionNote}>{t("thread.actionNote")}</span>
          </div>

          <div className={styles.threadSectionPad}>
            <RealtimeSyncBanner
              snapshot={snapshot.realtime}
              onRetrySync={() => {
                workspaceRef.current?.setOfflineSimulation(false);
                void controllerRef.current?.setOnline(true);
              }}
            />
          </div>

          <div className={threadStyles.canvas}>
            <p className={threadStyles.dateDivider}>
              <span>{t("common.today")}</span>
              <span>{t("chatUi.thread.localPreviewBadge")}</span>
            </p>

            <HistoryPanel
              state={snapshot.history}
              onLoadOlder={() => void controllerRef.current?.loadOlderHistory()}
              onRetry={() => void controllerRef.current?.retryHistory()}
              onRetryOlder={() => void controllerRef.current?.loadOlderHistory()}
              currentUserId={snapshot.accountId}
              peerDisplayName={peerName}
              receiptStages={snapshot.receiptStagesByMessageId}
            />
          </div>

          <div
            className={`${styles.typingBar} ${snapshot.presence.peerTyping ? styles.typingBarActive : ""}`}
            role="status"
            aria-live="polite"
            data-testid="thread-typing-indicator"
            data-peer-typing={String(snapshot.presence.peerTyping)}
          >
            <span>
              {snapshot.presence.peerTyping
                ? t("chatUi.thread.typingIndicator", { name: peerName })
                : t("chatUi.thread.typingIdle")}
            </span>
            <span>
              {t("chatUi.thread.readReceiptsLabel")}:{" "}
              {snapshot.receipts.readReceiptsEnabled
                ? t("chatUi.thread.readReceiptsOn")
                : t("chatUi.thread.readReceiptsOff")}
            </span>
          </div>

          {hasOutboxItems ? (
            <div className={styles.outboxSection} data-testid="thread-outbox-section">
              <h3 className={styles.outboxHeading}>{t("chatUi.thread.outboxHeading")}</h3>
              <SendStateList snapshot={snapshot.outbox} onAction={handleOutboxAction} />
            </div>
          ) : null}

          <form className={surface.composer} onSubmit={handleSubmit} noValidate>
            <label className={surface.cardTitle} htmlFor="message-draft">
              {t("chatUi.thread.composerLabel")}
            </label>

            {snapshot.blockViewState.mode === "blocked_by_viewer" ? (
              <div role="alert" data-testid="composer-blocked-notice">
                <p className={styles.composerError}>{t("chatUi.thread.composerBlockedNotice")}</p>
                <p className={surface.hint}>{t("blocking.historyReadableNote")}</p>
              </div>
            ) : snapshot.blockViewState.mode === "neutral_unavailable" ? (
              <p
                className={styles.composerError}
                role="alert"
                data-testid="composer-unavailable-notice"
              >
                {t("chatUi.thread.composerUnavailableNotice")}
              </p>
            ) : snapshot.composeBlockedReason === "reauth_required" ? (
              <p className={styles.composerError} role="alert">
                {t("chatUi.thread.composerReauthNotice")}
              </p>
            ) : null}

            <textarea
              className={surface.textarea}
              id="message-draft"
              value={snapshot.draftText}
              disabled={!snapshot.composeAllowed || snapshot.sendingDraft}
              placeholder={t("chatUi.thread.composerPlaceholder")}
              aria-describedby="message-draft-counter"
              onChange={(event) => controllerRef.current?.setDraftText(event.target.value)}
              onKeyDown={handleComposerKeyDown}
            />

            <div className={styles.composerMetaRow}>
              <p className={surface.hint} id="message-draft-counter" data-testid="composer-counter">
                {t("chatUi.thread.composerCounter", {
                  count: snapshot.draftCodePoints,
                  max: MESSAGE_MAX_PLAINTEXT_CODE_POINTS,
                })}
              </p>
              {draftErrorText ? (
                <p className={styles.composerError} role="alert" data-testid="composer-error">
                  {draftErrorText}
                </p>
              ) : null}
            </div>

            <div className={surface.actions}>
              <ActionButton
                type="submit"
                variant="primary"
                disabled={
                  !snapshot.composeAllowed ||
                  snapshot.sendingDraft ||
                  snapshot.draftText.trim().length === 0 ||
                  snapshot.draftCodePoints > MESSAGE_MAX_PLAINTEXT_CODE_POINTS
                }
              >
                {snapshot.sendingDraft
                  ? t("chatUi.thread.composerSending")
                  : t("chatUi.thread.composerSend")}
              </ActionButton>
            </div>
          </form>

          <section
            className={styles.controlsCard}
            aria-labelledby="thread-controls-title"
            data-testid="thread-controls-panel"
          >
            <div>
              <h3 className={surface.cardTitle} id="thread-controls-title">
                {t("chatUi.thread.controlsTitle")}
              </h3>
              <p className={surface.hint}>{t("chatUi.thread.controlsDescription")}</p>
            </div>
            <div className={styles.controlsGrid}>
              <ActionButton variant="secondary" onClick={handleToggleReadReceipts}>
                {t("chatUi.thread.btnToggleReadReceipts", {
                  state: snapshot.receipts.readReceiptsEnabled
                    ? t("chatUi.thread.readReceiptsOn")
                    : t("chatUi.thread.readReceiptsOff"),
                })}
              </ActionButton>
              <ActionButton variant="secondary" onClick={handleToggleActivitySharing}>
                {t("chatUi.thread.btnToggleActivitySharing", {
                  state: snapshot.presence.activitySharingEnabled
                    ? t("chatUi.thread.activitySharingOn")
                    : t("chatUi.thread.activitySharingOff"),
                })}
              </ActionButton>
              <ActionButton variant="secondary" onClick={handleToggleOffline}>
                {snapshot.outbox.online
                  ? t("chatUi.thread.btnGoOffline")
                  : t("chatUi.thread.btnReconnect")}
              </ActionButton>
              <ActionButton
                variant="secondary"
                disabled={isBlocked}
                onClick={handleSimulatePeerTyping}
              >
                {t("chatUi.thread.btnSimulatePeerTyping")}
              </ActionButton>
              <ActionButton
                variant="secondary"
                disabled={isBlocked}
                onClick={handleSimulatePeerReply}
              >
                {t("chatUi.thread.btnSimulatePeerReply")}
              </ActionButton>
              <ActionButton variant="secondary" onClick={handleConfirmPeerRead}>
                {t("chatUi.thread.btnMarkPeerRead")}
              </ActionButton>
              <ActionButton variant="ghost" onClick={handleToggleBlock}>
                {isBlocked ? t("chatUi.thread.btnUnblock") : t("chatUi.thread.btnToggleBlock")}
              </ActionButton>
              <ActionButton variant="ghost" onClick={handleTogglePeerUnavailable}>
                {peerUnavailable
                  ? t("chatUi.thread.btnClearPeerUnavailable")
                  : t("chatUi.thread.btnSimulatePeerUnavailable")}
              </ActionButton>
            </div>
          </section>
        </section>

        <aside className={threadStyles.side} aria-labelledby="thread-context-title">
          <h2 className={threadStyles.sideTitle} id="thread-context-title">
            {t("thread.sideTitle")}
          </h2>
          <p className={threadStyles.sideBody}>{t("thread.sideBody")}</p>
          <dl className={threadStyles.sideMeta}>
            <div>
              <dt>{t("thread.messages")}</dt>
              <dd>{t("time.messageCount", { count: snapshot.timelineItems.length })}</dd>
            </div>
            <div>
              <dt>{t("thread.receipts")}</dt>
              <dd>
                {snapshot.receipts.readReceiptsEnabled
                  ? t("chatUi.thread.readReceiptsOn")
                  : t("chatUi.thread.readReceiptsOff")}
              </dd>
            </div>
            <div>
              <dt>{t("thread.presence")}</dt>
              <dd>{t(presenceLabelKey(peerStatus))}</dd>
            </div>
            <div>
              <dt>{t("chatUi.thread.activitySharingLabel")}</dt>
              <dd>
                {snapshot.presence.activitySharingEnabled
                  ? t("chatUi.thread.activitySharingOn")
                  : t("chatUi.thread.activitySharingOff")}
              </dd>
            </div>
            <div>
              <dt>{t("common.timezone")}</dt>
              <dd>{timeZone}</dd>
            </div>
          </dl>
          <div className={threadStyles.sideActions}>
            <ActionLink href="/calls/sample-call" variant="secondary">
              {t("common.openCallStage")}
            </ActionLink>
            <ActionLink href="/ai" variant="ghost">
              {t("common.openAiSurfaces")}
            </ActionLink>
          </div>
          <p className={threadStyles.sideNote}>{t("thread.sideNote")}</p>
        </aside>
      </div>

      <p className="u-muted u-small">{t("thread.userContentNote")}</p>
    </div>
  );
}
