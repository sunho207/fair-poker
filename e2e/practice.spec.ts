import { type Browser, type Page, expect, test } from '@playwright/test';

/**
 * Practice mode: chosen in the lobby when the table is made. Everyone is told and sees a Practice
 * label; the relay keeps nothing of the game in its archive (local R2 under wrangler dev); and a short
 * tour shows the first time, which Skip puts away for good on that device. The host's Start game (in
 * the table menu) then starts the real game, once: the same players, back to the buy-in, results and
 * history from the next hand, and the whole game is archived.
 * Needs the relay started with --var ARCHIVE_QUIET_MS:20000 (as npm run dev and dev:local do).
 */

test.use({ channel: 'chrome' });
const R2 = 'http://127.0.0.1:8787/cdn-cgi/local/explorer/api/r2/buckets/fairpoker-prod/objects';
const keys = async (): Promise<{ key: string; size: number }[]> => ((await (await fetch(R2)).json()) as { result: { key: string; size: number }[] }).result;

async function player(browser: Browser, name: string, practice = false) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate(([name, practice]) => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: name, tableName: 'Practice test', seats: 6, blinds: 1, buyIn: 2500, timer: 15, practice }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    localStorage.setItem('fairpoker.nextHandMs', '1500');
  }, [name, practice] as const);
  return { context, page };
}
type Ps = {
  practice: boolean;
  realFrom: number;
  table: { handNumber: number; hand: { number: number; players: ({ startStack: number } | null)[] } | null };
  ledger: Record<string, { bought: number; cashed: number; stack: number }>;
};
const ps = (p: Page) => p.evaluate(() => (window as unknown as { __fairpoker: { ps: Ps } }).__fairpoker.ps);
const handNo = async (p: Page) => (await ps(p)).table.handNumber;
const tour = (p: Page) => p.getByRole('dialog');

