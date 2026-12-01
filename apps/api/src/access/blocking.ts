import type { BlockStore } from "../blocks/store.js";
import type { BlockPredicate } from "../profiles/store.js";

/**
 * Centralized server-side bilateral blocking access enforcement (`P2-16`,
 * `FR-PROF-004`, `FR-CHAT-001`, `FR-PRES-004`, `FR-PRIV-003`, `NFR-PRIV-002`,
 * `FR-SEC-019`; `DEC-008`, `DEC-015`, `DEC-020`).
 *
 * Security & privacy invariants:
 * - Every decision derives solely from server-side `blockStore` / `isBlocked`
 *   state — never from client UI hints or request body flags.
 * - Blocker-visible responses (`403 BLOCKED`, `blockedByViewer: true`) depend
 *   STRICTLY on the requester's own block list (`blockedByRequester`).
 * - Blocked-user responses are strictly neutral/generic (`[]` discovery,
 *   `404 USER_UNAVAILABLE` on conversation create, `403 UNAVAILABLE` on send,
 *   `blockedByViewer: false`, `"unknown"` presence, silent receipt/typing
 *   suppression) and never disclose the block.
 * - Mutual blocks evaluate `blockedByRequester` first so a blocker can never
 *   use their own block to probe whether the peer also blocked them.
 * - Existing conversation history remains readable by both participants, and
 *   blocking never alters device key material or safety numbers (`DEC-008` §3).
 */

export interface BilateralBlockDeps {
  blockStore?: BlockStore;
  isBlocked?: BlockPredicate;
}

export type BilateralBlockDirection =
  "none" | "blocked_by_requester" | "blocked_by_peer" | "mutual";

export interface BilateralBlockState {
  direction: BilateralBlockDirection;
  blocked: boolean;
  blockedByRequester: boolean;
  blockedByPeer: boolean;
}

export async function evaluateBilateralBlock(
  requesterUserId: string,
  peerUserId: string,
  deps: BilateralBlockDeps,
): Promise<BilateralBlockState> {
  if (!requesterUserId || !peerUserId || requesterUserId === peerUserId) {
    return {
      direction: "none",
      blocked: false,
      blockedByRequester: false,
      blockedByPeer: false,
    };
  }

  let blockedByRequester = false;
  let blockedByPeer = false;

  if (deps.blockStore) {
    [blockedByRequester, blockedByPeer] = await Promise.all([
      deps.blockStore.hasBlocked(requesterUserId, peerUserId),
      deps.blockStore.hasBlocked(peerUserId, requesterUserId),
    ]);
  }

  // Optional external predicate (e.g., injected bilateral test predicate or policy hook).
  // If it fires when neither directional store record exists, treat as peer-side block
  // (fail-closed, neutral response without false self-block attribution).
  if (!blockedByRequester && !blockedByPeer && deps.isBlocked) {
    const predicateBlocked = await deps.isBlocked(requesterUserId, peerUserId);
    if (predicateBlocked) {
      blockedByPeer = true;
    }
  }

  const direction: BilateralBlockDirection =
    blockedByRequester && blockedByPeer
      ? "mutual"
      : blockedByRequester
        ? "blocked_by_requester"
        : blockedByPeer
          ? "blocked_by_peer"
          : "none";

  return {
    direction,
    blocked: blockedByRequester || blockedByPeer,
    blockedByRequester,
    blockedByPeer,
  };
}

export async function isBilateralBlockActive(
  userA: string,
  userB: string,
  deps: BilateralBlockDeps,
): Promise<boolean> {
  const state = await evaluateBilateralBlock(userA, userB, deps);
  return state.blocked;
}

/**
 * Returns ONLY whether `viewerUserId` has blocked `peerUserId` (`DEC-008`).
 * Always returns `false` when only `peerUserId` blocked `viewerUserId`.
 */
export async function isBlockedByViewerOnly(
  viewerUserId: string,
  peerUserId: string,
  blockStore?: BlockStore,
): Promise<boolean> {
  if (!blockStore || !viewerUserId || !peerUserId || viewerUserId === peerUserId) {
    return false;
  }
  return blockStore.hasBlocked(viewerUserId, peerUserId);
}

