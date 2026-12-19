import { type Browser, type Page, expect, test } from '@playwright/test';

/**
 * The next hand's deck is built while the last result is shown: each hand after the first is dealt
 * from a deck whose keys and shuffle passes all came before its DEAL. When someone sits out between
 * hands, the deck is built again for the players left.
 */

test.use({ channel: 'chrome' });

type Rec = { seq: number; ts: number; env?: { type: string; hand: number; base: string; pub: string } };
type Debug = { hand: number; phase: string | null; seat: number | null };
const debug = (page: Page) => page.evaluate(() => (window as unknown as { __fairpoker: { debug(): Debug } }).__fairpoker.debug());
const records = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __fairpoker: { session: { chain: { records: Rec[] } } } }).__fairpoker.session.chain.records.map((r) => ({
      seq: r.seq,
      ts: r.ts,
      env: r.env ? { type: r.env.type, hand: r.env.hand, base: r.env.base, pub: r.env.pub } : undefined,
    })),
  ) as Promise<Rec[]>;

async function player(browser: Browser, name: string) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate((name) => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: name, seats: 6, blinds: 1, buyIn: 2500, timer: 15 }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    localStorage.setItem('fairpoker.nextHandMs', '6000');
  }, name);
  return { context, page };
}

async function table(browser: Browser, names: string[]) {
  const ps = [];
  for (const n of names) ps.push(await player(browser, n));
  await ps[0]!.page.reload();
  await ps[0]!.page.getByRole('button', { name: 'Create table' }).click();
  await expect(ps[0]!.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  const link = ps[0]!.page.url();
  for (const p of ps.slice(1)) {
    await p.page.goto(link);
    await p.page.locator('.seat-open').first().click();
    await expect(p.page.locator('.seat-open')).toHaveCount(0);
  }
  await ps[0]!.page.getByRole('button', { name: 'Start game' }).click();
  return ps;
}

/** Check or call on every screen until hand `n` is over. */
async function playTo(pages: Page[], n: number) {
  const t0 = Date.now();
  for (;;) {
    expect(Date.now() - t0, `hand ${n} never finished`).toBeLessThan(150_000);
    const d = await debug(pages[0]!);
    if (d.hand > n || (d.hand === n && d.phase === 'COMPLETE')) return;
    for (const p of pages) await p.keyboard.press('c').catch(() => {});
    await pages[0]!.waitForTimeout(150);
  }
}

/** For hand `n`: its DEAL record, and every key and pass for it that came before. */
function dealOf(recs: Rec[], n: number) {
  const deals = recs.filter((r) => r.env?.type === 'DEAL' && r.env.hand === n);
  // One dealer sends one DEAL (a second only if the first was stamped a moment too early).
  expect(new Set(deals.map((d) => d.env!.pub)).size, `hand ${n}: one dealer`).toBe(1);
  expect(deals.length, `hand ${n}: one DEAL`).toBeLessThanOrEqual(2);
  const deal = deals[0];
  const keys = recs.filter((r) => r.env?.type === 'HAND_KEY' && r.env.hand === n);
  const passes = recs.filter((r) => r.env?.type === 'SHUFFLE' && r.env.hand === n);
  return { deal, keys, passes };
}

test('each hand after the first is dealt from a deck built while the last result was shown', async ({ browser }) => {
  test.setTimeout(240_000);
  const ps = await table(browser, ['Ava', 'Ben', 'Cal']);
  const pages = ps.map((p) => p.page);
  await playTo(pages, 3);
  const recs = await records(pages[0]!);
  for (const n of [2, 3]) {
    const { deal, keys, passes } = dealOf(recs, n);
    expect(deal, `hand ${n} has a DEAL`).toBeTruthy();
    // Every key and pass came before the deal: the cards went out at once.
    expect(keys).toHaveLength(3);
    expect(passes).toHaveLength(3);
    for (const r of [...keys, ...passes]) expect(r.seq).toBeLessThan(deal!.seq);
    console.log(`hand ${n}: deck ready ${((deal!.ts - passes.at(-1)!.ts) / 1000).toFixed(1)} s before the deal`);
  }
  // Every screen agrees on the chips.
  const stacks = await Promise.all(pages.map((p) => p.evaluate(() => (window as unknown as { __fairpoker: { ps: { table: { seats: ({ stack: number } | null)[] } } } }).__fairpoker.ps.table.seats.map((s) => s?.stack ?? null))));
  for (const s of stacks) expect(s).toEqual(stacks[0]);
  for (const p of ps) await p.context.close();
});

test('someone who sits out between hands: the deck is built again for the players left', async ({ browser }) => {
  test.setTimeout(240_000);
  const ps = await table(browser, ['Ava', 'Ben', 'Cal']);
  const pages = ps.map((p) => p.page);
  await playTo(pages, 1);
  // Once the first deck has keys in it, Cal sits out.
  await expect
    .poll(async () => (await records(pages[0]!)).filter((r) => r.env?.type === 'HAND_KEY' && r.env.hand === 2).length, { timeout: 20_000 })
    .toBeGreaterThan(0);
  const cal = (await debug(pages[2]!)).seat!;
  await pages[2]!.evaluate(() => (window as unknown as { __fairpoker: { sitOut(): void } }).__fairpoker.sitOut());
  await playTo(pages.slice(0, 2), 2);
  const recs = await records(pages[0]!);
  const { deal, keys, passes } = dealOf(recs, 2);
  expect(deal).toBeTruthy();
  // Keys for two decks (the first thrown away); the hand was dealt from the second, built for two players.
  const bases = [...new Set(keys.map((k) => k.env!.base))];
  expect(bases.length).toBeGreaterThanOrEqual(2);
  const lastDeck = keys.filter((k) => k.env!.base === bases.at(-1));
  expect(lastDeck).toHaveLength(2);
  const hand = await pages[0]!.evaluate(() => (window as unknown as { __fairpoker: { ps: { table: { hand: { number: number; players: unknown[] } } } } }).__fairpoker.ps.table.hand);
  expect(hand.players[cal]).toBeNull();
  // Dealt from the deck built for the two left: two keys, two passes. (A pass for the first deck that
  // arrived late is in the records too, ignored.)
  // (Hand 2 is over by now: its deck is the last hand's.)
  type Mh = { hand: number; order: number[]; passes: number; keys: unknown[] };
  const mh = await pages[0]!.evaluate(() => {
    const ps = (window as unknown as { __fairpoker: { ps: { mh: Mh | null; lastMh: Mh | null } } }).__fairpoker.ps;
    return [ps.mh, ps.lastMh].find((m) => m?.hand === 2)!;
  });
  expect(mh.order).toHaveLength(2);
  expect(mh.keys).toHaveLength(2);
  expect(mh.passes).toBe(2);
  expect(passes.filter((p) => p.seq > lastDeck.at(-1)!.seq).length).toBeGreaterThanOrEqual(2);
  for (const p of ps) await p.context.close();
});
