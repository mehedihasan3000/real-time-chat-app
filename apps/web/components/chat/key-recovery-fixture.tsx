"use client";

import {
  KEY_BACKUP_MAX_RETAINED_VERSIONS,
  type KeyBackupRecordView,
  type KeyBackupUploadRequest,
} from "@chat/contracts";
import { OlmAccountDevice, type RecoveryArchiveMessage } from "@chat/crypto";
import { useCallback, useEffect, useRef, useState } from "react";

import { ActionButton } from "@/components/ui/action-button";
import surface from "@/components/ui/surface.module.css";
import {
  KeyRecoveryController,
  type KeyBackupClient,
  type KeyRecoveryOutcomeCode,
  type KeyRecoverySnapshot,
  type RestoreDeviceReplacementHandler,
} from "@/src/features/recovery";
import { useI18n } from "@/src/i18n/provider";

import styles from "./chat-workspace.module.css";

const DEMO_USER_ID = "usr_recovery_drill";

const SAMPLE_V1_MESSAGES: readonly RecoveryArchiveMessage[] = [
  {
    messageId: "msg_bak_1",
    conversationId: "conv_drill_1",
    seq: 1,
    senderUserId: "usr_peer_nusrat",
    senderDeviceId: "dev_nusrat_1",
    committedAt: "2026-12-01T09:00:00.000Z",
    plaintext: "Backup v1 message 1 — বাংলা ও English একসাথে নিরাপদ।",
  },
  {
    messageId: "msg_bak_2",
    conversationId: "conv_drill_1",
    seq: 2,
    senderUserId: DEMO_USER_ID,
    senderDeviceId: "dev_initial_1",
    committedAt: "2026-12-01T09:05:00.000Z",
    plaintext: "Backup v1 message 2 — verified with AES-256-GCM AAD.",
  },
];

const SAMPLE_V2_MESSAGES: readonly RecoveryArchiveMessage[] = [
  ...SAMPLE_V1_MESSAGES,
  {
    messageId: "msg_bak_3",
    conversationId: "conv_drill_1",
    seq: 3,
    senderUserId: "usr_peer_nusrat",
    senderDeviceId: "dev_nusrat_1",
    committedAt: "2026-12-01T09:12:00.000Z",
    plaintext: "Post-v1 message 3 (present only in v2, NOT in last-good v1).",
  },
];

interface InMemoryOpaqueBackupServer {
  client: KeyBackupClient;
  tamperLatestCiphertext(): void;
  getRawSerializedStore(): string;
  reset(): void;
}

function createInMemoryOpaqueServer(): InMemoryOpaqueBackupServer {
  const records = new Map<string, KeyBackupRecordView>();
  let latestVersion = 0;

  const client: KeyBackupClient = {
    async listBackups() {
      const items = [...records.values()]
        .sort((a, b) => b.archiveVersion - a.archiveVersion)
        .map((r) => ({
          id: r.id,
          backupId: r.backupId,
          kid: r.kid,
          deviceId: r.deviceId,
          format: r.format,
          archiveVersion: r.archiveVersion,
          schemaVersion: r.schemaVersion,
          manifestSha256: r.manifestSha256,
          ciphertextBytes: r.ciphertextBytes,
          createdAt: r.createdAt,
        }));
      return {
        items,
        latestVersion,
        maxRetainedVersions: KEY_BACKUP_MAX_RETAINED_VERSIONS,
      };
    },
    async getBackup(backupId: string) {
      const found = records.get(backupId);
      if (!found) throw new Error("NOT_FOUND");
      return { ...found };
    },
    async uploadBackup(req: KeyBackupUploadRequest) {
      const ciphertextBytes = Math.max(17, Math.floor((req.ciphertext.length * 3) / 4));
      const record: KeyBackupRecordView = {
        id: req.backupId,
        backupId: req.backupId,
        kid: req.kid,
        deviceId: req.deviceId,
        format: req.format,
        archiveVersion: req.archiveVersion,
        schemaVersion: req.schemaVersion,
        manifestSha256: req.manifestSha256,
        ciphertextBytes,
        createdAt: new Date().toISOString(),
        salt: req.salt,
        iv: req.iv,
        manifestCanonical: req.manifestCanonical,
        ciphertext: req.ciphertext,
      };
      records.set(record.backupId, record);
      latestVersion = Math.max(latestVersion, record.archiveVersion);
      return { backup: { ...record }, prunedBackupIds: [] };
    },
    async deleteBackup(backupId: string) {
      const deleted = records.delete(backupId);
      return { deleted, backupId };
    },
  };

  return {
    client,
    tamperLatestCiphertext() {
      const latest = [...records.values()].sort((a, b) => b.archiveVersion - a.archiveVersion)[0];
      if (!latest) return;
      const flipped = (latest.ciphertext[0] === "A" ? "B" : "A") + latest.ciphertext.slice(1);
      records.set(latest.backupId, { ...latest, ciphertext: flipped });
    },
    getRawSerializedStore() {
      return JSON.stringify([...records.values()]);
    },
    reset() {
      records.clear();
      latestVersion = 0;
    },
  };
}

