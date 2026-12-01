import { isPermanentIntegrityFailureState } from "@chat/crypto";
import type { ReceivedTimelineMessage } from "./receive";

/**
 * Deterministic server-order merge, deduplication, conflict detection, and
 * receipt-eligibility invariants (`P2-18`, `FR-CHAT-012`, `FR-CHAT-014`,
 * `NFR-REC-002`, `TC-CHAT-007`, `TC-SEC-002`, `DEC-021` §5.1/§7.4).
 *
 * Guarantees:
 * - Message order is strictly ascending by server-assigned `seq`; `committedAt`
 *   and client clocks NEVER influence ordering (`DEC-021` §5.1).
 * - Deduplication enforces 1-to-1 `(conversationId, seq)` and immutable
 *   `(messageId -> seq, senderUserId)`: conflicting duplicate `seq` injections
 *   or mutated message identities are rejected without duplicating rows.
 * - Already-decrypted messages are never overwritten by duplicate or replayed
 *   decryption failures.
 * - Integrity/corruption failures (`tampered-envelope`, `unsupported-version`,
 *   `replayed-message`, `invalid-payload`, `missing-key`, etc.) can NEVER
 *   advance public `delivered` or `read` receipt state.
 */

export type TimelineIntegrityAnomalyKind =
  | "foreign_conversation"
  | "invalid_seq"
  | "duplicate_seq_conflict"
  | "mutated_message_identity"
  | "invalid_receipt_flags";

export interface TimelineIntegrityAnomaly {
  kind: TimelineIntegrityAnomalyKind;
  messageId: string;
  seq: number;
  existingMessageId?: string;
  existingSeq?: number;
}

export interface MergeTimelineOptions {
  expectedConversationId?: string;
  onAnomaly?: (anomaly: TimelineIntegrityAnomaly) => void;
}

export interface TimelineGapReport {
  missingInternalSeqs: number[];
  hasInternalGap: boolean;
  hasLiveWatermarkGap: boolean;
  nextCatchUpAfterSeq: number | null;
}

/**
 * Compare two timeline messages strictly by server `seq` (`DEC-021` §5.1).
 * Timestamps (`committedAt`) and client clocks are intentionally ignored.
 */
export function compareMessagesByServerOrder(
  a: Pick<ReceivedTimelineMessage, "seq" | "messageId">,
  b: Pick<ReceivedTimelineMessage, "seq" | "messageId">,
): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.messageId.localeCompare(b.messageId);
}

/**
 * Returns `true` ONLY when `item` is a verified decrypted message whose
 * receipt eligibility flag permits emitting a public `delivered` or `read`
 * receipt (`FR-CHAT-009`, `FR-CHAT-010`, `FR-CHAT-014`, `NFR-REC-002`).
 */
export function canAdvancePublicReceipt(
  item: ReceivedTimelineMessage,
  type: "delivered" | "read",
): boolean {
  if (item.kind !== "decrypted") {
    return false;
  }
  return type === "delivered"
    ? item.canEmitDeliveryReceipt === true
    : item.canEmitReadReceipt === true;
}

function normalizeReceiptSafety(
  item: ReceivedTimelineMessage,
  onAnomaly?: (anomaly: TimelineIntegrityAnomaly) => void,
): ReceivedTimelineMessage {
  if (
    item.kind === "decryption_failed" &&
    ((item.canEmitDeliveryReceipt as boolean) !== false ||
      (item.canEmitReadReceipt as boolean) !== false)
  ) {
    onAnomaly?.({
      kind: "invalid_receipt_flags",
      messageId: item.messageId,
      seq: item.seq,
    });
    return {
      ...item,
      canEmitDeliveryReceipt: false,
      canEmitReadReceipt: false,
    };
  }
  return item;
}

/**
 * Merge retained and live timeline messages into one deterministic,
 * deduplicated ascending-`seq` view while rejecting foreign-scope items,
 * invalid sequence numbers, mutated message identities, and conflicting
 * duplicate `seq` injections (`FR-CHAT-012`, `TC-CHAT-007`).
 */
