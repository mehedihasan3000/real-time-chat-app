import { createServer, type Server } from "node:http";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { io as socketIoClient, type Socket } from "socket.io-client";
import {
  PRESENCE_SCHEMA_VERSION,
  SOCKET_NAMESPACE,
  SOCKET_SUBSCRIBE_EVENT,
  type Envelope,
} from "@chat/contracts";
import { OlmAccountDevice, type OlmPeerTarget } from "@chat/crypto";

import { createApp } from "../../apps/api/src/app.js";
import { createVerifier, mintTestToken } from "../../apps/api/src/auth/jwt.js";
import { clearSessionCache, type SessionRecord } from "../../apps/api/src/auth/session.js";
import { MemoryBlockStore } from "../../apps/api/src/blocks/store.js";
import { MemoryConversationStore } from "../../apps/api/src/conversations/index.js";
import { MemoryDeviceKeyStore } from "../../apps/api/src/keys/store.js";
import { MemoryMessageStore, MessageRateLimiter } from "../../apps/api/src/messages/index.js";
import { InMemoryPresenceStore } from "../../apps/api/src/presence/index.js";
import { MemoryProfileStore, type ProfileRecord } from "../../apps/api/src/profiles/store.js";
import { MemoryReceiptStore } from "../../apps/api/src/receipts/index.js";
import {
  createLiveMessagePublisher,
  createLiveReceiptPublisher,
  createPresenceSocketHooks,
  createSocketServer,
  publishPresenceUpdate,
  publishTypingUpdate,
  type publishMessageNew,
  type publishMessageReceipt,
} from "../../apps/api/src/socket/index.js";
import {
  ConversationListController,
  ConversationThreadController,
  ConversationsApiError,
  createHttpConversationWorkspaceTransport,
  parseMessageNewEventEnvelope,
} from "../../apps/web/src/features/chat/index.js";

const ISS = "https://app.example.test";
const AUD = "https://api.example.test";

let server!: Server;
let ioServer: ReturnType<typeof createSocketServer> | null = null;
let boundPort = 0;
let baseUrl = "";
let keyPair!: Awaited<ReturnType<typeof mintTestToken>>["keyPair"];
let verifier!: ReturnType<typeof createVerifier>;

let tokens = new Map<string, string>();
let sessions = new Map<string, SessionRecord>();
let profileMap = new Map<string, ProfileRecord>();
let currentNow = new Date();

let blockStore = new MemoryBlockStore();
let conversationStore = new MemoryConversationStore();
let deviceKeyStore = new MemoryDeviceKeyStore();
let messageStore = new MemoryMessageStore();
let messageRateLimiter = new MessageRateLimiter();
let receiptStore = new MemoryReceiptStore();
let presenceStore = new InMemoryPresenceStore();

const rawSockets: Socket[] = [];
const olmDevices: OlmAccountDevice[] = [];
const listControllers: ConversationListController[] = [];
const threadControllers: ConversationThreadController[] = [];

function tok(userId: string): string {
  const value = tokens.get(userId);
  if (!value) throw new Error(`Missing token for ${userId}`);
  return value;
}

const proxyOf = <T extends object>(getter: () => T): T =>
  new Proxy({} as T, {
    get(_target, prop) {
      const current = getter();
      const value = Reflect.get(current, prop, current);
      return typeof value === "function" ? value.bind(current) : value;
    },
  });

const backingProfileStore = new MemoryProfileStore();
const profileStoreProxy: MemoryProfileStore = Object.assign(
  Object.create(Object.getPrototypeOf(backingProfileStore)),
  backingProfileStore,
  {
    async getByUserId(userId: string) {
      return profileMap.get(userId) ?? null;
    },
  },
);

const sessionLookup = async (sid: string) => sessions.get(sid) ?? null;
const conversationLookup = async (id: string) => conversationStore.getById(id);

