"use client";

import type { PresenceState } from "@chat/contracts";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { ActionButton } from "@/components/ui/action-button";
import { ActionLink } from "@/components/ui/action-link";
import { GeneratedAvatar } from "@/components/ui/avatar";
import { StatePanel } from "@/components/ui/state-panel";
import surface from "@/components/ui/surface.module.css";
import {
  ConversationListController,
  LOCAL_PREVIEW_VIEWER_USER_ID,
  getLocalPreviewWorkspace,
  resetLocalPreviewWorkspace,
  type ConversationListControllerSnapshot,
} from "@/src/features/chat";
import { useI18n } from "@/src/i18n/provider";

import styles from "./chat-workspace.module.css";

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

export function ConversationListWorkspace() {
  const { t, formatDateTime, timeZone } = useI18n();
  const [snapshot, setSnapshot] = useState<ConversationListControllerSnapshot>({
    accountId: LOCAL_PREVIEW_VIEWER_USER_ID,
    status: "loading",
    items: [],
    hasMore: false,
    nextCursor: null,
    loadingMore: false,
    totalUnreadCount: 0,
    errorCode: null,
    errorCopy: null,
  });
  const [controller, setController] = useState<ConversationListController | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    let instance: ConversationListController | null = null;
    let unsubscribe: (() => void) | null = null;

    void (async () => {
      const workspace = await getLocalPreviewWorkspace();
      if (!active) return;
      instance = new ConversationListController({
        accountId: workspace.viewerUserId,
        transport: workspace.listTransport,
      });
      unsubscribe = instance.subscribe((nextSnap) => {
        if (active) setSnapshot(nextSnap);
      });
      setController(instance);
      await instance.loadInitial();
    })();

    return () => {
      active = false;
      unsubscribe?.();
      instance?.dispose();
    };
  }, [revision]);

  const handleResetPreview = useCallback(() => {
    void resetLocalPreviewWorkspace().then(() => {
      setRevision((prev) => prev + 1);
    });
  }, []);

  const handleLoadMore = useCallback(() => {
    void controller?.loadMore();
  }, [controller]);

  return (
    <section
      className={surface.card}
      aria-labelledby="integrated-conversations-title"
      data-testid="conversation-list-workspace"
    >
      <div className={surface.cardHeader}>
        <div>
          <h2 className={surface.cardTitle} id="integrated-conversations-title">
            {t("chatUi.list.sectionTitle")}
          </h2>
          <p className={surface.cardDescription}>{t("chatUi.list.sectionDescription")}</p>
          <p className={surface.hint} style={{ marginTop: "var(--space-2)" }}>
            {t("time.displayTimeZone", { timezone: timeZone })}
          </p>
        </div>
        <div className={styles.badgeGroup}>
          <span className={surface.badge} data-testid="conversation-list-not-connected">
            {t("common.notConnected")}
          </span>
          <span
            className={snapshot.totalUnreadCount > 0 ? styles.unreadBadge : styles.caughtUpBadge}
            data-testid="conversation-list-total-unread"
          >
            {t("chatUi.list.totalUnread", { count: snapshot.totalUnreadCount })}
          </span>
        </div>
      </div>

      <div className={styles.listWrapper}>
        {snapshot.status === "idle" || snapshot.status === "loading" ? (
          <StatePanel
            kind="loading"
            live
            title={t("chatUi.list.loadingHeading")}
            description={t("chatUi.list.loadingDescription")}
          />
        ) : snapshot.status === "empty" ? (
          <StatePanel
            kind="empty"
            title={t("chatUi.list.emptyHeading")}
            description={t("chatUi.list.emptyDescription")}
            action={
              <ActionLink href="/search" variant="secondary">
                {t("common.searchByUsername")}
              </ActionLink>
            }
          />
        ) : snapshot.status === "unauthenticated" || snapshot.status === "forbidden" ? (
          <StatePanel
            kind="unauthorized"
            title={
              snapshot.errorCopy
                ? t(snapshot.errorCopy.titleKey)
                : t("conversations.stateErrorTitle")
            }
            description={
              snapshot.errorCopy
                ? t(snapshot.errorCopy.descriptionKey)
                : t("conversations.stateErrorDescription")
            }
            action={<Link href="/sign-in">{t("common.openSignIn")}</Link>}
          />
        ) : snapshot.status === "error" ? (
          <StatePanel
            kind="error"
            live
            title={
              snapshot.errorCopy
                ? t(snapshot.errorCopy.titleKey)
                : t("conversations.stateErrorTitle")
            }
            description={
              snapshot.errorCopy
                ? t(snapshot.errorCopy.descriptionKey)
                : t("conversations.stateErrorDescription")
            }
            action={
              <ActionButton variant="primary" onClick={() => void controller?.loadInitial()}>
                {t("history.retry")}
              </ActionButton>
            }
          />
        ) : (
          <>
            <ul
              className={styles.conversationList}
              aria-label={t("chatUi.list.listAriaLabel")}
              data-testid="conversation-list"
            >
              {snapshot.items.map((row) => {
                const { conversation, unreadCount, peerStatus, peerTyping } = row;
                const displayName =
                  conversation.peer.displayName ??
                  conversation.peer.username ??
                  t("conversations.tombstoneUser");
                const presenceText = t(presenceLabelKey(peerStatus));
                const unreadText =
                  unreadCount > 0
                    ? t("chatUi.list.unreadBadge", { count: unreadCount })
                    : t("chatUi.list.allCaughtUp");
                const activityTime = formatDateTime(conversation.lastActivityAt, {
                  hour: "2-digit",
                  minute: "2-digit",
                });

                return (
                  <li key={conversation.id}>
                    <Link
                      href={`/conversations/${conversation.id}`}
                      className={styles.conversationRow}
                      data-testid={`conversation-row-${conversation.id}`}
                      aria-label={t("chatUi.list.openConversationAria", {
                        name: displayName,
                        unread: unreadText,
                        presence: presenceText,
                      })}
                    >
                      <GeneratedAvatar
                        userId={conversation.peer.userId}
                        name={displayName}
                        size="md"
                      />
                      <span className={styles.rowCopy}>
                        <span className={styles.rowTitleLine}>
                          <span className={styles.rowName}>{displayName}</span>
                          {conversation.peer.username ? (
                            <span className={styles.rowHandle}>@{conversation.peer.username}</span>
                          ) : null}
                        </span>
                        <span className={styles.rowSubline}>
                          <span
                            className={presenceToneClass(peerStatus)}
                            data-testid={`conversation-presence-${conversation.id}`}
                            data-presence-state={peerStatus}
                          >
                            {presenceText}
                          </span>
                          {peerTyping ? (
                            <span className={styles.typingText}>
                              {t("chatUi.list.typingPreview")}
                            </span>
                          ) : null}
                          {conversation.blockedByViewer ? (
                            <span className={surface.badge}>{t("chatUi.list.blockedBadge")}</span>
                          ) : null}
                        </span>
                      </span>
                      <span className={styles.rowMeta}>
                        <span>{t("chatUi.list.lastActivity", { time: activityTime })}</span>
                        <span
                          className={unreadCount > 0 ? styles.unreadBadge : styles.caughtUpBadge}
                          data-testid={`conversation-unread-${conversation.id}`}
                          data-unread-count={String(unreadCount)}
                        >
                          {unreadText}
                        </span>
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>

            <div className={styles.listToolbar}>
              {snapshot.hasMore ? (
                <ActionButton
                  variant="secondary"
                  disabled={snapshot.loadingMore}
                  onClick={handleLoadMore}
                >
                  {snapshot.loadingMore ? t("chatUi.list.loadingMore") : t("chatUi.list.loadMore")}
                </ActionButton>
              ) : (
                <span className={surface.hint}>{t("conversations.sampleDescription")}</span>
              )}
              <ActionButton variant="ghost" onClick={handleResetPreview}>
                {t("chatUi.list.resetPreview")}
              </ActionButton>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
