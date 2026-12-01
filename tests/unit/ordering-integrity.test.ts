import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HISTORY_PAGE_MAX,
  MESSAGE_ALLOWED_PROTOCOL_VERSION,
  MESSAGE_SCHEMA_VERSION,
  decodeHistoryCursor,
  encodeHistoryCursor,
  validateConversationHistoryQuery,
  validateMessageSendRequest,
  type MessageNewEvent,
} from "@chat/contracts";
import {
  KNOWN_DOWNGRADED_PROTOCOL_VERSIONS,
  OlmAccountDevice,
  base64UrlDecode,
  base64UrlEncode,
  decryptReceivedEnvelope,
  inspectEnvelopeIntegrity,
  isDowngradedProtocolVersion,
  isPermanentIntegrityFailureState,
  type ReceivedEncryptedMessageInput,
} from "@chat/crypto";

import { MemoryConversationStore } from "../../apps/api/src/conversations/store.js";
import { INDEXES } from "../../apps/api/src/db/schema.js";
import { fetchConversationHistoryPage } from "../../apps/api/src/history/service.js";
import {
  APPROVED_MESSAGE_QUERY_PLANS,
  MESSAGE_READ_CONCERN,
  MemoryMessageStore,
  MongoMessageStore,
  verifyAllApprovedQueryPlans,
  verifyQueryPlanAgainstSchema,
  type MongoMessageCollectionLike,
  type MongoMessageDocument,
  type MongoMessageFindCursorLike,
} from "../../apps/api/src/messages/index.js";
import {
  ReceiveMessageTimeline,
  ReceiptsAndUnreadController,
  canAdvancePublicReceipt,
  compareMessagesByServerOrder,
  inspectTimelineGaps,
  mergeOrderedTimelineMessages,
  toReceivedMessageViewModel,
  type ReceivedTimelineMessage,
  type TimelineIntegrityAnomaly,
} from "../../apps/web/src/features/chat/index.js";
import type { MessageKey } from "../../apps/web/src/i18n/catalog.js";
import { translate, type MessageParams } from "../../apps/web/src/i18n/core.js";

function makeDecrypted(
  seq: number,
  overrides: Partial<Extract<ReceivedTimelineMessage, { kind: "decrypted" }>> = {},
): Extract<ReceivedTimelineMessage, { kind: "decrypted" }> {
  return {
    kind: "decrypted",
    messageId: `msg_${seq}`,
    conversationId: "conv_ord_01",
    seq,
    senderUserId: "usr_alice",
    senderDeviceId: "dev_alice_01",
    committedAt: "2026-12-01T10:00:00.000Z",
    protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
    plaintext: `Message #${seq}`,
    sessionId: "sess_0001",
    messageIndex: seq - 1,
    canEmitDeliveryReceipt: true,
    canEmitReadReceipt: true,
    ...overrides,
  };
}

function makeFailed(
  seq: number,
  failureState: Extract<ReceivedTimelineMessage, { kind: "decryption_failed" }>["failureState"],
  overrides: Partial<Extract<ReceivedTimelineMessage, { kind: "decryption_failed" }>> = {},
): Extract<ReceivedTimelineMessage, { kind: "decryption_failed" }> {
  return {
    kind: "decryption_failed",
    messageId: `msg_${seq}`,
    conversationId: "conv_ord_01",
    seq,
    senderUserId: "usr_alice",
    senderDeviceId: "dev_alice_01",
    committedAt: "2026-12-01T10:00:00.000Z",
    protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
    failureState,
    code:
      failureState === "unsupported-version"
        ? "UNSUPPORTED_PROTOCOL_VERSION"
        : failureState === "missing-key"
          ? "MISSING_KEY_MATERIAL"
          : "TAMPERED_ENVELOPE",
    recoverable: failureState === "missing-key" || failureState === "peer-key-blocked",
    canEmitDeliveryReceipt: false,
    canEmitReadReceipt: false,
    ...overrides,
  };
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

function tamperInnerCiphertext(encodedEnvelope: string): string {
  const inner = JSON.parse(new TextDecoder().decode(base64UrlDecode(encodedEnvelope))) as {
    ciphertext: string;
  };
  const ctBytes = base64UrlDecode(inner.ciphertext);
  ctBytes[ctBytes.length - 1] = (ctBytes[ctBytes.length - 1]! ^ 0xff) & 0xff;
  inner.ciphertext = base64UrlEncode(ctBytes);
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(inner)));
}

