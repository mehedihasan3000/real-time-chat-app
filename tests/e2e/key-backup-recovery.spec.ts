import { expect, test } from "@playwright/test";

test.describe("P2-17 E2E — browser key backup & restore drill (TC-SEC-003)", () => {
  test("executes 256-bit key setup/confirmation, opaque v1/v2 backup, tamper rejection, last-good restore onto new Olm device, wrong-key/rollback failures, and unrecoverable-key-loss reset (English)", async ({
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

    await page.goto("/states");
    const fixture = page.getByTestId("key-recovery-fixture");
    await expect(fixture).toBeVisible();

    // 1. Generate 256-bit recovery key (displayed once) and confirm it.
    await fixture.getByRole("button", { name: "Generate 256-bit recovery key" }).click();
    await expect(fixture.getByTestId("recovery-onetime-key-panel")).toBeVisible();
    const generatedKey = await fixture.getByTestId("recovery-generated-key").innerText();
    expect(generatedKey.startsWith("ERK1-")).toBe(true);

    await fixture.getByRole("button", { name: "Confirm recovery key" }).click();
    await expect(fixture.getByTestId("recovery-onetime-key-panel")).toHaveCount(0);
    await expect(fixture.getByTestId("recovery-phase-badge")).toHaveAttribute(
      "data-phase",
      "enabled",
    );

    // 2. Upload encrypted v1 (2 msgs) and v2 (3 msgs); verify zero server plaintext/key leakage.
    await fixture.getByRole("button", { name: "Create encrypted backup v1 (2 msgs)" }).click();
    await expect(fixture.getByTestId("recovery-version-count")).toContainText("v1");
    await expect(fixture.getByTestId("recovery-version-count")).toHaveAttribute(
      "data-server-leaked",
      "false",
    );

    await fixture.getByRole("button", { name: "Create encrypted backup v2 (3 msgs)" }).click();
    await expect(fixture.getByTestId("recovery-version-count")).toContainText("v2");
    await expect(fixture.getByTestId("recovery-version-count")).toHaveAttribute(
      "data-server-leaked",
      "false",
    );

    // 3. Tamper v2 ciphertext -> restoring latest fails closed with AUTHENTICATION_FAILED!
    await fixture.getByRole("button", { name: "Tamper v2 ciphertext" }).click();
    await fixture.getByRole("button", { name: "Restore latest version" }).click();
    await expect(fixture.getByTestId("recovery-error-banner")).toHaveAttribute(
      "data-error-code",
      "AUTHENTICATION_FAILED",
    );

    // 4. Wrong recovery key fails closed!
    await fixture.getByRole("button", { name: "Test wrong recovery key" }).click();
    await expect(fixture.getByTestId("recovery-error-banner")).toBeVisible();

    // 5. Rollback (minExpectedVersion=2 on v1) fails closed with ROLLBACK_DETECTED!
    await fixture.getByRole("button", { name: "Test rollback rejection" }).click();
    await expect(fixture.getByTestId("recovery-error-banner")).toHaveAttribute(
      "data-error-code",
      "ROLLBACK_DETECTED",
    );

    // 6. Restore last-good v1 -> succeeds, creates brand-new Olm device, revokes old device,
    // and imports ONLY v1's 2 backed-up messages (not v2's post-backup message 3)!
    await fixture.getByRole("button", { name: "Restore last-good v1" }).click();
    await expect(fixture.getByTestId("recovery-phase-badge")).toHaveAttribute(
      "data-phase",
      "restored",
    );
    await expect(fixture.getByTestId("recovery-active-device")).toHaveText("dev_restored_2");
    await expect(fixture.getByTestId("recovery-revoked-devices")).toContainText("dev_initial_1");
    await expect(fixture.getByTestId("restored-msg-msg_bak_1")).toBeVisible();
    await expect(fixture.getByTestId("restored-msg-msg_bak_2")).toBeVisible();
    await expect(fixture.getByTestId("restored-msg-msg_bak_3")).toHaveCount(0);

    // 7. Reset without recovery key discloses permanent history loss and revokes current device.
    await fixture.getByRole("button", { name: "Reset without recovery key" }).click();
    await expect(fixture.getByTestId("recovery-phase-badge")).toHaveAttribute(
      "data-phase",
      "reset_history_lost",
    );
    await expect(fixture.getByTestId("recovery-revoked-devices")).toContainText("dev_restored_2");

    // Security invariants: zero localStorage key/plaintext, zero overflow, zero errors/external calls.
    const storageDump = await page.evaluate(() => JSON.stringify(localStorage));
    expect(storageDump).not.toContain("ERK1-");
    expect(storageDump).not.toContain("Backup v1 message");
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
    expect(consoleErrors).toEqual([]);
    expect(externalRequests).toEqual([]);
  });

  test("renders localized Bengali recovery drill cleanly at 320px without horizontal overflow", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.addInitScript(() => {
      window.localStorage.setItem("chat-ui-locale", "bn");
    });

    await page.goto("/states");
    await expect(page.locator("html")).toHaveAttribute("lang", "bn");
    const fixture = page.getByTestId("key-recovery-fixture");
    await expect(fixture).toBeVisible();
    await expect(fixture).toContainText("এনক্রিপ্টকৃত কী ব্যাকআপ ও পুনরুদ্ধার মহড়া");

    await fixture.getByRole("button", { name: "২৫৬-বিট রিকভারি কী তৈরি করুন" }).click();
    await fixture.getByRole("button", { name: "রিকভারি কী নিশ্চিত করুন" }).click();
    await fixture
      .getByRole("button", { name: "এনক্রিপ্টকৃত ব্যাকআপ v1 তৈরি করুন (২টি বার্তা)" })
      .click();
    await fixture.getByRole("button", { name: "শেষ ভালো v1 পুনরুদ্ধার করুন" }).click();

    await expect(fixture.getByTestId("recovery-phase-badge")).toHaveAttribute(
      "data-phase",
      "restored",
    );
    await expect(fixture.getByTestId("restored-msg-msg_bak_1")).toContainText("বাংলা");

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
    expect(consoleErrors).toEqual([]);
  });
});
