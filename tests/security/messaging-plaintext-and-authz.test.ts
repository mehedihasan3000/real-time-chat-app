import { randomUUID } from "node:crypto";
import type { Server } from "node:http";

import * as jose from "jose";
import { io as socketClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  MESSAGE_ALLOWED_PROTOCOL_VERSION,
  MESSAGE_SCHEMA_VERSION,
  SOCKET_NAMESPACE,
  SOCKET_SUBSCRIBE_EVENT,
  type ConversationDetailResponse,
  type HistoryPageResponse,
  type KeyBackupRecordView,
  type KeyBackupUploadResponse,
  type MessageSendResponse,
  type SubmitMessageReceiptResponse,
} from "@chat/contracts";
import {
  KNOWN_DOWNGRADED_PROTOCOL_VERSIONS,
  OlmAccountDevice,
  base64UrlDecode,
  base64UrlEncode,
  createInMemoryIdbFactory,
  createSharedFakeLockManager,
  decryptReceivedEnvelope,
  generateRecoveryKey,
  openRecoveryArchive,
  sealRecoveryArchive,
} from "@chat/crypto";

import { createApp } from "../../apps/api/src/app.js";
import { createVerifier, mintTestToken } from "../../apps/api/src/auth/jwt.js";
import { clearSessionCache, type SessionRecord } from "../../apps/api/src/auth/session.js";
import { MemoryBlockStore } from "../../apps/api/src/blocks/store.js";
import { MemoryConversationStore } from "../../apps/api/src/conversations/store.js";
import { MemoryKeyBackupStore } from "../../apps/api/src/key-backup/store.js";
import { MemoryDeviceKeyStore } from "../../apps/api/src/keys/store.js";
import { MemoryMessageStore } from "../../apps/api/src/messages/store.js";
import { InMemoryPresenceStore } from "../../apps/api/src/presence/store.js";
import { MemoryProfileStore } from "../../apps/api/src/profiles/store.js";
import { MemoryReceiptStore } from "../../apps/api/src/receipts/store.js";
import {
  createLiveMessagePublisher,
  createSocketServer,
  publishMessageReceipt,
} from "../../apps/api/src/socket/index.js";
import { MessageSendClient, prepareEncryptedSend } from "../../apps/web/src/features/chat/index.js";
import {
  EncryptedIndexedDbOutboxStorageAdapter,
  SendOutboxCoordinator,
} from "../../apps/web/src/lib/outbox/index.js";

const APP_ORIGIN = "http://127.0.0.1:3000";
const API_ORIGIN = "http://127.0.0.1:3001";

interface Envelope<T> {
  ok: boolean;
  requestId: string;
  data?: T;
  error?: { code: string; message: string; retryable: boolean };
}

function peerTargetFor(peerUserId: string, device: OlmAccountDevice) {
  const bundle = device.toPublicKeyBundle();
  return {
    peerUserId,
    peerDeviceId: bundle.deviceId,
    peerIdentityKey: bundle.identityKey,
    peerSenderKey: bundle.senderKey,
    peerOneTimeOrFallbackKey: bundle.oneTimeKeys[0]?.key ?? bundle.fallbackKey.key,
  };
}

function flipLastCiphertextByte(encodedEnvelope: string): string {
  const inner = JSON.parse(new TextDecoder().decode(base64UrlDecode(encodedEnvelope))) as {
    ciphertext: string;
  };
  const ct = base64UrlDecode(inner.ciphertext);
  ct[ct.length - 1] = (ct[ct.length - 1]! ^ 0xff) & 0xff;
  inner.ciphertext = base64UrlEncode(ct);
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(inner)));
}