describe("P2-18 Ordering/integrity hardening — unit suite (TC-CHAT-007, TC-SEC-002, TC-DATA-002)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("TC-SEC-002: Envelope/protocol version downgrade, tamper, malformed payloads & fail-closed guarantees", () => {
    it("rejects every downgraded, legacy, plaintext, or unknown protocol version fail-closed with zero plaintext fallback", async () => {
      const alice = await OlmAccountDevice.create({ deviceId: "dev_alice_sec1" });
      const bob = await OlmAccountDevice.create({ deviceId: "dev_bob_sec1" });
      const encrypted = await alice.encryptForPeer(
        peerTargetFor("usr_bob", bob),
        "secret-marker-downgrade-01",
      );
      expect(encrypted.ok).toBe(true);
      if (!encrypted.ok) throw new Error(encrypted.message);

      const badVersions = [...KNOWN_DOWNGRADED_PROTOCOL_VERSIONS, "olm-vodozemac-v99", ""];
      for (const badVersion of badVersions) {
        expect(isDowngradedProtocolVersion(badVersion)).toBe(true);

        const wireInput: ReceivedEncryptedMessageInput = {
          schemaVersion: MESSAGE_SCHEMA_VERSION,
          messageId: `msg_dg_${badVersion || "empty"}`,
          conversationId: "conv_sec_01",
          seq: 1,
          senderUserId: "usr_alice",
          senderDeviceId: alice.deviceId,
          protocolVersion: badVersion,
          encryptedEnvelope: encrypted.value.encryptedEnvelope,
          committedAt: "2026-12-01T10:00:00.000Z",
        };

        const precheck = inspectEnvelopeIntegrity(wireInput);
        expect(precheck.ok).toBe(false);
        if (!precheck.ok) {
          expect(precheck.kind).toBe("version_downgrade");
          expect(precheck.code).toBe("UNSUPPORTED_PROTOCOL_VERSION");
          expect(precheck.failureState).toBe("unsupported-version");
          expect(precheck.recoverable).toBe(false);
        }

        const decrypted = await decryptReceivedEnvelope(bob, wireInput, {
          expectedConversationId: "conv_sec_01",
        });
        expect(decrypted.ok).toBe(false);
        expect("plaintext" in decrypted).toBe(false);
        if (!decrypted.ok) {
          expect(decrypted.failureState).toBe("unsupported-version");
          expect(decrypted.recoverable).toBe(false);
          expect(decrypted.eligibleForDeliveryReceipt).toBe(false);
          expect(decrypted.eligibleForReadReceipt).toBe(false);
        }

        // HTTP send validator also rejects downgraded protocol versions fail-closed.
        const sendCheck = validateMessageSendRequest({
          schemaVersion: MESSAGE_SCHEMA_VERSION,
          clientMessageId: randomUUID(),
          senderDeviceId: alice.deviceId,
          protocolVersion: badVersion,
          encryptedEnvelope: encrypted.value.encryptedEnvelope,
        });
        expect(sendCheck.ok).toBe(false);
      }

      expect(isDowngradedProtocolVersion(MESSAGE_ALLOWED_PROTOCOL_VERSION)).toBe(false);
      alice.dispose();
      bob.dispose();
    });

    it("rejects forbidden plaintext fallback fields, tampered ciphertext, replays, cross-conversation transplants, and invalid metadata", async () => {
      const alice = await OlmAccountDevice.create({ deviceId: "dev_alice_sec2" });
      const bob = await OlmAccountDevice.create({ deviceId: "dev_bob_sec2" });
      const encrypted = await alice.encryptForPeer(
        peerTargetFor("usr_bob", bob),
        "integrity-verified-body",
      );
      expect(encrypted.ok).toBe(true);
      if (!encrypted.ok) throw new Error(encrypted.message);

      const baseInput: ReceivedEncryptedMessageInput = {
        schemaVersion: MESSAGE_SCHEMA_VERSION,
        messageId: "msg_int_1",
        conversationId: "conv_sec_02",
        seq: 1,
        senderUserId: "usr_alice",
        senderDeviceId: alice.deviceId,
        protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
        encryptedEnvelope: encrypted.value.encryptedEnvelope,
        committedAt: "2026-12-01T10:00:00.000Z",
      };

      // 1. Forbidden plaintext fallback field injected on wire record.
      const withPlaintext = {
        ...baseInput,
        fallbackPlaintext: "should-never-appear",
      } as unknown as ReceivedEncryptedMessageInput;
      const forbiddenRes = await decryptReceivedEnvelope(bob, withPlaintext);
      expect(forbiddenRes.ok).toBe(false);
      if (!forbiddenRes.ok) {
        expect(forbiddenRes.code).toBe("FORBIDDEN_FIELD");
        expect(forbiddenRes.eligibleForDeliveryReceipt).toBe(false);
        expect(forbiddenRes.eligibleForReadReceipt).toBe(false);
      }

      // 2. Cross-conversation transplant fails closed BEFORE touching Olm ratchet state.
      const transplanted = await decryptReceivedEnvelope(bob, baseInput, {
        expectedConversationId: "conv_other_99",
      });
      expect(transplanted.ok).toBe(false);
      if (!transplanted.ok) {
        expect(transplanted.failureState).toBe("tampered-envelope");
        expect(transplanted.eligibleForDeliveryReceipt).toBe(false);
        expect(transplanted.eligibleForReadReceipt).toBe(false);
      }

      // 3. Cross-sender transplant fails closed BEFORE touching Olm ratchet state.
      const wrongSender = await decryptReceivedEnvelope(bob, baseInput, {
        expectedConversationId: "conv_sec_02",
        expectedSenderUserId: "usr_mallory",
      });
      expect(wrongSender.ok).toBe(false);
      if (!wrongSender.ok) {
        expect(wrongSender.failureState).toBe("tampered-envelope");
      }

      // 4. Invalid seq / invalid committedAt fail closed.
      const badSeq = inspectEnvelopeIntegrity({ ...baseInput, seq: 0 });
      expect(badSeq.ok).toBe(false);
      if (!badSeq.ok) expect(badSeq.kind).toBe("invalid_metadata");

      const badTime = inspectEnvelopeIntegrity({ ...baseInput, committedAt: "not-a-timestamp" });
      expect(badTime.ok).toBe(false);
      if (!badTime.ok) expect(badTime.kind).toBe("invalid_metadata");

      // 5. Bit-flipped ciphertext fails closed without decrypting or allowing receipts.
      const tamperedInput: ReceivedEncryptedMessageInput = {
        ...baseInput,
        messageId: "msg_tampered",
        encryptedEnvelope: tamperInnerCiphertext(baseInput.encryptedEnvelope),
      };
      const tamperedRes = await decryptReceivedEnvelope(bob, tamperedInput, {
        expectedConversationId: "conv_sec_02",
      });
      expect(tamperedRes.ok).toBe(false);
      expect("plaintext" in tamperedRes).toBe(false);
      if (!tamperedRes.ok) {
        expect(tamperedRes.failureState).toBe("tampered-envelope");
        expect(isPermanentIntegrityFailureState(tamperedRes.failureState)).toBe(true);
        expect(tamperedRes.eligibleForDeliveryReceipt).toBe(false);
        expect(tamperedRes.eligibleForReadReceipt).toBe(false);
      }

      // 6. Original authentic envelope STILL decrypts intact (previous rejections did not corrupt ratchet).
      const genuineRes = await decryptReceivedEnvelope(bob, baseInput, {
        expectedConversationId: "conv_sec_02",
      });
      expect(genuineRes.ok).toBe(true);
      if (genuineRes.ok) {
        expect(genuineRes.plaintext).toBe("integrity-verified-body");
        expect(genuineRes.eligibleForDeliveryReceipt).toBe(true);
        expect(genuineRes.eligibleForReadReceipt).toBe(true);
      }

      // 7. Replaying the same encrypted envelope fails closed as replay.
      const replayRes = await decryptReceivedEnvelope(bob, baseInput, {
        expectedConversationId: "conv_sec_02",
      });
      expect(replayRes.ok).toBe(false);
      if (!replayRes.ok) {
        expect(["replayed-message", "tampered-envelope"]).toContain(replayRes.failureState);
        expect(replayRes.eligibleForDeliveryReceipt).toBe(false);
        expect(replayRes.eligibleForReadReceipt).toBe(false);
      }

      // 8. Missing local device remains visibly recoverable (`missing-key`) without advancing receipts.
      const noKeyRes = await decryptReceivedEnvelope(null, baseInput, {
        expectedConversationId: "conv_sec_02",
      });
      expect(noKeyRes.ok).toBe(false);
      if (!noKeyRes.ok) {
        expect(noKeyRes.failureState).toBe("missing-key");
        expect(noKeyRes.recoverable).toBe(true);
        expect(isPermanentIntegrityFailureState(noKeyRes.failureState)).toBe(false);
        expect(noKeyRes.eligibleForDeliveryReceipt).toBe(false);
        expect(noKeyRes.eligibleForReadReceipt).toBe(false);
      }

      alice.dispose();
      bob.dispose();
    });
  });

  describe("TC-CHAT-007: Deterministic server seq ordering, equal timestamps, deduplication, conflict rejection & gap detection", () => {
    it("orders strictly by server seq across equal/skewed timestamps, out-of-order arrivals, and duplicates", () => {
      const equalTimestamp = "2026-12-01T12:00:00.000Z";
      // Intentionally give higher seq an EARLIER committedAt to prove timestamps never override seq.
      const shuffled = [
        makeDecrypted(4, { committedAt: "2026-12-01T11:59:58.000Z" }),
        makeDecrypted(2, { committedAt: equalTimestamp }),
        makeDecrypted(5, { committedAt: "2026-12-01T11:59:57.000Z" }),
        makeDecrypted(1, { committedAt: equalTimestamp }),
        makeDecrypted(3, { committedAt: equalTimestamp }),
      ];

      const sortedDirect = [...shuffled].sort(compareMessagesByServerOrder);
      expect(sortedDirect.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);

      // Replay duplicates + a failed decryption for already-decrypted seq=3
      const duplicatesAndReplay = [
        makeDecrypted(2, { committedAt: equalTimestamp }),
        makeFailed(3, "replayed-message"),
        makeDecrypted(5, { committedAt: "2026-12-01T11:59:57.000Z" }),
      ];

      const anomalies: TimelineIntegrityAnomaly[] = [];
      const merged = mergeOrderedTimelineMessages(shuffled, duplicatesAndReplay, {
        expectedConversationId: "conv_ord_01",
        onAnomaly: (a) => anomalies.push(a),
      });

      expect(merged.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(merged.find((m) => m.seq === 3)?.kind).toBe("decrypted");
      expect(anomalies).toEqual([]);
    });

    it("rejects conflicting duplicate seq injections, mutated message identity, foreign scope, and forged receipt flags", () => {
      const anomalies: TimelineIntegrityAnomaly[] = [];
      const existing = [makeDecrypted(1), makeDecrypted(2), makeFailed(3, "tampered-envelope")];

      const hostileIncoming: ReceivedTimelineMessage[] = [
        // Different messageId claiming already-occupied seq=2
        makeDecrypted(2, { messageId: "msg_spoofed_seq2", plaintext: "spoofed" }),
        // Same messageId=msg_1 trying to mutate seq from 1 -> 9
        makeDecrypted(9, { messageId: "msg_1" }),
        // Foreign conversation message
        makeDecrypted(4, { conversationId: "conv_foreign_99" }),
        // Invalid seq=0
        makeDecrypted(0, { messageId: "msg_zero" }),
        // Forged decryption_failed attempting to claim receipt eligibility
        {
          ...makeFailed(5, "tampered-envelope"),
          canEmitDeliveryReceipt: true as unknown as false,
          canEmitReadReceipt: true as unknown as false,
        },
      ];

      const merged = mergeOrderedTimelineMessages(existing, hostileIncoming, {
        expectedConversationId: "conv_ord_01",
        onAnomaly: (a) => anomalies.push(a),
      });

      expect(merged.map((m) => `${m.seq}:${m.messageId}`)).toEqual([
        "1:msg_1",
        "2:msg_2",
        "3:msg_3",
        "5:msg_5",
      ]);
      expect(anomalies.map((a) => a.kind)).toEqual([
        "duplicate_seq_conflict",
        "mutated_message_identity",
        "foreign_conversation",
        "invalid_seq",
        "invalid_receipt_flags",
      ]);

      // Sanitized failed record at seq=5 cannot advance any receipt.
      const item5 = merged.find((m) => m.seq === 5)!;
      expect(item5.kind).toBe("decryption_failed");
      expect(item5.canEmitDeliveryReceipt).toBe(false);
      expect(item5.canEmitReadReceipt).toBe(false);
      expect(canAdvancePublicReceipt(item5, "delivered")).toBe(false);
      expect(canAdvancePublicReceipt(item5, "read")).toBe(false);
    });

    it("detects internal gaps and live watermark gaps without advancing past unfetched ranges", () => {
      const items = [makeDecrypted(1), makeDecrypted(2), makeDecrypted(5)];
      const reportWithLiveGap = inspectTimelineGaps(items, { lastAppliedSeq: 2, liveSeq: 5 });
      expect(reportWithLiveGap).toEqual({
        missingInternalSeqs: [3, 4],
        hasInternalGap: true,
        hasLiveWatermarkGap: true,
        nextCatchUpAfterSeq: 2,
      });

      const contiguous = inspectTimelineGaps([makeDecrypted(1), makeDecrypted(2)], {
        lastAppliedSeq: 2,
        liveSeq: 3,
      });
      expect(contiguous).toEqual({
        missingInternalSeqs: [],
        hasInternalGap: false,
        hasLiveWatermarkGap: false,
        nextCatchUpAfterSeq: null,
      });
    });

    it("ReceiveMessageTimeline rejects duplicate seq conflicts fail-closed and never advances receipts on corruption", async () => {
      vi.useFakeTimers();
      const alice = await OlmAccountDevice.create({ deviceId: "dev_alice_tl1" });
      const bob = await OlmAccountDevice.create({ deviceId: "dev_bob_tl1" });
      const bobTarget = peerTargetFor("usr_bob", bob);
      const m1 = await alice.encryptForPeer(bobTarget, "Valid message 1");
      const m2 = await alice.encryptForPeer(bobTarget, "Spoofed colliding message");
      const m3 = await alice.encryptForPeer(bobTarget, "Tampered message 2");
      if (!m1.ok || !m2.ok || !m3.ok) throw new Error("encrypt failed");

      const timeline = new ReceiveMessageTimeline({
        accountId: "usr_bob",
        conversationId: "conv_tl_01",
        device: bob,
      });

      const event1: MessageNewEvent = {
        schemaVersion: 1,
        messageId: "msg_tl_1",
        conversationId: "conv_tl_01",
        seq: 1,
        senderUserId: "usr_alice",
        senderDeviceId: alice.deviceId,
        clientMessageId: randomUUID(),
        protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
        encryptedEnvelope: m1.value.encryptedEnvelope,
        committedAt: "2026-12-01T10:00:00.000Z",
      };
      const applied1 = await timeline.ingestMessageEvent(event1);
      expect(applied1.applied).toBe(true);

      // Different messageId claiming seq=1 must be rejected with seq_conflict.
      const conflict = await timeline.ingestMessageEvent({
        ...event1,
        messageId: "msg_tl_conflict",
        encryptedEnvelope: m2.value.encryptedEnvelope,
      });
      expect(conflict.applied).toBe(false);
      if (!conflict.applied) {
        expect(conflict.reason).toBe("seq_conflict");
      }

      // Tampered message at seq=2 surfaces explicit placeholder & blocks receipts.
      const tampered = await timeline.ingestMessageEvent({
        ...event1,
        messageId: "msg_tl_2_tampered",
        seq: 2,
        encryptedEnvelope: tamperInnerCiphertext(m3.value.encryptedEnvelope),
      });
      expect(tampered.applied).toBe(true);
      if (tampered.applied) {
        expect(tampered.item.kind).toBe("decryption_failed");
        expect(tampered.item.canEmitDeliveryReceipt).toBe(false);
        expect(tampered.item.canEmitReadReceipt).toBe(false);
      }

      // Downgraded protocol version at seq=3 surfaces explicit placeholder & blocks receipts.
      const downgraded = await timeline.ingestMessageEvent({
        ...event1,
        messageId: "msg_tl_3_downgraded",
        seq: 3,
        protocolVersion: "dev-webcrypto-v0",
      });
      expect(downgraded.applied).toBe(true);
      if (downgraded.applied) {
        expect(downgraded.item.kind).toBe("decryption_failed");
        expect(downgraded.item.canEmitDeliveryReceipt).toBe(false);
        expect(downgraded.item.canEmitReadReceipt).toBe(false);
      }

      // Verify localized EN & BN failure view models render visibly without empty strings.
      for (const locale of ["en", "bn"] as const) {
        const t = (key: MessageKey, params?: MessageParams) => translate(locale, key, params);
        const fmt = (d: Date | string | number) => new Date(d).toISOString();
        const vms = timeline.getItems().map((item) => toReceivedMessageViewModel(item, t, fmt));
        expect(vms.map((v) => v.seq)).toEqual([1, 2, 3]);
        expect(vms[0]!.kind).toBe("decrypted");
        expect(vms[1]!.kind).toBe("decryption_failed");
        expect(vms[1]!.failureState).toBe("tampered-envelope");
        expect(vms[1]!.placeholderTitle?.length).toBeGreaterThan(0);
        expect(vms[1]!.canEmitDeliveryReceipt).toBe(false);
        expect(vms[2]!.kind).toBe("decryption_failed");
        expect(vms[2]!.failureState).toBe("unsupported-version");
        expect(vms[2]!.placeholderTitle?.length).toBeGreaterThan(0);
        expect(vms[2]!.canEmitReadReceipt).toBe(false);
      }

      // ReceiptsAndUnreadController must ONLY emit delivered/read for seq=1, NEVER for seq=2 or seq=3.
      const emitted: Array<{ type: string; id: string }> = [];
      const receipts = new ReceiptsAndUnreadController({
        accountId: "usr_bob",
        conversationId: "conv_tl_01",
        focused: true,
        readReceiptsEnabled: true,
        onEmitReceipt: (type, item) => {
          emitted.push({ type, id: item.messageId });
        },
      });
      await receipts.syncTimeline(timeline.getItems(), { latestSeq: 3 });
      await vi.advanceTimersByTimeAsync(600);

      expect(emitted).toEqual([
        { type: "delivered", id: "msg_tl_1" },
        { type: "read", id: "msg_tl_1" },
      ]);

      receipts.dispose();
      timeline.dispose();
      alice.dispose();
      bob.dispose();
    });
  });

  describe("TC-DATA-002: Bounded queries, cursor invariants, & approved index alignment (DEC-023 provisional)", () => {
    it("verifies all approved messaging/conversation/receipt query plans align with schema indexes and bounds", () => {
      const report = verifyAllApprovedQueryPlans(INDEXES);
      expect(report.ok).toBe(true);
      expect(report.results.length).toBe(APPROVED_MESSAGE_QUERY_PLANS.length);
      for (const r of report.results) {
        expect(r.ok).toBe(true);
      }

      // Negative checks: unbounded query, missing majority readConcern, wrong sort, missing index
      const overLimit = verifyQueryPlanAgainstSchema(
        {
          ...APPROVED_MESSAGE_QUERY_PLANS[1]!,
          maxLimit: HISTORY_PAGE_MAX + 10,
        },
        INDEXES,
      );
      expect(overLimit.ok).toBe(false);

      const noMajority = verifyQueryPlanAgainstSchema(
        {
          ...APPROVED_MESSAGE_QUERY_PLANS[1]!,
          readConcern: undefined,
        },
        INDEXES,
      );
      expect(noMajority.ok).toBe(false);

      const wrongSort = verifyQueryPlanAgainstSchema(
        {
          ...APPROVED_MESSAGE_QUERY_PLANS[1]!,
          sort: { committedAt: -1 },
        },
        INDEXES,
      );
      expect(wrongSort.ok).toBe(false);

      const missingIdx = verifyQueryPlanAgainstSchema(
        {
          ...APPROVED_MESSAGE_QUERY_PLANS[1]!,
          requiredIndexName: "nonexistent_index",
        },
        INDEXES,
      );
      expect(missingIdx.ok).toBe(false);
    });

    it("enforces cursor scope/tamper rejection, page bounds, pre-seq downgrade rejection, and MongoMessageStore majority readConcern", async () => {
      // Cursor scope & tamper invariants
      const convACursor = encodeHistoryCursor("conv_a", 12);
      expect(decodeHistoryCursor(convACursor, "conv_a").ok).toBe(true);
      const foreign = decodeHistoryCursor(convACursor, "conv_b");
      expect(foreign.ok).toBe(false);
      if (!foreign.ok) expect(foreign.code).toBe("INVALID_CURSOR");

      const tamperedCursor = `${convACursor.slice(0, -2)}!!`;
      const tamperedCheck = decodeHistoryCursor(tamperedCursor, "conv_a");
      expect(tamperedCheck.ok).toBe(false);
      if (!tamperedCheck.ok) expect(tamperedCheck.code).toBe("INVALID_CURSOR");

      const overMaxQuery = validateConversationHistoryQuery({ limit: "101" }, "conv_a");
      expect(overMaxQuery.ok).toBe(false);

      const bothCursors = validateConversationHistoryQuery(
        { before: convACursor, after: "0" },
        "conv_a",
      );
      expect(bothCursors.ok).toBe(false);

      // MemoryMessageStore: rejects downgraded protocolVersion BEFORE burning seq and rejects limit > 100
      const convStore = new MemoryConversationStore();
      const created = await convStore.upsertDirect("usr_a", "usr_b");
      const msgStore = new MemoryMessageStore();

      await expect(
        msgStore.submitDurable({
          conversationId: created.conversation.id,
          senderUserId: "usr_a",
          senderDeviceId: "dev_a_0001",
          clientMessageId: randomUUID(),
          protocolVersion: "olm-v0" as unknown as typeof MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: "dGVzdA",
          conversationStore: convStore,
        }),
      ).rejects.toThrow(/Unsupported message protocolVersion/);

      // Zero sequence consumed when downgraded protocolVersion was rejected!
      const convAfter = await convStore.getById(created.conversation.id);
      expect(convAfter?.lastSeq).toBe(0);

      await expect(
        msgStore.queryHistoryPage({
          conversationId: created.conversation.id,
          limit: HISTORY_PAGE_MAX + 1,
          beforeSeq: null,
          afterSeq: null,
        }),
      ).rejects.toThrow(/1\.\.100/);

      // MongoMessageStore: verify readConcern: "majority", indexed sort, and bounded limit + 1
      const recordedFinds: Array<{
        filter: Record<string, unknown>;
        options?: Record<string, unknown>;
        sort?: Record<string, 1 | -1>;
        limit?: number;
      }> = [];

      const docs: MongoMessageDocument[] = [
        {
          _id: "msg_m_1",
          conversationId: created.conversation.id,
          seq: 1,
          senderUserId: "usr_a",
          senderDeviceId: "dev_a_0001",
          clientMessageId: randomUUID(),
          payloadHash: "h1",
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: "ZW52MQ",
          committedAt: new Date("2026-12-01T10:00:00.000Z"),
          schemaVersion: 1,
        },
        {
          _id: "msg_m_2",
          conversationId: created.conversation.id,
          seq: 2,
          senderUserId: "usr_a",
          senderDeviceId: "dev_a_0001",
          clientMessageId: randomUUID(),
          payloadHash: "h2",
          protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
          encryptedEnvelope: "ZW52Mg",
          committedAt: new Date("2026-12-01T10:00:00.000Z"),
          schemaVersion: 1,
        },
      ];

      const fakeCollection: MongoMessageCollectionLike = {
        async findOne() {
          return null;
        },
        async insertOne() {
          return { acknowledged: true };
        },
        find(filter, options) {
          const entry: (typeof recordedFinds)[number] = { filter, options };
          recordedFinds.push(entry);
          const cursor: MongoMessageFindCursorLike<MongoMessageDocument> = {
            sort(spec) {
              entry.sort = spec;
              return cursor;
            },
            limit(count) {
              entry.limit = count;
              return cursor;
            },
            async toArray() {
              const dir = entry.sort?.seq ?? 1;
              const sorted = [...docs].sort((a, b) => (dir === 1 ? a.seq - b.seq : b.seq - a.seq));
              return entry.limit !== undefined ? sorted.slice(0, entry.limit) : sorted;
            },
          };
          return cursor;
        },
      };

      const mongoStore = new MongoMessageStore(fakeCollection);
      await mongoStore.queryHistoryPage({
        conversationId: created.conversation.id,
        limit: 50,
        beforeSeq: 10,
        afterSeq: null,
      });
      await mongoStore.queryHistoryPage({
        conversationId: created.conversation.id,
        limit: 25,
        beforeSeq: null,
        afterSeq: 0,
      });
      await mongoStore.listByConversation(created.conversation.id);

      // Every single MongoMessageStore read must use readConcern: { level: "majority" }.
      for (const call of recordedFinds) {
        expect(call.options?.readConcern).toEqual(MESSAGE_READ_CONCERN);
      }
      // Before query uses { seq: -1 } with limit 51; after query uses { seq: 1 } with limit 26.
      expect(recordedFinds[0]!.sort).toEqual({ seq: -1 });
      expect(recordedFinds[0]!.limit).toBe(51);
      expect(recordedFinds[2]!.sort).toEqual({ seq: 1 });
      expect(recordedFinds[2]!.limit).toBe(26);

      // History service defensively deduplicates duplicate seq rows from a misbehaving store.
      const duplicateSeqStore: typeof msgStore = Object.assign(
        Object.create(Object.getPrototypeOf(msgStore)) as typeof msgStore,
        msgStore,
        {
          async queryHistoryPage() {
            return {
              items: [
                {
                  id: "msg_a",
                  conversationId: created.conversation.id,
                  seq: 1,
                  senderUserId: "usr_a",
                  senderDeviceId: "dev_a_0001",
                  clientMessageId: randomUUID(),
                  payloadHash: "h1",
                  protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
                  encryptedEnvelope: "ZW52MQ",
                  committedAt: "2026-12-01T10:00:00.000Z",
                  schemaVersion: 1 as const,
                },
                {
                  id: "msg_dup_same_seq",
                  conversationId: created.conversation.id,
                  seq: 1,
                  senderUserId: "usr_a",
                  senderDeviceId: "dev_a_0001",
                  clientMessageId: randomUUID(),
                  payloadHash: "h2",
                  protocolVersion: MESSAGE_ALLOWED_PROTOCOL_VERSION,
                  encryptedEnvelope: "ZW52Mg",
                  committedAt: "2026-12-01T10:00:00.000Z",
                  schemaVersion: 1 as const,
                },
              ],
              hasMore: false,
              latestSeq: 1,
            };
          },
        },
      );
      const dupSeqPage = await fetchConversationHistoryPage({
        conversationId: created.conversation.id,
        query: { limit: 10, before: null, after: null, mode: "before" },
        conversationStore: convStore,
        messageStore: duplicateSeqStore,
      });
      expect(dupSeqPage.items.map((i) => i.messageId)).toEqual(["msg_a"]);
    });
  });
});
