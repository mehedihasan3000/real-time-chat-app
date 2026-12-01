import { expect, test } from "@playwright/test";

const SAMPLE_CONV_ID = "sample-conversation";

test.describe("P2-13 Conversation UI integration — English & Bengali end-to-end journey", () => {
  test("desktop English: list -> unread clears on focus -> load older -> send inert/Bengali -> receipts/typing/reply -> offline queue -> reconnect -> back to list", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("request", (req) => {
      const url = new URL(req.url());
      if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
        externalRequests.push(req.url());
      }
    });

    await page.setViewportSize({ width: 1280, height: 840 });
    await page.goto("/conversations", { waitUntil: "networkidle" });

    // Honest local workspace disclosure & initial unread + presence badges.
    await expect(page.getByTestId("conversation-list-not-connected")).toContainText(
      "Not connected",
    );
    await expect(page.getByTestId(`conversation-unread-${SAMPLE_CONV_ID}`)).toHaveAttribute(
      "data-unread-count",
      "2",
    );
    await expect(page.getByTestId(`conversation-presence-${SAMPLE_CONV_ID}`)).toContainText(
      "Online",
    );

    // Open sample conversation via accessible link.
    await page.getByTestId(`conversation-row-${SAMPLE_CONV_ID}`).click();
    await page.waitForURL(`**/conversations/${SAMPLE_CONV_ID}`);
    await expect(page.getByTestId("conversation-thread-workspace")).toBeVisible();
    await expect(page.getByTestId("thread-presence-badge")).toContainText("Online");
    await expect(page.getByTestId("realtime-sync-banner")).toHaveAttribute(
      "data-connection-status",
      "connected",
    );

    // 500ms focus debounce clears private unread from 2 -> 0 while read receipts remain default-off.
    await expect(page.getByTestId("thread-unread-count")).toHaveAttribute(
      "data-unread-count",
      "0",
      {
        timeout: 5_000,
      },
    );

    // Load older paginated encrypted history.
    const loadOlderBtn = page.getByRole("button", { name: "Load older messages" });
    await expect(loadOlderBtn).toBeVisible();
    await loadOlderBtn.click();
    await expect(page.getByTestId("history-end-of-history")).toBeVisible();
    await expect(page.getByTestId("receive-message-feed")).toContainText(
      "older message lives on page 1",
    );

    // Compose & send mixed English + Bengali + script-like payload; verify inert text rendering & Delivered receipt.
    const composer = page.getByLabel("Write an encrypted message");
    const testPayload = "Hello Nusrat! বাংলা টেক্সট <script>window.__xss=1</script>";
    await composer.fill(testPayload);
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(page.getByTestId("receive-message-feed")).toContainText(testPayload);
    const xssTriggered = await page.evaluate(
      () => (window as unknown as { __xss?: unknown }).__xss ?? null,
    );
    expect(xssTriggered).toBeNull();
    await expect(
      page.locator('[data-message-direction="outgoing"][data-receipt-stage="delivered"]').last(),
    ).toBeVisible();

    // Opt into read receipts and confirm peer read advances stage monotonically to Read.
    await page.getByRole("button", { name: /Read receipts: Off/i }).click();
    await expect(page.getByRole("button", { name: /Read receipts: On/i })).toBeVisible();
    await page.getByRole("button", { name: "Confirm peer read receipt" }).click();
    await expect(
      page.locator('[data-message-direction="outgoing"][data-receipt-stage="read"]').last(),
    ).toBeVisible();

    // Simulate peer typing then receive encrypted peer reply.
    await page.getByRole("button", { name: "Simulate peer typing" }).click();
    await expect(page.getByTestId("thread-typing-indicator")).toHaveAttribute(
      "data-peer-typing",
      "true",
    );
    await page.getByRole("button", { name: "Receive encrypted peer reply" }).click();
    await expect(page.getByTestId("thread-typing-indicator")).toHaveAttribute(
      "data-peer-typing",
      "false",
    );
    await expect(page.getByTestId("receive-message-feed")).toContainText(
      "Received and decrypted safely",
    );

    // Offline send queues truthfully in outbox, then Reconnect & sync flushes to sent.
    await page.getByRole("button", { name: "Go offline" }).click();
    await expect(page.getByTestId("realtime-sync-banner")).toHaveAttribute(
      "data-connection-status",
      "disconnected",
    );
    await composer.fill("Queued while offline");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByTestId("send-state-item-queued")).toBeVisible();

    await page.getByRole("button", { name: "Reconnect & sync" }).click();
    await expect(page.getByTestId("realtime-sync-banner")).toHaveAttribute(
      "data-connection-status",
      "connected",
    );
    await expect(page.getByTestId("receive-message-feed")).toContainText("Queued while offline");

    // Bilateral block disables compose while keeping existing history visible; unblock restores compose.
    await page.getByRole("button", { name: "Block user" }).click();
    await expect(page.getByTestId("composer-blocked-notice")).toBeVisible();
    await expect(composer).toBeDisabled();
    await expect(page.getByTestId("receive-message-feed")).toContainText("Queued while offline");
    await page.getByRole("button", { name: "Unblock user" }).click();
    await expect(composer).toBeEnabled();

    // Navigate back to /conversations via SPA link and confirm unread badge converged to 0.
    await page.getByRole("link", { name: "Back to chats" }).click();
    await page.waitForURL("**/conversations");
    await expect(page.getByTestId(`conversation-unread-${SAMPLE_CONV_ID}`)).toHaveAttribute(
      "data-unread-count",
      "0",
    );

    // DATA-013 & honesty checks: zero localStorage/sessionStorage plaintext leaks, zero external requests, zero console errors.
    const storageDump = await page.evaluate(() => ({
      local: Object.entries(window.localStorage),
      session: Object.entries(window.sessionStorage),
    }));
    expect(JSON.stringify(storageDump)).not.toContain("Queued while offline");
    expect(JSON.stringify(storageDump)).not.toContain("Hello Nusrat!");
    expect(externalRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("mobile Bengali (320px): full chat journey works in Bengali with accessible controls and zero horizontal overflow", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: 320, height: 740 });
    await page.addInitScript(() => {
      window.localStorage.setItem("chat-ui-locale", "bn");
    });
    await page.goto("/conversations", { waitUntil: "networkidle" });

    await expect(page.getByTestId("conversation-list-workspace")).toContainText(
      "এনক্রিপ্টকৃত সরাসরি কথোপকথন",
    );
    await expect(page.getByTestId(`conversation-presence-${SAMPLE_CONV_ID}`)).toContainText(
      "অনলাইন",
    );

    // Zero horizontal overflow at 320px on /conversations.
    const listOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(listOverflow).toBeLessThanOrEqual(1);

    // Navigate into conversation thread in Bengali.
    await page.getByTestId(`conversation-row-${SAMPLE_CONV_ID}`).click();
    await page.waitForURL(`**/conversations/${SAMPLE_CONV_ID}`);
    await expect(page.getByTestId("conversation-thread-workspace")).toBeVisible();

    await expect(page.getByTestId("thread-unread-count")).toHaveAttribute(
      "data-unread-count",
      "0",
      {
        timeout: 5_000,
      },
    );

    // Compose and send a Bengali message via keyboard Enter.
    const composer = page.getByLabel("একটি এনক্রিপ্টকৃত বার্তা লিখুন");
    await composer.fill("শুভ সন্ধ্যা! ৩২০ পিক্সেল মোবাইলে পরীক্ষা সফল।");
    await composer.press("Enter");

    await expect(page.getByTestId("receive-message-feed")).toContainText(
      "শুভ সন্ধ্যা! ৩২০ পিক্সেল মোবাইলে পরীক্ষা সফল।",
    );

    // Simulate peer typing in Bengali.
    await page.getByRole("button", { name: "অপর প্রান্তের টাইপিং অনুকরণ করুন" }).click();
    await expect(page.getByTestId("thread-typing-indicator")).toContainText("টাইপ করছে");

    // Zero horizontal overflow at 320px on /conversations/[conversationId].
    const threadOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(threadOverflow).toBeLessThanOrEqual(1);
    expect(consoleErrors).toEqual([]);
  });
});
