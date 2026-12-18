import { type BrowserType, chromium, expect, firefox, test, webkit } from '@playwright/test';

/**
 * M0: the full 6-player mental poker flow (keys, 6 proven shuffle passes, all 52 cards opened with
 * proven reveal tokens) runs in a Web Worker in all three browser engines, and opens every card once.
 * WebKit stands in for iOS Safari here; check a real iPhone with /bench.html.
 */
const engines: [string, BrowserType, { channel?: string }][] = [
  ['Chrome', chromium, { channel: 'chrome' }],
  ['Firefox', firefox, {}],
  ['WebKit', webkit, {}],
];

for (const [name, type, opts] of engines) {
  test(`shuffle spike runs in ${name}`, async () => {
    const browser = await type.launch(opts);
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    await page.goto('https://localhost:5199/bench.html?players=6');
    await page.waitForFunction(() => (window as { __bench?: unknown }).__bench || document.querySelector('.bad'), null, {
      timeout: 120_000,
    });
    const r = await page.evaluate(() => (window as unknown as { __bench: { permutation: boolean; setupMs: number; cards: number[] } }).__bench);
    expect(r.permutation).toBe(true);
    expect(new Set(r.cards).size).toBe(52);
    // Spec budget: a 6-player hand setup under 3 s (here on this machine's full speed; see bench.html for phones).
    // CI's shared 2-core runners are slower: there it only catches a large slowdown.
    expect(r.setupMs).toBeLessThan(process.env.CI ? 15_000 : 3000);
    test.info().annotations.push({ type: 'setup', description: `${(r.setupMs / 1000).toFixed(2)} s at 6 players` });
    await browser.close();
  });
}
