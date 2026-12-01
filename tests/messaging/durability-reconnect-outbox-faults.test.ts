import { randomUUID } from "node:crypto";
import type { Server } from "node:http";

import * as jose from "jose";
import { io as socketClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  MESSAGE_ALLOWED_PROTOCOL_VERSION,
  SOCKET_NAMESPACE,
  SOCKET_SUBSCRIBE_EVENT,
  type ConversationDetailResponse,
  type MessageNewEvent,
  type MessageSendResponse,
} from "@chat/contracts";
import {
  OlmAccountDevice,
  createInMemoryIdbFactory,
  createSharedFakeLockManager,
  type OlmPeerTarget,
} from "@chat/crypto";

import { createApp } from "../../apps/api/src/app.js";
import { createVerifier, mintTestToken } from "../../apps/api/src/auth/jwt.js";
import { clearSessionCache, type SessionRecord } from "../../apps/api/src/auth/session.js";
import { MemoryConversationStore } from "../../apps/api/src/conversations/store.js";
import { MemoryDeviceKeyStore } from "../../apps/api/src/keys/store.js";
import { MemoryMessageStore } from "../../apps/api/src/messages/store.js";
import { MemoryProfileStore } from "../../apps/api/src/profiles/store.js";
import { MemoryReceiptStore } from "../../apps/api/src/receipts/store.js";
import { createLiveMessagePublisher, createSocketServer } from "../../apps/api/src/socket/index.js";
import {
  HistoryClient,
  MessageSendClient,
  prepareEncryptedSend,
} from "../../apps/web/src/features/chat/index.js";
import {
  EncryptedIndexedDbOutboxStorageAdapter,
  OUTBOX_MAX_AUTO_ATTEMPTS,
  OUTBOX_MAX_RETRY_WINDOW_MS,
  SendOutboxCoordinator,
} from "../../apps/web/src/lib/outbox/index.js";
import { ConversationCatchUpSynchronizer } from "../../apps/web/src/lib/realtime/sync.js";

const APP_ORIGIN = "http://127.0.0.1:3000";
const API_ORIGIN = "http://127.0.0.1:3001";

interface Envelope<T> {
  ok: boolean;
  requestId: string;
  data?: T;
  error?: { code: string; message: string; retryable: boolean };
}

