import { INDEXES, PAGE_MAX, type IndexSpec } from "../db/schema.js";
import { MESSAGE_READ_CONCERN } from "./store.js";

/**
 * Approved messaging/history/conversation/receipt query-plan contract & index
 * alignment verification (`P2-18`, `DATA-007`, `INT-006`, `TC-DATA-002`,
 * `DEC-023` provisional).
 *
 * Non-claim (`DEC-023` Release-gated):
 * - This module verifies statically and in automated unit/integration suites
 *   that every repository query shape aligns with an approved index in
 *   `apps/api/src/db/schema.ts`, enforces bounded page limits (`<= PAGE_MAX + 1`),
 *   and uses `readConcern: "majority"` on message reads.
 * - Live MongoDB Atlas `explain("executionStats")` under representative
 *   beta/growth dataset load remains Release-gated under `DEC-023` (`P5-05`/`P6-04`).
 */

export interface ApprovedQueryPlanSpec {
  id: string;
  collection: string;
  requiredIndexName: string;
  equalityFields: readonly string[];
  rangeField?: string;
  sort?: Record<string, 1 | -1>;
  maxLimit: number;
  readConcern?: "majority";
}

export const APPROVED_MESSAGE_QUERY_PLANS: readonly ApprovedQueryPlanSpec[] = [
  {
    id: "messages.idempotencyLookup",
    collection: "messages",
    requiredIndexName: "uniq_idempotency",
    equalityFields: ["senderUserId", "senderDeviceId", "clientMessageId"],
    maxLimit: 1,
    readConcern: MESSAGE_READ_CONCERN.level,
  },
  {
    id: "messages.historyPageBefore",
    collection: "messages",
    requiredIndexName: "history_seq_desc",
    equalityFields: ["conversationId"],
    rangeField: "seq",
    sort: { seq: -1 },
    maxLimit: PAGE_MAX + 1,
    readConcern: MESSAGE_READ_CONCERN.level,
  },
  {
    id: "messages.catchUpPageAfter",
    collection: "messages",
    requiredIndexName: "uniq_conversation_seq",
    equalityFields: ["conversationId"],
    rangeField: "seq",
    sort: { seq: 1 },
    maxLimit: PAGE_MAX + 1,
    readConcern: MESSAGE_READ_CONCERN.level,
  },
  {
    id: "messages.latestSeqLookup",
    collection: "messages",
    requiredIndexName: "history_seq_desc",
    equalityFields: ["conversationId"],
    sort: { seq: -1 },
    maxLimit: 1,
    readConcern: MESSAGE_READ_CONCERN.level,
  },
  {
    id: "conversations.pairUpsert",
    collection: "conversations",
    requiredIndexName: "uniq_pairKey",
    equalityFields: ["pairKey"],
    maxLimit: 1,
  },
  {
    id: "conversations.participantList",
    collection: "conversations",
    requiredIndexName: "conversation_listing",
    equalityFields: ["participantIds"],
    sort: { lastActivityAt: -1, _id: -1 },
    maxLimit: PAGE_MAX + 1,
  },
  {
    id: "receipts.messageRecipientLookup",
    collection: "receipts",
    requiredIndexName: "uniq_receipt",
    equalityFields: ["messageId", "recipientUserId"],
    maxLimit: 1,
  },
  {
    id: "readProgress.conversationUserLookup",
    collection: "read_progress",
    requiredIndexName: "uniq_read_progress",
    equalityFields: ["conversationId", "userId"],
    maxLimit: 1,
  },
] as const;

export interface QueryPlanCheckResult {
  planId: string;
  ok: boolean;
  reason?: string;
}

/**
 * Verify that an `ApprovedQueryPlanSpec` is satisfied without a collection scan
 * (`COLLSCAN`) by an approved index in `indexes`, respects `PAGE_MAX + 1`
 * pagination bounds, and enforces `readConcern: "majority"` on `messages`.
 */
export function verifyQueryPlanAgainstSchema(
  plan: ApprovedQueryPlanSpec,
  indexes: readonly IndexSpec[] = INDEXES,
): QueryPlanCheckResult {
  if (!Number.isInteger(plan.maxLimit) || plan.maxLimit < 1 || plan.maxLimit > PAGE_MAX + 1) {
    return {
      planId: plan.id,
      ok: false,
      reason: `Query limit ${plan.maxLimit} exceeds bounded cap ${PAGE_MAX + 1}.`,
    };
  }

  if (plan.collection === "messages" && plan.readConcern !== MESSAGE_READ_CONCERN.level) {
    return {
      planId: plan.id,
      ok: false,
      reason: `Message query must use readConcern "${MESSAGE_READ_CONCERN.level}".`,
    };
  }

  const index = indexes.find(
    (entry) => entry.collection === plan.collection && entry.name === plan.requiredIndexName,
  );
  if (!index) {
    return {
      planId: plan.id,
      ok: false,
      reason: `Missing required index "${plan.requiredIndexName}" on collection "${plan.collection}".`,
    };
  }

  const indexEntries = Object.entries(index.key);
  const indexFields = indexEntries.map(([field]) => field);

  // Equality prefix must match the leading fields of the index (ESR rule).
  if (plan.equalityFields.length > indexFields.length) {
    return {
      planId: plan.id,
      ok: false,
      reason: `Index "${index.name}" has fewer keys than equality filter.`,
    };
  }
  const leadingPrefix = new Set(indexFields.slice(0, plan.equalityFields.length));
  for (const field of plan.equalityFields) {
    if (!leadingPrefix.has(field)) {
      return {
        planId: plan.id,
        ok: false,
        reason: `Equality field "${field}" is not in leading prefix of index "${index.name}".`,
      };
    }
  }

  // Sort / range suffix must follow equality prefix in matching or exact reverse direction.
  const suffixEntries = indexEntries.slice(plan.equalityFields.length);
  if (plan.sort) {
    const sortEntries = Object.entries(plan.sort);
    if (sortEntries.length > suffixEntries.length) {
      return {
        planId: plan.id,
        ok: false,
        reason: `Index "${index.name}" cannot satisfy sort without in-memory sort.`,
      };
    }
    const forwardMatch = sortEntries.every(
      ([field, dir], idx) => suffixEntries[idx]?.[0] === field && suffixEntries[idx]?.[1] === dir,
    );
    const reverseMatch = sortEntries.every(
      ([field, dir], idx) => suffixEntries[idx]?.[0] === field && suffixEntries[idx]?.[1] === -dir,
    );
    if (!forwardMatch && !reverseMatch) {
      return {
        planId: plan.id,
        ok: false,
        reason: `Sort specification does not align with index "${index.name}" key order/direction.`,
      };
    }
  }

  if (plan.rangeField) {
    const suffixFieldNames = suffixEntries.map(([field]) => field);
    if (!suffixFieldNames.includes(plan.rangeField)) {
      return {
        planId: plan.id,
        ok: false,
        reason: `Range field "${plan.rangeField}" is not covered by index "${index.name}" suffix.`,
      };
    }
  }

  return { planId: plan.id, ok: true };
}

export function verifyAllApprovedQueryPlans(indexes: readonly IndexSpec[] = INDEXES): {
  ok: boolean;
  results: QueryPlanCheckResult[];
} {
  const results = APPROVED_MESSAGE_QUERY_PLANS.map((plan) =>
    verifyQueryPlanAgainstSchema(plan, indexes),
  );
  return {
    ok: results.every((result) => result.ok),
    results,
  };
}
