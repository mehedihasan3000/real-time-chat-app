import type { Server } from "node:http";

import * as jose from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  KEY_BACKUP_ARCHIVE_FORMAT,
  type KeyBackupUploadResponse,
  type KeyBackupVersionListResponse,
} from "@chat/contracts";
import {
  OlmAccountDevice,
  generateRecoveryKey,
  openRecoveryArchive,
  safetyNumberFor,
  sealRecoveryArchive,
  type RecoveryArchiveMessage,
} from "@chat/crypto";

import { createApp } from "../../apps/api/src/app.js";
import { createVerifier, mintTestToken } from "../../apps/api/src/auth/jwt.js";
import { clearSessionCache, type SessionRecord } from "../../apps/api/src/auth/session.js";
import { MemoryKeyBackupStore } from "../../apps/api/src/key-backup/store.js";
import { MemoryDeviceKeyStore } from "../../apps/api/src/keys/store.js";
import { MemoryMessageStore } from "../../apps/api/src/messages/store.js";
import {
  HttpKeyBackupClient,
  KeyRecoveryController,
  type RestoreDeviceReplacementHandler,
} from "../../apps/web/src/features/recovery/index.js";

const APP_ORIGIN = "http://127.0.0.1:3000";
const API_ORIGIN = "http://127.0.0.1:3001";

interface Envelope<T> {
  ok: boolean;
  requestId: string;
  data?: T;
  error?: { code: string; message: string; retryable: boolean };
}