test('practice, then the real game: everyone is told, a tour shows once, and the archive starts with the real game', async ({ browser }) => {
  test.setTimeout(420_000);
  const a = await player(browser, 'Ava', true);
  const b = await player(browser, 'Ben');
  await a.page.reload();
  // Chosen in the lobby.
  await expect(a.page.getByRole('button', { name: 'Yes, start with practice' })).toHaveClass(/on/);
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start practice' })).toBeVisible();
  const table = a.page.url().split('/t/')[1]!;
  await b.page.goto(a.page.url());
  await b.page.locator('.seat-open').first().click();
  // Names earlier runs already took in the archive.
  const taken = new Set((await keys()).map((k) => /^(.*\/practice-test(?:-\d+)?)(?:\.json|\/\d{9}\.json)$/.exec(k.key)?.[1]).filter(Boolean));

  // Everyone sees it, and gets the tour.
  for (const p of [a.page, b.page]) {
    await expect(p.locator('.practice-tag')).toBeVisible();
    await expect(tour(p)).toBeVisible();
    await expect(tour(p)).toContainText('A practice game');
  }
  await a.page.waitForTimeout(400);
  await a.page.screenshot({ path: 'test-results/practice-tour.png' });
  // Ava steps through it (Next, Back, ... Done); Ben skips it.
  await tour(a.page).getByRole('button', { name: 'Next' }).click();
  await expect(tour(a.page)).toContainText('Your cards');
  await tour(a.page).getByRole('button', { name: 'Back' }).click();
  await expect(tour(a.page)).toContainText('A practice game');
  for (let i = 0; i < 3; i++) await tour(a.page).getByRole('button', { name: 'Next' }).click();
  await expect(tour(a.page)).toContainText('Bet sizes');
  await tour(a.page).getByRole('button', { name: 'Next' }).click();
  await expect(tour(a.page)).toContainText('Play by voice');
  for (let i = 0; i < 4; i++) await tour(a.page).getByRole('button', { name: 'Next' }).click();
  await tour(a.page).getByRole('button', { name: 'Done' }).click();
  await tour(b.page).getByRole('button', { name: 'Skip' }).click();
  for (const p of [a.page, b.page]) await expect(tour(p)).toHaveCount(0);
  // Not again after a reload; again from the menu.
  await b.page.reload();
  await expect(b.page.locator('.practice-tag')).toBeVisible();
  await b.page.waitForTimeout(1500);
  await expect(tour(b.page)).toHaveCount(0);
  await b.page.getByRole('button', { name: 'Table menu' }).click();
  await b.page.getByRole('menuitem', { name: 'Show tutorial' }).click();
  await expect(tour(b.page)).toBeVisible();
  await tour(b.page).getByRole('button', { name: 'Skip' }).click();

  // Only the host can start the real game; there's no practice switch any more.
  await b.page.getByRole('button', { name: 'Table menu' }).click();
  await expect(b.page.getByRole('menuitem', { name: /Start game/ })).toHaveCount(0);
  await expect(b.page.getByRole('menuitemcheckbox', { name: /Practice mode/ })).toHaveCount(0);
  await b.page.keyboard.press('Escape');

  // Play past the relay's first archive minute: nothing of this table is archived.
  await a.page.getByRole('button', { name: 'Start practice' }).click();
  const t0 = Date.now();
  while (Date.now() - t0 < 75_000 || (await handNo(a.page)) < 2) {
    for (const p of [a.page, b.page]) await p.keyboard.press('c').catch(() => {});
    await a.page.waitForTimeout(300);
  }
  const ours = async () => (await keys()).filter((k) => /\/practice-test(?:-\d+)?(?:\.json|\/\d{9}\.json)$/.test(k.key) && !taken.has(k.key.replace(/(\.json|\/\d{9}\.json)$/, '')));
  expect(await ours()).toEqual([]);
  await a.page.screenshot({ path: 'test-results/practice-table.png' });

  // The host starts the real game (asked first; no going back).
  await a.page.getByRole('button', { name: 'Table menu' }).click();
  await expect(a.page.getByRole('menuitemcheckbox', { name: /Practice mode/ })).toHaveCount(0);
  await a.page.getByRole('menuitem', { name: /Start game/ }).click();
  await expect(a.page.locator('.settings-confirm')).toContainText("You can't go back to practice");
  await a.page.locator('.settings-confirm').getByRole('button', { name: 'Start game' }).click();
  await expect(b.page.locator('.toast-notice').filter({ hasText: /The real game/ }).first()).toBeVisible();
  // (Mid-hand, it starts once the hand is played out.)
  const t1 = Date.now();
  while ((await ps(a.page)).practice && Date.now() - t1 < 60_000) {
    for (const p of [a.page, b.page]) await p.keyboard.press('c').catch(() => {});
    await a.page.waitForTimeout(300);
  }
  for (const p of [a.page, b.page]) await expect(p.locator('.practice-tag')).toHaveCount(0);
  // The table is cleared and says the game is starting, until the first real hand is dealt.
  for (const p of [a.page, b.page]) {
    await expect(p.locator('.game-starting')).toContainText('The game is starting');
    await expect(p.locator('.board .board-card')).toHaveCount(0);
  }
  await a.page.screenshot({ path: 'test-results/practice-starting.png' });
  const { realFrom, ledger } = await ps(a.page);
  expect(realFrom).toBeGreaterThan(1);
  // The same players, back to the buy-in, results from zero.
  expect(Object.values(ledger).map((e) => [e.bought, e.cashed])).toEqual([
    [2500, 0],
    [2500, 0],
  ]);
  // The first real hand starts everyone at the buy-in; played out, the history has only real hands.
  while ((await handNo(a.page)) < realFrom + 1) {
    const s = await ps(a.page);
    if (s.table.hand?.number === realFrom) expect(s.table.hand.players.filter(Boolean).map((p) => p!.startStack)).toEqual([2500, 2500]);
    for (const p of [a.page, b.page]) await p.keyboard.press('c').catch(() => {});
    await a.page.waitForTimeout(300);
  }
  for (const p of [a.page, b.page]) await expect(p.locator('.game-starting')).toHaveCount(0);
  await a.page.keyboard.press('h');
  const labels = await a.page.locator('.log-hand-num').allTextContents();
  // Real hands count from #1 again, and practice hands aren't listed.
  expect(labels.at(-1)).toBe('#1');
  const nums = labels.map((t) => Number(t.replace('#', '')));
  expect(nums.length).toBeGreaterThan(0);
  expect(nums.every((n) => n >= 1)).toBe(true);
  await a.page.screenshot({ path: 'test-results/practice-real.png' });

  // The whole game is archived (once quiet), from the first record.
  await a.context.close();
  await b.context.close();
  await expect.poll(async () => (await ours()).filter((k) => k.key.endsWith('.json') && !/\/\d{9}\.json$/.test(k.key)).length, { timeout: 150_000, intervals: [5000] }).toBe(1);
  const whole = (await ours()).find((k) => !/\/\d{9}\.json$/.test(k.key))!;
  const file = JSON.parse(await (await fetch(`${R2}/${encodeURIComponent(whole.key)}`)).text()) as { table: string; records: { seq: number }[] };
  expect(file.table).toBe(table);
  expect(file.records[0]!.seq).toBe(0);
});
