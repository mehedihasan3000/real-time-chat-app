import type { Server } from "node:http";

import * as jose from "jose";
import { io as socketClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  BLOCK_CREATED_EVENT,
  BLOCK_MAX,
  BLOCK_REMOVED_EVENT,
  MESSAGE_ALLOWED_PROTOCOL_VERSION,
  MESSAGE_SCHEMA_VERSION,
  SOCKET_NAMESPACE,
  SOCKET_SUBSCRIBE_EVENT,
  type BlockStateEvent,
  type ConversationDetailResponse,
  type ConversationListResponse,
  type ConversationPresenceResponse,
  type DevicePublicKeysResponse,
  type DiscoveryResponse,
  type HistoryPageResponse,
  type MessageNewEvent,
  type MessageSendResponse,
  type PresenceUpdateEvent,
  type ReadProgressResponse,
  type SubmitMessageReceiptResponse,
  type TypingSignalResponse,
} from "@chat/contracts";
import { OlmAccountDevice, decryptReceivedEnvelope, safetyNumberFor } from "@chat/crypto";

import { createApp } from "../../apps/api/src/app.js";
import { createVerifier, mintTestToken } from "../../apps/api/src/auth/jwt.js";
import { clearSessionCache, type SessionRecord } from "../../apps/api/src/auth/session.js";
import { MemoryBlockStore } from "../../apps/api/src/blocks/store.js";
import { MemoryConversationStore } from "../../apps/api/src/conversations/store.js";
import { MemoryDeviceKeyStore } from "../../apps/api/src/keys/store.js";
import { MemoryMessageStore } from "../../apps/api/src/messages/store.js";
import { InMemoryPresenceStore } from "../../apps/api/src/presence/store.js";
import { MemoryProfileStore } from "../../apps/api/src/profiles/store.js";
import { MemoryReceiptStore } from "../../apps/api/src/receipts/store.js";
import {
  createBlockStatePublisher,
  createLiveMessagePublisher,
  createPresenceSocketHooks,
  createSocketServer,
  publishMessageReceipt,
  publishPresenceUpdate,
  publishTypingUpdate,
} from "../../apps/api/src/socket/index.js";

const APP_ORIGIN = "http://127.0.0.1:3000";
const API_ORIGIN = "http://127.0.0.1:3001";

interface Envelope<T> {
  ok: boolean;
  requestId: string;
  data?: T;
  error?: { code: string; message: string; retryable: boolean };
}

function waitForEvent<T>(socket: ClientSocket, event: string, timeoutMs = 2000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    const onEvent = (payload: T) => {
      clearTimeout(timer);
      socket.off(event, onEvent);
      resolve(payload);
    };
    socket.on(event, onEvent);
  });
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

function subscribeConversation(socket: ClientSocket, conversationId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.emit(
      SOCKET_SUBSCRIBE_EVENT,
      { schemaVersion: 1, conversationId, data: {} },
      (ack: { ok?: boolean }) => {
        if (ack?.ok) resolve();
        else reject(new Error(`Subscribe failed for ${conversationId}`));
      },
    );
  });
}