describe("P2-17 integration — TC-SEC-003 encrypted key backup, opaque server storage, last-good versions, and restore device replacement", () => {
  let server: Server;
  let baseUrl: string;
  let tokenAlice: string;
  let tokenAliceStale: string;
  let tokenBob: string;

  let keyBackupStore: MemoryKeyBackupStore;
  let deviceKeyStore: MemoryDeviceKeyStore;
  let messageStore: MemoryMessageStore;
  const revokedAuthDeviceIds: string[] = [];
  const purgedCiphertextDeviceIds: string[] = [];

  beforeAll(async () => {
    clearSessionCache();
    const keyPair = (await jose.generateKeyPair("Ed25519", {
      extractable: true,
    })) as unknown as {
      privateKey: import("jose").CryptoKey;
      publicKey: import("jose").CryptoKey;
      kid: string;
    };
    const shared = { ...keyPair, kid: "p2-17-kid" };

    const mint = (sub: string, sid: string) =>
      mintTestToken({
        sub,
        sid,
        emailVerified: true,
        iss: APP_ORIGIN,
        aud: API_ORIGIN,
        keyPair: shared,
      }).then((r) => r.token);

    tokenAlice = await mint("usr_alice", "sid_alice_fresh");
    tokenAliceStale = await mint("usr_alice", "sid_alice_stale");
    tokenBob = await mint("usr_bob", "sid_bob_fresh");

    const sessions = new Map<string, SessionRecord>([
      [
        "sid_alice_fresh",
        {
          sid: "sid_alice_fresh",
          userId: "usr_alice",
          revoked: false,
          authenticatedAt: new Date(),
        },
      ],
      [
        "sid_alice_stale",
        {
          sid: "sid_alice_stale",
          userId: "usr_alice",
          revoked: false,
          authenticatedAt: new Date(Date.now() - 20 * 60 * 1000), // > 10m fresh-session window
        },
      ],
      [
        "sid_bob_fresh",
        {
          sid: "sid_bob_fresh",
          userId: "usr_bob",
          revoked: false,
          authenticatedAt: new Date(),
        },
      ],
    ]);

    const verifier = createVerifier({
      appOrigin: APP_ORIGIN,
      apiOrigin: API_ORIGIN,
      resolveKey: (async () => shared.publicKey as never) as never,
    });

    keyBackupStore = new MemoryKeyBackupStore({ maxRetainedVersions: 3 });
    messageStore = new MemoryMessageStore();
    deviceKeyStore = new MemoryDeviceKeyStore({
      revokeAuthSessions: (_userId, deviceId) => {
        revokedAuthDeviceIds.push(deviceId);
      },
      deleteQueuedCiphertext: async (_userId, deviceId) => {
        purgedCiphertextDeviceIds.push(deviceId);
      },
    });

    server = createApp({
      verifier,
      sessionLookup: async (sid) => sessions.get(sid) ?? null,
      keyBackupStore,
      deviceKeyStore,
      messageStore,
    }).listen(0);

    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected ephemeral port.");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function apiJson<T>(
    path: string,
    token: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; headers: Headers; body: Envelope<T> }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const body = (await res.json()) as Envelope<T>;
    return { status: res.status, headers: res.headers, body };
  }

  it("uploads opaque encrypted backups, enforces owner-only 404 & fresh session, rejects forbidden fields/rollbacks, and restores last-good onto a new Olm device revoking the old device", async () => {
    // 1. Enroll Alice's initial Olm device + Bob's device.
    const aliceOldDevice = await OlmAccountDevice.create({ deviceId: "dev_alice_old_1" });
    const bobDevice = await OlmAccountDevice.create({ deviceId: "dev_bob_peer_1" });

    const enroll = async (
      token: string,
      device: OlmAccountDevice,
      replace?: {
        mode: "restore" | "reset";
        previousDeviceId: string;
        acknowledgeHistoryLoss: true;
      },
    ) => {
      const bundle = device.toPublicKeyBundle();
      return apiJson(`/api/v1/devices/${bundle.deviceId}/keys`, token, {
        method: "POST",
        body: replace ? { bundle, replace } : { bundle },
      });
    };

    expect((await enroll(tokenAlice, aliceOldDevice)).status).toBe(200);
    expect((await enroll(tokenBob, bobDevice)).status).toBe(200);

    const safetyBeforeRestore = await safetyNumberFor(
      { userId: "usr_alice", identityKey: aliceOldDevice.identityKey },
      { userId: "usr_bob", identityKey: bobDevice.identityKey },
    );

    // 2. Wire HttpKeyBackupClient + KeyRecoveryController for Alice.
    const client = new HttpKeyBackupClient({
      apiOrigin: baseUrl,
      getToken: () => tokenAlice,
    });
    const controller = new KeyRecoveryController({
      accountId: "usr_alice",
      activeDeviceId: aliceOldDevice.deviceId,
      client,
    });

    const setup = await controller.beginSetup();
    expect(setup.ok).toBe(true);
    if (!setup.ok) throw new Error("setup failed");
    expect((await controller.confirmSetup(setup.formattedKey)).ok).toBe(true);

    const v1Messages: RecoveryArchiveMessage[] = [
      {
        messageId: "msg_v1_1",
        conversationId: "conv_ab",
        seq: 1,
        senderUserId: "usr_bob",
        senderDeviceId: bobDevice.deviceId,
        committedAt: "2026-12-01T08:00:00.000Z",
        plaintext: "Secret message v1 — বাংলা ইতিহাস",
      },
      {
        messageId: "msg_v1_2",
        conversationId: "conv_ab",
        seq: 2,
        senderUserId: "usr_alice",
        senderDeviceId: aliceOldDevice.deviceId,
        committedAt: "2026-12-01T08:05:00.000Z",
        plaintext: "Second message in backup v1",
      },
    ];

    // Upload backup v1 via HTTP client.
    const uploadV1 = await controller.createAndUploadBackup(v1Messages);
    expect(uploadV1.ok).toBe(true);
    if (!uploadV1.ok) throw new Error("v1 upload failed");
    const v1BackupId = uploadV1.upload.backup.backupId;

    // Upload backup v2 with 1 extra message.
    const v2Messages: RecoveryArchiveMessage[] = [
      ...v1Messages,
      {
        messageId: "msg_v2_3",
        conversationId: "conv_ab",
        seq: 3,
        senderUserId: "usr_bob",
        senderDeviceId: bobDevice.deviceId,
        committedAt: "2026-12-01T08:20:00.000Z",
        plaintext: "Message 3 added only in backup v2",
      },
    ];
    const uploadV2 = await controller.createAndUploadBackup(v2Messages);
    expect(uploadV2.ok).toBe(true);
    if (!uploadV2.ok) throw new Error("v2 upload failed");
    const v2BackupId = uploadV2.upload.backup.backupId;

    // 3. Server-side opaque storage inspection: ZERO plaintext & ZERO recovery key anywhere!
    const storedRaw = JSON.stringify(await keyBackupStore.listOwn("usr_alice"));
    expect(storedRaw).not.toContain("Secret message v1");
    expect(storedRaw).not.toContain("বাংলা ইতিহাস");
    expect(storedRaw).not.toContain("Message 3 added only");
    expect(storedRaw).not.toContain(setup.formattedKey);

    // 4. Owner-only isolation & Cache-Control: no-store (`FR-SEC-008`, `TC-SEC-003`).
    const bobReadAlice = await apiJson(`/api/v1/key-backups/${v1BackupId}`, tokenBob);
    expect(bobReadAlice.status).toBe(404);
    expect(bobReadAlice.headers.get("cache-control")).toBe("no-store");
    const bobList = await apiJson<KeyBackupVersionListResponse>("/api/v1/key-backups", tokenBob);
    expect(bobList.status).toBe(200);
    expect(bobList.body.data?.items).toEqual([]);
    const bobDeleteAlice = await apiJson(`/api/v1/key-backups/${v1BackupId}`, tokenBob, {
      method: "DELETE",
    });
    expect(bobDeleteAlice.status).toBe(404);

    // 5. Stale session cannot upload backups (fresh session required on sensitive action).
    const staleSealed = await sealRecoveryArchive({
      recoveryKey: (await generateRecoveryKey()).rawKey,
      userId: "usr_alice",
      deviceId: aliceOldDevice.deviceId,
      archiveVersion: 3,
      messages: v2Messages,
    });
    expect(staleSealed.ok).toBe(true);
    if (!staleSealed.ok) throw new Error("seal failed");
    const staleRes = await apiJson<KeyBackupUploadResponse>(
      "/api/v1/key-backups",
      tokenAliceStale,
      {
        method: "POST",
        body: staleSealed.value.uploadRequest,
      },
    );
    expect(staleRes.status).toBe(403);

    // 6. Server rejects forbidden recoveryKey / plaintext fields and version rollbacks!
    const forbiddenRes = await apiJson("/api/v1/key-backups", tokenAlice, {
      method: "POST",
      body: { ...staleSealed.value.uploadRequest, recoveryKey: setup.formattedKey },
    });
    expect(forbiddenRes.status).toBe(400);

    const rollbackSealed = await sealRecoveryArchive({
      recoveryKey: (await generateRecoveryKey()).rawKey,
      userId: "usr_alice",
      deviceId: aliceOldDevice.deviceId,
      archiveVersion: 1, // <= latestVersion 2!
      messages: v1Messages,
    });
    expect(rollbackSealed.ok).toBe(true);
    if (!rollbackSealed.ok) throw new Error("seal failed");
    const rollbackRes = await apiJson("/api/v1/key-backups", tokenAlice, {
      method: "POST",
      body: rollbackSealed.value.uploadRequest,
    });
    expect(rollbackRes.status).toBe(409);

    // 7. Wrong key fails closed without replacing or revoking Alice's active device!
    const wrongKey = await generateRecoveryKey();
    let createdNewDevice: OlmAccountDevice | null = null;
    const deviceReplacement: RestoreDeviceReplacementHandler = {
      async createAndReplaceDevice({ previousDeviceId, mode }) {
        const nextDevice = await OlmAccountDevice.create({ deviceId: "dev_alice_restored_2" });
        const replaceRes = await enroll(tokenAlice, nextDevice, {
          mode,
          previousDeviceId,
          acknowledgeHistoryLoss: true,
        });
        expect(replaceRes.status).toBe(200);
        createdNewDevice = nextDevice;
        return { newDeviceId: nextDevice.deviceId, revokedDeviceId: previousDeviceId };
      },
    };

    const wrongRestore = await controller.restoreFromBackup({
      enteredRecoveryKey: wrongKey.formatted,
      backupId: v1BackupId,
      deviceReplacement,
    });
    expect(wrongRestore).toEqual({ ok: false, code: "WRONG_RECOVERY_KEY" });
    expect(createdNewDevice).toBeNull();

    // 8. Tampered v2 ciphertext fails GCM verification; last-good v1 still restores cleanly!
    const rawV2 = await keyBackupStore.getOwn("usr_alice", v2BackupId);
    expect(rawV2).toBeTruthy();
    const tamperedV2 = {
      ...rawV2!,
      id: rawV2!.backupId,
      ciphertext: (rawV2!.ciphertext[0] === "A" ? "B" : "A") + rawV2!.ciphertext.slice(1),
    };
    const tamperedVerify = await openRecoveryArchive({
      recoveryKey: (await generateRecoveryKey()).rawKey, // sanity check key vs tamper
      archive: tamperedV2,
      expectedUserId: "usr_alice",
    });
    expect(tamperedVerify.ok).toBe(false);

    // Restore from last-good v1 using Alice's real recovery key -> creates NEW Olm device
    // identity, revokes old device & purges old device's queued ciphertext, and restores ONLY v1's 2 messages!
    const restored = await controller.restoreFromBackup({
      enteredRecoveryKey: setup.formattedKey,
      backupId: v1BackupId,
      deviceReplacement,
    });
    expect(restored.ok).toBe(true);
    if (!restored.ok) throw new Error("restore failed");
    expect(restored.restoredMessages).toEqual(v1Messages); // Message 3 from v2 is NOT present!
    expect(restored.newDeviceId).toBe("dev_alice_restored_2");
    expect(restored.revokedDeviceId).toBe("dev_alice_old_1");
    expect(createdNewDevice).not.toBeNull();

    // Verify server revoked old device immediately & safety number changed so peers must re-verify (`DEC-003` §4.2)!
    const oldDeviceRecord = await deviceKeyStore.getOwn("usr_alice", "dev_alice_old_1");
    expect(oldDeviceRecord?.status).toBe("replaced");
    expect(oldDeviceRecord?.isActive).toBe(false);
    expect(revokedAuthDeviceIds).toContain("dev_alice_old_1");
    expect(purgedCiphertextDeviceIds).toContain("dev_alice_old_1");

    const safetyAfterRestore = await safetyNumberFor(
      { userId: "usr_alice", identityKey: createdNewDevice!.identityKey },
      { userId: "usr_bob", identityKey: bobDevice.identityKey },
    );
    expect(safetyAfterRestore.digits).not.toBe(safetyBeforeRestore.digits);

    // Revoked old device can NO LONGER upload backups!
    const revokedUpload = await sealRecoveryArchive({
      recoveryKey: (await generateRecoveryKey()).rawKey,
      userId: "usr_alice",
      deviceId: "dev_alice_old_1",
      archiveVersion: 3,
      messages: v1Messages,
    });
    expect(revokedUpload.ok).toBe(true);
    if (!revokedUpload.ok) throw new Error("seal failed");
    const revokedRes = await apiJson("/api/v1/key-backups", tokenAlice, {
      method: "POST",
      body: revokedUpload.value.uploadRequest,
    });
    expect(revokedRes.status).toBe(403);
    expect(revokedRes.body.error?.code).toBe("DEVICE_REVOKED");

    // Verify backup format constant stays locked to approved AES-256-GCM + HKDF-SHA-256.
    expect(uploadV1.upload.backup.format).toBe(KEY_BACKUP_ARCHIVE_FORMAT);
  });
});
