import { type Browser, type Page, expect, test } from '@playwright/test';

/**
 * A reload picks up from this browser's checkpoint (IndexedDB) instead of replaying the whole
 * session, and plays on in step with everyone; a checkpoint that doesn't hold together is dropped
 * for a full replay.
 */

test.use({ channel: 'chrome' });

async function player(browser: Browser, name: string) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate((name) => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: name, seats: 6, blinds: 1, buyIn: 2500, timer: 15 }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    localStorage.setItem('fairpoker.nextHandMs', '1500');
  }, name);
  return { context, page };
}

type Fp = { restoredFrom: number | null; ps: { lastSeq: number; table: { handNumber: number; seats: ({ stack: number } | null)[] } }; session: { chain: { lastHash: string; length: number } } };
const fp = <T,>(p: Page, f: (x: Fp) => T) => p.evaluate(f as never) as Promise<T>;
const hands = (p: Page) => fp(p, (x) => (window as unknown as { __fairpoker: Fp }).__fairpoker.ps.table.handNumber);

/** Everyone checks or calls until hand `n` has been dealt. */
async function playTo(pages: Page[], n: number) {
  const t0 = Date.now();
  while ((await hands(pages[0]!)) < n) {
    expect(Date.now() - t0, `hand ${n} never came`).toBeLessThan(120_000);
    for (const p of pages) await p.keyboard.press('c').catch(() => {});
    await pages[0]!.waitForTimeout(250);
  }
}

test('a reload picks up from the checkpoint; a broken checkpoint means a full replay', async ({ browser }) => {
  test.setTimeout(300_000);
  const a = await player(browser, 'Ava');
  const b = await player(browser, 'Ben');
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  await b.page.goto(a.page.url());
  await b.page.locator('.seat-open').first().click();
  await expect.poll(() => fp(a.page, () => (window as unknown as { __fairpoker: Fp }).__fairpoker.ps.table.seats.filter(Boolean).length)).toBe(2);
  await a.page.getByRole('button', { name: 'Start game' }).click();
  await playTo([a.page, b.page], 4);

  // Ben reloads: he starts from his checkpoint (after hand 2 or 3), not from record 0.
  await b.page.reload();
  await expect.poll(() => fp(b.page, () => (window as unknown as { __fairpoker: Fp }).__fairpoker.restoredFrom ?? 0), { timeout: 15_000 }).toBeGreaterThan(0);
  // The hands before the checkpoint are still in his history.
  const restoredHands = await fp(b.page, () => (window as unknown as { __fairpoker: { snapshot: { history: unknown[] } } }).__fairpoker.snapshot.history.length);
  expect(restoredHands).toBeGreaterThanOrEqual(2);
  await b.page.keyboard.press('h');
  await expect(b.page.locator('.hand-log .log-hand:not(.log-hand-live)')).not.toHaveCount(0);
  await b.page.keyboard.press('h');

  await playTo([a.page, b.page], 6);
  const same = async () => {
    const [x, y] = await Promise.all([a.page, b.page].map((p) => fp(p, () => (window as unknown as { __fairpoker: Fp }).__fairpoker.session.chain.lastHash)));
    return x === y;
  };
  await expect.poll(same, { timeout: 15_000 }).toBe(true);
  const stacks = (p: Page) => fp(p, () => (window as unknown as { __fairpoker: Fp }).__fairpoker.ps.table.seats.map((s) => s?.stack ?? null));
  expect(await stacks(b.page)).toEqual(await stacks(a.page));

  // Break Ben's stored records (one goes missing): the checkpoint is refused and he replays everything.
  await b.page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const req = indexedDB.open('fairpoker-checkpoints');
        req.onsuccess = () => {
          const tx = req.result.transaction('records', 'readwrite');
          const store = tx.objectStore('records');
          const all = store.getAllKeys();
          all.onsuccess = () => {
            store.delete(all.result[3]!);
          };
          tx.oncomplete = () => resolve();
        };
      }),
  );
  await b.page.reload();
  await expect.poll(() => fp(b.page, () => (window as unknown as { __fairpoker: Fp }).__fairpoker.session.chain.length), { timeout: 30_000 }).toBeGreaterThan(10);
  expect(await fp(b.page, () => (window as unknown as { __fairpoker: Fp }).__fairpoker.restoredFrom)).toBeNull();
  await playTo([a.page, b.page], 7);
  await expect.poll(same, { timeout: 15_000 }).toBe(true);
  expect(await stacks(b.page)).toEqual(await stacks(a.page));
  for (const x of [a, b]) await x.context.close();
});
