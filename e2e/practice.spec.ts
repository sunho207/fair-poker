import { type Browser, type Page, expect, test } from '@playwright/test';

/**
 * Practice mode: the host's switch in the table menu. Everyone is told and sees a Practice label; the
 * relay keeps nothing of the game in its archive (local R2 under wrangler dev); and a short tour shows
 * the first time, which Skip puts away for good on that device. Turned off again, the game is archived.
 * Needs the relay started with --var ARCHIVE_QUIET_MS:20000 (as npm run dev does).
 */

test.use({ channel: 'chrome' });
const R2 = 'http://127.0.0.1:8787/cdn-cgi/local/explorer/api/r2/buckets/fairpoker-archive/objects';
const keys = async (): Promise<{ key: string; size: number }[]> => ((await (await fetch(R2)).json()) as { result: { key: string; size: number }[] }).result;

async function player(browser: Browser, name: string) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate((name) => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: name, tableName: 'Practice test', seats: 6, blinds: 1, buyIn: 2500, timer: 15 }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    localStorage.setItem('fairpoker.nextHandMs', '1500');
  }, name);
  return { context, page };
}
const handNo = (p: Page) => p.evaluate(() => (window as unknown as { __fairpoker: { ps: { table: { handNumber: number } } } }).__fairpoker.ps.table.handNumber);
const tour = (p: Page) => p.getByRole('dialog');

test('practice mode: everyone is told, a tour shows once, and the relay archives nothing until it is off', async ({ browser }) => {
  test.setTimeout(360_000);
  const a = await player(browser, 'Ava');
  const b = await player(browser, 'Ben');
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  const table = a.page.url().split('/t/')[1]!;
  await b.page.goto(a.page.url());
  await b.page.locator('.seat-open').first().click();
  // Names earlier runs already took in the archive.
  const taken = new Set((await keys()).map((k) => /^(.*\/practice-test(?:-\d+)?)(?:\.json|\/\d{9}\.json)$/.exec(k.key)?.[1]).filter(Boolean));

  // Only the host has the switch.
  await b.page.getByRole('button', { name: 'Table menu' }).click();
  await expect(b.page.getByRole('menuitemcheckbox', { name: /Practice mode/ })).toHaveCount(0);
  await b.page.keyboard.press('Escape');
  await a.page.getByRole('button', { name: 'Table menu' }).click();
  await a.page.getByRole('menuitemcheckbox', { name: /Practice mode/ }).click();
  await expect(a.page.getByRole('menuitemcheckbox', { name: /Practice mode/ })).toHaveAttribute('aria-checked', 'true');
  // (The menu stays open: the tour comes up over it, and Escape would skip the tour.)

  // Everyone sees it, and gets the tour.
  for (const p of [a.page, b.page]) {
    await expect(p.locator('.practice-tag')).toBeVisible();
    await expect(tour(p)).toBeVisible();
    await expect(tour(p)).toContainText('A practice game');
  }
  await expect(b.page.locator('.toast-notice').filter({ hasText: /Practice mode/ })).toBeVisible();
  await a.page.waitForTimeout(400);
  await a.page.screenshot({ path: 'test-results/practice-tour.png' });
  // Ava steps through it (Next, Back, ... Done); Ben skips it.
  await tour(a.page).getByRole('button', { name: 'Next' }).click();
  await expect(tour(a.page)).toContainText('Your cards');
  await tour(a.page).getByRole('button', { name: 'Back' }).click();
  await expect(tour(a.page)).toContainText('A practice game');
  for (let i = 0; i < 5; i++) await tour(a.page).getByRole('button', { name: 'Next' }).click();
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

  // Play past the relay's first archive minute: nothing of this table is archived.
  await a.page.getByRole('button', { name: 'Start game' }).click();
  const t0 = Date.now();
  while (Date.now() - t0 < 75_000 || (await handNo(a.page)) < 2) {
    for (const p of [a.page, b.page]) await p.keyboard.press('c').catch(() => {});
    await a.page.waitForTimeout(300);
  }
  const ours = async () => (await keys()).filter((k) => /\/practice-test(?:-\d+)?(?:\.json|\/\d{9}\.json)$/.test(k.key) && !taken.has(k.key.replace(/(\.json|\/\d{9}\.json)$/, '')));
  expect(await ours()).toEqual([]);
  await a.page.screenshot({ path: 'test-results/practice-table.png' });

  // Off again: the whole game is archived (once quiet), from the first record.
  await a.page.getByRole('button', { name: 'Table menu' }).click();
  await a.page.getByRole('menuitemcheckbox', { name: /Practice mode/ }).click();
  await a.page.keyboard.press('Escape');
  await expect(a.page.locator('.practice-tag')).toHaveCount(0);
  await a.context.close();
  await b.context.close();
  await expect.poll(async () => (await ours()).filter((k) => k.key.endsWith('.json') && !/\/\d{9}\.json$/.test(k.key)).length, { timeout: 150_000, intervals: [5000] }).toBe(1);
  const whole = (await ours()).find((k) => !/\/\d{9}\.json$/.test(k.key))!;
  const file = JSON.parse(await (await fetch(`${R2}/${encodeURIComponent(whole.key)}`)).text()) as { table: string; records: { seq: number }[] };
  expect(file.table).toBe(table);
  expect(file.records[0]!.seq).toBe(0);
});
