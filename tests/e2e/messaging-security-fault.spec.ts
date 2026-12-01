import { expect, test } from "@playwright/test";

test.describe("P2-14 Browser security & plaintext-boundary audit (TC-SEC-001, TC-CHAT-008)", () => {
  test("SSR HTML, localStorage, sessionStorage, cookies, and browser IndexedDB contain zero synthetic plaintext or recovery-key markers and script payloads stay inert", async ({
    page,
  }) => {
    const PLAINTEXT_MARKER = "P214_E2E_PLAINTEXT_MARKER_7741";
    const BENGALI_MARKER = "পিজি২১৪-গোপন-বাংলা-মার্কার";
    const XSS_PAYLOAD = `${PLAINTEXT_MARKER} ${BENGALI_MARKER} <img src=x onerror="window.__p214Xss=true">`;

    // 1. Verify raw SSR HTML responses never contain private plaintext or recovery keys
    const convSsr = await page.request.get("/conversations/sample-conversation");
    expect(convSsr.status()).toBe(200);
    const convSsrHtml = await convSsr.text();
    expect(convSsrHtml).not.toContain(PLAINTEXT_MARKER);
    expect(convSsrHtml).not.toContain(BENGALI_MARKER);
    expect(convSsrHtml).not.toContain("ERK1-");

    const statesSsr = await page.request.get("/states");
    expect(statesSsr.status()).toBe(200);
    const statesSsrHtml = await statesSsr.text();
    expect(statesSsrHtml).not.toContain(PLAINTEXT_MARKER);
    expect(statesSsrHtml).not.toContain("ERK1-");

    // 2. Send the synthetic XSS + Bengali message in the integrated conversation thread
    await page.goto("/conversations/sample-conversation");
    const composer = page.getByLabel("Write an encrypted message");
    await expect(composer).toBeVisible();
    await composer.fill(XSS_PAYLOAD);
    await page.getByRole("button", { name: "Send message" }).click();

    // Literal text renders inertly and ZERO script executed
    await expect(page.getByText(PLAINTEXT_MARKER)).toBeVisible();
    const xssTriggered = await page.evaluate(
      () => (window as unknown as { __p214Xss?: boolean }).__p214Xss === true,
    );
    expect(xssTriggered).toBe(false);

    // 3. Audit browser localStorage, sessionStorage, and cookies on /conversations
    const convStorageAudit = await page.evaluate(() => ({
      localStorageKeys: Object.keys(window.localStorage),
      localStorageDump: JSON.stringify(window.localStorage),
      sessionStorageDump: JSON.stringify(window.sessionStorage),
      cookies: document.cookie,
    }));
    expect(convStorageAudit.localStorageDump).not.toContain(PLAINTEXT_MARKER);
    expect(convStorageAudit.localStorageDump).not.toContain(BENGALI_MARKER);
    expect(convStorageAudit.sessionStorageDump).not.toContain(PLAINTEXT_MARKER);
    expect(convStorageAudit.cookies).not.toContain(PLAINTEXT_MARKER);

    // 4. Exercise /states encrypted IndexedDB outbox + key recovery drill and audit every IDB store
    await page.goto("/states");
    const outboxRegion = page.getByTestId("encrypted-outbox-fixture-showcase");
    await outboxRegion.scrollIntoViewIfNeeded();
    await expect(outboxRegion).toBeVisible();

    await outboxRegion.getByRole("button", { name: "Queue offline encrypted send" }).click();
    await expect(outboxRegion.getByTestId("send-state-item-queued")).toBeVisible();

    const recoveryRegion = page.getByTestId("key-recovery-fixture");
    await recoveryRegion.scrollIntoViewIfNeeded();
    await recoveryRegion.getByRole("button", { name: "Generate 256-bit recovery key" }).click();
    const keyDisplay = recoveryRegion.getByTestId("recovery-generated-key");
    await expect(keyDisplay).toBeVisible();
    const generatedKeyText = (await keyDisplay.innerText()).trim();
    expect(generatedKeyText).toContain("ERK1-");

    // Inspect localStorage, sessionStorage, cookies, AND every raw IndexedDB database record
    const browserAudit = await page.evaluate(async () => {
      const localDump = JSON.stringify(window.localStorage);
      const sessionDump = JSON.stringify(window.sessionStorage);
      const cookieDump = document.cookie;

      const idbDumps: string[] = [];
      if (typeof indexedDB.databases === "function") {
        const dbs = await indexedDB.databases();
        for (const info of dbs) {
          if (!info.name) continue;
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open(info.name!);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          const storeNames = Array.from(db.objectStoreNames);
          for (const storeName of storeNames) {
            const records = await new Promise<unknown[]>((resolve, reject) => {
              const tx = db.transaction(storeName, "readonly");
              const req = tx.objectStore(storeName).getAll();
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
            idbDumps.push(
              JSON.stringify(records, (_k, v) =>
                v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? "<binary>" : v,
              ),
            );
          }
          db.close();
        }
      }
      return {
        localDump,
        sessionDump,
        cookieDump,
        idbDump: idbDumps.join("\n"),
      };
    });

    // Zero recovery key or message plaintext in localStorage, sessionStorage, cookies, or raw IDB!
    expect(browserAudit.localDump).not.toContain(generatedKeyText);
    expect(browserAudit.localDump).not.toContain("ERK1-");
    expect(browserAudit.localDump).not.toContain(PLAINTEXT_MARKER);
    expect(browserAudit.sessionDump).not.toContain(generatedKeyText);
    expect(browserAudit.sessionDump).not.toContain("ERK1-");
    expect(browserAudit.cookieDump).not.toContain(generatedKeyText);
    expect(browserAudit.idbDump).not.toContain(generatedKeyText);
    expect(browserAudit.idbDump).not.toContain("ERK1-");
    expect(browserAudit.idbDump).not.toContain(PLAINTEXT_MARKER);
    expect(browserAudit.idbDump).not.toContain("Encrypted offline outbox message");
  });
});
