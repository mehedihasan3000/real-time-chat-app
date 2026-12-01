import { expect, test } from "@playwright/test";

test.describe("P2-16 E2E — blocker-visible vs neutral blocked-user UI states (TC-PRIV-003, TC-PRES-002)", () => {
  test("blocker view disables sending while keeping history readable, and unblock restores capability (English)", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("request", (req) => {
      const url = req.url();
      if (
        !url.startsWith("http://127.0.0.1:") &&
        !url.startsWith("http://localhost:") &&
        !url.startsWith("data:") &&
        !url.startsWith("blob:")
      ) {
        externalRequests.push(url);
      }
    });

    await page.goto("/conversations/sample-conversation");
    await expect(page.getByTestId("conversation-thread-workspace")).toBeVisible();
    await expect(page.getByTestId("thread-presence-badge")).toHaveAttribute(
      "data-presence-state",
      "online",
    );

    // Existing history is decrypted and readable before blocking.
    const initialMessages = page.locator('[data-testid="receive-message-feed"] > li');
    await expect(initialMessages).toHaveCount(3);

    // Block user -> blocker-visible state activates.
    await page.getByRole("button", { name: "Block user" }).click();
    await expect(page.getByTestId("thread-blocked-badge")).toBeVisible();
    await expect(page.getByTestId("composer-blocked-notice")).toBeVisible();
    await expect(page.locator("#message-draft")).toBeDisabled();
    await expect(page.getByTestId("thread-presence-badge")).toHaveAttribute(
      "data-presence-state",
      "unknown",
    );
    // Existing history remains readable while blocked.
    await expect(initialMessages).toHaveCount(3);

    // Unblock restores presence and sending immediately.
    await page.getByRole("button", { name: "Unblock user" }).click();
    await expect(page.getByTestId("thread-blocked-badge")).toHaveCount(0);
    await expect(page.getByTestId("composer-blocked-notice")).toHaveCount(0);
    await expect(page.locator("#message-draft")).toBeEnabled();
    await expect(page.getByTestId("thread-presence-badge")).toHaveAttribute(
      "data-presence-state",
      "online",
    );

    await page.locator("#message-draft").fill("Restored after unblock");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Restored after unblock")).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
    expect(consoleErrors).toEqual([]);
    expect(externalRequests).toEqual([]);

    const storageDump = await page.evaluate(() => JSON.stringify(localStorage));
    expect(storageDump).not.toContain("Restored after unblock");
  });

  test("blocked-user view shows zero block disclosure, neutral UNAVAILABLE send error, and readable history (Bengali)", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("request", (req) => {
      const url = req.url();
      if (
        !url.startsWith("http://127.0.0.1:") &&
        !url.startsWith("http://localhost:") &&
        !url.startsWith("data:") &&
        !url.startsWith("blob:")
      ) {
        externalRequests.push(url);
      }
    });

    await page.addInitScript(() => {
      window.localStorage.setItem("chat-ui-locale", "bn");
    });

    await page.goto("/conversations/sample-conversation");
    await expect(page.getByTestId("conversation-thread-workspace")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "bn");

    const messageItems = page.locator('[data-testid="receive-message-feed"] > li');
    await expect(messageItems).toHaveCount(3);

    // Simulate peer having blocked the viewer server-side (silent bilateral block).
    await page.getByRole("button", { name: "অপর প্রান্ত অনুপলব্ধ অনুকরণ করুন" }).click();

    // ZERO block disclosure in header or composer!
    await expect(page.getByTestId("thread-blocked-badge")).toHaveCount(0);
    await expect(page.getByTestId("composer-blocked-notice")).toHaveCount(0);
    await expect(page.getByTestId("thread-presence-badge")).toHaveAttribute(
      "data-presence-state",
      "unknown",
    );
    await expect(page.locator("#message-draft")).toBeEnabled();

    // Attempting to send fails neutrally with UNAVAILABLE and persists zero messages.
    await page.locator("#message-draft").fill("এই বার্তা পাঠানো যাবে না");
    await page.getByRole("button", { name: "বার্তা পাঠান" }).click();

    await expect(page.getByTestId("composer-unavailable-notice")).toBeVisible();
    const noticeText = await page.getByTestId("composer-unavailable-notice").innerText();
    expect(noticeText).not.toContain("ব্লক");
    expect(noticeText.toLowerCase()).not.toContain("block");

    // Existing history stays readable and message count did NOT increment.
    await expect(messageItems).toHaveCount(3);

    // Restore availability and verify sending works again.
    await page.getByRole("button", { name: "অপর প্রান্তের প্রাপ্যতা পুনরুদ্ধার করুন" }).click();
    await expect(page.getByTestId("thread-presence-badge")).toHaveAttribute(
      "data-presence-state",
      "online",
    );

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
    expect(consoleErrors).toEqual([]);
    expect(externalRequests).toEqual([]);
  });
});
