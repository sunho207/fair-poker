import { type Browser, type Page, expect, test } from '@playwright/test';

/**
 * Everyone at the table is told when someone joins, rebuys, leaves or moves device: a notice for a
 * few seconds, and a line in the hand history.
 */

test.use({ channel: 'chrome' });

type Debug = { status: string; hand: number; phase: string | null; seat: number | null; toAct: number | null; queue: number; stacks: (number | null)[] };
const debug = (page: Page) => page.evaluate(() => (window as unknown as { __fairpoker: { debug(): Debug } }).__fairpoker.debug());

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

const notice = (p: Page) => p.locator('.toast-notice');

test('joins, a rebuy and a leave are announced to everyone, and kept in the hand history', async ({ browser }) => {
  test.setTimeout(240_000);
  const a = await player(browser, 'Ava');
  const b = await player(browser, 'Ben');
  const c = await player(browser, 'Cal');
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  const link = a.page.url();

  await b.page.goto(link);
  await b.page.locator('.seat-open').first().click();
  await expect(notice(a.page)).toContainText('Ben joined, buying in $25');
  await c.page.goto(link);
  await c.page.locator('.seat-open').first().click();
  await expect(notice(a.page)).toContainText('Cal joined, buying in $25');
  await expect(notice(b.page)).toContainText('Cal joined, buying in $25');

  await a.page.getByRole('button', { name: 'Start game' }).click();
  // Ava shoves whenever she can; the others call. Whoever goes bust rebuys.
  const pages = [a.page, b.page, c.page];
  const names = ['Ava', 'Ben', 'Cal'];
  let rebuyer = -1;
  const t0 = Date.now();
  while (rebuyer < 0) {
    expect(Date.now() - t0, 'nobody went bust').toBeLessThan(120_000);
    for (const [i, p] of pages.entries()) {
      const rebuy = p.locator('.controls').getByRole('button', { name: /Rebuy/ });
      if (await rebuy.isVisible().catch(() => false)) {
        await rebuy.click();
        rebuyer = i;
        break;
      }
      if (i === 0) for (const k of ['9', '9', '9', 'Enter', 'c']) await p.keyboard.press(k).catch(() => {});
      else await p.keyboard.press('c').catch(() => {});
    }
    await a.page.waitForTimeout(250);
  }
  const others = pages.filter((_, i) => i !== rebuyer);
  // Shown once each screen has caught up with the hand that busted them (it may still be animating).
  for (const p of others) await expect(notice(p)).toContainText(`${names[rebuyer]} rebought $25 (bought in $50 in all)`, { timeout: 20_000 });

  // Ben leaves from the table menu (mid-hand: he's asked, and folds).
  await b.page.getByRole('button', { name: 'Table menu' }).click();
  await b.page.getByRole('menuitem', { name: /Leave table/ }).or(b.page.getByRole('button', { name: /Leave table/ })).first().click();
  const confirm = b.page.getByRole('button', { name: 'Leave', exact: true });
  if (await confirm.isVisible().catch(() => false)) await confirm.click();
  // The hand Ben is leaving, if he's dealt into one (if not, he leaves at once and that gives nothing away).
  const benSeat = (await debug(b.page)).seat!;
  const leftHand = await a.page.evaluate((seat) => {
    const t = (window as unknown as { __fairpoker: { ps: { table: { hand: { number: number; phase: string; players: unknown[] } | null } } } }).__fairpoker.ps.table;
    return t.hand && t.hand.phase !== 'COMPLETE' && t.hand.players[seat] ? t.hand.number : null;
  }, benSeat);
  // Ava and Cal play on; they're told Ben is leaving (if a hand was on) and then what he left with.
  const left = a.page.locator('.toast-notice', { hasText: /Ben left( with \$[\d.]+|, out of chips)/ });
  const t1 = Date.now();
  while (!(await left.isVisible().catch(() => false))) {
    expect(Date.now() - t1, 'never told that Ben left').toBeLessThan(90_000);
    for (const p of [a.page, c.page]) await p.keyboard.press('c').catch(() => {});
    await a.page.waitForTimeout(250);
  }
  // It never gives the result away: by the time it shows, the hand on screen is over.
  const shown = await a.page.evaluate(() => {
    const st = (window as unknown as { __fairpoker: { getSnapshot(): { state: { hand: { phase: string; number: number } | null } } } }).__fairpoker.getSnapshot().state;
    return st.hand ? `${st.hand.number}:${st.hand.phase}` : 'none';
  });
  console.log('ON SCREEN WHEN TOLD:', shown);
  if (leftHand !== null) expect(shown === 'none' || shown.endsWith(':COMPLETE') || !shown.startsWith(`${leftHand}:`), `told during hand ${leftHand}`).toBe(true);
  const leftText = await left.innerText();
  console.log('NOTICE:', leftText);

  // The hand history keeps them all.
  await a.page.keyboard.press('h');
  const log = a.page.locator('.hand-log');
  await expect(log.locator('.log-notices')).not.toHaveCount(0);
  const lines = await log.locator('.log-notices li').allInnerTexts();
  console.log('HISTORY:', lines.join(' / '));
  // Every finished hand is in the history too (including ones that ended on the river).
  expect(await log.locator('.log-hand:not(.log-hand-live)').count()).toBeGreaterThan(0);
  expect(lines.some((l) => l.includes('Ben joined, buying in $25'))).toBe(true);
  expect(lines.some((l) => l.includes('Cal joined, buying in $25'))).toBe(true);
  expect(lines.some((l) => l.includes(`${names[rebuyer]} rebought $25`))).toBe(true);
  expect(lines.some((l) => /Ben left( with \$|, out of chips)/.test(l))).toBe(true);
  await a.page.waitForTimeout(1000);
  await a.page.screenshot({ path: 'test-results/notices-history.png' });

  // After a reload the history is rebuilt from the records: the same hands and notices.
  const before = { hands: await log.locator('.log-hand:not(.log-hand-live)').count(), lines };
  await a.page.reload();
  await expect.poll(async () => (await debug(a.page)).seat, { timeout: 20_000 }).toBe(0);
  // Caught up: with a checkpoint the seat is known at once, before the relay's newer records are in.
  await expect.poll(async () => (await debug(a.page)).status, { timeout: 30_000 }).toBe('live');
  await a.page.waitForTimeout(500);
  await a.page.keyboard.press('h');
  // Every hand finished so far (play may have gone on while the page reloaded).
  const d = await debug(a.page);
  const finished = d.phase === 'COMPLETE' ? d.hand : d.hand - 1;
  expect(finished).toBeGreaterThanOrEqual(before.hands);
  await expect(a.page.locator('.hand-log .log-hand:not(.log-hand-live)')).toHaveCount(finished);
  // The same notices (and any that came while it reloaded, which are newer and listed first).
  expect((await a.page.locator('.hand-log .log-notices li').allInnerTexts()).slice(-before.lines.length)).toEqual(before.lines);
  // No notices pop up for things that happened before the reload.
  await expect(notice(a.page)).toHaveCount(0);
  await Promise.all([a.context.close(), b.context.close(), c.context.close()]);
});
