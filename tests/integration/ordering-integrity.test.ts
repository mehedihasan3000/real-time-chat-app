import { randomUUID } from "node:crypto";
import type { Server } from "node:http";

import * as jose from "jose";
import { io as socketClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  MESSAGE_ALLOWED_PROTOCOL_VERSION,
  MESSAGE_SCHEMA_VERSION,
  SOCKET_NAMESPACE,
  SOCKET_SUBSCRIBE_EVENT,
  encodeHistoryCursor,
  type ConversationDetailResponse,
  type HistoryPageResponse,
  type MessageNewEvent,
  type MessageSendResponse,
  type SubmitMessageReceiptResponse,
} from "@chat/contracts";
import { OlmAccountDevice, base64UrlDecode, base64UrlEncode } from "@chat/crypto";

import { createApp } from "../../apps/api/src/app.js";
import { createVerifier, mintTestToken } from "../../apps/api/src/auth/jwt.js";
import { clearSessionCache, type SessionRecord } from "../../apps/api/src/auth/session.js";
import { MemoryConversationStore } from "../../apps/api/src/conversations/store.js";
import { MemoryDeviceKeyStore } from "../../apps/api/src/keys/store.js";
import { MemoryMessageStore } from "../../apps/api/src/messages/store.js";
import { MemoryProfileStore } from "../../apps/api/src/profiles/store.js";
import { MemoryReceiptStore } from "../../apps/api/src/receipts/store.js";
import {
  createLiveMessagePublisher,
  createSocketServer,
  publishMessageReceipt,
} from "../../apps/api/src/socket/index.js";
import {
  HistoryClient,
  ReceiptsAndUnreadController,
  ReceiptsClient,
  toReceivedMessageViewModel,
} from "../../apps/web/src/features/chat/index.js";
import type { MessageKey } from "../../apps/web/src/i18n/catalog.js";
import { translate, type MessageParams } from "../../apps/web/src/i18n/core.js";
import { ConversationCatchUpSynchronizer } from "../../apps/web/src/lib/realtime/sync.js";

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