function buildBackend() {
  let ioRef: ReturnType<typeof createSocketServer> | null = null;
  let presenceHooksRef: ReturnType<typeof createPresenceSocketHooks> | null = null;
  let msgPublishHook:
    | ((
        record: Parameters<typeof publishMessageNew>[1],
        conv: Parameters<typeof publishMessageNew>[2],
      ) => Promise<void>)
    | null = null;
  let receiptPublishHook:
    | ((
        event: Parameters<typeof publishMessageReceipt>[1],
        conv: Parameters<typeof publishMessageReceipt>[2],
      ) => Promise<void>)
    | null = null;

  const app = createApp({
    verifier,
    sessionLookup,
    conversationLookup,
    conversationStore: proxyOf(() => conversationStore),
    messageStore: proxyOf(() => messageStore),
    messageRateLimiter: proxyOf(() => messageRateLimiter),
    deviceKeyStore: proxyOf(() => deviceKeyStore),
    profileStore: profileStoreProxy,
    blockStore: proxyOf(() => blockStore),
    receiptStore: proxyOf(() => receiptStore),
    presenceStore: proxyOf(() => presenceStore),
    onMessageCommitted: async (record, conversation) => {
      if (msgPublishHook) await msgPublishHook(record, conversation);
    },
    onReceiptAdvanced: async (event, conversation) => {
      if (receiptPublishHook) await receiptPublishHook(event, conversation);
    },
    onPresenceUpdated: async (event, peerUserId) => {
      if (ioRef) {
        await publishPresenceUpdate(ioRef, event, peerUserId, {
          sessionLookup,
          now: () => currentNow,
        });
      }
    },
    onTypingUpdated: async (event, peerUserId) => {
      if (ioRef) {
        await publishTypingUpdate(ioRef, event, peerUserId, {
          sessionLookup,
          now: () => currentNow,
        });
      }
    },
    now: () => currentNow,
  });

  const httpServer = createServer(app);
  const io = createSocketServer(httpServer, {
    verifier,
    sessionLookup,
    authorizer: { conversationLookup },
    allowedOrigins: [ISS],
    onPresenceConnect: async (principal, connectionId) => {
      await presenceHooksRef?.onPresenceConnect(principal, connectionId);
    },
    onPresenceHeartbeat: async (principal, connectionId, opts) => {
      await presenceHooksRef?.onPresenceHeartbeat(principal, connectionId, opts);
    },
    onPresenceDisconnect: async (principal, connectionId) => {
      await presenceHooksRef?.onPresenceDisconnect(principal, connectionId);
    },
    onTyping: async (principal, connectionId, payload) => {
      if (!presenceHooksRef) {
        return { ok: true };
      }
      return presenceHooksRef.onTyping(principal, connectionId, payload);
    },
  });
  ioRef = io;

  presenceHooksRef = createPresenceSocketHooks(io, {
    conversationStore: proxyOf(() => conversationStore),
    presenceStore: proxyOf(() => presenceStore),
    blockStore: proxyOf(() => blockStore),
    sessionLookup,
    now: () => currentNow,
  });

  msgPublishHook = createLiveMessagePublisher(io, {
    conversationLookup,
    sessionLookup,
    deviceKeyStore: proxyOf(() => deviceKeyStore),
    blockStore: proxyOf(() => blockStore),
    requireConversationRoom: true,
    now: () => currentNow,
  });

  receiptPublishHook = createLiveReceiptPublisher(io, {
    conversationLookup,
    sessionLookup,
    deviceKeyStore: proxyOf(() => deviceKeyStore),
    blockStore: proxyOf(() => blockStore),
    now: () => currentNow,
  });

  return { httpServer, io };
}

async function seedUser(userId: string, username: string, displayName: string): Promise<void> {
  const sid = `sess_${userId}`;
  const minted = await mintTestToken({
    sub: userId,
    sid,
    emailVerified: true,
    iss: ISS,
    aud: AUD,
    keyPair,
    expiresInSeconds: 300,
  });
  tokens.set(userId, minted.token);
  sessions.set(sid, {
    sid,
    userId,
    revoked: false,
    authenticatedAt: new Date(currentNow.getTime() - 60_000),
  });
  profileMap.set(userId, {
    userId,
    username,
    displayName,
    avatar: null,
    locale: "en",
    timeZone: "UTC",
  });
}

async function enrollDevice(userId: string, deviceId: string): Promise<OlmAccountDevice> {
  const device = await OlmAccountDevice.create({ deviceId });
  olmDevices.push(device);
  const res = await fetch(`${baseUrl}/api/v1/devices/${encodeURIComponent(deviceId)}/keys`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tok(userId)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ bundle: device.toPublicKeyBundle() }),
  });
  expect(res.status).toBe(200);
  return device;
}

function targetFor(userId: string, device: OlmAccountDevice): OlmPeerTarget {
  const bundle = device.toPublicKeyBundle();
  return {
    peerUserId: userId,
    peerDeviceId: bundle.deviceId,
    peerIdentityKey: bundle.identityKey,
    peerSenderKey: bundle.senderKey,
    peerOneTimeOrFallbackKey: bundle.oneTimeKeys[0]?.key ?? bundle.fallbackKey.key,
  };
}

