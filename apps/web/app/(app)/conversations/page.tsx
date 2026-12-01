"use client";

import { ConversationListWorkspace } from "@/components/chat/conversation-list-workspace";
import { ActionLink } from "@/components/ui/action-link";
import { PressedFlower } from "@/components/ui/motif";
import { PageHeader } from "@/components/ui/page-header";
import { PhotoFrame } from "@/components/ui/photo-frame";
import { PlaceholderNotice } from "@/components/ui/placeholder-notice";
import { StatePanel } from "@/components/ui/state-panel";
import { SAMPLE_CONVERSATION_ID } from "@/src/features/chat";
import { DocumentTitle } from "@/src/i18n/document-title";
import { useI18n } from "@/src/i18n/provider";

import styles from "./conversations.module.css";

export default function ConversationsPage() {
  const { t } = useI18n();

  return (
    <div className="u-stack">
      <DocumentTitle titleKey="documentTitle.chats" />
      <PageHeader
        eyebrow={t("conversations.eyebrow")}
        title={t("conversations.title")}
        description={t("conversations.description")}
        actions={
          <ActionLink href="/search" variant="secondary">
            {t("common.findSomeone")}
          </ActionLink>
        }
      />

      <PlaceholderNotice title={t("conversations.noticeTitle")}>
        <p>{t("conversations.noticeBody")}</p>
      </PlaceholderNotice>

      <div className={styles.layout}>
        <div className={styles.mainColumn}>
          <ConversationListWorkspace />

          <section className={styles.empty} aria-labelledby="empty-conversations-title">
            <PressedFlower className={styles.flower} />
            <p className={styles.emptyEyebrow}>{t("conversations.emptyEyebrow")}</p>
            <h2 className={styles.emptyTitle} id="empty-conversations-title">
              {t("conversations.emptyTitle")}
            </h2>
            <p className={styles.emptyBody}>{t("conversations.emptyBody")}</p>
            <ActionLink href="/search" variant="secondary">
              {t("common.searchByUsername")}
            </ActionLink>
          </section>
        </div>

        <aside className={styles.side} aria-labelledby="desktop-preview-title">
          <PhotoFrame
            src="/images/couple-silhouette.jpg"
            alt=""
            className={styles.sidePhoto}
            sizes="(min-width: 64rem) 22vw, 100vw"
            position="center 42%"
          >
            <span className={styles.sidePhotoBadge}>{t("conversations.sidePhotoBadge")}</span>
          </PhotoFrame>
          <h2 className={styles.sideTitle} id="desktop-preview-title">
            {t("conversations.sideTitle")}
          </h2>
          <p className={styles.sideBody}>{t("conversations.sideBody")}</p>
          <ActionLink href={`/conversations/${SAMPLE_CONVERSATION_ID}`} variant="secondary">
            {t("common.openSampleThread")}
          </ActionLink>
          <p className={styles.sideNote}>{t("conversations.sideNote")}</p>
        </aside>
      </div>

      <section aria-labelledby="conversation-states-title">
        <h2 className="u-section-title" id="conversation-states-title">
          {t("conversations.statesTitle")}
        </h2>
        <div className="u-grid" style={{ marginTop: "var(--space-3)" }}>
          <StatePanel
            kind="loading"
            title={t("conversations.stateLoadingTitle")}
            description={t("conversations.stateLoadingDescription")}
          />
          <StatePanel
            kind="disconnected"
            title={t("conversations.stateDisconnectedTitle")}
            description={t("conversations.stateDisconnectedDescription")}
          />
          <StatePanel
            kind="error"
            title={t("conversations.stateErrorTitle")}
            description={t("conversations.stateErrorDescription")}
          />
        </div>
      </section>
    </div>
  );
}
