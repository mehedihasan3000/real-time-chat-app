import { describe, expect, it } from "vitest";

import {
  KEY_BACKUP_ARCHIVE_FORMAT,
  KEY_BACKUP_MAX_RETAINED_VERSIONS,
  validateKeyBackupUploadRequest,
} from "@chat/contracts";
import {
  RECOVERY_KEY_BYTES,
  confirmRecoveryKey,
  decodeBase58,
  encodeBase58,
  formatRecoveryKey,
  generateRecoveryKey,
  openRecoveryArchive,
  parseRecoveryKey,
  sealRecoveryArchive,
  type RecoveryArchiveMessage,
} from "@chat/crypto";

import { MemoryKeyBackupStore } from "../../apps/api/src/key-backup/store.js";
import {
  KeyRecoveryController,
  type KeyBackupClient,
} from "../../apps/web/src/features/recovery/index.js";

const SAMPLE_MESSAGES: RecoveryArchiveMessage[] = [
  {
    messageId: "msg_1",
    conversationId: "conv_1",
    seq: 1,
    senderUserId: "usr_bob",
    senderDeviceId: "dev_bob_1",
    committedAt: "2026-12-01T08:00:00.000Z",
    plaintext: "First encrypted message — বাংলা টেক্সট ✨",
  },
  {
    messageId: "msg_2",
    conversationId: "conv_1",
    seq: 2,
    senderUserId: "usr_alice",
    senderDeviceId: "dev_alice_1",
    committedAt: "2026-12-01T08:05:00.000Z",
    plaintext: "Second message in v1 archive",
  },
];