async function connectSocket(userId: string, conversationId: string): Promise<Socket> {
  const socket = socketIoClient(`${baseUrl}${SOCKET_NAMESPACE}`, {
    auth: { token: tok(userId) },
    extraHeaders: { Origin: ISS },
    transports: ["websocket"],
    reconnection: false,
  });
  rawSockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Socket connect timeout for ${userId}`)), 5000);
    socket.once("connected", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("connect_error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  await new Promise<void>((resolve, reject) => {
    socket.emit(
      SOCKET_SUBSCRIBE_EVENT,
      { schemaVersion: 1, data: { conversationId } },
      (ack: Envelope<unknown>) => {
        if (ack?.ok) resolve();
        else reject(new Error(`Subscribe failed: ${JSON.stringify(ack)}`));
      },
    );
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  return socket;
}

async function waitForCondition(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("P2-13 Conversation UI integration — live Express + Socket.IO + Olm WASM", () => {
  beforeAll(async () => {
    const initial = await mintTestToken({
      sub: "usr_boot",
      sid: "sess_boot",
      emailVerified: true,
      iss: ISS,
      aud: AUD,
    });
    keyPair = initial.keyPair;
    verifier = createVerifier({
      appOrigin: ISS,
      apiOrigin: AUD,
      resolveKey: (async () => keyPair.publicKey as never) as never,
    });

    const built = buildBackend();
    server = built.httpServer;
    ioServer = built.io;
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        boundPort = typeof addr === "object" && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${boundPort}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (ioServer) await ioServer.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    clearSessionCache();
    tokens = new Map();
    sessions = new Map();
    profileMap = new Map();
    currentNow = new Date();
    blockStore = new MemoryBlockStore();
    conversationStore = new MemoryConversationStore();
    deviceKeyStore = new MemoryDeviceKeyStore();
    messageStore = new MemoryMessageStore();
    messageRateLimiter = new MessageRateLimiter();
    receiptStore = new MemoryReceiptStore();
    presenceStore = new InMemoryPresenceStore();

    await seedUser("usr_alice", "alice_chat", "Alice Ahmed");
    await seedUser("usr_bob", "bob_chat", "Bob Rahman");
    await seedUser("usr_mallory", "mallory_out", "Mallory Outsider");
  });

  afterEach(async () => {
    for (const c of listControllers.splice(0)) c.dispose();
    for (const c of threadControllers.splice(0)) c.dispose();
    for (const s of rawSockets.splice(0)) s.disconnect();
    for (const d of olmDevices.splice(0)) d.dispose();
  });

  it("completes the full conversation list + encrypted thread journey end-to-end across Alice and Bob while denying Mallory", async () => {
    const aliceDevice = await enrollDevice("usr_alice", "dev_alice_web");
    const bobDevice = await enrollDevice("usr_bob", "dev_bob_web");

    const aliceHttp = createHttpConversationWorkspaceTransport({
      apiOrigin: baseUrl,
      expectedUserId: "usr_alice",
      expectedDeviceId: aliceDevice.deviceId,
      getToken: () => tok("usr_alice"),
    });
    const bobHttp = createHttpConversationWorkspaceTransport({
      apiOrigin: baseUrl,
      expectedUserId: "usr_bob",
      expectedDeviceId: bobDevice.deviceId,
      getToken: () => tok("usr_bob"),
    });
    const malloryHttp = createHttpConversationWorkspaceTransport({
      apiOrigin: baseUrl,
      expectedUserId: "usr_mallory",
      expectedDeviceId: "dev_mallory_web",
      getToken: () => tok("usr_mallory"),
    });

    // Alice creates direct conversation with Bob.
    const created = await aliceHttp.conversationsClient.createOrGet("usr_bob");
    const conversationId = created.conversation.id;

    // Non-member Mallory gets uniform 404 NOT_FOUND.
    await expect(malloryHttp.conversationsClient.get(conversationId)).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    } satisfies Partial<ConversationsApiError>);

    // Connect both sockets so presence becomes online and live events flow.
    const aliceSocket = await connectSocket("usr_alice", conversationId);
    const bobSocket = await connectSocket("usr_bob", conversationId);

    const aliceList = new ConversationListController({
      accountId: "usr_alice",
      transport: aliceHttp.listTransport,
    });
    const bobList = new ConversationListController({
      accountId: "usr_bob",
      transport: bobHttp.listTransport,
    });
    listControllers.push(aliceList, bobList);

    const aliceListSnap = await aliceList.loadInitial();
    expect(aliceListSnap.status).toBe("ready");
    expect(aliceListSnap.items).toHaveLength(1);
    expect(aliceListSnap.items[0]!.peerStatus).toBe("online");

    const aliceThread = new ConversationThreadController({
      accountId: "usr_alice",
      conversationId,
      senderDevice: aliceDevice,
      peerTarget: targetFor("usr_bob", bobDevice),
      transport: aliceHttp.threadTransport,
      focusDebounceMs: 30,
      initialFocused: true,
    });
    const bobThread = new ConversationThreadController({
      accountId: "usr_bob",
      conversationId,
      senderDevice: bobDevice,
      peerTarget: targetFor("usr_alice", aliceDevice),
      transport: bobHttp.threadTransport,
      focusDebounceMs: 30,
      initialFocused: false,
    });
    threadControllers.push(aliceThread, bobThread);

    // Wire live Socket.IO events into controllers.
    aliceSocket.on("message:receipt", (payload: unknown) => {
      aliceThread.applySocketReceiptEvent(payload);
    });
    aliceSocket.on("presence:update", (payload: unknown) => {
      aliceThread.applyPresenceUpdateEvent(payload);
      aliceList.applyPresenceUpdate(payload);
    });
    aliceSocket.on("typing:update", (payload: unknown) => {
      aliceThread.applyTypingUpdateEvent(payload);
      aliceList.applyTypingUpdate(payload);
    });
    bobSocket.on("message:new", (payload: unknown) => {
      const parsed = parseMessageNewEventEnvelope(payload);
      if (parsed.ok) {
        void bobThread.ingestLiveMessage(parsed.event);
      }
    });
    bobSocket.on("typing:update", (payload: unknown) => {
      bobThread.applyTypingUpdateEvent(payload);
    });

    await Promise.all([aliceThread.open(), bobThread.open()]);
    expect(aliceThread.getSnapshot().presence.peerStatus).toBe("online");
    expect(bobThread.getSnapshot().presence.peerStatus).toBe("online");

    // Both opt into reciprocal read receipts.
    await Promise.all([
      aliceThread.setReadReceiptsEnabled(true),
      bobThread.setReadReceiptsEnabled(true),
    ]);

    // Alice types -> Bob receives typing indicator -> Alice sends English + Bengali + inert script text.
    const mixedMessage = "Hello Bob! বাংলা ও <script>alert(1)</script> নিরাপদ।";
    aliceThread.setDraftText(mixedMessage);
    await waitForCondition(() => bobThread.getSnapshot().presence.peerTyping);

    const sendRes = await aliceThread.sendDraft();
    expect(sendRes.ok).toBe(true);

    // Bob receives and decrypts live message, emits delivered receipt, and shows unreadCount = 1 while unfocused.
    await waitForCondition(() => bobThread.getSnapshot().timelineItems.length === 1);
    const bobItem = bobThread.getSnapshot().timelineItems[0]!;
    expect(bobItem.kind).toBe("decrypted");
    if (bobItem.kind === "decrypted") {
      expect(bobItem.plaintext).toBe(mixedMessage);
    }
    expect(bobThread.getSnapshot().receipts.unreadCount).toBe(1);

    // Bob's list controller reflects unread = 1 from private readProgress.
    const bobListBeforeFocus = await bobList.loadInitial();
    expect(bobListBeforeFocus.items[0]!.unreadCount).toBe(1);

    // Alice receives delivered receipt monotonically.
    await waitForCondition(
      () =>
        aliceThread.getSnapshot().receiptStagesByMessageId.get(bobItem.messageId) === "delivered",
    );

    // Bob focuses thread -> 30ms debounce clears unread to 0 and emits reciprocal read receipt to Alice.
    bobThread.setFocused(true);
    await waitForCondition(() => bobThread.getSnapshot().receipts.unreadCount === 0);
    await waitForCondition(
      () => aliceThread.getSnapshot().receiptStagesByMessageId.get(bobItem.messageId) === "read",
    );

    // Alice goes offline, queues a message, reconnects -> flushes cleanly without duplicate records.
    await aliceThread.setOnline(false);
    aliceThread.setDraftText("Offline queued follow-up");
    await aliceThread.sendDraft();
    const queuedEntry = aliceThread
      .getSnapshot()
      .outbox.entriesForActiveConversation.find((entry) => entry.status === "queued");
    expect(queuedEntry).toBeDefined();

    await aliceThread.setOnline(true);
    await waitForCondition(() => bobThread.getSnapshot().timelineItems.length === 2);
    const secondItem = bobThread.getSnapshot().timelineItems[1]!;
    expect(secondItem.kind).toBe("decrypted");
    if (secondItem.kind === "decrypted") {
      expect(secondItem.plaintext).toBe("Offline queued follow-up");
    }

    // Verify server stored ciphertext only (never plaintext) and presence payload has no lastSeen.
    const storedPage = await bobHttp.historyClient.fetchPage({ conversationId, limit: 10 });
    expect(storedPage.items).toHaveLength(2);
    expect(JSON.stringify(storedPage)).not.toContain(mixedMessage);
    expect(JSON.stringify(storedPage)).not.toContain("Offline queued follow-up");

    const presenceCheck = await aliceHttp.presenceClient.getConversationPresence(conversationId);
    expect(presenceCheck.presence.schemaVersion).toBe(PRESENCE_SCHEMA_VERSION);
    expect("lastSeen" in presenceCheck.presence).toBe(false);
  });
});