describe("P2-16 integration — server-side bilateral blocking across all Phase 2 access points (TC-PROF-003, TC-CHAT-001, TC-PRES-002, TC-PRIV-003)", () => {
  let server: Server;
  let ioServer: ReturnType<typeof createSocketServer>;
  let baseUrl: string;

  let tokenAlice: string;
  let tokenBob: string;
  let tokenCarol: string;

  let aliceDevice: OlmAccountDevice;
  let bobDevice: OlmAccountDevice;

  let blockStore: MemoryBlockStore;
  let conversationStore: MemoryConversationStore;
  let messageStore: MemoryMessageStore;
  let deviceKeyStore: MemoryDeviceKeyStore;
  let presenceStore: InMemoryPresenceStore;
  let receiptStore: MemoryReceiptStore;

  let socketAliceTab1: ClientSocket;
  let socketAliceTab2: ClientSocket;
  let socketBob: ClientSocket;
  let socketCarol: ClientSocket;

  beforeAll(async () => {
    clearSessionCache();
    const keyPair = (await jose.generateKeyPair("Ed25519", {
      extractable: true,
    })) as unknown as {
      privateKey: import("jose").CryptoKey;
      publicKey: import("jose").CryptoKey;
      kid: string;
    };
    const shared = { ...keyPair, kid: "p2-16-kid" };

    const mint = (sub: string, sid: string) =>
      mintTestToken({
        sub,
        sid,
        emailVerified: true,
        iss: APP_ORIGIN,
        aud: API_ORIGIN,
        keyPair: shared,
      }).then((r) => r.token);

    tokenAlice = await mint("usr_alice", "sid_alice");
    tokenBob = await mint("usr_bob", "sid_bob");
    tokenCarol = await mint("usr_carol", "sid_carol");

    const sessions = new Map<string, SessionRecord>([
      [
        "sid_alice",
        { sid: "sid_alice", userId: "usr_alice", revoked: false, authenticatedAt: new Date() },
      ],
      [
        "sid_bob",
        { sid: "sid_bob", userId: "usr_bob", revoked: false, authenticatedAt: new Date() },
      ],
      [
        "sid_carol",
        { sid: "sid_carol", userId: "usr_carol", revoked: false, authenticatedAt: new Date() },
      ],
    ]);
    const sessionLookup = async (sid: string) => sessions.get(sid) ?? null;

    const verifier = createVerifier({
      appOrigin: APP_ORIGIN,
      apiOrigin: API_ORIGIN,
      resolveKey: (async () => shared.publicKey as never) as never,
    });

    blockStore = new MemoryBlockStore();
    conversationStore = new MemoryConversationStore();
    messageStore = new MemoryMessageStore();
    deviceKeyStore = new MemoryDeviceKeyStore();
    presenceStore = new InMemoryPresenceStore();
    receiptStore = new MemoryReceiptStore();

    const profileStore = new MemoryProfileStore([
      {
        userId: "usr_alice",
        username: "alice_p216",
        displayName: "Alice",
        avatar: null,
        locale: "en",
        timeZone: "UTC",
      },
      {
        userId: "usr_bob",
        username: "bob_p216",
        displayName: "Bob",
        avatar: null,
        locale: "en",
        timeZone: "UTC",
      },
      {
        userId: "usr_carol",
        username: "carol_p216",
        displayName: "Carol",
        avatar: null,
        locale: "en",
        timeZone: "UTC",
      },
      {
        userId: "usr_suspended",
        username: "suspended_p216",
        displayName: "Suspended",
        avatar: null,
        locale: "en",
        timeZone: "UTC",
      },
    ]);

    aliceDevice = await OlmAccountDevice.create({ deviceId: "dev_alice_p216" });
    bobDevice = await OlmAccountDevice.create({ deviceId: "dev_bob_p216" });

    let liveMessagePublisher: ReturnType<typeof createLiveMessagePublisher> | null = null;
    let blockStatePublisher: ReturnType<typeof createBlockStatePublisher> | null = null;

    const app = createApp({
      verifier,
      sessionLookup,
      blockStore,
      conversationStore,
      messageStore,
      deviceKeyStore,
      profileStore,
      presenceStore,
      receiptStore,
      userEligibilityLookup: (userId) => userId !== "usr_suspended",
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
      onPresenceUpdated: async (event, peerUserId) => {
        await publishPresenceUpdate(ioServer, event, peerUserId, { sessionLookup });
      },
      onTypingUpdated: async (event, peerUserId) => {
        await publishTypingUpdate(ioServer, event, peerUserId, { sessionLookup });
      },
      onBlockStateChanged: async (blockerUserId, event) => {
        if (blockStatePublisher) {
          await blockStatePublisher(blockerUserId, event);
        }
      },
    });

    server = app.listen(0);
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected ephemeral port.");
    baseUrl = `http://127.0.0.1:${address.port}`;

    let presenceHooks: ReturnType<typeof createPresenceSocketHooks> | null = null;
    ioServer = createSocketServer(server, {
      verifier,
      sessionLookup,
      allowedOrigins: [APP_ORIGIN],
      authorizer: {
        conversationLookup: async (id) => conversationStore.getById(id),
      },
      onPresenceConnect: (principal, connectionId) =>
        presenceHooks?.onPresenceConnect(principal, connectionId),
      onPresenceHeartbeat: (principal, connectionId, opts) =>
        presenceHooks?.onPresenceHeartbeat(principal, connectionId, opts),
      onPresenceDisconnect: (principal, connectionId) =>
        presenceHooks?.onPresenceDisconnect(principal, connectionId),
      onTyping: (principal, connectionId, payload) =>
        presenceHooks!.onTyping(principal, connectionId, payload),
    });

    presenceHooks = createPresenceSocketHooks(ioServer, {
      conversationStore,
      presenceStore,
      blockStore,
      sessionLookup,
    });
    liveMessagePublisher = createLiveMessagePublisher(ioServer, {
      conversationLookup: async (id) => conversationStore.getById(id),
      sessionLookup,
      deviceKeyStore,
      blockStore,
    });
    blockStatePublisher = createBlockStatePublisher(ioServer, { sessionLookup });

    // Enroll Alice and Bob active Olm devices via HTTP.
    const enroll = async (token: string, device: OlmAccountDevice) => {
      const bundle = device.toPublicKeyBundle();
      const res = await fetch(`${baseUrl}/api/v1/devices/${bundle.deviceId}/keys`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ bundle }),
      });
      expect(res.status).toBe(200);
    };
    await enroll(tokenAlice, aliceDevice);
    await enroll(tokenBob, bobDevice);

    // Enable reciprocal read receipts for both Alice and Bob to prove blocking overrides them.
    for (const token of [tokenAlice, tokenBob]) {
      const prefRes = await fetch(`${baseUrl}/api/v1/me/receipt-preferences`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ schemaVersion: 1, readReceiptsEnabled: true }),
      });
      expect(prefRes.status).toBe(200);
    }

    socketAliceTab1 = await connectSocket(baseUrl, tokenAlice);
    socketAliceTab2 = await connectSocket(baseUrl, tokenAlice);
    socketBob = await connectSocket(baseUrl, tokenBob);
    socketCarol = await connectSocket(baseUrl, tokenCarol);
  });

  afterAll(async () => {
    socketAliceTab1?.close();
    socketAliceTab2?.close();
    socketBob?.close();
    socketCarol?.close();
    await new Promise<void>((resolve) => ioServer.close(() => resolve()));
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

  it("enforces bilateral block across discovery, conversations, sends, presence/typing, receipts, unread, key invariance, 50-block cap, and unblock restoration", async () => {
    // 1. Baseline: Alice discovers Bob, suspended user is neutrally omitted (TC-PROF-003).
    const discBefore = await apiJson<DiscoveryResponse>(
      "/api/v1/discovery?username=bob_p216",
      tokenAlice,
    );
    expect(discBefore.status).toBe(200);
    expect(discBefore.headers.get("cache-control")).toBe("no-store");
    expect(discBefore.body.data?.items).toHaveLength(1);

    const discSuspended = await apiJson<DiscoveryResponse>(
      "/api/v1/discovery?username=suspended_p216",
      tokenAlice,
    );
    expect(discSuspended.status).toBe(200);
    expect(discSuspended.body.data?.items).toEqual([]);

    // 2. Create direct conversation and send message seq=1 from Alice -> Bob.
    const convCreate = await apiJson<{ conversation: { id: string }; created: boolean }>(
      "/api/v1/conversations",
      tokenAlice,
      { method: "POST", body: { schemaVersion: 1, peerUserId: "usr_bob" } },
    );
    expect(convCreate.status).toBe(201);
    const conversationId = convCreate.body.data!.conversation.id;

    await subscribeConversation(socketAliceTab1, conversationId);
    await subscribeConversation(socketBob, conversationId);

    const bobPubBefore = await apiJson<DevicePublicKeysResponse>(
      "/api/v1/devices/usr_bob/public-keys",
      tokenAlice,
    );
    const alicePubBefore = await apiJson<DevicePublicKeysResponse>(
      "/api/v1/devices/usr_alice/public-keys",
      tokenBob,
    );
    expect(bobPubBefore.status).toBe(200);
    expect(alicePubBefore.status).toBe(200);

    const safetyNumberBefore = await safetyNumberFor(
      { userId: "usr_alice", identityKey: alicePubBefore.body.data!.device!.identityKey },
      { userId: "usr_bob", identityKey: bobPubBefore.body.data!.device!.identityKey },
    );

    const bobBundle = bobDevice.toPublicKeyBundle();
    const enc1 = await aliceDevice.encryptForPeer(
      {
        peerUserId: "usr_bob",
        peerDeviceId: bobBundle.deviceId,
        peerIdentityKey: bobBundle.identityKey,
        peerSenderKey: bobBundle.senderKey,
        peerOneTimeOrFallbackKey: bobBundle.oneTimeKeys[0]!.key,
      },
      "Hello before block — বাংলা বার্তা",
    );
    expect(enc1.ok).toBe(true);
    if (!enc1.ok) throw new Error("encrypt failed");

    const bobReceivesMsg1 = waitForEvent<Envelope<MessageNewEvent>>(socketBob, "message:new");
    const send1 = await apiJson<MessageSendResponse>(
      `/api/v1/conversations/${conversationId}/messages`,
      tokenAlice,
      {
        method: "POST",
        body: {
          schemaVersion: MESSAGE_SCHEMA_VERSION,
          clientMessageId: "11111111-1111-4111-8111-111111111111",
          senderDeviceId: aliceDevice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: enc1.value.encryptedEnvelope,
        },
      },
    );
    expect(send1.status).toBe(201);
    const msg1Id = send1.body.data!.message.messageId;
    const liveMsg1 = await bobReceivesMsg1;
    const dec1 = await decryptReceivedEnvelope(bobDevice, liveMsg1.data!, {
      peerUserId: "usr_alice",
      expectedPeerIdentityKey: aliceDevice.identityKey,
      expectedPeerSenderKey: aliceDevice.senderKey,
    });
    expect(dec1.ok && dec1.plaintext).toBe("Hello before block — বাংলা বার্তা");

    // Bob submits delivered receipt before block -> succeeds.
    const deliveredBefore = await apiJson<SubmitMessageReceiptResponse>(
      `/api/v1/conversations/${conversationId}/messages/${msg1Id}/receipt`,
      tokenBob,
      {
        method: "POST",
        body: { schemaVersion: 1, type: "delivered", deviceId: bobDevice.deviceId },
      },
    );
    expect(deliveredBefore.status).toBe(200);
    expect(deliveredBefore.body.data?.accepted).toBe(true);

    // Presence is online before block.
    const presBefore = await apiJson<ConversationPresenceResponse>(
      `/api/v1/conversations/${conversationId}/presence`,
      tokenBob,
    );
    expect(presBefore.body.data?.presence.status).toBe("online");

    // 3. Track silent non-disclosure on Bob & Carol when Alice blocks Bob.
    const bobBlockedEvents: unknown[] = [];
    const carolBlockedEvents: unknown[] = [];
    const bobNewMessages: unknown[] = [];
    const aliceNewMessages: unknown[] = [];
    const aliceReceipts: unknown[] = [];
    const bobTypingEvents: unknown[] = [];
    const aliceTypingEvents: unknown[] = [];

    socketBob.on(BLOCK_CREATED_EVENT, (p) => bobBlockedEvents.push(p));
    socketBob.on(BLOCK_REMOVED_EVENT, (p) => bobBlockedEvents.push(p));
    socketCarol.on(BLOCK_CREATED_EVENT, (p) => carolBlockedEvents.push(p));
    socketBob.on("message:new", (p) => bobNewMessages.push(p));
    socketAliceTab1.on("message:new", (p) => aliceNewMessages.push(p));
    socketAliceTab1.on("message:receipt", (p) => aliceReceipts.push(p));
    socketBob.on("typing:update", (p) => bobTypingEvents.push(p));
    socketAliceTab1.on("typing:update", (p) => aliceTypingEvents.push(p));

    // Reject operator injection on POST /blocks.
    const opBad = await apiJson("/api/v1/blocks", tokenAlice, {
      method: "POST",
      body: { blockedUserId: "usr_bob", $ne: "x" },
    });
    expect(opBad.status).toBe(400);

    // Alice blocks Bob: BOTH of Alice's tabs receive block:created; Bob receives masked presence only.
    const aliceTab1BlockCreated = waitForEvent<Envelope<BlockStateEvent>>(
      socketAliceTab1,
      BLOCK_CREATED_EVENT,
    );
    const aliceTab2BlockCreated = waitForEvent<Envelope<BlockStateEvent>>(
      socketAliceTab2,
      BLOCK_CREATED_EVENT,
    );
    const bobPresenceMasked = waitForEvent<Envelope<PresenceUpdateEvent>>(
      socketBob,
      "presence:update",
    );

    const blockRes = await apiJson<{ blockedUserId: string }>("/api/v1/blocks", tokenAlice, {
      method: "POST",
      body: { blockedUserId: "usr_bob" },
    });
    expect(blockRes.status).toBe(200);
    expect(blockRes.headers.get("cache-control")).toBe("no-store");
    expect(blockRes.body.data).toEqual({ blockedUserId: "usr_bob" });

    const [tab1Evt, tab2Evt, bobPresEvt] = await Promise.all([
      aliceTab1BlockCreated,
      aliceTab2BlockCreated,
      bobPresenceMasked,
    ]);
    expect(tab1Evt.data).toMatchObject({ blockedUserId: "usr_bob", blocked: true });
    expect(tab2Evt.data).toMatchObject({ blockedUserId: "usr_bob", blocked: true });
    expect(bobPresEvt.data?.status).toBe("unknown");
    expect(bobBlockedEvents).toEqual([]);
    expect(carolBlockedEvents).toEqual([]);

    // Clear initial block-clear typing events before testing typing suppression.
    bobTypingEvents.length = 0;
    aliceTypingEvents.length = 0;

    // 4. Discovery omits blocked pair in BOTH directions; Carol still finds both (TC-PROF-003).
    const discAtoB = await apiJson<DiscoveryResponse>(
      "/api/v1/discovery?username=bob_p216",
      tokenAlice,
    );
    const discBtoA = await apiJson<DiscoveryResponse>(
      "/api/v1/discovery?username=alice_p216",
      tokenBob,
    );
    const discCtoB = await apiJson<DiscoveryResponse>(
      "/api/v1/discovery?username=bob_p216",
      tokenCarol,
    );
    expect(discAtoB.body.data?.items).toEqual([]);
    expect(discBtoA.body.data?.items).toEqual([]);
    expect(discCtoB.body.data?.items).toHaveLength(1);

    // 5. Conversation create/retrieve under block (TC-CHAT-001).
    const createAtoB = await apiJson("/api/v1/conversations", tokenAlice, {
      method: "POST",
      body: { schemaVersion: 1, peerUserId: "usr_bob" },
    });
    expect(createAtoB.status).toBe(403);
    expect(createAtoB.body.error?.code).toBe("BLOCKED");

    const createBtoA = await apiJson("/api/v1/conversations", tokenBob, {
      method: "POST",
      body: { schemaVersion: 1, peerUserId: "usr_alice" },
    });
    const createBtoNonexistent = await apiJson("/api/v1/conversations", tokenBob, {
      method: "POST",
      body: { schemaVersion: 1, peerUserId: "usr_does_not_exist" },
    });
    expect(createBtoA.status).toBe(404);
    expect(createBtoA.body.error?.code).toBe("USER_UNAVAILABLE");
    expect(createBtoA.body.error?.message).toBe(createBtoNonexistent.body.error?.message);

    // Existing conversation remains readable for BOTH; blockedByViewer is ONLY true for blocker!
    const detailAlice = await apiJson<ConversationDetailResponse>(
      `/api/v1/conversations/${conversationId}`,
      tokenAlice,
    );
    const detailBob = await apiJson<ConversationDetailResponse>(
      `/api/v1/conversations/${conversationId}`,
      tokenBob,
    );
    expect(detailAlice.status).toBe(200);
    expect(detailAlice.body.data?.conversation.blockedByViewer).toBe(true);
    expect(detailBob.status).toBe(200);
    expect(detailBob.body.data?.conversation.blockedByViewer).toBe(false);
    expect(JSON.stringify(detailBob.body)).not.toContain("blockedByPeer");

    // Existing history remains readable for BOTH.
    const histAlice = await apiJson<HistoryPageResponse>(
      `/api/v1/conversations/${conversationId}/messages`,
      tokenAlice,
    );
    const histBob = await apiJson<HistoryPageResponse>(
      `/api/v1/conversations/${conversationId}/messages`,
      tokenBob,
    );
    expect(histAlice.status).toBe(200);
    expect(histAlice.body.data?.items).toHaveLength(1);
    expect(histBob.status).toBe(200);
    expect(histBob.body.data?.items).toHaveLength(1);

    // 6. Sends fail in BOTH directions with ZERO ciphertext persisted & unchanged unread!
    const encBlockedFromAlice = await aliceDevice.encryptForPeer(
      {
        peerUserId: "usr_bob",
        peerDeviceId: bobBundle.deviceId,
        peerIdentityKey: bobBundle.identityKey,
        peerSenderKey: bobBundle.senderKey,
        peerOneTimeOrFallbackKey: bobBundle.fallbackKey.key,
      },
      "Should never persist from blocker",
    );
    expect(encBlockedFromAlice.ok).toBe(true);
    if (!encBlockedFromAlice.ok) throw new Error("encrypt failed");

    const aliceBundle = aliceDevice.toPublicKeyBundle();
    const encBlockedFromBob = await bobDevice.encryptForPeer(
      {
        peerUserId: "usr_alice",
        peerDeviceId: aliceBundle.deviceId,
        peerIdentityKey: aliceBundle.identityKey,
        peerSenderKey: aliceBundle.senderKey,
        peerOneTimeOrFallbackKey: aliceBundle.oneTimeKeys[0]!.key,
      },
      "Should never persist from blocked user",
    );
    expect(encBlockedFromBob.ok).toBe(true);
    if (!encBlockedFromBob.ok) throw new Error("encrypt failed");

    const sendBlockedA = await apiJson<MessageSendResponse>(
      `/api/v1/conversations/${conversationId}/messages`,
      tokenAlice,
      {
        method: "POST",
        body: {
          schemaVersion: MESSAGE_SCHEMA_VERSION,
          clientMessageId: "22222222-2222-4222-8222-222222222222",
          senderDeviceId: aliceDevice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: encBlockedFromAlice.value.encryptedEnvelope,
        },
      },
    );
    expect(sendBlockedA.status).toBe(403);
    expect(sendBlockedA.body.error?.code).toBe("BLOCKED");

    const sendBlockedB = await apiJson<MessageSendResponse>(
      `/api/v1/conversations/${conversationId}/messages`,
      tokenBob,
      {
        method: "POST",
        body: {
          schemaVersion: MESSAGE_SCHEMA_VERSION,
          clientMessageId: "33333333-3333-4333-8333-333333333333",
          senderDeviceId: bobDevice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: encBlockedFromBob.value.encryptedEnvelope,
        },
      },
    );
    expect(sendBlockedB.status).toBe(403);
    expect(sendBlockedB.body.error?.code).toBe("UNAVAILABLE");
    expect(sendBlockedB.body.error?.message.toLowerCase()).not.toContain("block");

    // Verify ZERO ciphertext persisted and lastSeq / unread counts unchanged!
    const storedAfterBlockedSends = await messageStore.listByConversation(conversationId);
    expect(storedAfterBlockedSends).toHaveLength(1);
    const convAfterBlockedSends = await conversationStore.getById(conversationId);
    expect(convAfterBlockedSends?.lastSeq).toBe(1);
    expect(bobNewMessages).toEqual([]);
    expect(aliceNewMessages).toEqual([]);

    const aliceUnread = await apiJson<ReadProgressResponse>(
      `/api/v1/conversations/${conversationId}/read-progress`,
      tokenAlice,
    );
    expect(aliceUnread.body.data?.progress.unreadCount).toBe(0);

    // 7. Presence & typing stop in BOTH directions (TC-PRES-002).
    const presA = await apiJson<ConversationPresenceResponse>(
      `/api/v1/conversations/${conversationId}/presence`,
      tokenAlice,
    );
    const presB = await apiJson<ConversationPresenceResponse>(
      `/api/v1/conversations/${conversationId}/presence`,
      tokenBob,
    );
    expect(presA.body.data?.presence.status).toBe("unknown");
    expect(presA.body.data?.presence.typing).toBe(false);
    expect(presB.body.data?.presence.status).toBe("unknown");
    expect(presB.body.data?.presence.typing).toBe(false);

    const typingA = await apiJson<TypingSignalResponse>(
      `/api/v1/conversations/${conversationId}/typing`,
      tokenAlice,
      { method: "POST", body: { schemaVersion: 1, isTyping: true } },
    );
    const typingB = await apiJson<TypingSignalResponse>(
      `/api/v1/conversations/${conversationId}/typing`,
      tokenBob,
      { method: "POST", body: { schemaVersion: 1, isTyping: true } },
    );
    expect(typingA.body.data?.typing.suppressed).toBe(true);
    expect(typingB.body.data?.typing.suppressed).toBe(true);
    expect(bobTypingEvents).toEqual([]);
    expect(aliceTypingEvents).toEqual([]);

    // 8. New read receipt is silently suppressed under bilateral block (TC-PRIV-003).
    const readBlocked = await apiJson<SubmitMessageReceiptResponse>(
      `/api/v1/conversations/${conversationId}/messages/${msg1Id}/receipt`,
      tokenBob,
      { method: "POST", body: { schemaVersion: 1, type: "read", deviceId: bobDevice.deviceId } },
    );
    expect(readBlocked.status).toBe(200);
    expect(readBlocked.body.data?.accepted).toBe(false);
    expect(readBlocked.body.data?.suppressedReason).toBe("policy");
    expect(aliceReceipts).toEqual([]);

    // 9. Private block list isolation & 50-block limit enforcement.
    const bobList = await apiJson<{ items: Array<{ blockedUserId: string }> }>(
      "/api/v1/blocks",
      tokenBob,
    );
    expect(bobList.status).toBe(200);
    expect(bobList.headers.get("cache-control")).toBe("no-store");
    expect(bobList.body.data?.items).toEqual([]);

    for (let i = 1; i < BLOCK_MAX; i += 1) {
      const fill = await apiJson("/api/v1/blocks", tokenAlice, {
        method: "POST",
        body: { blockedUserId: `usr_cap_${i}` },
      });
      expect(fill.status).toBe(200);
    }
    const overCap = await apiJson("/api/v1/blocks", tokenAlice, {
      method: "POST",
      body: { blockedUserId: "usr_cap_overflow" },
    });
    expect(overCap.status).toBe(429);
    expect(overCap.body.error?.code).toBe("RATE_LIMITED");

    // 10. Key material & safety numbers remain completely unchanged (DEC-008 §3).
    const bobPubDuring = await apiJson<DevicePublicKeysResponse>(
      "/api/v1/devices/usr_bob/public-keys",
      tokenAlice,
    );
    const alicePubDuring = await apiJson<DevicePublicKeysResponse>(
      "/api/v1/devices/usr_alice/public-keys",
      tokenBob,
    );
    expect(bobPubDuring.body.data?.device?.identityKey).toBe(
      bobPubBefore.body.data?.device?.identityKey,
    );
    expect(alicePubDuring.body.data?.device?.identityKey).toBe(
      alicePubBefore.body.data?.device?.identityKey,
    );
    const safetyNumberDuring = await safetyNumberFor(
      { userId: "usr_alice", identityKey: alicePubDuring.body.data!.device!.identityKey },
      { userId: "usr_bob", identityKey: bobPubDuring.body.data!.device!.identityKey },
    );
    expect(safetyNumberDuring.digits).toBe(safetyNumberBefore.digits);

    // 11. Unblock Bob: blocker-scoped block:removed to Alice tabs ONLY, presence restored,
    // zero block history retained, and discovery/messaging/receipts/typing restored!
    const aliceTab1Removed = waitForEvent<Envelope<BlockStateEvent>>(
      socketAliceTab1,
      BLOCK_REMOVED_EVENT,
    );
    const aliceTab2Removed = waitForEvent<Envelope<BlockStateEvent>>(
      socketAliceTab2,
      BLOCK_REMOVED_EVENT,
    );
    const bobPresenceRestored = waitForEvent<Envelope<PresenceUpdateEvent>>(
      socketBob,
      "presence:update",
    );

    const unblockRes = await apiJson<{ removed: boolean }>("/api/v1/blocks/usr_bob", tokenAlice, {
      method: "DELETE",
    });
    expect(unblockRes.status).toBe(200);
    expect(unblockRes.headers.get("cache-control")).toBe("no-store");
    expect(unblockRes.body.data).toEqual({ removed: true });

    const [rem1, rem2, presRestored] = await Promise.all([
      aliceTab1Removed,
      aliceTab2Removed,
      bobPresenceRestored,
    ]);
    expect(rem1.data).toMatchObject({ blockedUserId: "usr_bob", blocked: false });
    expect(rem2.data).toMatchObject({ blockedUserId: "usr_bob", blocked: false });
    expect(presRestored.data?.status).toBe("online");
    expect(bobBlockedEvents).toEqual([]);

    // No block/unblock history retained for usr_bob.
    const aliceListAfter = await apiJson<{ items: Array<{ blockedUserId: string }> }>(
      "/api/v1/blocks?limit=50",
      tokenAlice,
    );
    expect(aliceListAfter.body.data?.items.some((x) => x.blockedUserId === "usr_bob")).toBe(false);

    // Discovery, conversation list, messaging, typing, and receipts restored immediately!
    const discRestored = await apiJson<DiscoveryResponse>(
      "/api/v1/discovery?username=alice_p216",
      tokenBob,
    );
    expect(discRestored.body.data?.items).toHaveLength(1);

    const listAliceRestored = await apiJson<ConversationListResponse>(
      "/api/v1/conversations",
      tokenAlice,
    );
    expect(listAliceRestored.body.data?.items[0]?.blockedByViewer).toBe(false);

    const aliceReceivesMsg2 = waitForEvent<Envelope<MessageNewEvent>>(
      socketAliceTab1,
      "message:new",
    );
    const send2 = await apiJson<MessageSendResponse>(
      `/api/v1/conversations/${conversationId}/messages`,
      tokenBob,
      {
        method: "POST",
        body: {
          schemaVersion: MESSAGE_SCHEMA_VERSION,
          clientMessageId: "44444444-4444-4444-8444-444444444444",
          senderDeviceId: bobDevice.deviceId,
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: encBlockedFromBob.value.encryptedEnvelope,
        },
      },
    );
    expect(send2.status).toBe(201);
    expect(send2.body.data?.message.seq).toBe(2);
    const liveMsg2 = await aliceReceivesMsg2;
    const dec2 = await decryptReceivedEnvelope(aliceDevice, liveMsg2.data!, {
      peerUserId: "usr_bob",
      expectedPeerIdentityKey: bobDevice.identityKey,
      expectedPeerSenderKey: bobDevice.senderKey,
    });
    expect(dec2.ok && dec2.plaintext).toBe("Should never persist from blocked user");

    // Read receipt on msg1 now succeeds after unblock!
    const readAfterUnblock = await apiJson<SubmitMessageReceiptResponse>(
      `/api/v1/conversations/${conversationId}/messages/${msg1Id}/receipt`,
      tokenBob,
      { method: "POST", body: { schemaVersion: 1, type: "read", deviceId: bobDevice.deviceId } },
    );
    expect(readAfterUnblock.status).toBe(200);
    expect(readAfterUnblock.body.data?.accepted).toBe(true);

    // Typing restored after unblock!
    const typingRestored = await apiJson<TypingSignalResponse>(
      `/api/v1/conversations/${conversationId}/typing`,
      tokenBob,
      { method: "POST", body: { schemaVersion: 1, isTyping: true } },
    );
    expect(typingRestored.body.data?.typing.accepted).toBe(true);
    expect(typingRestored.body.data?.typing.suppressed).toBe(false);
  });
});
