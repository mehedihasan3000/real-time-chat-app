import {
  BLOCK_MAX,
  isErrorCode,
  validateBlockCreateResponse,
  validateBlockListResponse,
  validateBlockRemoveResponse,
  validateBlockStateEvent,
  type BlockListResponse,
  type BlockStateEvent,
  type ErrorCode,
} from "@chat/contracts";

import { errorCopyFor, type ErrorCopy } from "../../i18n/errors";
import type { MessageKey } from "../../i18n/catalog";

/**
 * Web blocking feature module (`P2-16`, `FR-PRIV-003`, `DEC-008`, `ERR-003`).
 *
 * Security & privacy invariants:
 * - Block state is ALWAYS server-authoritative (`GET/POST/DELETE /api/v1/blocks`).
 * - Blocker-visible state (`blockedByViewer`) is derived solely from the viewer's
 *   own private block list and blocker-scoped `block:created` / `block:removed`
 *   events.
 * - Blocked-user responses never disclose a block: when a send fails with generic
 *   `UNAVAILABLE`, the UI renders neutral localized copy with zero mention of
 *   blocking.
 * - `ERR-003` epoch isolation clears previous account block state immediately on
 *   account switch or dispose.
 */

export class BlockingApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | "NETWORK_ERROR" | "INVALID_RESPONSE";
  readonly retryable: boolean;
  readonly requestId?: string;

  constructor(
    status: number,
    code: ErrorCode | "NETWORK_ERROR" | "INVALID_RESPONSE",
    retryable: boolean,
    requestId?: string,
  ) {
    super(`Blocking API error (${status}): ${code}`);
    this.name = "BlockingApiError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.requestId = requestId;
  }
}

export interface BlockingClient {
  listBlocks(options?: { limit?: number }): Promise<BlockListResponse>;
  blockUser(blockedUserId: string): Promise<{ blockedUserId: string }>;
  unblockUser(blockedUserId: string): Promise<{ removed: boolean }>;
}

export interface HttpBlockingClientOptions {
  apiOrigin: string;
  getToken: () => Promise<string> | string;
  fetchImpl?: typeof fetch;
}

interface WireEnvelope {
  ok?: unknown;
  requestId?: unknown;
  data?: unknown;
  error?: {
    code?: unknown;
    retryable?: unknown;
  };
}

function parseApiError(status: number, body: unknown): BlockingApiError {
  const env = (typeof body === "object" && body !== null ? body : {}) as WireEnvelope;
  const rawCode = env.error?.code;
  const code: ErrorCode | "INVALID_RESPONSE" = isErrorCode(rawCode)
    ? rawCode
    : status === 401
      ? "UNAUTHENTICATED"
      : status === 403
        ? "FORBIDDEN"
        : status === 429
          ? "RATE_LIMITED"
          : "INTERNAL_ERROR";
  const retryable = typeof env.error?.retryable === "boolean" ? env.error.retryable : status >= 500;
  const requestId = typeof env.requestId === "string" ? env.requestId : undefined;
  return new BlockingApiError(status, code, retryable, requestId);
}