function connectSocket(baseUrl: string, token: string): Promise<ClientSocket> {
  return new Promise((resolve, reject) => {
    const socket = socketClient(`${baseUrl}${SOCKET_NAMESPACE}`, {
      path: "/socket.io",
      transports: ["websocket"],
      extraHeaders: { origin: APP_ORIGIN },
      auth: { token },
      reconnection: false,
    });
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("Socket connect timeout"));
    }, 3000);
    socket.once("connected", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("connect_error", (err) => {
      clearTimeout(timer);
      socket.close();
      reject(err);
    });
  });
}

describe("P2-14 Messaging security suite — TC-SEC-001, TC-SEC-002, TC-SEC-005, TC-CHAT-006", () => {
  let server: Server;
  let ioServer: ReturnType<typeof createSocketServer>;
  let baseUrl = "";

  let tokenAlice = "";
  let tokenBob = "";
  let tokenCarol = "";
  let tokenRevoked = "";

  const sessions = new Map<string, SessionRecord>();
  let blockStore: MemoryBlockStore;
  let conversationStore: MemoryConversationStore;
  let deviceKeyStore: MemoryDeviceKeyStore;
  let keyBackupStore: MemoryKeyBackupStore;
  let messageStore: MemoryMessageStore;
  let presenceStore: InMemoryPresenceStore;
  let receiptStore: MemoryReceiptStore;

  const capturedLogs: string[] = [];
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  async function apiFetch<T>(
    path: string,
    token: string,
    init: RequestInit = {},
  ): Promise<{ status: number; rawText: string; body: Envelope<T> }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
    };
    const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
    const rawText = await res.text();
    const body = JSON.parse(rawText) as Envelope<T>;
    return { status: res.status, rawText, body };
  }

  beforeAll(async () => {
    clearSessionCache();
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      capturedLogs.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      capturedLogs.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    const keyPair = (await jose.generateKeyPair("Ed25519", {
      extractable: true,
    })) as unknown as {
      privateKey: import("jose").CryptoKey;
      publicKey: import("jose").CryptoKey;
    };
    const shared = { ...keyPair, kid: "kid-p2-14-sec" };

    const mint = (sub: string, sid: string) =>
      mintTestToken({
        sub,
        sid,
        emailVerified: true,
        iss: APP_ORIGIN,
        aud: API_ORIGIN,
        keyPair: shared,
      }).then((r) => r.token);

    tokenAlice = await mint("usr_alice_14", "sid_alice_14");
    tokenBob = await mint("usr_bob_14", "sid_bob_14");
    tokenCarol = await mint("usr_carol_14", "sid_carol_14");
    tokenRevoked = await mint("usr_alice_14", "sid_revoked_14");

    const now = new Date();
    sessions.set("sid_alice_14", {
      sid: "sid_alice_14",
      userId: "usr_alice_14",
      revoked: false,
      authenticatedAt: now,
    });
    sessions.set("sid_bob_14", {
      sid: "sid_bob_14",
      userId: "usr_bob_14",
      revoked: false,
      authenticatedAt: now,
    });
    sessions.set("sid_carol_14", {
      sid: "sid_carol_14",
      userId: "usr_carol_14",
      revoked: false,
      authenticatedAt: now,
    });
    sessions.set("sid_revoked_14", {
      sid: "sid_revoked_14",
      userId: "usr_alice_14",
      revoked: true,
      authenticatedAt: now,
    });
    const sessionLookup = async (sid: string) => sessions.get(sid) ?? null;

    const verifier = createVerifier({
      appOrigin: APP_ORIGIN,
      apiOrigin: API_ORIGIN,
      resolveKey: (async () => shared.publicKey as never) as never,
    });

    blockStore = new MemoryBlockStore();
    conversationStore = new MemoryConversationStore();
    deviceKeyStore = new MemoryDeviceKeyStore();
    keyBackupStore = new MemoryKeyBackupStore();
    messageStore = new MemoryMessageStore();
    presenceStore = new InMemoryPresenceStore();
    receiptStore = new MemoryReceiptStore();
    const profileStore = new MemoryProfileStore([
      {
        userId: "usr_alice_14",
        username: "alice_sec14",
        displayName: "Alice Sec",
        avatar: null,
        locale: "en",
        timeZone: "UTC",
      },
      {
        userId: "usr_bob_14",
        username: "bob_sec14",
        displayName: "Bob Sec",
        avatar: null,
        locale: "en",
        timeZone: "UTC",
      },
      {
        userId: "usr_carol_14",
        username: "carol_sec14",
        displayName: "Carol Outsider",
        avatar: null,
        locale: "en",
        timeZone: "UTC",
      },
    ]);

    let liveMessagePublisher: ReturnType<typeof createLiveMessagePublisher> | null = null;
    const app = createApp({
      verifier,
      sessionLookup,
      blockStore,
      conversationStore,
      deviceKeyStore,
      keyBackupStore,
      messageStore,
      presenceStore,
      profileStore,
      receiptStore,
      onMessageCommitted: async (record, conversation) => {
        if (liveMessagePublisher) {
          await liveMessagePublisher(record, conversation);
        }
      },
      onReceiptAdvanced: async (event, conversation) => {
        await publishMessageReceipt(ioServer, event, conversation, {
          blockStore,
          sessionLookup,
        });
      },
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    baseUrl = `http://127.0.0.1:${addr.port}`;

    ioServer = createSocketServer(server, {
      allowedOrigins: [APP_ORIGIN],
      verifier,
      sessionLookup,
      authorizer: {
        conversationLookup: async (id) => conversationStore.getById(id),
      },
    });
    liveMessagePublisher = createLiveMessagePublisher(ioServer, {
      conversationLookup: async (id) => conversationStore.getById(id),
      sessionLookup,
      deviceKeyStore,
      blockStore,
    });
  });

  afterAll(async () => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    await ioServer.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("TC-SEC-001: synthetic plaintext, Bengali/XSS markers, and recovery key are absent from HTTP traffic, backend stores, Socket.IO frames, key backups, encrypted outbox, and structured logs", async () => {
    const PLAINTEXT_MARKER = "SYNTHETIC_P214_SECRET_PLAINTEXT_MARKER_9821";
    const BENGALI_MARKER = "গোপন-বার্তা-মার্কার-২০২৬-🔐";
    const FULL_PLAINTEXT = `${PLAINTEXT_MARKER} | ${BENGALI_MARKER} | <script>alert("xss")</script>`;

    const alice = await OlmAccountDevice.create({ deviceId: "dev_alice_sec14" });
    const bob = await OlmAccountDevice.create({ deviceId: "dev_bob_sec14" });
    const carol = await OlmAccountDevice.create({ deviceId: "dev_carol_sec14" });

    // Enroll devices
    expect(
      (
        await apiFetch(`/api/v1/devices/${alice.deviceId}/keys`, tokenAlice, {
          method: "POST",
          body: JSON.stringify({ bundle: alice.toPublicKeyBundle() }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiFetch(`/api/v1/devices/${bob.deviceId}/keys`, tokenBob, {
          method: "POST",
          body: JSON.stringify({ bundle: bob.toPublicKeyBundle() }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await apiFetch(`/api/v1/devices/${carol.deviceId}/keys`, tokenCarol, {
          method: "POST",
          body: JSON.stringify({ bundle: carol.toPublicKeyBundle() }),
        })
      ).status,
    ).toBe(200);

    // Create conversation between Alice & Bob
    const convRes = await apiFetch<ConversationDetailResponse>(
      "/api/v1/conversations",
      tokenAlice,
      {
        method: "POST",
        body: JSON.stringify({ schemaVersion: 1, peerUserId: "usr_bob_14" }),
      },
    );
    expect(convRes.status).toBe(201);
    const convId = convRes.body.data!.conversation.id;

    // Connect Bob's socket and capture raw wire frames
    const bobSocket = await connectSocket(baseUrl, tokenBob);
    const rawSocketFrames: string[] = [];
    bobSocket.on("message:new", (payload: unknown) => {
      rawSocketFrames.push(JSON.stringify(payload));
    });
    await new Promise<void>((resolve, reject) => {
      bobSocket.emit(
        SOCKET_SUBSCRIBE_EVENT,
        { schemaVersion: 1, conversationId: convId, data: {} },
        (ack: Envelope<unknown>) => (ack.ok ? resolve() : reject(new Error("sub failed"))),
      );
    });

    // Encrypt message & persist into encrypted IndexedDB outbox first
    const idbFactory = createInMemoryIdbFactory();
    const lockManager = createSharedFakeLockManager();
    const outboxStorage = new EncryptedIndexedDbOutboxStorageAdapter({
      idbFactory,
      lockManager,
      forbiddenReuseKeys: [alice.storageKey],
    });

    const bobTarget = peerTargetFor("usr_bob_14", bob);
    const prepared = await prepareEncryptedSend({
      conversationId: convId,
      senderDevice: alice,
      peerTarget: bobTarget,
      plaintext: FULL_PLAINTEXT,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error(prepared.failure.message);

    // Persist into encrypted IndexedDB outbox while offline so at-rest bytes can be audited
    const outboxCoordinator = new SendOutboxCoordinator({
      accountId: "usr_alice_14",
      activeConversationId: convId,
      sender: new MessageSendClient({
        apiOrigin: baseUrl,
        expectedUserId: "usr_alice_14",
        expectedDeviceId: alice.deviceId,
        getToken: () => tokenAlice,
      }),
      storage: outboxStorage,
      online: false,
      scheduleTimer: () => 0,
      cancelTimer: () => {},
    });
    await outboxCoordinator.submitPrepared(prepared.prepared);
    const outboxAtRest = await outboxStorage.inspectAtRest("usr_alice_14");
    expect(outboxAtRest.hasKey).toBe(true);
    expect(outboxAtRest.keyExtractable).toBe(false);
    expect(outboxAtRest.sealedEntries).toHaveLength(1);

    // Submit encrypted message over canonical HTTP write path
    const requestJson = JSON.stringify({
      schemaVersion: MESSAGE_SCHEMA_VERSION,
      clientMessageId: prepared.prepared.payload.clientMessageId,
      senderDeviceId: alice.deviceId,
      protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
      encryptedEnvelope: prepared.prepared.payload.encryptedEnvelope,
    });
    const sendRes = await apiFetch<MessageSendResponse>(
      `/api/v1/conversations/${encodeURIComponent(convId)}/messages`,
      tokenAlice,
      { method: "POST", body: requestJson },
    );
    expect(sendRes.status).toBe(201);

    await new Promise((r) => setTimeout(r, 120));
    expect(rawSocketFrames.length).toBe(1);

    // Fetch history over HTTP
    const histRes = await apiFetch<HistoryPageResponse>(
      `/api/v1/conversations/${encodeURIComponent(convId)}/messages`,
      tokenBob,
    );
    expect(histRes.status).toBe(200);
    expect(histRes.body.data!.items).toHaveLength(1);

    // Create and upload an opaque AES-256-GCM key backup containing the plaintext marker
    const recoveryKey = await generateRecoveryKey();
    const sealed = await sealRecoveryArchive({
      recoveryKey: recoveryKey.rawKey,
      userId: "usr_alice_14",
      deviceId: alice.deviceId,
      archiveVersion: 1,
      messages: [
        {
          messageId: sendRes.body.data!.message.messageId,
          conversationId: convId,
          seq: 1,
          senderUserId: "usr_alice_14",
          senderDeviceId: alice.deviceId,
          committedAt: sendRes.body.data!.message.committedAt,
          plaintext: FULL_PLAINTEXT,
        },
      ],
    });
    expect(sealed.ok).toBe(true);
    if (!sealed.ok) throw new Error(sealed.message);

    const uploadReqJson = JSON.stringify(sealed.value.uploadRequest);
    const backupUpload = await apiFetch<KeyBackupUploadResponse>(
      "/api/v1/key-backups",
      tokenAlice,
      { method: "POST", body: uploadReqJson },
    );
    expect(backupUpload.status).toBe(201);

    const backupDownload = await apiFetch<{ backup: KeyBackupRecordView }>(
      `/api/v1/key-backups/${encodeURIComponent(backupUpload.body.data!.backup.backupId)}`,
      tokenAlice,
    );
    expect(backupDownload.status).toBe(200);

    // Gather EVERY backend, wire, outbox, backup, and log artifact and assert ZERO marker leakage!
    const storedMessagesJson = JSON.stringify(await messageStore.listByConversation(convId));
    const storedBackupsJson = JSON.stringify(await keyBackupStore.listOwn("usr_alice_14"));
    const storedDevicesJson = JSON.stringify(await deviceKeyStore.listOwn("usr_alice_14", 50));
    const outboxDumpJson = JSON.stringify(outboxAtRest);
    const allLogs = capturedLogs.join("\n");

    const surfaces: Record<string, string> = {
      httpSendRequest: requestJson,
      httpSendResponse: sendRes.rawText,
      httpHistoryResponse: histRes.rawText,
      socketFrames: rawSocketFrames.join("\n"),
      backendMessageStore: storedMessagesJson,
      backendDeviceStore: storedDevicesJson,
      backendKeyBackupUploadReq: uploadReqJson,
      backendKeyBackupDownloadRes: backupDownload.rawText,
      backendKeyBackupStore: storedBackupsJson,
      encryptedOutboxAtRest: outboxDumpJson,
      structuredLogs: allLogs,
    };

    const sensitiveMarkers = [
      PLAINTEXT_MARKER,
      BENGALI_MARKER,
      recoveryKey.formatted,
      recoveryKey.formatted.replace(/-/g, ""),
    ];

    for (const [surfaceName, serialized] of Object.entries(surfaces)) {
      for (const marker of sensitiveMarkers) {
        expect(serialized, `Leak of "${marker}" in ${surfaceName}`).not.toContain(marker);
      }
    }

    // Server/outsider cannot decrypt either the message or the backup without Bob's Olm key / Alice's recovery key
    const wrongRecoveryKey = await generateRecoveryKey();
    const serverUnwrapAttempt = await openRecoveryArchive({
      recoveryKey: wrongRecoveryKey.rawKey,
      expectedUserId: "usr_alice_14",
      archive: backupDownload.body.data!.backup,
    });
    expect(serverUnwrapAttempt.ok).toBe(false);

    const outsiderDecrypt = await decryptReceivedEnvelope(carol, histRes.body.data!.items[0]!, {
      expectedConversationId: convId,
    });
    expect(outsiderDecrypt.ok).toBe(false);
    expect("plaintext" in outsiderDecrypt).toBe(false);

    // Authorized Bob decrypts the exact UTF-8 + Bengali + script-like plaintext verbatim!
    const bobDecrypt = await decryptReceivedEnvelope(bob, histRes.body.data!.items[0]!, {
      expectedConversationId: convId,
    });
    expect(bobDecrypt.ok).toBe(true);
    if (bobDecrypt.ok) {
      expect(bobDecrypt.plaintext).toBe(FULL_PLAINTEXT);
    }

    bobSocket.close();
    alice.dispose();
    bob.dispose();
    carol.dispose();
  });

  it("TC-SEC-002, TC-SEC-005 & TC-CHAT-006: enforces horizontal/vertical authz matrix, revoked sessions/devices, downgrade/tamper fail-closed, and forged/regressive/blocked receipt rejection", async () => {
    const alice = await OlmAccountDevice.create({ deviceId: "dev_alice_authz" });
    const bob = await OlmAccountDevice.create({ deviceId: "dev_bob_authz" });
    const carol = await OlmAccountDevice.create({ deviceId: "dev_carol_authz" });

    // Enroll Alice (replacing previous device), Bob, Carol
    const aliceOld = await deviceKeyStore.getActivePublicKeys("usr_alice_14");
    const bobOld = await deviceKeyStore.getActivePublicKeys("usr_bob_14");
    const carolOld = await deviceKeyStore.getActivePublicKeys("usr_carol_14");

    await apiFetch(`/api/v1/devices/${alice.deviceId}/keys`, tokenAlice, {
      method: "POST",
      body: JSON.stringify({
        bundle: alice.toPublicKeyBundle(),
        ...(aliceOld
          ? {
              replace: {
                mode: "reset",
                previousDeviceId: aliceOld.deviceId,
                acknowledgeHistoryLoss: true,
              },
            }
          : {}),
      }),
    });
    await apiFetch(`/api/v1/devices/${bob.deviceId}/keys`, tokenBob, {
      method: "POST",
      body: JSON.stringify({
        bundle: bob.toPublicKeyBundle(),
        ...(bobOld
          ? {
              replace: {
                mode: "reset",
                previousDeviceId: bobOld.deviceId,
                acknowledgeHistoryLoss: true,
              },
            }
          : {}),
      }),
    });
    await apiFetch(`/api/v1/devices/${carol.deviceId}/keys`, tokenCarol, {
      method: "POST",
      body: JSON.stringify({
        bundle: carol.toPublicKeyBundle(),
        ...(carolOld
          ? {
              replace: {
                mode: "reset",
                previousDeviceId: carolOld.deviceId,
                acknowledgeHistoryLoss: true,
              },
            }
          : {}),
      }),
    });

    const convRes = await apiFetch<ConversationDetailResponse>(
      "/api/v1/conversations",
      tokenAlice,
      {
        method: "POST",
        body: JSON.stringify({ schemaVersion: 1, peerUserId: "usr_bob_14" }),
      },
    );
    const convId = convRes.body.data!.conversation.id;

    // Alice sends one valid encrypted message
    const enc1 = await alice.encryptForPeer(peerTargetFor("usr_bob_14", bob), "authz-check-msg-1");
    expect(enc1.ok).toBe(true);
    if (!enc1.ok) throw new Error(enc1.message);

    const sent = await apiFetch<MessageSendResponse>(
      `/api/v1/conversations/${encodeURIComponent(convId)}/messages`,
      tokenAlice,
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          clientMessageId: randomUUID(),
          senderDeviceId: alice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: enc1.value.encryptedEnvelope,
        }),
      },
    );
    expect(sent.status).toBe(201);
    const msgId = sent.body.data!.message.messageId;

    // --- TC-SEC-005: Stranger (Carol) denied across EVERY messaging/receipt/presence/backup endpoint ---
    expect((await apiFetch(`/api/v1/conversations/${convId}`, tokenCarol)).status).toBe(404);
    expect((await apiFetch(`/api/v1/conversations/${convId}/messages`, tokenCarol)).status).toBe(
      404,
    );
    expect(
      (
        await apiFetch(`/api/v1/conversations/${convId}/messages`, tokenCarol, {
          method: "POST",
          body: JSON.stringify({
            schemaVersion: 1,
            clientMessageId: randomUUID(),
            senderDeviceId: carol.deviceId,
            protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
            encryptedEnvelope: enc1.value.encryptedEnvelope,
          }),
        })
      ).status,
    ).toBe(404);
    expect((await apiFetch(`/api/v1/conversations/${convId}/receipts`, tokenCarol)).status).toBe(
      404,
    );
    expect(
      (
        await apiFetch(`/api/v1/conversations/${convId}/messages/${msgId}/receipt`, tokenCarol, {
          method: "POST",
          body: JSON.stringify({ schemaVersion: 1, type: "delivered", deviceId: carol.deviceId }),
        })
      ).status,
    ).toBe(404);
    expect(
      (await apiFetch(`/api/v1/conversations/${convId}/read-progress`, tokenCarol)).status,
    ).toBe(404);
    expect((await apiFetch(`/api/v1/conversations/${convId}/presence`, tokenCarol)).status).toBe(
      404,
    );
    expect(
      (
        await apiFetch(`/api/v1/conversations/${convId}/typing`, tokenCarol, {
          method: "POST",
          body: JSON.stringify({ schemaVersion: 1, isTyping: true }),
        })
      ).status,
    ).toBe(404);

    // Carol cannot subscribe to Alice↔Bob's Socket.IO conversation room
    const carolSocket = await connectSocket(baseUrl, tokenCarol);
    const carolSubAck = await new Promise<Envelope<unknown>>((resolve) => {
      carolSocket.emit(
        SOCKET_SUBSCRIBE_EVENT,
        { schemaVersion: 1, conversationId: convId, data: {} },
        (ack: Envelope<unknown>) => resolve(ack),
      );
    });
    expect(carolSubAck.ok).toBe(false);
    carolSocket.close();

    // Stranger denied access to Alice's key backup
    const aliceBackups = await keyBackupStore.listOwn("usr_alice_14");
    expect(aliceBackups.items.length).toBeGreaterThanOrEqual(1);
    const backupId = aliceBackups.items[0]!.backupId;
    expect((await apiFetch(`/api/v1/key-backups/${backupId}`, tokenCarol)).status).toBe(404);
    expect(
      (await apiFetch(`/api/v1/key-backups/${backupId}`, tokenCarol, { method: "DELETE" })).status,
    ).toBe(404);

    // Revoked session denied on HTTP write & Socket.IO handshake
    expect(
      (
        await apiFetch(`/api/v1/conversations/${convId}/messages`, tokenRevoked, {
          method: "POST",
          body: JSON.stringify({
            schemaVersion: 1,
            clientMessageId: randomUUID(),
            senderDeviceId: alice.deviceId,
            protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
            encryptedEnvelope: enc1.value.encryptedEnvelope,
          }),
        })
      ).status,
    ).toBe(401);
    await expect(connectSocket(baseUrl, tokenRevoked)).rejects.toThrow();

    // Revoked old device denied from sending
    if (aliceOld) {
      const revokedDevSend = await apiFetch(
        `/api/v1/conversations/${convId}/messages`,
        tokenAlice,
        {
          method: "POST",
          body: JSON.stringify({
            schemaVersion: 1,
            clientMessageId: randomUUID(),
            senderDeviceId: aliceOld.deviceId,
            protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
            encryptedEnvelope: enc1.value.encryptedEnvelope,
          }),
        },
      );
      expect([400, 403]).toContain(revokedDevSend.status);
    }

    // --- TC-SEC-002: Downgrade & tampered envelopes fail closed ---
    for (const downgradedVersion of KNOWN_DOWNGRADED_PROTOCOL_VERSIONS) {
      const dg = await apiFetch(`/api/v1/conversations/${convId}/messages`, tokenAlice, {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          clientMessageId: randomUUID(),
          senderDeviceId: alice.deviceId,
          protocolVersion: downgradedVersion,
          encryptedEnvelope: enc1.value.encryptedEnvelope,
        }),
      });
      expect(dg.status).toBe(422);
    }

    const tamperedCheck = await decryptReceivedEnvelope(
      bob,
      {
        schemaVersion: 1,
        messageId: msgId,
        conversationId: convId,
        seq: sent.body.data!.message.seq,
        senderUserId: "usr_alice_14",
        senderDeviceId: alice.deviceId,
        protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
        encryptedEnvelope: flipLastCiphertextByte(enc1.value.encryptedEnvelope),
        committedAt: sent.body.data!.message.committedAt,
      },
      { expectedConversationId: convId },
    );
    expect(tamperedCheck.ok).toBe(false);
    if (!tamperedCheck.ok) {
      expect(tamperedCheck.eligibleForDeliveryReceipt).toBe(false);
      expect(tamperedCheck.eligibleForReadReceipt).toBe(false);
    }

    // --- TC-CHAT-006: Forged, wrong-device, policy-suppressed & regressive receipt attacks ---
    // Sender self-receipt rejected (403)
    const selfReceipt = await apiFetch(
      `/api/v1/conversations/${convId}/messages/${msgId}/receipt`,
      tokenAlice,
      {
        method: "POST",
        body: JSON.stringify({ schemaVersion: 1, type: "delivered", deviceId: alice.deviceId }),
      },
    );
    expect(selfReceipt.status).toBe(403);

    // Wrong / revoked device receipt rejected (403)
    const wrongDeviceReceipt = await apiFetch(
      `/api/v1/conversations/${convId}/messages/${msgId}/receipt`,
      tokenBob,
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          type: "delivered",
          deviceId: bobOld?.deviceId ?? "dev_unknown_99",
        }),
      },
    );
    expect(wrongDeviceReceipt.status).toBe(403);

    // Default-off read receipt is suppressed by policy (`suppressedReason: "policy"`)
    const policySuppressed = await apiFetch<SubmitMessageReceiptResponse>(
      `/api/v1/conversations/${convId}/messages/${msgId}/receipt`,
      tokenBob,
      {
        method: "POST",
        body: JSON.stringify({ schemaVersion: 1, type: "read", deviceId: bob.deviceId }),
      },
    );
    expect(policySuppressed.status).toBe(200);
    expect(policySuppressed.body.data!.accepted).toBe(false);
    expect(policySuppressed.body.data!.suppressedReason).toBe("policy");

    // Enable reciprocal read sharing -> advance delivered -> read -> attempt regressive delivered
    await apiFetch("/api/v1/me/receipt-preferences", tokenAlice, {
      method: "PATCH",
      body: JSON.stringify({ schemaVersion: 1, readReceiptsEnabled: true }),
    });
    await apiFetch("/api/v1/me/receipt-preferences", tokenBob, {
      method: "PATCH",
      body: JSON.stringify({ schemaVersion: 1, readReceiptsEnabled: true }),
    });

    const deliv = await apiFetch<SubmitMessageReceiptResponse>(
      `/api/v1/conversations/${convId}/messages/${msgId}/receipt`,
      tokenBob,
      {
        method: "POST",
        body: JSON.stringify({ schemaVersion: 1, type: "delivered", deviceId: bob.deviceId }),
      },
    );
    expect(deliv.status).toBe(200);
    expect(deliv.body.data!.accepted).toBe(true);

    const readOk = await apiFetch<SubmitMessageReceiptResponse>(
      `/api/v1/conversations/${convId}/messages/${msgId}/receipt`,
      tokenBob,
      {
        method: "POST",
        body: JSON.stringify({ schemaVersion: 1, type: "read", deviceId: bob.deviceId }),
      },
    );
    expect(readOk.status).toBe(200);
    expect(readOk.body.data!.accepted).toBe(true);

    // Regressive "delivered" after "read" must NOT downgrade stage from "read"
    await apiFetch(`/api/v1/conversations/${convId}/messages/${msgId}/receipt`, tokenBob, {
      method: "POST",
      body: JSON.stringify({ schemaVersion: 1, type: "delivered", deviceId: bob.deviceId }),
    });
    const detail = await apiFetch<{ receipt: { stage: string } }>(
      `/api/v1/conversations/${convId}/messages/${msgId}/receipt`,
      tokenAlice,
    );
    expect(detail.status).toBe(200);
    expect(detail.body.data!.receipt.stage).toBe("read");

    alice.dispose();
    bob.dispose();
    carol.dispose();
  });
});