function errorKeyFor(code: KeyRecoveryOutcomeCode | null) {
  switch (code) {
    case "CONFIRMATION_MISMATCH":
      return "recovery.errorConfirmationMismatch" as const;
    case "WRONG_RECOVERY_KEY":
    case "CHECKSUM_MISMATCH":
    case "INVALID_RECOVERY_KEY":
    case "UNSUPPORTED_PREFIX":
      return "recovery.errorWrongKey" as const;
    case "AUTHENTICATION_FAILED":
    case "TAMPERED_ARCHIVE":
    case "MANIFEST_MISMATCH":
      return "recovery.errorTampered" as const;
    case "ROLLBACK_DETECTED":
      return "recovery.errorRollback" as const;
    case "PASSWORD_RESET_NO_BYPASS":
      return "recovery.errorPasswordResetNoBypass" as const;
    default:
      return null;
  }
}

export function KeyRecoveryFixtureShowcase() {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<KeyRecoverySnapshot | null>(null);
  const [confirmInput, setConfirmInput] = useState("");
  const [restoreInput, setRestoreInput] = useState("");
  const [savedKeyForDrill, setSavedKeyForDrill] = useState<string | null>(null);
  const [serverContainsPlaintext, setServerContainsPlaintext] = useState(false);

  const controllerRef = useRef<KeyRecoveryController | null>(null);
  const serverRef = useRef<InMemoryOpaqueBackupServer | null>(null);
  const deviceSeqRef = useRef(1);

  const attachNewController = useCallback(() => {
    controllerRef.current?.dispose();
    const server = createInMemoryOpaqueServer();
    serverRef.current = server;
    deviceSeqRef.current = 1;

    const controller = new KeyRecoveryController({
      accountId: DEMO_USER_ID,
      activeDeviceId: "dev_initial_1",
      client: server.client,
    });
    controllerRef.current = controller;
    return controller.subscribe((snap) => setSnapshot(snap));
  }, []);

  const handleResetDrill = useCallback(() => {
    setConfirmInput("");
    setRestoreInput("");
    setSavedKeyForDrill(null);
    setServerContainsPlaintext(false);
    attachNewController();
  }, [attachNewController]);

  useEffect(() => {
    const unsub = attachNewController();
    return () => {
      unsub();
      controllerRef.current?.dispose();
    };
  }, [attachNewController]);

  const deviceReplacement: RestoreDeviceReplacementHandler = {
    async createAndReplaceDevice({ previousDeviceId }) {
      deviceSeqRef.current += 1;
      const newDeviceId = `dev_restored_${deviceSeqRef.current}`;
      // Create a genuine new vodozemac WASM Olm account identity (never reusing old ratchet).
      const freshDevice = await OlmAccountDevice.create({ deviceId: newDeviceId });
      return {
        newDeviceId: freshDevice.deviceId,
        revokedDeviceId: previousDeviceId,
      };
    },
  };

  const refreshLeakCheck = () => {
    const raw = serverRef.current?.getRawSerializedStore() ?? "";
    const leaked =
      raw.includes("Backup v1 message") ||
      raw.includes("Post-v1 message") ||
      (savedKeyForDrill !== null && raw.includes(savedKeyForDrill));
    setServerContainsPlaintext(leaked);
  };

  const handleGenerate = async () => {
    const res = await controllerRef.current?.beginSetup();
    if (res && res.ok) {
      setSavedKeyForDrill(res.formattedKey);
      setConfirmInput(res.formattedKey);
      setRestoreInput(res.formattedKey);
    }
  };

  const handleConfirm = async () => {
    await controllerRef.current?.confirmSetup(confirmInput);
  };

  const handleUpload = async (messages: readonly RecoveryArchiveMessage[]) => {
    await controllerRef.current?.createAndUploadBackup(messages);
    refreshLeakCheck();
  };

  const handleTamperV2 = () => {
    serverRef.current?.tamperLatestCiphertext();
    refreshLeakCheck();
  };

  const handleRestore = async (options: {
    key?: string;
    backupId?: string;
    minExpectedVersion?: number;
  }) => {
    await controllerRef.current?.restoreFromBackup({
      enteredRecoveryKey: options.key ?? restoreInput,
      backupId: options.backupId,
      minExpectedVersion: options.minExpectedVersion,
      deviceReplacement,
    });
  };

  const handleResetWithoutKey = async () => {
    await controllerRef.current?.resetEncryptionWithoutRecoveryKey({
      acknowledgePermanentHistoryLoss: true,
      deviceReplacement,
    });
  };

  if (!snapshot) return null;

  const statusText =
    snapshot.phase === "awaiting_confirmation"
      ? t("recovery.statusAwaitingConfirmation")
      : snapshot.phase === "enabled"
        ? t("recovery.statusEnabled")
        : snapshot.phase === "restored"
          ? t("recovery.statusRestored")
          : snapshot.phase === "reset_history_lost"
            ? t("recovery.statusResetHistoryLost")
            : snapshot.phase === "storage_unavailable"
              ? t("recovery.statusStorageUnavailable")
              : t("recovery.statusUnconfigured");

  const errKey = errorKeyFor(snapshot.lastErrorCode);
  const v1Summary = snapshot.versions.find((v) => v.archiveVersion === 1);

  return (
    <section
      className={surface.card}
      aria-labelledby="key-recovery-fixture-title"
      data-testid="key-recovery-fixture"
    >
      <div className="u-stack">
        <h2 className={surface.cardTitle} id="key-recovery-fixture-title">
          {t("recovery.fixtureTitle")}
        </h2>
        <p className={surface.cardDescription}>{t("recovery.fixtureDescription")}</p>

        <ul className="u-small u-muted" data-testid="recovery-disclosures">
          <li>{t("recovery.disclosureNoServerKey")}</li>
          <li>{t("recovery.disclosurePasswordReset")}</li>
          <li>{t("recovery.disclosureKeyLoss")}</li>
        </ul>

        <dl className="u-small" data-testid="recovery-status-meta">
          <div>
            <dt>{t("recovery.activeDeviceLabel")}</dt>
            <dd data-testid="recovery-active-device" style={{ overflowWrap: "anywhere" }}>
              {snapshot.activeDeviceId}
            </dd>
          </div>
          <div>
            <dt>{t("recovery.revokedDevicesLabel")}</dt>
            <dd data-testid="recovery-revoked-devices" style={{ overflowWrap: "anywhere" }}>
              {snapshot.revokedDeviceIds.length > 0 ? snapshot.revokedDeviceIds.join(", ") : "—"}
            </dd>
          </div>
          <div>
            <dt>{t("recovery.versionsLabel")}</dt>
            <dd
              data-testid="recovery-version-count"
              data-server-leaked={String(serverContainsPlaintext)}
              style={{ overflowWrap: "anywhere" }}
            >
              {snapshot.versions.map((v) => `v${v.archiveVersion}`).join(", ") || "0"}
            </dd>
          </div>
        </dl>

        <p
          className={surface.badge}
          data-testid="recovery-phase-badge"
          data-phase={snapshot.phase}
          style={{ whiteSpace: "normal", overflowWrap: "anywhere", maxWidth: "100%" }}
        >
          {statusText}
        </p>

        {snapshot.oneTimeDisplayKey ? (
          <div className={styles.controlsCard} data-testid="recovery-onetime-key-panel">
            <p className={surface.cardTitle}>{t("recovery.oneTimeKeyHeading")}</p>
            <code
              data-testid="recovery-generated-key"
              style={{ wordBreak: "break-all", display: "block" }}
            >
              {snapshot.oneTimeDisplayKey}
            </code>
            <label className="u-small" htmlFor="recovery-confirm-input">
              {t("recovery.confirmInputLabel")}
            </label>
            <input
              id="recovery-confirm-input"
              className={surface.input}
              value={confirmInput}
              placeholder={t("recovery.confirmInputPlaceholder")}
              onChange={(e) => setConfirmInput(e.target.value)}
            />
          </div>
        ) : null}

        {errKey ? (
          <p
            className={styles.composerError}
            role="alert"
            data-testid="recovery-error-banner"
            data-error-code={snapshot.lastErrorCode ?? ""}
          >
            {t(errKey)}
          </p>
        ) : null}

        <div className={styles.controlsGrid}>
          <ActionButton variant="primary" onClick={() => void handleGenerate()}>
            {t("recovery.btnGenerateKey")}
          </ActionButton>
          <ActionButton
            variant="secondary"
            disabled={snapshot.phase !== "awaiting_confirmation"}
            onClick={() => void handleConfirm()}
          >
            {t("recovery.btnConfirmKey")}
          </ActionButton>
          <ActionButton
            variant="secondary"
            disabled={!snapshot.backupEnabled}
            onClick={() => void handleUpload(SAMPLE_V1_MESSAGES)}
          >
            {t("recovery.btnBackupV1")}
          </ActionButton>
          <ActionButton
            variant="secondary"
            disabled={!snapshot.backupEnabled || snapshot.latestVersion < 1}
            onClick={() => void handleUpload(SAMPLE_V2_MESSAGES)}
          >
            {t("recovery.btnBackupV2")}
          </ActionButton>
          <ActionButton
            variant="secondary"
            disabled={snapshot.latestVersion < 2}
            onClick={handleTamperV2}
          >
            {t("recovery.btnTamperV2")}
          </ActionButton>
          <ActionButton
            variant="secondary"
            disabled={snapshot.versions.length === 0}
            onClick={() => void handleRestore({})}
          >
            {t("recovery.btnRestoreLatest")}
          </ActionButton>
          <ActionButton
            variant="secondary"
            disabled={!v1Summary}
            onClick={() => void handleRestore({ backupId: v1Summary?.backupId })}
          >
            {t("recovery.btnRestoreLastGood")}
          </ActionButton>
          <ActionButton
            variant="secondary"
            disabled={snapshot.versions.length === 0}
            onClick={() =>
              void handleRestore({
                key: "ERK1-1111-1111-1111-1111-1111-1111-1111-1111-1111-1111-1111-1111-1111",
              })
            }
          >
            {t("recovery.btnTestWrongKey")}
          </ActionButton>
          <ActionButton
            variant="secondary"
            disabled={!v1Summary}
            onClick={() =>
              void handleRestore({
                backupId: v1Summary?.backupId,
                minExpectedVersion: 2,
              })
            }
          >
            {t("recovery.btnTestRollback")}
          </ActionButton>
          <ActionButton variant="ghost" onClick={() => void handleResetWithoutKey()}>
            {t("recovery.btnResetLostKey")}
          </ActionButton>
          <ActionButton variant="ghost" onClick={handleResetDrill}>
            {t("recovery.btnResetFixture")}
          </ActionButton>
        </div>

        <label className="u-small" htmlFor="recovery-restore-input">
          {t("recovery.restoreInputLabel")}
        </label>
        <input
          id="recovery-restore-input"
          className={surface.input}
          value={restoreInput}
          placeholder={t("recovery.confirmInputPlaceholder")}
          onChange={(e) => setRestoreInput(e.target.value)}
        />

        {snapshot.restoredMessages.length > 0 ? (
          <div data-testid="recovery-restored-list">
            <h3 className={surface.cardTitle}>
              {t("recovery.restoredHistoryHeading", { count: snapshot.restoredMessages.length })}
            </h3>
            <ul className="u-small">
              {snapshot.restoredMessages.map((m) => (
                <li key={m.messageId} data-testid={`restored-msg-${m.messageId}`}>
                  {m.plaintext}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}