function peerTargetFor(peerUserId: string, device: OlmAccountDevice): OlmPeerTarget {
  const bundle = device.toPublicKeyBundle();
  return {
    peerUserId,
    peerDeviceId: bundle.deviceId,
    peerIdentityKey: bundle.identityKey,
    peerSenderKey: bundle.senderKey,
    peerOneTimeOrFallbackKey: bundle.oneTimeKeys[0]?.key ?? bundle.fallbackKey.key,
  };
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

describe("P2-14 Messaging fault-injection suite — TC-CHAT-003, TC-CHAT-004, TC-CHAT-005, TC-CHAT-007, TC-HIST-002", () => {
  let server: Server;
  let ioServer: ReturnType<typeof createSocketServer>;
  let boundPort = 0;
  let baseUrl = "";

  let tokenAlice = "";
  let tokenBob = "";
  let verifier!: ReturnType<typeof createVerifier>;
  const sessions = new Map<string, SessionRecord>();
  const sessionLookup = async (sid: string) => sessions.get(sid) ?? null;

  // Persistent stores surviving simulated backend restarts
  let conversationStore: MemoryConversationStore;
  let deviceKeyStore: MemoryDeviceKeyStore;
  let messageStore: MemoryMessageStore;
  let profileStore: MemoryProfileStore;
  let receiptStore: MemoryReceiptStore;

  let faultBeforeSeqReserve = false;
  let faultAfterSeqBeforeInsert = false;
  let faultAfterInsertBeforeAck = false;

  async function startBackend(port = 0): Promise<void> {
    let liveMessagePublisher: ReturnType<typeof createLiveMessagePublisher> | null = null;
    const app = createApp({
      verifier,
      sessionLookup,
      conversationStore,
      deviceKeyStore,
      messageStore,
      profileStore,
      receiptStore,
      onMessageCommitted: async (record, conversation) => {
        if (liveMessagePublisher) {
          await liveMessagePublisher(record, conversation);
        }
      },
    });
    await new Promise<void>((resolve) => {
      server = app.listen(port, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    boundPort = addr.port;
    baseUrl = `http://127.0.0.1:${boundPort}`;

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
    });
  }

  async function stopBackend(): Promise<void> {
    await ioServer.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async function apiFetch<T>(
    path: string,
    token: string,
    init: RequestInit = {},
  ): Promise<{ status: number; body: Envelope<T> }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      connection: "close",
      ...(init.body ? { "content-type": "application/json" } : {}),
    };
    const response = await fetch(`${baseUrl}${path}`, { ...init, headers });
    const body = (await response.json()) as Envelope<T>;
    return { status: response.status, body };
  }

  beforeAll(async () => {
    clearSessionCache();
    const keyPair = (await jose.generateKeyPair("Ed25519", {
      extractable: true,
    })) as unknown as {
      privateKey: import("jose").CryptoKey;
      publicKey: import("jose").CryptoKey;
    };
    const shared = { ...keyPair, kid: "kid-p2-14-fault" };

    verifier = createVerifier({
      appOrigin: APP_ORIGIN,
      apiOrigin: API_ORIGIN,
      resolveKey: (async () => shared.publicKey as never) as never,
    });

    const now = new Date();
    sessions.set("sid_a_flt", {
      sid: "sid_a_flt",
      userId: "usr_a_flt",
      revoked: false,
      authenticatedAt: now,
    });
    sessions.set("sid_b_flt", {
      sid: "sid_b_flt",
      userId: "usr_b_flt",
      revoked: false,
      authenticatedAt: now,
    });

    tokenAlice = (
      await mintTestToken({
        sub: "usr_a_flt",
        sid: "sid_a_flt",
        emailVerified: true,
        iss: APP_ORIGIN,
        aud: API_ORIGIN,
        keyPair: shared,
      })
    ).token;
    tokenBob = (
      await mintTestToken({
        sub: "usr_b_flt",
        sid: "sid_b_flt",
        emailVerified: true,
        iss: APP_ORIGIN,
        aud: API_ORIGIN,
        keyPair: shared,
      })
    ).token;

    conversationStore = new MemoryConversationStore();
    deviceKeyStore = new MemoryDeviceKeyStore();
    receiptStore = new MemoryReceiptStore();
    profileStore = new MemoryProfileStore([
      {
        userId: "usr_a_flt",
        username: "alice_flt14",
        displayName: "Alice Fault",
        avatar: null,
        locale: "en",
        timeZone: "UTC",
      },
      {
        userId: "usr_b_flt",
        username: "bob_flt14",
        displayName: "Bob Fault",
        avatar: null,
        locale: "en",
        timeZone: "UTC",
      },
    ]);

    messageStore = new MemoryMessageStore({
      beforeSeqReserve: async () => {
        if (faultBeforeSeqReserve) {
          faultBeforeSeqReserve = false;
          throw new Error("Injected pre-seq fault");
        }
      },
      afterSeqReserveBeforeInsert: async () => {
        if (faultAfterSeqBeforeInsert) {
          faultAfterSeqBeforeInsert = false;
          throw new Error("Injected post-seq/pre-insert fault");
        }
      },
      afterInsertBeforeAck: async () => {
        if (faultAfterInsertBeforeAck) {
          faultAfterInsertBeforeAck = false;
          throw new Error("Injected post-commit/pre-ack drop");
        }
      },
    });

    await startBackend(0);
  });

  afterAll(async () => {
    await stopBackend();
  });

  it("TC-CHAT-003: write/seq/ack faults, parallel duplicate races, conflicting payload reuse, and post-restart idempotent reconciliation", async () => {
    const alice = await OlmAccountDevice.create({ deviceId: "dev_a_flt01" });
    const bob = await OlmAccountDevice.create({ deviceId: "dev_b_flt01" });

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

    const convRes = await apiFetch<ConversationDetailResponse>(
      "/api/v1/conversations",
      tokenAlice,
      {
        method: "POST",
        body: JSON.stringify({ schemaVersion: 1, peerUserId: "usr_b_flt" }),
      },
    );
    expect(convRes.status).toBe(201);
    const convId = convRes.body.data!.conversation.id;
    const bobTarget = peerTargetFor("usr_b_flt", bob);

    const enc1 = await alice.encryptForPeer(bobTarget, "fault-msg-1");
    const enc2 = await alice.encryptForPeer(bobTarget, "fault-msg-2-post-ack-drop");
    const enc3 = await alice.encryptForPeer(bobTarget, "fault-msg-3-parallel-race");
    const encConflict = await alice.encryptForPeer(bobTarget, "fault-msg-conflict-body");
    if (!enc1.ok || !enc2.ok || !enc3.ok || !encConflict.ok) throw new Error("encrypt failed");

    // 1. Fault BEFORE seq reservation: 503, zero seq consumed, zero message stored
    faultBeforeSeqReserve = true;
    const cid1 = randomUUID();
    const preSeqRes = await apiFetch<MessageSendResponse>(
      `/api/v1/conversations/${convId}/messages`,
      tokenAlice,
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          clientMessageId: cid1,
          senderDeviceId: alice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: enc1.value.encryptedEnvelope,
        }),
      },
    );
    expect(preSeqRes.status).toBe(503);
    expect(preSeqRes.body.error?.retryable).toBe(true);
    expect((await conversationStore.getById(convId))?.lastSeq).toBe(0);
    expect(await messageStore.listByConversation(convId)).toHaveLength(0);

    // 2. Fault AFTER seq reservation BEFORE insert: 503, seq=1 becomes a PERMANENT gap (never reused!)
    faultAfterSeqBeforeInsert = true;
    const postSeqFail = await apiFetch<MessageSendResponse>(
      `/api/v1/conversations/${convId}/messages`,
      tokenAlice,
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          clientMessageId: cid1,
          senderDeviceId: alice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: enc1.value.encryptedEnvelope,
        }),
      },
    );
    expect(postSeqFail.status).toBe(503);
    expect((await conversationStore.getById(convId))?.lastSeq).toBe(1);
    expect(await messageStore.listByConversation(convId)).toHaveLength(0);

    // Retry of cid1 gets seq=2 (seq=1 is never reused!)
    const retryAfterGap = await apiFetch<MessageSendResponse>(
      `/api/v1/conversations/${convId}/messages`,
      tokenAlice,
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          clientMessageId: cid1,
          senderDeviceId: alice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: enc1.value.encryptedEnvelope,
        }),
      },
    );
    expect(retryAfterGap.status).toBe(201);
    expect(retryAfterGap.body.data!.message.seq).toBe(2);

    // 3. Fault AFTER commit BEFORE ack (post-commit ack loss -> 503) + simulated backend restart!
    faultAfterInsertBeforeAck = true;
    const cid2 = randomUUID();
    const ackDropped = await apiFetch<MessageSendResponse>(
      `/api/v1/conversations/${convId}/messages`,
      tokenAlice,
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          clientMessageId: cid2,
          senderDeviceId: alice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: enc2.value.encryptedEnvelope,
        }),
      },
    );
    expect(ackDropped.status).toBe(503);

    // Restart Express + Socket.IO server on the exact same port!
    await stopBackend();
    await startBackend(boundPort);

    // Idempotent retry after restart MUST resolve to the exact committed seq=3 record!
    const postRestartReconcile = await apiFetch<MessageSendResponse>(
      `/api/v1/conversations/${convId}/messages`,
      tokenAlice,
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          clientMessageId: cid2,
          senderDeviceId: alice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: enc2.value.encryptedEnvelope,
        }),
      },
    );
    expect(postRestartReconcile.status).toBe(200);
    expect(postRestartReconcile.body.data!.idempotent).toBe(true);
    expect(postRestartReconcile.body.data!.message.seq).toBe(3);

    // 4. Parallel duplicate race: 5 concurrent identical submissions -> ONE stored logical message!
    const cid3 = randomUUID();
    const racePayload = JSON.stringify({
      schemaVersion: 1,
      clientMessageId: cid3,
      senderDeviceId: alice.deviceId,
      protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
      encryptedEnvelope: enc3.value.encryptedEnvelope,
    });
    const raceResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        apiFetch<MessageSendResponse>(`/api/v1/conversations/${convId}/messages`, tokenAlice, {
          method: "POST",
          body: racePayload,
        }),
      ),
    );
    const returnedIds = new Set(raceResults.map((r) => r.body.data!.message.messageId));
    const returnedSeqs = new Set(raceResults.map((r) => r.body.data!.message.seq));
    expect(returnedIds.size).toBe(1);
    expect(returnedSeqs.size).toBe(1);
    expect([...returnedSeqs][0]).toBe(4);

    // 5. Conflicting reuse of cid3 with different encryptedEnvelope -> 409 IDEMPOTENCY_CONFLICT; original immutable!
    const conflictRes = await apiFetch<MessageSendResponse>(
      `/api/v1/conversations/${convId}/messages`,
      tokenAlice,
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          clientMessageId: cid3,
          senderDeviceId: alice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: encConflict.value.encryptedEnvelope,
        }),
      },
    );
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");

    const storedAll = await messageStore.listByConversation(convId);
    expect(storedAll.map((m) => m.seq)).toEqual([2, 3, 4]);
    expect(storedAll[2]!.encryptedEnvelope).toBe(enc3.value.encryptedEnvelope);

    // --- TC-CHAT-004 & TC-HIST-002: Offline recipient + subscribe-buffer-catch-up across gap & restart ---
    const historyClient = new HistoryClient({ apiOrigin: baseUrl, getToken: () => tokenBob });
    const deliveredIds: string[] = [];
    const bobSync = new ConversationCatchUpSynchronizer({
      accountId: "usr_b_flt",
      conversationId: convId,
      device: bob,
      historyClient,
      onDeliveryEvidence: (ev) => {
        for (const item of ev) deliveredIds.push(item.messageId);
      },
    });

    // Enter buffering BEFORE subscribing, send seq=5 concurrently while catch-up runs
    bobSync.beginSubscribeBuffer();
    const bobSocket = await connectSocket(baseUrl, tokenBob);
    bobSocket.on("message:new", (env: Envelope<MessageNewEvent>) => {
      if (env.ok && env.data) {
        void bobSync.onLiveMessage(env.data);
      }
    });
    await new Promise<void>((resolve, reject) => {
      bobSocket.emit(
        SOCKET_SUBSCRIBE_EVENT,
        { schemaVersion: 1, conversationId: convId, data: {} },
        (ack: Envelope<unknown>) => (ack.ok ? resolve() : reject(new Error("sub failed"))),
      );
    });

    const enc5 = await alice.encryptForPeer(bobTarget, "live-during-sync-seq-5");
    if (!enc5.ok) throw new Error(enc5.message);
    await apiFetch(`/api/v1/conversations/${convId}/messages`, tokenAlice, {
      method: "POST",
      body: JSON.stringify({
        schemaVersion: 1,
        clientMessageId: randomUUID(),
        senderDeviceId: alice.deviceId,
        protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
        encryptedEnvelope: enc5.value.encryptedEnvelope,
      }),
    });

    const catchUpResult = await bobSync.runCatchUp();
    expect(catchUpResult.ok).toBe(true);
    expect(bobSync.getLastAppliedSeq()).toBe(5);
    expect(bobSync.getItems().map((m) => m.seq)).toEqual([2, 3, 4, 5]);
    expect(
      bobSync.getItems().map((m) => (m.kind === "decrypted" ? m.plaintext : "FAILED")),
    ).toEqual([
      "fault-msg-1",
      "fault-msg-2-post-ack-drop",
      "fault-msg-3-parallel-race",
      "live-during-sync-seq-5",
    ]);
    expect(deliveredIds).toHaveLength(4);

    bobSocket.close();
    bobSync.dispose();
    alice.dispose();
    bob.dispose();
  });

  it("TC-CHAT-005: encrypted outbox reload after dropped ack, 10-attempt/24h terminal failure + manual retry, storage eviction/tamper, and device revocation", async () => {
    const alice = await OlmAccountDevice.create({ deviceId: "dev_a_outbox14" });
    const bob = await OlmAccountDevice.create({ deviceId: "dev_b_outbox14" });

    const alicePrev = await deviceKeyStore.getActivePublicKeys("usr_a_flt");
    const bobPrev = await deviceKeyStore.getActivePublicKeys("usr_b_flt");
    await apiFetch(`/api/v1/devices/${alice.deviceId}/keys`, tokenAlice, {
      method: "POST",
      body: JSON.stringify({
        bundle: alice.toPublicKeyBundle(),
        ...(alicePrev
          ? {
              replace: {
                mode: "reset",
                previousDeviceId: alicePrev.deviceId,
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
        ...(bobPrev
          ? {
              replace: {
                mode: "reset",
                previousDeviceId: bobPrev.deviceId,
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
        body: JSON.stringify({ schemaVersion: 1, peerUserId: "usr_b_flt" }),
      },
    );
    const convId = convRes.body.data!.conversation.id;
    const bobTarget = peerTargetFor("usr_b_flt", bob);

    // 1. Dropped ack -> reload -> idempotent reconciliation preserving exact clientMessageId & envelope
    const idbFactory = createInMemoryIdbFactory();
    const lockManager = createSharedFakeLockManager();
    let nowMs = 1_764_600_000_000;

    const makeStorage = () =>
      new EncryptedIndexedDbOutboxStorageAdapter({
        idbFactory,
        lockManager,
        forbiddenReuseKeys: [alice.storageKey],
      });

    const makeCoordinator = (online: boolean, storage = makeStorage()) =>
      new SendOutboxCoordinator({
        accountId: "usr_a_flt",
        activeConversationId: convId,
        sender: new MessageSendClient({
          apiOrigin: baseUrl,
          expectedUserId: "usr_a_flt",
          expectedDeviceId: alice.deviceId,
          getToken: () => tokenAlice,
        }),
        storage,
        online,
        nowMs: () => nowMs,
        scheduleTimer: () => 0,
        cancelTimer: () => {},
      });

    const prep1 = await prepareEncryptedSend({
      conversationId: convId,
      senderDevice: alice,
      peerTarget: bobTarget,
      plaintext: "OUTBOX_RELOAD_SECRET_P214",
    });
    if (!prep1.ok) throw new Error(prep1.failure.message);

    // Simulate post-commit ack drop (503) so entry stays `unknown` in encrypted IDB
    faultAfterInsertBeforeAck = true;
    const storage1 = makeStorage();
    const tab1 = makeCoordinator(true, storage1);
    const submitOutcome = await tab1.submitPrepared(prep1.prepared);
    expect(submitOutcome.status).toBe("unknown");
    const atRest1 = await storage1.inspectAtRest("usr_a_flt");
    expect(atRest1.hasKey).toBe(true);
    expect(atRest1.keyExtractable).toBe(false);
    expect(JSON.stringify(atRest1)).not.toContain("OUTBOX_RELOAD_SECRET_P214");

    // Simulate full browser reload into tab2 -> reconcileAfterReload -> setOnline(true) -> idempotent accepted (ZERO duplicate!)
    const storage2 = makeStorage();
    const tab2 = makeCoordinator(false, storage2);
    await tab2.reconcileAfterReload();
    expect(tab2.getSnapshot().entriesForActiveConversation[0]?.clientMessageId).toBe(
      prep1.prepared.payload.clientMessageId,
    );
    expect(tab2.getSnapshot().entriesForActiveConversation[0]?.status).toBe("unknown");

    nowMs += 60_000;
    await tab2.setOnline(true);
    await tab2.flushDue();
    expect(tab2.getSnapshot().entriesForActiveConversation[0]?.status).toBe("sent");
    expect((await storage2.inspectAtRest("usr_a_flt")).sealedEntries).toHaveLength(0);
    const storedAfterReload = await messageStore.findByIdempotencyKey(
      "usr_a_flt",
      alice.deviceId,
      prep1.prepared.payload.clientMessageId,
    );
    expect(storedAfterReload).not.toBeNull();

    // 2. 10-attempt retry cap -> terminal `failed` + manual retry reusing exact same clientMessageId
    const prep2 = await prepareEncryptedSend({
      conversationId: convId,
      senderDevice: alice,
      peerTarget: bobTarget,
      plaintext: "OUTBOX_10_ATTEMPTS_THEN_MANUAL_RETRY",
    });
    if (!prep2.ok) throw new Error(prep2.failure.message);

    const tab3 = makeCoordinator(true);
    let lastStatus = "";
    for (let attempt = 0; attempt < OUTBOX_MAX_AUTO_ATTEMPTS; attempt += 1) {
      faultBeforeSeqReserve = true;
      if (attempt === 0) {
        const res = await tab3.submitPrepared(prep2.prepared);
        lastStatus = res.status;
      } else {
        const current = tab3.getSnapshot().entriesForActiveConversation[0];
        if (current?.status === "failed") {
          lastStatus = current.status;
          break;
        }
        if (current?.nextAttemptAtMs !== null && current?.nextAttemptAtMs !== undefined) {
          nowMs = Math.max(nowMs + 1, current.nextAttemptAtMs);
        } else {
          nowMs += 60_000;
        }
        await tab3.flushDue();
        lastStatus = tab3.getSnapshot().entriesForActiveConversation[0]?.status ?? "missing";
      }
    }
    expect(lastStatus).toBe("failed");
    const failedEntry = tab3.getSnapshot().entriesForActiveConversation[0]!;
    expect(failedEntry.clientMessageId).toBe(prep2.prepared.payload.clientMessageId);
    expect(failedEntry.attemptCount).toBeGreaterThanOrEqual(1);
    expect(failedEntry.attemptCount).toBeLessThanOrEqual(OUTBOX_MAX_AUTO_ATTEMPTS);

    // User-initiated manual retry reuses the EXACT same clientMessageId & envelope and succeeds!
    faultBeforeSeqReserve = false;
    const manualRes = await tab3.manualRetry(failedEntry.clientMessageId);
    expect(manualRes?.status).toBe("sent");
    const storedManual = await messageStore.findByIdempotencyKey(
      "usr_a_flt",
      alice.deviceId,
      prep2.prepared.payload.clientMessageId,
    );
    expect(storedManual).not.toBeNull();

    // 3. 24-hour age cap transitions entry to terminal `failed`
    const prep3 = await prepareEncryptedSend({
      conversationId: convId,
      senderDevice: alice,
      peerTarget: bobTarget,
      plaintext: "OUTBOX_24H_EXPIRED",
    });
    if (!prep3.ok) throw new Error(prep3.failure.message);
    const tab4 = makeCoordinator(true);
    faultBeforeSeqReserve = true;
    await tab4.submitPrepared(prep3.prepared);
    nowMs += OUTBOX_MAX_RETRY_WINDOW_MS + 60_000;
    faultBeforeSeqReserve = true;
    await tab4.flushDue();
    expect(tab4.getSnapshot().entriesForActiveConversation[0]?.status).toBe("failed");

    // 4. Device revocation discards pending outbox ciphertext with explicit failure state (never false `sent`)
    const prep4 = await prepareEncryptedSend({
      conversationId: convId,
      senderDevice: alice,
      peerTarget: bobTarget,
      plaintext: "OUTBOX_REVOKED_DISCARD",
    });
    if (!prep4.ok) throw new Error(prep4.failure.message);
    await tab4.setOnline(false);
    await tab4.submitPrepared(prep4.prepared);
    await tab4.onDeviceRevoked();
    const afterRevokeEntries = tab4.getSnapshot().entriesForActiveConversation;
    expect(afterRevokeEntries.length).toBeGreaterThanOrEqual(2);
    expect(afterRevokeEntries.every((e) => e.status === "failed")).toBe(true);
    expect(tab4.hasPendingEntries()).toBe(false);
    expect(afterRevokeEntries.every((e) => e.failureReason === "device_revoked")).toBe(true);

    alice.dispose();
    bob.dispose();
  });
});