export function mergeOrderedTimelineMessages(
  existing: readonly ReceivedTimelineMessage[],
  incoming: readonly ReceivedTimelineMessage[],
  options: MergeTimelineOptions = {},
): ReceivedTimelineMessage[] {
  const byId = new Map<string, ReceivedTimelineMessage>();
  const idBySeq = new Map<number, string>();
  const { expectedConversationId, onAnomaly } = options;

  const accept = (rawItem: ReceivedTimelineMessage) => {
    const item = normalizeReceiptSafety(rawItem, onAnomaly);

    if (expectedConversationId && item.conversationId !== expectedConversationId) {
      onAnomaly?.({
        kind: "foreign_conversation",
        messageId: item.messageId,
        seq: item.seq,
      });
      return;
    }

    if (!Number.isSafeInteger(item.seq) || item.seq < 1) {
      onAnomaly?.({
        kind: "invalid_seq",
        messageId: item.messageId,
        seq: item.seq,
      });
      return;
    }

    const prevById = byId.get(item.messageId);
    if (prevById) {
      // Immutable identity check: same messageId cannot change seq or senderUserId.
      if (prevById.seq !== item.seq || prevById.senderUserId !== item.senderUserId) {
        onAnomaly?.({
          kind: "mutated_message_identity",
          messageId: item.messageId,
          seq: item.seq,
          existingMessageId: prevById.messageId,
          existingSeq: prevById.seq,
        });
        return;
      }
      // Never let a duplicate/replayed failure overwrite an already-decrypted message.
      if (prevById.kind === "decrypted" && item.kind !== "decrypted") {
        return;
      }
      // Preserve existing permanent integrity failures unless replaced by verified decryption.
      if (
        prevById.kind === "decryption_failed" &&
        item.kind === "decryption_failed" &&
        isPermanentIntegrityFailureState(prevById.failureState)
      ) {
        return;
      }
      byId.set(item.messageId, item);
      idBySeq.set(item.seq, item.messageId);
      return;
    }

    // Enforce 1-to-1 `(conversationId, seq)` uniqueness: reject conflicting duplicate seq.
    const existingIdAtSeq = idBySeq.get(item.seq);
    if (existingIdAtSeq !== undefined && existingIdAtSeq !== item.messageId) {
      onAnomaly?.({
        kind: "duplicate_seq_conflict",
        messageId: item.messageId,
        seq: item.seq,
        existingMessageId: existingIdAtSeq,
        existingSeq: item.seq,
      });
      return;
    }

    byId.set(item.messageId, item);
    idBySeq.set(item.seq, item.messageId);
  };

  for (const item of existing) accept(item);
  for (const item of incoming) accept(item);

  return [...byId.values()].sort(compareMessagesByServerOrder);
}

/**
 * Inspect internal sequence gaps and live-event watermark gaps without ever
 * advancing `lastAppliedSeq` past an unfetched range (`DEC-021` §7.4).
 */
export function inspectTimelineGaps(
  items: readonly Pick<ReceivedTimelineMessage, "seq">[],
  options: { lastAppliedSeq?: number; liveSeq?: number } = {},
): TimelineGapReport {
  const seqs = [
    ...new Set(items.map((item) => item.seq).filter((s) => Number.isSafeInteger(s) && s >= 1)),
  ].sort((a, b) => a - b);
  const missingInternalSeqs: number[] = [];
  for (let i = 1; i < seqs.length; i += 1) {
    const prev = seqs[i - 1]!;
    const curr = seqs[i]!;
    for (let s = prev + 1; s < curr; s += 1) {
      missingInternalSeqs.push(s);
    }
  }

  const lastAppliedSeq =
    typeof options.lastAppliedSeq === "number" &&
    Number.isSafeInteger(options.lastAppliedSeq) &&
    options.lastAppliedSeq >= 0
      ? options.lastAppliedSeq
      : (seqs[seqs.length - 1] ?? 0);

  const hasLiveWatermarkGap =
    typeof options.liveSeq === "number" &&
    Number.isSafeInteger(options.liveSeq) &&
    options.liveSeq > lastAppliedSeq + 1;

  return {
    missingInternalSeqs,
    hasInternalGap: missingInternalSeqs.length > 0,
    hasLiveWatermarkGap,
    nextCatchUpAfterSeq: hasLiveWatermarkGap ? lastAppliedSeq : null,
  };
}
