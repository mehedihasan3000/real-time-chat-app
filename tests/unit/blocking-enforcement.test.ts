import { describe, expect, it, vi } from "vitest";

import {
  BLOCK_MAX,
  BLOCK_SCHEMA_VERSION,
  validateBlockCreateResponse,
  validateBlockListResponse,
  validateBlockRemoveResponse,
  validateBlockStateEvent,
} from "@chat/contracts";
import { OlmAccountDevice, safetyNumberFor } from "@chat/crypto";

import {
  checkConversationCreateBlock,
  checkDiscoveryPairAllowed,
  checkMessageSendBlock,
  checkPresenceAndTypingAllowed,
  checkReceiptExchangeAllowed,
  evaluateBilateralBlock,
  isBlockedByViewerOnly,
} from "../../apps/api/src/access/index.js";
import { MemoryBlockStore } from "../../apps/api/src/blocks/store.js";
import {
  BlockingApiError,
  BlockingController,
  parseBlockEventEnvelope,
  resolveConversationBlockViewState,
  type BlockingClient,
} from "../../apps/web/src/features/blocking/index.js";

describe("P2-16 unit — server-side bilateral block access module (DEC-008)", () => {
  it("evaluates directional and mutual blocks without peer-block oracle", async () => {
    const store = new MemoryBlockStore();
    await store.create("usr_alice", "usr_bob");

    // Alice (blocker) sees blocked_by_requester -> explicit 403 BLOCKED.
    const aliceState = await evaluateBilateralBlock("usr_alice", "usr_bob", { blockStore: store });
    expect(aliceState).toEqual({
      direction: "blocked_by_requester",
      blocked: true,
      blockedByRequester: true,
      blockedByPeer: false,
    });
    expect(await isBlockedByViewerOnly("usr_alice", "usr_bob", store)).toBe(true);
    expect(await checkDiscoveryPairAllowed("usr_alice", "usr_bob", { blockStore: store })).toBe(
      false,
    );
    expect(
      await checkConversationCreateBlock("usr_alice", "usr_bob", { blockStore: store }),
    ).toMatchObject({ allowed: false, status: 403, code: "BLOCKED" });
    expect(
      await checkMessageSendBlock("usr_alice", "usr_bob", { blockStore: store }),
    ).toMatchObject({ allowed: false, status: 403, code: "BLOCKED" });

    // Bob (blocked user) sees neutral generic responses with ZERO block disclosure.
    const bobState = await evaluateBilateralBlock("usr_bob", "usr_alice", { blockStore: store });
    expect(bobState).toEqual({
      direction: "blocked_by_peer",
      blocked: true,
      blockedByRequester: false,
      blockedByPeer: true,
    });
    expect(await isBlockedByViewerOnly("usr_bob", "usr_alice", store)).toBe(false);
    expect(await checkDiscoveryPairAllowed("usr_bob", "usr_alice", { blockStore: store })).toBe(
      false,
    );
    expect(
      await checkConversationCreateBlock("usr_bob", "usr_alice", { blockStore: store }),
    ).toMatchObject({ allowed: false, status: 404, code: "USER_UNAVAILABLE" });
    expect(
      await checkMessageSendBlock("usr_bob", "usr_alice", { blockStore: store }),
    ).toMatchObject({ allowed: false, status: 403, code: "UNAVAILABLE" });

    // Presence, typing, and receipts stop in BOTH directions.
    expect(await checkPresenceAndTypingAllowed("usr_alice", "usr_bob", { blockStore: store })).toBe(
      false,
    );
    expect(await checkPresenceAndTypingAllowed("usr_bob", "usr_alice", { blockStore: store })).toBe(
      false,
    );
    expect(await checkReceiptExchangeAllowed("usr_alice", "usr_bob", { blockStore: store })).toBe(
      false,
    );
    expect(await checkReceiptExchangeAllowed("usr_bob", "usr_alice", { blockStore: store })).toBe(
      false,
    );

    // Mutual block still evaluates requester's own block first (no peer-block oracle).
    await store.create("usr_bob", "usr_alice");
    const mutual = await evaluateBilateralBlock("usr_alice", "usr_bob", { blockStore: store });
    expect(mutual.direction).toBe("mutual");
    expect(
      await checkConversationCreateBlock("usr_alice", "usr_bob", { blockStore: store }),
    ).toMatchObject({ allowed: false, status: 403, code: "BLOCKED" });
    expect(
      await checkMessageSendBlock("usr_bob", "usr_alice", { blockStore: store }),
    ).toMatchObject({ allowed: false, status: 403, code: "BLOCKED" });

    // External bilateral predicate fails closed without false self-block attribution.
    const predicateOnly = await evaluateBilateralBlock("usr_carol", "usr_dave", {
      isBlocked: async () => true,
    });
    expect(predicateOnly).toEqual({
      direction: "blocked_by_peer",
      blocked: true,
      blockedByRequester: false,
      blockedByPeer: true,
    });
  });

  it("validates block contracts and rejects forbidden peer-disclosure or history fields", () => {
    const validEvent = validateBlockStateEvent({
      schemaVersion: BLOCK_SCHEMA_VERSION,
      blockedUserId: "usr_bob",
      blocked: true,
      updatedAt: "2026-12-01T10:00:00.000Z",
    });
    expect(validEvent.ok).toBe(true);

    // Rejects forbidden disclosure / history fields.
    for (const forbiddenKey of [
      "blockedByPeer",
      "blockerUserId",
      "blockHistory",
      "unblockedAt",
      "plaintext",
    ]) {
      const bad = validateBlockStateEvent({
        schemaVersion: BLOCK_SCHEMA_VERSION,
        blockedUserId: "usr_bob",
        blocked: true,
        updatedAt: "2026-12-01T10:00:00.000Z",
        [forbiddenKey]: true,
      });
      expect(bad.ok).toBe(false);
    }

    expect(validateBlockListResponse({ items: [{ blockedUserId: "usr_bob" }] }).ok).toBe(true);
    expect(
      validateBlockListResponse({
        items: [{ blockedUserId: "usr_bob", unblockedAt: "2026-12-01T10:00:00.000Z" }],
      }).ok,
    ).toBe(false);
    expect(validateBlockCreateResponse({ blockedUserId: "usr_bob" }).ok).toBe(true);
    expect(validateBlockRemoveResponse({ removed: true }).ok).toBe(true);

    // Envelope unwrapper accepts valid success envelopes and rejects invalid payloads.
    expect(
      parseBlockEventEnvelope({
        ok: true,
        data: {
          schemaVersion: BLOCK_SCHEMA_VERSION,
          blockedUserId: "usr_bob",
          blocked: false,
          updatedAt: "2026-12-01T10:01:00.000Z",
        },
      }),
    ).toMatchObject({ blockedUserId: "usr_bob", blocked: false });
    expect(parseBlockEventEnvelope({ ok: true, data: { blockedByPeer: true } })).toBeNull();
  });
});