describe("P2-17 unit/property — 256-bit recovery key & AES-256-GCM archive format (DEC-003)", () => {
  it("property: base58 & 256-bit recovery key generation, formatting, checksum, and typo rejection hold across 25 random keys", async () => {
    const kids = new Set<string>();
    for (let i = 0; i < 25; i += 1) {
      const generated = await generateRecoveryKey();
      expect(generated.rawKey.length).toBe(RECOVERY_KEY_BYTES);
      expect(generated.formatted.startsWith("ERK1-")).toBe(true);
      expect(generated.kid.startsWith("rkid_")).toBe(true);
      kids.add(generated.kid);

      // Base58 round-trip preserves exact bytes including leading zero bytes.
      const rt = decodeBase58(encodeBase58(generated.rawKey));
      expect(rt).toEqual(generated.rawKey);

      // Whitespace/hyphen-tolerant parse and confirm succeed.
      const parsed = await parseRecoveryKey(generated.formatted.replace(/-/g, " "));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.value.rawKey).toEqual(generated.rawKey);
        expect(parsed.value.kid).toBe(generated.kid);
      }
      expect(await confirmRecoveryKey(generated.formatted, generated.formatted)).toBe(true);

      // Single-character mutation anywhere in the body fails checksum!
      const lastChar = generated.formatted[generated.formatted.length - 1]!;
      const replacement = lastChar === "2" ? "3" : "2";
      const mutated = generated.formatted.slice(0, -1) + replacement;
      const badParse = await parseRecoveryKey(mutated);
      expect(badParse.ok).toBe(false);
      if (!badParse.ok) {
        expect(badParse.code).toBe("CHECKSUM_MISMATCH");
      }
      expect(await confirmRecoveryKey(generated.formatted, mutated)).toBe(false);
    }
    expect(kids.size).toBe(25);

    // Leading zero bytes round-trip cleanly.
    const zeroPrefixed = new Uint8Array(RECOVERY_KEY_BYTES);
    zeroPrefixed[31] = 0x7f;
    const formattedZero = await formatRecoveryKey(zeroPrefixed);
    const parsedZero = await parseRecoveryKey(formattedZero.formatted);
    expect(parsedZero.ok && parsedZero.value.rawKey).toEqual(zeroPrefixed);
  });

  it("seals and opens AES-256-GCM + HKDF-SHA-256 archive with authenticated manifest AAD and zero server plaintext", async () => {
    const key = await generateRecoveryKey();
    const sealed = await sealRecoveryArchive({
      recoveryKey: key.rawKey,
      userId: "usr_alice",
      deviceId: "dev_alice_1",
      archiveVersion: 1,
      messages: SAMPLE_MESSAGES,
      now: new Date("2026-12-01T10:00:00.000Z"),
    });
    expect(sealed.ok).toBe(true);
    if (!sealed.ok) throw new Error("seal failed");

    // Contract validation accepts the opaque upload request and confirms ZERO plaintext or key leakage.
    const validated = validateKeyBackupUploadRequest(sealed.value.uploadRequest);
    expect(validated.ok).toBe(true);
    const wireJson = JSON.stringify(sealed.value.uploadRequest);
    expect(wireJson).not.toContain("First encrypted message");
    expect(wireJson).not.toContain("বাংলা টেক্সট");
    expect(wireJson).not.toContain(key.formatted);

    // Valid open succeeds and restores exact Unicode messages.
    const opened = await openRecoveryArchive({
      recoveryKey: key.rawKey,
      archive: sealed.value.uploadRequest,
      expectedUserId: "usr_alice",
      minExpectedVersion: 1,
    });
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.value.messages).toEqual(SAMPLE_MESSAGES);
      expect(opened.value.manifest.archiveVersion).toBe(1);
    }

    // Wrong recovery key fails closed.
    const wrongKey = await generateRecoveryKey();
    const wrongOpen = await openRecoveryArchive({
      recoveryKey: wrongKey.rawKey,
      archive: sealed.value.uploadRequest,
      expectedUserId: "usr_alice",
    });
    expect(wrongOpen.ok).toBe(false);
    if (!wrongOpen.ok) expect(wrongOpen.code).toBe("WRONG_RECOVERY_KEY");

    // Tampered ciphertext fails GCM authentication tag!
    const tamperedCt = {
      ...sealed.value.uploadRequest,
      ciphertext:
        (sealed.value.uploadRequest.ciphertext[0] === "A" ? "B" : "A") +
        sealed.value.uploadRequest.ciphertext.slice(1),
    };
    const tamperedOpen = await openRecoveryArchive({
      recoveryKey: key.rawKey,
      archive: tamperedCt,
      expectedUserId: "usr_alice",
    });
    expect(tamperedOpen.ok).toBe(false);
    if (!tamperedOpen.ok) expect(tamperedOpen.code).toBe("AUTHENTICATION_FAILED");

    // Tampered manifest AAD fails manifest checksum / authentication!
    const tamperedManifest = {
      ...sealed.value.uploadRequest,
      manifestCanonical:
        (sealed.value.uploadRequest.manifestCanonical[0] === "A" ? "B" : "A") +
        sealed.value.uploadRequest.manifestCanonical.slice(1),
    };
    const tamperedManifestOpen = await openRecoveryArchive({
      recoveryKey: key.rawKey,
      archive: tamperedManifest,
      expectedUserId: "usr_alice",
    });
    expect(tamperedManifestOpen.ok).toBe(false);
    if (!tamperedManifestOpen.ok) expect(tamperedManifestOpen.code).toBe("TAMPERED_ARCHIVE");

    // Rollback (archiveVersion < minExpectedVersion) fails closed!
    const rollbackOpen = await openRecoveryArchive({
      recoveryKey: key.rawKey,
      archive: sealed.value.uploadRequest,
      expectedUserId: "usr_alice",
      minExpectedVersion: 2,
    });
    expect(rollbackOpen.ok).toBe(false);
    if (!rollbackOpen.ok) expect(rollbackOpen.code).toBe("ROLLBACK_DETECTED");

    // Wrong account userId fails closed!
    const wrongUserOpen = await openRecoveryArchive({
      recoveryKey: key.rawKey,
      archive: sealed.value.uploadRequest,
      expectedUserId: "usr_mallory",
    });
    expect(wrongUserOpen.ok).toBe(false);
    if (!wrongUserOpen.ok) expect(wrongUserOpen.code).toBe("USER_MISMATCH");

    // Rejects forbidden protocol-state / secret fields in upload contract!
    const forbiddenUpload = validateKeyBackupUploadRequest({
      ...sealed.value.uploadRequest,
      recoveryKey: key.formatted,
    });
    expect(forbiddenUpload.ok).toBe(false);
  });

  it("enforces monotonic versioning, rollback rejection, and last-good retention in MemoryKeyBackupStore", async () => {
    const store = new MemoryKeyBackupStore({ maxRetainedVersions: 3 });
    const key = await generateRecoveryKey();

    for (let v = 1; v <= 4; v += 1) {
      const sealed = await sealRecoveryArchive({
        recoveryKey: key.rawKey,
        userId: "usr_alice",
        deviceId: "dev_alice_1",
        archiveVersion: v,
        messages: SAMPLE_MESSAGES,
      });
      expect(sealed.ok).toBe(true);
      if (!sealed.ok) throw new Error("seal failed");
      const res = await store.upload(
        "usr_alice",
        sealed.value.uploadRequest,
        sealed.value.ciphertextBytes,
      );
      expect(res.ok).toBe(true);
      if (v === 4 && res.ok) {
        expect(res.prunedBackupIds).toHaveLength(1);
      }
    }

    const listed = await store.listOwn("usr_alice");
    expect(listed.items.map((i) => i.archiveVersion)).toEqual([4, 3, 2]);
    expect(listed.latestVersion).toBe(4);

    // Attempting to upload a rolled-back archiveVersion (v3 < latest v4) is rejected!
    const rollbackSealed = await sealRecoveryArchive({
      recoveryKey: key.rawKey,
      userId: "usr_alice",
      deviceId: "dev_alice_1",
      archiveVersion: 3,
      messages: SAMPLE_MESSAGES,
    });
    expect(rollbackSealed.ok).toBe(true);
    if (!rollbackSealed.ok) throw new Error("seal failed");
    const rollbackRes = await store.upload(
      "usr_alice",
      rollbackSealed.value.uploadRequest,
      rollbackSealed.value.ciphertextBytes,
    );
    expect(rollbackRes).toEqual({ ok: false, code: "VERSION_ROLLBACK", latestVersion: 4 });
  });

  it("enforces confirmation-before-enable, storage-unavailable, password-reset non-bypass, unrecoverable key-loss reset, and ERR-003 account isolation in KeyRecoveryController", async () => {
    const store = new MemoryKeyBackupStore();
    const client: KeyBackupClient = {
      async listBackups() {
        const res = await store.listOwn("usr_alice");
        return {
          items: res.items.map((r) => ({
            id: r.backupId,
            backupId: r.backupId,
            kid: r.kid,
            deviceId: r.deviceId,
            format: KEY_BACKUP_ARCHIVE_FORMAT,
            archiveVersion: r.archiveVersion,
            schemaVersion: 1,
            manifestSha256: r.manifestSha256,
            ciphertextBytes: r.ciphertextBytes,
            createdAt: r.createdAt,
          })),
          latestVersion: res.latestVersion,
          maxRetainedVersions: KEY_BACKUP_MAX_RETAINED_VERSIONS,
        };
      },
      async getBackup(backupId) {
        const rec = await store.getOwn("usr_alice", backupId);
        if (!rec) throw new Error("NOT_FOUND");
        return { ...rec, id: rec.backupId };
      },
      async uploadBackup(req) {
        const res = await store.upload("usr_alice", req, Math.max(17, req.ciphertext.length));
        if (!res.ok) throw new Error(res.code);
        return {
          backup: { ...res.record, id: res.record.backupId },
          prunedBackupIds: res.prunedBackupIds,
        };
      },
      async deleteBackup(backupId) {
        return { deleted: await store.deleteOwn("usr_alice", backupId), backupId };
      },
    };

    const controller = new KeyRecoveryController({
      accountId: "usr_alice",
      activeDeviceId: "dev_alice_1",
      client,
    });

    // Cannot upload before generating & confirming recovery key.
    const unconfirmedUpload = await controller.createAndUploadBackup(SAMPLE_MESSAGES);
    expect(unconfirmedUpload.ok).toBe(false);

    const setup = await controller.beginSetup();
    expect(setup.ok).toBe(true);
    if (!setup.ok) throw new Error("setup failed");
    expect(controller.getSnapshot().oneTimeDisplayKey).toBe(setup.formattedKey);

    // Wrong confirmation keeps backup disabled.
    const badConfirm = await controller.confirmSetup("ERK1-wrong");
    expect(badConfirm.ok).toBe(false);
    expect(controller.getSnapshot().backupEnabled).toBe(false);

    // Correct confirmation enables backup and clears one-time key display.
    const goodConfirm = await controller.confirmSetup(setup.formattedKey);
    expect(goodConfirm.ok).toBe(true);
    expect(controller.getSnapshot().backupEnabled).toBe(true);
    expect(controller.getSnapshot().oneTimeDisplayKey).toBeNull();

    // Password reset cannot bypass recovery key.
    expect(controller.rejectPasswordResetHistoryRecovery()).toEqual({
      ok: false,
      code: "PASSWORD_RESET_NO_BYPASS",
    });

    // Storage unavailable blocks backup/restore fail-closed.
    controller.setStorageAvailable(false);
    expect((await controller.createAndUploadBackup(SAMPLE_MESSAGES)).ok).toBe(false);
    controller.setStorageAvailable(true);

    // Unrecoverable key loss requires explicit permanent-history-loss acknowledgement.
    const noAck = await controller.resetEncryptionWithoutRecoveryKey({
      acknowledgePermanentHistoryLoss: false,
      deviceReplacement: {
        async createAndReplaceDevice({ previousDeviceId }) {
          return { newDeviceId: "dev_alice_2", revokedDeviceId: previousDeviceId };
        },
      },
    });
    expect(noAck).toEqual({ ok: false, code: "HISTORY_LOSS_ACK_REQUIRED" });

    const withAck = await controller.resetEncryptionWithoutRecoveryKey({
      acknowledgePermanentHistoryLoss: true,
      deviceReplacement: {
        async createAndReplaceDevice({ previousDeviceId }) {
          return { newDeviceId: "dev_alice_2", revokedDeviceId: previousDeviceId };
        },
      },
    });
    expect(withAck).toEqual({
      ok: true,
      newDeviceId: "dev_alice_2",
      revokedDeviceId: "dev_alice_1",
    });
    expect(controller.getSnapshot().phase).toBe("reset_history_lost");

    // ERR-003 account switch wipes all state immediately.
    controller.switchAccount("usr_bob", "dev_bob_1");
    expect(controller.getSnapshot().accountId).toBe("usr_bob");
    expect(controller.getSnapshot().backupEnabled).toBe(false);
    expect(controller.getSnapshot().revokedDeviceIds).toEqual([]);
    controller.dispose();
  });
});