function tamperCiphertext(encodedEnvelope: string): string {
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

describe("P2-18 Ordering/integrity hardening — live API + Socket.IO + Olm integration", () => {
  let server: Server;
  let closeSockets: () => Promise<void>;
  let baseUrl = "";
  let aliceToken = "";
  let bobToken = "";
  let conversationStore: MemoryConversationStore;
  let deviceKeyStore: MemoryDeviceKeyStore;
  let messageStore: MemoryMessageStore;
  let receiptStore: MemoryReceiptStore;
  let failNextInsert = false;
  let frozenNow = new Date("2026-12-01T14:00:00.000Z");

  const sessions = new Map<string, SessionRecord>();

  async function apiFetch<T>(
    path: string,
    token: string,
    init: RequestInit = {},
  ): Promise<{ status: number; body: Envelope<T> }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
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
    const shared = { ...keyPair, kid: "kid-p2-18-int" };

    const verifier = createVerifier({
      appOrigin: APP_ORIGIN,
      apiOrigin: API_ORIGIN,
      resolveKey: (async () => shared.publicKey as never) as never,
    });

    sessions.set("sess_alice_18", {
      sid: "sess_alice_18",
      userId: "usr_alice_18",
      revoked: false,
      authenticatedAt: frozenNow,
    });
    sessions.set("sess_bob_18", {
      sid: "sess_bob_18",
      userId: "usr_bob_18",
      revoked: false,
      authenticatedAt: frozenNow,
    });
    const sessionLookup = async (sid: string) => sessions.get(sid) ?? null;

    const aliceMinted = await mintTestToken({
      keyPair: shared,
      iss: APP_ORIGIN,
      aud: API_ORIGIN,
      sub: "usr_alice_18",
      sid: "sess_alice_18",
      emailVerified: true,
    });
    aliceToken = aliceMinted.token;
    const bobMinted = await mintTestToken({
      keyPair: shared,
      iss: APP_ORIGIN,
      aud: API_ORIGIN,
      sub: "usr_bob_18",
      sid: "sess_bob_18",
      emailVerified: true,
    });
    bobToken = bobMinted.token;

    conversationStore = new MemoryConversationStore();
    deviceKeyStore = new MemoryDeviceKeyStore();
    receiptStore = new MemoryReceiptStore();
    messageStore = new MemoryMessageStore({
      afterSeqReserveBeforeInsert: async () => {
        if (failNextInsert) {
          failNextInsert = false;
          throw new Error("Simulated write failure after seq reservation");
        }
      },
    });

    let liveMessagePublisher: ReturnType<typeof createLiveMessagePublisher> | null = null;
    let ioServer: ReturnType<typeof createSocketServer> | null = null;

    const profileStore = new MemoryProfileStore([
      {
        userId: "usr_alice_18",
        username: "alice_p218",
        displayName: "Alice",
        avatar: null,
        locale: "en",
        timeZone: "UTC",
      },
      {
        userId: "usr_bob_18",
        username: "bob_p218",
        displayName: "Bob",
        avatar: null,
        locale: "en",
        timeZone: "UTC",
      },
    ]);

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
      onReceiptAdvanced: async (event, conversation) => {
        if (ioServer) {
          await publishMessageReceipt(ioServer, event, conversation, { sessionLookup });
        }
      },
      now: () => frozenNow,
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
    });
    closeSockets = async () => {
      if (ioServer) {
        await ioServer.close();
      }
    };
  });

  afterAll(async () => {
    if (closeSockets) await closeSockets();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("enforces equal-timestamp seq stability, permanent gap recovery via catch-up, out-of-order/duplicate convergence, and zero false receipts on corruption", async () => {
    const alice = await OlmAccountDevice.create({ deviceId: "dev_alice_int18" });
    const bob = await OlmAccountDevice.create({ deviceId: "dev_bob_int18" });

    // Enroll both devices
    const enrollA = await apiFetch(
      `/api/v1/devices/${encodeURIComponent(alice.deviceId)}/keys`,
      aliceToken,
      { method: "POST", body: JSON.stringify({ bundle: alice.toPublicKeyBundle() }) },
    );
    expect(enrollA.status).toBe(200);
    const enrollB = await apiFetch(
      `/api/v1/devices/${encodeURIComponent(bob.deviceId)}/keys`,
      bobToken,
      { method: "POST", body: JSON.stringify({ bundle: bob.toPublicKeyBundle() }) },
    );
    expect(enrollB.status).toBe(200);

    // Create direct conversation
    const convRes = await apiFetch<ConversationDetailResponse>(
      "/api/v1/conversations",
      aliceToken,
      {
        method: "POST",
        body: JSON.stringify({ schemaVersion: 1, peerUserId: "usr_bob_18" }),
      },
    );
    expect(convRes.status).toBe(201);
    const convId = convRes.body.data!.conversation.id;

    // Create a second unrelated conversation to verify foreign-scope cursor rejection
    const convOther = await conversationStore.upsertDirect("usr_alice_18", "usr_carol_18");
    const foreignCursor = encodeHistoryCursor(convOther.conversation.id, 1);

    const foreignRes = await apiFetch<HistoryPageResponse>(
      `/api/v1/conversations/${encodeURIComponent(convId)}/messages?before=${encodeURIComponent(foreignCursor)}`,
      bobToken,
    );
    expect(foreignRes.status).toBe(400);
    expect(foreignRes.body.error?.code).toBe("INVALID_CURSOR");

    const overLimitRes = await apiFetch<HistoryPageResponse>(
      `/api/v1/conversations/${encodeURIComponent(convId)}/messages?limit=101`,
      bobToken,
    );
    expect(overLimitRes.status).toBe(400);
    expect(overLimitRes.body.error?.code).toBe("INVALID_REQUEST");

    const bobTarget = peerTargetFor("usr_bob_18", bob);

    // Helper to encrypt and POST a message at the current frozen timestamp
    const sendEncrypted = async (plaintext: string) => {
      const enc = await alice.encryptForPeer(bobTarget, plaintext);
      if (!enc.ok) throw new Error(enc.message);
      const clientMessageId = randomUUID();
      const res = await apiFetch<MessageSendResponse>(
        `/api/v1/conversations/${encodeURIComponent(convId)}/messages`,
        aliceToken,
        {
          method: "POST",
          body: JSON.stringify({
            schemaVersion: MESSAGE_SCHEMA_VERSION,
            clientMessageId,
            senderDeviceId: alice.deviceId,
            protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
            encryptedEnvelope: enc.value.encryptedEnvelope,
          }),
        },
      );
      return { res, enc: enc.value, clientMessageId };
    };

    // 1. Server-boundary downgrade & plaintext-fallback rejection: ZERO seq consumed!
    const probeEnc = await alice.encryptForPeer(bobTarget, "probe-not-persisted");
    if (!probeEnc.ok) throw new Error(probeEnc.message);

    const downgradeRes = await apiFetch(
      `/api/v1/conversations/${encodeURIComponent(convId)}/messages`,
      aliceToken,
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          clientMessageId: randomUUID(),
          senderDeviceId: alice.deviceId,
          protocolVersion: "dev-webcrypto-v0",
          encryptedEnvelope: probeEnc.value.encryptedEnvelope,
        }),
      },
    );
    expect(downgradeRes.status).toBe(422);
    expect(downgradeRes.body.error?.code).toBe("UNSUPPORTED_SCHEMA_VERSION");

    const plaintextRes = await apiFetch(
      `/api/v1/conversations/${encodeURIComponent(convId)}/messages`,
      aliceToken,
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          clientMessageId: randomUUID(),
          senderDeviceId: alice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: probeEnc.value.encryptedEnvelope,
          plaintext: "forbidden-plaintext-fallback",
        }),
      },
    );
    expect(plaintextRes.status).toBe(400);
    expect(plaintextRes.body.error?.code).toBe("INVALID_REQUEST");

    const truncatedRes = await apiFetch(
      `/api/v1/conversations/${encodeURIComponent(convId)}/messages`,
      aliceToken,
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: 1,
          clientMessageId: randomUUID(),
          senderDeviceId: alice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: "dGVzdA",
        }),
      },
    );
    expect(truncatedRes.status).toBe(400);

    // Still lastSeq === 0 after all rejected submissions!
    expect((await conversationStore.getById(convId))?.lastSeq).toBe(0);

    // 2. Connect Bob's socket and subscribe to collect real live `message:new` events
    const bobSocket = await connectSocket(baseUrl, bobToken);
    const liveEvents: MessageNewEvent[] = [];
    bobSocket.on("message:new", (envelope: Envelope<MessageNewEvent>) => {
      if (envelope.ok && envelope.data) {
        liveEvents.push(envelope.data);
      }
    });
    await new Promise<void>((resolve, reject) => {
      bobSocket.emit(
        SOCKET_SUBSCRIBE_EVENT,
        { schemaVersion: 1, conversationId: convId, data: {} },
        (ack: Envelope<unknown>) => (ack.ok ? resolve() : reject(new Error("subscribe failed"))),
      );
    });

    // 3. Submit seq=1, force permanent write-abort gap at seq=2, then submit seq=3 & seq=4
    //    ALL with IDENTICAL frozen `committedAt` timestamps (`TC-CHAT-007`)!
    frozenNow = new Date("2026-12-01T14:00:00.000Z");
    const s1 = await sendEncrypted("Equal-ts message one (seq 1)");
    expect(s1.res.status).toBe(201);
    expect(s1.res.body.data?.message.seq).toBe(1);

    // Trigger permanent gap on seq=2
    failNextInsert = true;
    const s2Failed = await sendEncrypted("Aborted write that reserves seq 2");
    expect(s2Failed.res.status).toBe(503);
    expect(s2Failed.res.body.error?.code).toBe("TEMPORARILY_UNAVAILABLE");

    // Next accepted messages receive seq=3 and seq=4 (seq=2 is permanently skipped) with identical timestamp!
    const s3 = await sendEncrypted("Equal-ts message three (seq 3)");
    expect(s3.res.status).toBe(201);
    expect(s3.res.body.data?.message.seq).toBe(3);

    const s4 = await sendEncrypted("Equal-ts message four (seq 4)");
    expect(s4.res.status).toBe(201);
    expect(s4.res.body.data?.message.seq).toBe(4);

    // All three persisted messages share the exact same committedAt instant!
    expect(s1.res.body.data?.message.committedAt).toBe("2026-12-01T14:00:00.000Z");
    expect(s3.res.body.data?.message.committedAt).toBe("2026-12-01T14:00:00.000Z");
    expect(s4.res.body.data?.message.committedAt).toBe("2026-12-01T14:00:00.000Z");

    // Wait briefly for live events to arrive on Bob's socket
    await new Promise((r) => setTimeout(r, 150));
    expect(liveEvents.map((e) => e.seq)).toEqual([1, 3, 4]);

    // 4. Feed Bob's ConversationCatchUpSynchronizer out-of-order + duplicated events:
    //    First apply seq=1, then inject seq=4 (gap over missing seq=2 & unfetched seq=3!),
    //    then replay duplicates of seq=1 and seq=3.
    const historyClient = new HistoryClient({
      apiOrigin: baseUrl,
      getToken: () => bobToken,
    });
    const receiptsClient = new ReceiptsClient({
      apiOrigin: baseUrl,
      expectedUserId: "usr_bob_18",
      getToken: () => bobToken,
    });

    const synchronizer = new ConversationCatchUpSynchronizer({
      accountId: "usr_bob_18",
      conversationId: convId,
      device: bob,
      historyClient,
    });

    const act1 = await synchronizer.onLiveMessage(liveEvents[0]!); // seq=1
    expect(act1.action).toBe("applied");
    expect(synchronizer.getLastAppliedSeq()).toBe(1);

    // Live seq=4 arrives before seq=3 -> MUST trigger authenticated catch-up from after=1!
    const act4 = await synchronizer.onLiveMessage(liveEvents[2]!); // seq=4
    expect(act4.action).toBe("gap_catchup_triggered");
    expect(synchronizer.getSnapshot().gapRecoveries).toBeGreaterThanOrEqual(1);
    expect(synchronizer.getLastAppliedSeq()).toBe(4);

    // Replaying duplicate live notifications (seq=1, seq=3, seq=4) produces no duplicates or corruption.
    expect((await synchronizer.onLiveMessage(liveEvents[0]!)).action).toBe("duplicate");
    expect((await synchronizer.onLiveMessage(liveEvents[1]!)).action).toBe("duplicate");
    expect((await synchronizer.onLiveMessage(liveEvents[2]!)).action).toBe("duplicate");

    const syncedItems = synchronizer.getItems();
    expect(syncedItems.map((m) => m.seq)).toEqual([1, 3, 4]);
    expect(syncedItems.map((m) => (m.kind === "decrypted" ? m.plaintext : "FAILED"))).toEqual([
      "Equal-ts message one (seq 1)",
      "Equal-ts message three (seq 3)",
      "Equal-ts message four (seq 4)",
    ]);

    // 5. Inject a freshly encrypted message with tampered ciphertext (seq=5) and a downgraded version (seq=6)
    //    directly into the timeline and verify ReceiptsAndUnreadController NEVER submits delivered/read
    //    receipts for corrupted records, while legitimate decrypted messages (1, 3, 4) DO submit receipts cleanly!
    const freshForTamper = await alice.encryptForPeer(bobTarget, "tamper-target-fresh-index");
    if (!freshForTamper.ok) throw new Error(freshForTamper.message);
    const tamperedEvent: MessageNewEvent = {
      ...liveEvents[2]!,
      messageId: "msg_corrupt_seq5",
      seq: 5,
      encryptedEnvelope: tamperCiphertext(freshForTamper.value.encryptedEnvelope),
    };
    const downgradedEvent: MessageNewEvent = {
      ...liveEvents[2]!,
      messageId: "msg_downgrade_seq6",
      seq: 6,
      protocolVersion: "olm-v0",
    };
    await synchronizer.onLiveMessage(tamperedEvent);
    await synchronizer.onLiveMessage(downgradedEvent);

    const allItems = synchronizer.getItems();
    expect(allItems.map((m) => m.seq)).toEqual([1, 3, 4, 5, 6]);
    expect(allItems[3]!.kind).toBe("decryption_failed");
    expect(allItems[4]!.kind).toBe("decryption_failed");

    // Verify EN/BN view models surface explicit corruption placeholders.
    const tEn = (key: MessageKey, params?: MessageParams) => translate("en", key, params);
    const fmtEn = (d: Date | string | number) => new Date(d).toISOString();
    const vm5 = toReceivedMessageViewModel(allItems[3]!, tEn, fmtEn);
    const vm6 = toReceivedMessageViewModel(allItems[4]!, tEn, fmtEn);
    expect(vm5.failureState).toBe("tampered-envelope");
    expect(vm5.canEmitDeliveryReceipt).toBe(false);
    expect(vm6.failureState).toBe("unsupported-version");
    expect(vm6.canEmitReadReceipt).toBe(false);

    // Enable reciprocal read sharing for Alice & Bob, then sync Bob's ReceiptsController against live API.
    await apiFetch("/api/v1/me/receipt-preferences", aliceToken, {
      method: "PATCH",
      body: JSON.stringify({ schemaVersion: 1, readReceiptsEnabled: true }),
    });
    await apiFetch("/api/v1/me/receipt-preferences", bobToken, {
      method: "PATCH",
      body: JSON.stringify({ schemaVersion: 1, readReceiptsEnabled: true }),
    });

    const submittedReceiptCalls: Array<{ type: string; messageId: string }> = [];
    const bobReceipts = new ReceiptsAndUnreadController({
      accountId: "usr_bob_18",
      conversationId: convId,
      focused: true,
      readReceiptsEnabled: true,
      focusDebounceMs: 10,
      onEmitReceipt: async (type, item) => {
        submittedReceiptCalls.push({ type, messageId: item.messageId });
        const result: SubmitMessageReceiptResponse = await receiptsClient.submitReceipt({
          conversationId: convId,
          messageId: item.messageId,
          type,
          deviceId: bob.deviceId,
        });
        expect(result.accepted).toBe(true);
        expect(result.stage).toBe(type);
      },
    });

    await bobReceipts.syncTimeline(allItems, { latestSeq: 6 });
    await new Promise((r) => setTimeout(r, 60));

    // Only genuine decrypted messages (seq 1, 3, 4) advanced delivered & read; seq 5 & 6 emitted ZERO receipts!
    const validIds = [liveEvents[0]!.messageId, liveEvents[1]!.messageId, liveEvents[2]!.messageId];
    expect(
      submittedReceiptCalls.filter((c) => c.type === "delivered").map((c) => c.messageId),
    ).toEqual(validIds);
    expect(submittedReceiptCalls.filter((c) => c.type === "read").map((c) => c.messageId)).toEqual(
      validIds,
    );
    expect(
      submittedReceiptCalls.some(
        (c) => c.messageId === "msg_corrupt_seq5" || c.messageId === "msg_downgrade_seq6",
      ),
    ).toBe(false);

    bobReceipts.dispose();
    synchronizer.dispose();
    bobSocket.close();
    alice.dispose();
    bob.dispose();
  });
});
