import { type Browser, type Page, expect, test } from '@playwright/test';

/**
 * The showdown: each player in turn gets Show and Muck for 3 seconds; untouched, the hand is shown
 * (mucking one that could still win asks first). After everyone else folds, the winner may show their cards
 * (hidden unless they tap within 3 seconds).
 */

test.use({ channel: 'chrome' });

type Debug = { hand: number; phase: string | null; seat: number | null; toAct: number | null; queue: number };
const debug = (page: Page) => page.evaluate(() => (window as unknown as { __fairpoker: { debug(): Debug } }).__fairpoker.debug());
type Shown = { number: number; phase: string; players: ({ seat: number; folded: boolean; shown: number[] | null } | null)[] } | null;
/** The hand as this screen shows it. */
const onScreen = (page: Page) =>
  page.evaluate(() => (window as unknown as { __fairpoker: { getSnapshot(): { state: { hand: Shown } } } }).__fairpoker.getSnapshot().state.hand) as Promise<Shown>;
const caption = (page: Page) => page.locator('.dock-caption').first().innerText({ timeout: 100 }).catch(() => '');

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

test('at a showdown everyone gets Show or Muck for 3 seconds, untouched hands are shown, and mucking a hand that could win asks first', async ({ browser }) => {
  test.setTimeout(180_000);
  const ps = await table(browser, ['Ava', 'Ben', 'Cal']);
  const pages = ps.map((p) => p.page);
  const seen: string[] = [];
  let confirmed = false;
  const t0 = Date.now();
  let done = false;
  while (!done) {
    expect(Date.now() - t0, 'no showdown').toBeLessThan(120_000);
    for (const p of pages) await p.keyboard.press('c').catch(() => {});
    for (const p of pages) {
      const c = await caption(p);
      const m = c.match(/Your turn to show · (Showing|Mucking) in (\d)/);
      if (m) seen.push(m[1]!);
      // The first to show could still win: tapping Muck asks first; they think again and show.
      if (m && m[1] === 'Showing' && !confirmed) {
        await p.locator('.controls').getByRole('button', { name: 'Muck', exact: true }).click();
        await expect(p.locator('.dock-caption').first()).toContainText('Your hand can still win. Muck anyway?');
        await p.locator('.controls').getByRole('button', { name: 'Show', exact: true }).click();
        confirmed = true;
      }
    }
    const h = await onScreen(pages[0]!);
    done = !!h && h.phase === 'COMPLETE' && h.players.some((p) => p?.shown);
    await pages[0]!.waitForTimeout(120);
  }
  console.log('DEFAULTS SEEN:', [...new Set(seen)].join(', '));
  expect(confirmed).toBe(true);
  // Untouched, every hand is shown.
  expect([...new Set(seen)]).toEqual(['Showing']);
  // Every screen agrees (once each has caught up: a slow one may be a moment behind), and nobody tapped anything.
  await expect(async () => {
    const finals = await Promise.all(pages.map(onScreen));
    for (const f of finals) expect(JSON.stringify(f!.players.map((p) => p?.shown ?? null))).toBe(JSON.stringify(finals[0]!.players.map((p) => p?.shown ?? null)));
  }).toPass({ timeout: 15_000 });
  for (const p of ps) await p.context.close();
});

test('the winner of a hand everyone folded to may show: the others see those cards; untouched, they stay hidden', async ({ browser }) => {
  test.setTimeout(180_000);
  const ps = await table(browser, ['Ava', 'Ben', 'Cal']);
  const pages = ps.map((p) => p.page);
  const names = ['Ava', 'Ben', 'Cal'];

  /** Play one hand: the first to act raises, everyone else folds. Returns the winner's index. */
  async function foldedTo(): Promise<number> {
    const start = (await debug(pages[0]!)).hand;
    let raiser = -1;
    const t0 = Date.now();
    for (;;) {
      expect(Date.now() - t0, 'hand never ended').toBeLessThan(60_000);
      for (const [i, p] of pages.entries()) {
        const d = await debug(p);
        if (d.phase !== 'BET' || d.toAct !== d.seat || d.queue > 0 || d.hand <= start) continue;
        if (raiser < 0) {
          raiser = i;
          await p.keyboard.press('r');
        } else if (i !== raiser) await p.keyboard.press('f');
      }
      const h = await onScreen(pages[0]!);
      if (h && h.number > start && h.phase === 'COMPLETE' && raiser >= 0) return raiser;
      await pages[0]!.waitForTimeout(120);
    }
  }

  // First time: the winner taps Show cards.
  const w = await foldedTo();
  const offer = pages[w]!.getByRole('button', { name: 'Show cards' });
  await expect(offer).toBeVisible({ timeout: 5000 });
  await expect(pages[w]!.locator('.dock-caption').first()).toContainText('Everyone folded · Show your cards?');
  await offer.click();
  const mine = await pages[w]!.evaluate(() => {
    const s = (window as unknown as { __fairpoker: { getSnapshot(): { hero: number; state: { hand: { players: ({ hole: number[] | null } | null)[] } } } } }).__fairpoker.getSnapshot();
    return s.state.hand.players[s.hero]!.hole;
  });
  for (const [i, p] of pages.entries()) {
    if (i === w) continue;
    await expect.poll(async () => {
      const h = await onScreen(p);
      const seat = (await debug(pages[w]!)).seat!;
      return JSON.stringify(h?.players[seat]?.shown ?? null);
    }, { timeout: 10_000 }).toBe(JSON.stringify(mine));
    console.log(`${names[i]} sees ${names[w]}'s cards:`, JSON.stringify(mine));
  }

  // Next time: nobody taps; after 3 seconds the offer is gone and nothing was shown.
  const w2 = await foldedTo();
  await expect(pages[w2]!.getByRole('button', { name: 'Show cards' })).toBeVisible({ timeout: 5000 });
  await expect(pages[w2]!.getByRole('button', { name: 'Show cards' })).toHaveCount(0, { timeout: 6000 });
  const seat2 = (await debug(pages[w2]!)).seat!;
  for (const p of pages) expect((await onScreen(p))?.players[seat2]?.shown ?? null).toBeNull();
  for (const p of ps) await p.context.close();
});