describe("P2-16 unit — web BlockingController, UI view states, and key invariance", () => {
  it("manages private block list, 50-block limit error, multi-tab socket sync, and ERR-003 account switch", async () => {
    const blocked = new Set<string>(["usr_existing"]);
    const client: BlockingClient = {
      async listBlocks() {
        return { items: [...blocked].map((blockedUserId) => ({ blockedUserId })) };
      },
      async blockUser(blockedUserId) {
        if (blocked.size >= BLOCK_MAX) {
          throw new BlockingApiError(429, "RATE_LIMITED", false);
        }
        blocked.add(blockedUserId);
        return { blockedUserId };
      },
      async unblockUser(blockedUserId) {
        blocked.delete(blockedUserId);
        return { removed: true };
      },
    };

    const onChange = vi.fn();
    const controller = new BlockingController({
      accountId: "usr_alice",
      client,
      onBlockStateChange: onChange,
    });

    const loaded = await controller.load();
    expect(loaded.status).toBe("ready");
    expect(loaded.blockedUserIds).toEqual(["usr_existing"]);

    const blockRes = await controller.blockUser("usr_bob");
    expect(blockRes.ok).toBe(true);
    expect(controller.isBlockedByViewer("usr_bob")).toBe(true);
    expect(onChange).toHaveBeenCalledWith("usr_bob", true);

    // Multi-tab sync via blocker-scoped block:removed event.
    expect(
      controller.applyBlockSocketEvent({
        ok: true,
        data: {
          schemaVersion: BLOCK_SCHEMA_VERSION,
          blockedUserId: "usr_bob",
          blocked: false,
          updatedAt: "2026-12-01T10:05:00.000Z",
        },
      }),
    ).toBe(true);
    expect(controller.isBlockedByViewer("usr_bob")).toBe(false);
    expect(onChange).toHaveBeenCalledWith("usr_bob", false);

    // Fill to BLOCK_MAX (50) and verify 51st maps to localized limit error.
    for (let i = 0; i < BLOCK_MAX - 1; i += 1) {
      blocked.add(`usr_fill_${i}`);
    }
    const overLimit = await controller.blockUser("usr_over_limit");
    expect(overLimit.ok).toBe(false);
    expect(controller.getSnapshot().lastErrorCode).toBe("RATE_LIMITED");
    expect(controller.getSnapshot().lastErrorCopy?.titleKey).toBe("blocking.limitReachedTitle");

    // ERR-003 account switch immediately clears previous user's block list.
    controller.switchAccount("usr_carol");
    expect(controller.getSnapshot().accountId).toBe("usr_carol");
    expect(controller.getSnapshot().blockedUserIds).toEqual([]);
    expect(controller.isBlockedByViewer("usr_existing")).toBe(false);

    controller.dispose();
  });

  it("distinguishes blocker-visible UI state from neutral blocked-user UI state", () => {
    const blockerView = resolveConversationBlockViewState({
      blockedByViewer: true,
      lastSendErrorCode: "BLOCKED",
    });
    expect(blockerView).toEqual({
      mode: "blocked_by_viewer",
      composerDisabled: true,
      discloseBlock: true,
      showUnblockAction: true,
      noticeKey: "chatUi.thread.composerBlockedNotice",
    });

    const neutralBlockedUserView = resolveConversationBlockViewState({
      blockedByViewer: false,
      lastSendErrorCode: "UNAVAILABLE",
    });
    expect(neutralBlockedUserView).toEqual({
      mode: "neutral_unavailable",
      composerDisabled: false,
      discloseBlock: false,
      showUnblockAction: false,
      noticeKey: "chatUi.thread.composerUnavailableNotice",
    });

    const activeView = resolveConversationBlockViewState({
      blockedByViewer: false,
      lastSendErrorCode: null,
    });
    expect(activeView.mode).toBe("active");
    expect(activeView.noticeKey).toBeNull();
  });

  it("keeps Olm key material and safety numbers completely unchanged across block and unblock", async () => {
    const aliceDevice = await OlmAccountDevice.create({ deviceId: "dev_alice_1" });
    const bobDevice = await OlmAccountDevice.create({ deviceId: "dev_bob_1" });
    const store = new MemoryBlockStore();

    const beforeSafety = await safetyNumberFor(
      { userId: "usr_alice", identityKey: aliceDevice.identityKey },
      { userId: "usr_bob", identityKey: bobDevice.identityKey },
    );
    const beforeAliceBundle = aliceDevice.toPublicKeyBundle();
    const beforeBobBundle = bobDevice.toPublicKeyBundle();

    await store.create("usr_alice", "usr_bob");
    expect(await store.isBlocked("usr_alice", "usr_bob")).toBe(true);
    await store.remove("usr_alice", "usr_bob");
    expect(await store.isBlocked("usr_alice", "usr_bob")).toBe(false);

    const afterSafety = await safetyNumberFor(
      { userId: "usr_alice", identityKey: aliceDevice.identityKey },
      { userId: "usr_bob", identityKey: bobDevice.identityKey },
    );
    expect(afterSafety.digits).toBe(beforeSafety.digits);
    expect(aliceDevice.identityKey).toBe(beforeAliceBundle.identityKey);
    expect(aliceDevice.senderKey).toBe(beforeAliceBundle.senderKey);
    expect(bobDevice.identityKey).toBe(beforeBobBundle.identityKey);
    expect(bobDevice.senderKey).toBe(beforeBobBundle.senderKey);
  });
});