export class HttpBlockingClient implements BlockingClient {
  private readonly apiOrigin: string;
  private readonly getToken: () => Promise<string> | string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpBlockingClientOptions) {
    this.apiOrigin = options.apiOrigin.replace(/\/+$/, "");
    this.getToken = options.getToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private async requestJson(
    path: string,
    init: { method: "GET" | "POST" | "DELETE"; body?: unknown },
  ): Promise<unknown> {
    const token = await this.getToken();
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    };
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiOrigin}${path}`, {
        method: init.method,
        headers,
        credentials: "omit",
        cache: "no-store",
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch {
      throw new BlockingApiError(0, "NETWORK_ERROR", true);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new BlockingApiError(response.status, "INVALID_RESPONSE", response.status >= 500);
    }

    const env = (typeof parsed === "object" && parsed !== null ? parsed : {}) as WireEnvelope;
    if (!response.ok || env.ok !== true) {
      throw parseApiError(response.status, parsed);
    }
    return env.data;
  }

  async listBlocks(options?: { limit?: number }): Promise<BlockListResponse> {
    const query =
      typeof options?.limit === "number" ? `?limit=${encodeURIComponent(options.limit)}` : "";
    const data = await this.requestJson(`/api/v1/blocks${query}`, { method: "GET" });
    const validated = validateBlockListResponse(data);
    if (!validated.ok) {
      throw new BlockingApiError(500, "INVALID_RESPONSE", false);
    }
    return validated.value;
  }

  async blockUser(blockedUserId: string): Promise<{ blockedUserId: string }> {
    const data = await this.requestJson("/api/v1/blocks", {
      method: "POST",
      body: { blockedUserId },
    });
    const validated = validateBlockCreateResponse(data);
    if (!validated.ok) {
      throw new BlockingApiError(500, "INVALID_RESPONSE", false);
    }
    return validated.value;
  }

  async unblockUser(blockedUserId: string): Promise<{ removed: boolean }> {
    const data = await this.requestJson(`/api/v1/blocks/${encodeURIComponent(blockedUserId)}`, {
      method: "DELETE",
    });
    const validated = validateBlockRemoveResponse(data);
    if (!validated.ok) {
      throw new BlockingApiError(500, "INVALID_RESPONSE", false);
    }
    return validated.value;
  }
}

/**
 * Unwrap and validate a blocker-scoped Socket.IO `"block:created"` or
 * `"block:removed"` payload (`DEC-008` §6). Rejects any payload containing
 * forbidden peer-disclosure or block-history fields.
 */
export function parseBlockEventEnvelope(raw: unknown): BlockStateEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const candidate =
    "ok" in raw && (raw as Record<string, unknown>).ok === true && "data" in raw
      ? (raw as Record<string, unknown>).data
      : raw;
  const validated = validateBlockStateEvent(candidate);
  return validated.ok ? validated.value : null;
}

export type ConversationBlockViewMode = "active" | "blocked_by_viewer" | "neutral_unavailable";

export interface ConversationBlockViewState {
  mode: ConversationBlockViewMode;
  composerDisabled: boolean;
  discloseBlock: boolean;
  showUnblockAction: boolean;
  noticeKey: MessageKey | null;
}

/**
 * Pure UI presentation resolver for bilateral blocks (`DEC-008` §3, `FR-PRIV-003`):
 * - Blocker view (`blockedByViewer === true`): discloses block, disables sends,
 *   offers unblock action, preserves history readability.
 * - Neutral blocked-user view (`blockedByViewer === false` and server returned
 *   generic `UNAVAILABLE`): zero block disclosure, shows neutral delivery-unavailable
 *   notice, keeps history readable.
 */
export function resolveConversationBlockViewState(input: {
  blockedByViewer: boolean;
  lastSendErrorCode: ErrorCode | null;
}): ConversationBlockViewState {
  if (input.blockedByViewer) {
    return {
      mode: "blocked_by_viewer",
      composerDisabled: true,
      discloseBlock: true,
      showUnblockAction: true,
      noticeKey: "chatUi.thread.composerBlockedNotice",
    };
  }
  if (input.lastSendErrorCode === "UNAVAILABLE") {
    return {
      mode: "neutral_unavailable",
      composerDisabled: false,
      discloseBlock: false,
      showUnblockAction: false,
      noticeKey: "chatUi.thread.composerUnavailableNotice",
    };
  }
  return {
    mode: "active",
    composerDisabled: false,
    discloseBlock: false,
    showUnblockAction: false,
    noticeKey: null,
  };
}

export interface BlockingControllerSnapshot {
  accountId: string;
  status: "idle" | "loading" | "ready" | "error";
  blockedUserIds: readonly string[];
  maxBlocks: number;
  limitReached: boolean;
  pendingUserIds: readonly string[];
  lastErrorCode: ErrorCode | "NETWORK_ERROR" | "INVALID_RESPONSE" | null;
  lastErrorCopy: ErrorCopy | null;
}

export type BlockingControllerListener = (snapshot: BlockingControllerSnapshot) => void;

export interface BlockingControllerOptions {
  accountId: string;
  client: BlockingClient;
  onBlockStateChange?: (blockedUserId: string, blocked: boolean) => void;
}

export class BlockingController {
  private accountId: string;
  private readonly client: BlockingClient;
  private readonly onBlockStateChange?: (blockedUserId: string, blocked: boolean) => void;
  private epoch = 0;
  private disposed = false;
  private status: BlockingControllerSnapshot["status"] = "idle";
  private readonly blockedSet = new Set<string>();
  private readonly pendingSet = new Set<string>();
  private lastErrorCode: BlockingControllerSnapshot["lastErrorCode"] = null;
  private lastErrorCopy: ErrorCopy | null = null;
  private readonly listeners = new Set<BlockingControllerListener>();

  constructor(options: BlockingControllerOptions) {
    this.accountId = options.accountId;
    this.client = options.client;
    this.onBlockStateChange = options.onBlockStateChange;
  }

  subscribe(listener: BlockingControllerListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): BlockingControllerSnapshot {
    const blockedUserIds = Array.from(this.blockedSet).sort();
    return {
      accountId: this.accountId,
      status: this.status,
      blockedUserIds,
      maxBlocks: BLOCK_MAX,
      limitReached: blockedUserIds.length >= BLOCK_MAX,
      pendingUserIds: Array.from(this.pendingSet).sort(),
      lastErrorCode: this.lastErrorCode,
      lastErrorCopy: this.lastErrorCopy,
    };
  }

  isBlockedByViewer(userId: string): boolean {
    return this.blockedSet.has(userId);
  }

  private emit(): void {
    if (this.disposed) return;
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private captureError(error: unknown): void {
    if (error instanceof BlockingApiError) {
      this.lastErrorCode = error.code;
      this.lastErrorCopy =
        error.code === "RATE_LIMITED"
          ? {
              code: "RATE_LIMITED",
              titleKey: "blocking.limitReachedTitle",
              descriptionKey: "blocking.limitReachedDescription",
            }
          : errorCopyFor(error.code);
      return;
    }
    this.lastErrorCode = "INTERNAL_ERROR";
    this.lastErrorCopy = errorCopyFor("INTERNAL_ERROR");
  }

  async load(): Promise<BlockingControllerSnapshot> {
    if (this.disposed) return this.getSnapshot();
    const capturedEpoch = this.epoch;
    const capturedAccount = this.accountId;
    this.status = "loading";
    this.lastErrorCode = null;
    this.lastErrorCopy = null;
    this.emit();

    try {
      const response = await this.client.listBlocks({ limit: BLOCK_MAX });
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return this.getSnapshot();
      }
      this.blockedSet.clear();
      for (const item of response.items) {
        this.blockedSet.add(item.blockedUserId);
      }
      this.status = "ready";
      this.emit();
    } catch (error) {
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return this.getSnapshot();
      }
      this.status = "error";
      this.captureError(error);
      this.emit();
    }
    return this.getSnapshot();
  }

  async blockUser(blockedUserId: string): Promise<{ ok: boolean }> {
    if (this.disposed || !blockedUserId || blockedUserId === this.accountId) {
      return { ok: false };
    }
    const capturedEpoch = this.epoch;
    const capturedAccount = this.accountId;
    this.pendingSet.add(blockedUserId);
    this.lastErrorCode = null;
    this.lastErrorCopy = null;
    this.emit();

    try {
      const result = await this.client.blockUser(blockedUserId);
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return { ok: false };
      }
      this.pendingSet.delete(blockedUserId);
      this.blockedSet.add(result.blockedUserId);
      this.status = "ready";
      this.onBlockStateChange?.(result.blockedUserId, true);
      this.emit();
      return { ok: true };
    } catch (error) {
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return { ok: false };
      }
      this.pendingSet.delete(blockedUserId);
      this.captureError(error);
      this.emit();
      return { ok: false };
    }
  }

  async unblockUser(blockedUserId: string): Promise<{ ok: boolean }> {
    if (this.disposed || !blockedUserId) {
      return { ok: false };
    }
    const capturedEpoch = this.epoch;
    const capturedAccount = this.accountId;
    this.pendingSet.add(blockedUserId);
    this.lastErrorCode = null;
    this.lastErrorCopy = null;
    this.emit();

    try {
      await this.client.unblockUser(blockedUserId);
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return { ok: false };
      }
      this.pendingSet.delete(blockedUserId);
      this.blockedSet.delete(blockedUserId);
      this.status = "ready";
      this.onBlockStateChange?.(blockedUserId, false);
      this.emit();
      return { ok: true };
    } catch (error) {
      if (this.disposed || this.epoch !== capturedEpoch || this.accountId !== capturedAccount) {
        return { ok: false };
      }
      this.pendingSet.delete(blockedUserId);
      this.captureError(error);
      this.emit();
      return { ok: false };
    }
  }

  /**
   * Apply a blocker-scoped Socket.IO `"block:created"` or `"block:removed"`
   * event for multi-tab state convergence (`DEC-008` §6).
   */
  applyBlockSocketEvent(rawPayload: unknown): boolean {
    if (this.disposed) return false;
    const event = parseBlockEventEnvelope(rawPayload);
    if (!event) return false;
    if (event.blocked) {
      this.blockedSet.add(event.blockedUserId);
    } else {
      this.blockedSet.delete(event.blockedUserId);
    }
    this.onBlockStateChange?.(event.blockedUserId, event.blocked);
    this.emit();
    return true;
  }

  /** `ERR-003` account isolation: clear all block state immediately on switch. */
  switchAccount(nextAccountId: string): void {
    this.epoch += 1;
    this.accountId = nextAccountId;
    this.status = "idle";
    this.blockedSet.clear();
    this.pendingSet.clear();
    this.lastErrorCode = null;
    this.lastErrorCopy = null;
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    this.epoch += 1;
    this.blockedSet.clear();
    this.pendingSet.clear();
    this.listeners.clear();
  }
}