/**
 * Discovery (`FR-PROF-004`, `DEC-008` §3): blocked pairs are omitted in both
 * directions, returning the exact same neutral empty list as nonexistent users.
 */
export async function checkDiscoveryPairAllowed(
  requesterUserId: string,
  targetUserId: string,
  deps: BilateralBlockDeps,
): Promise<boolean> {
  if (!requesterUserId || !targetUserId || requesterUserId === targetUserId) {
    return false;
  }
  return !(await isBilateralBlockActive(requesterUserId, targetUserId, deps));
}

export type ConversationCreateBlockDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason: "BLOCKED_BY_REQUESTER" | "USER_UNAVAILABLE";
      status: 403 | 404;
      code: "BLOCKED" | "USER_UNAVAILABLE";
      message: string;
    };

/**
 * Conversation creation (`FR-CHAT-001`, `FR-PRIV-003`, `DEC-008` §3):
 * - Requester blocked peer (including mutual): `403 BLOCKED` (blocker-visible).
 * - Peer blocked requester: `404 USER_UNAVAILABLE` (generic, no block disclosure).
 */
export async function checkConversationCreateBlock(
  requesterUserId: string,
  peerUserId: string,
  deps: BilateralBlockDeps,
): Promise<ConversationCreateBlockDecision> {
  const state = await evaluateBilateralBlock(requesterUserId, peerUserId, deps);
  if (state.blockedByRequester) {
    return {
      allowed: false,
      reason: "BLOCKED_BY_REQUESTER",
      status: 403,
      code: "BLOCKED",
      message: "You have blocked this user.",
    };
  }
  if (state.blockedByPeer) {
    return {
      allowed: false,
      reason: "USER_UNAVAILABLE",
      status: 404,
      code: "USER_UNAVAILABLE",
      message: "User is not available.",
    };
  }
  return { allowed: true };
}

export type MessageSendBlockDecision =
  | { allowed: true }
  | {
      allowed: false;
      status: 403;
      code: "BLOCKED" | "UNAVAILABLE";
      message: string;
    };

/**
 * Message send (`FR-CHAT-001`, `FR-PRIV-003`, `DEC-008` §3):
 * - Requester blocked peer (including mutual): `403 BLOCKED`.
 * - Peer blocked requester: generic `403 UNAVAILABLE` (no block disclosure).
 * Must run BEFORE durable persistence so zero ciphertext is stored and no `seq`
 * is reserved on a blocked send.
 */
export async function checkMessageSendBlock(
  requesterUserId: string,
  peerUserId: string,
  deps: BilateralBlockDeps,
): Promise<MessageSendBlockDecision> {
  const state = await evaluateBilateralBlock(requesterUserId, peerUserId, deps);
  if (state.blockedByRequester) {
    return {
      allowed: false,
      status: 403,
      code: "BLOCKED",
      message: "You have blocked this user.",
    };
  }
  if (state.blockedByPeer) {
    return {
      allowed: false,
      status: 403,
      code: "UNAVAILABLE",
      message: "This message cannot be delivered right now.",
    };
  }
  return { allowed: true };
}

/**
 * Receipts (`FR-PRIV-003`, `DEC-008` §3): new delivery/read receipts stop in
 * both directions under a bilateral block (suppressed silently).
 */
export async function checkReceiptExchangeAllowed(
  senderUserId: string,
  recipientUserId: string,
  deps: BilateralBlockDeps,
): Promise<boolean> {
  return !(await isBilateralBlockActive(senderUserId, recipientUserId, deps));
}

/**
 * Presence and typing (`FR-PRES-004`, `FR-PRIV-003`, `DEC-008` §3): bilateral
 * block overrides `activitySharingEnabled` and masks presence/typing in both
 * directions.
 */
export async function checkPresenceAndTypingAllowed(
  viewerUserId: string,
  subjectUserId: string,
  deps: BilateralBlockDeps,
): Promise<boolean> {
  if (!viewerUserId || !subjectUserId || viewerUserId === subjectUserId) {
    return false;
  }
  return !(await isBilateralBlockActive(viewerUserId, subjectUserId, deps));
}
