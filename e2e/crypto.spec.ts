import { type BrowserType, chromium, expect, firefox, test, webkit } from '@playwright/test';

/**
 * M4: the production crypto worker (ziffle WASM behind Comlink) reproduces the shared test vectors
 * byte for byte, as native Rust and Node do (cargo test, Vitest), rejects every bad case with the
 * same reason, and runs a full 6-player hand, in all three browser engines. WebKit stands in for
 * iOS Safari.
 */
const engines: [string, BrowserType, { channel?: string }][] = [
  ['Chrome', chromium, { channel: 'chrome' }],
  ['Firefox', firefox, {}],
  ['WebKit', webkit, {}],
];

for (const [name, type, opts] of engines) {
  test(`crypto worker passes the test vectors in ${name}`, async () => {
    const browser = await type.launch(opts);
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('https://localhost:5199/crypto-check.html');
    await page.waitForFunction(() => (window as { __check?: unknown }).__check, null, { timeout: 180_000 });
    const r = await page.evaluate(
      () =>
        (window as unknown as {
          __check: { vectors: { ok: boolean; passed: number; failures: string[] }; hand: { ok: boolean; cards: number[]; error?: string } };
        }).__check,
    );
    expect(r.vectors.failures).toEqual([]);
    expect(r.vectors.passed).toBeGreaterThan(500);
    expect(r.hand.error).toBeUndefined();
    expect(r.hand.ok).toBe(true);
    expect(new Set(r.hand.cards).size).toBe(52);
    expect(errors).toEqual([]);
    await browser.close();
  });
}
