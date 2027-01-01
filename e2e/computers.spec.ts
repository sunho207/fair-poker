import { expect, test } from '@playwright/test';

/**
 * Computer players: chosen in the lobby, they sit down as soon as the table is made, play their
 * hands (each in its own Web Worker, with its own keys, shuffle and tokens), can be taken off from
 * the table menu, and the table is archived under bots/ (local R2 under wrangler dev). Needs the relay
 * started with --var ARCHIVE_QUIET_MS:20000 (npm run dev:local).
 */

test.use({ channel: 'chrome' });
const R2 = 'http://127.0.0.1:8787/cdn-cgi/local/explorer/api/r2/buckets/fairpoker-prod/objects';
const keys = async (): Promise<string[]> => ((await (await fetch(R2)).json()) as { result: { key: string }[] }).result.map((k) => k.key);
type Ps = { table: { handNumber: number; seats: ({ name: string; computer?: true } | null)[] } };

test('two computer players from the lobby play hands, one is removed, and the table is archived under bots/', async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await page.evaluate(() => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: 'Ava', tableName: 'Computers test', seats: 6, blinds: 1, buyIn: 2500, timer: 30 }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    localStorage.setItem('fairpoker.nextHandMs', '1500');
  });
  await page.reload();
  await page.getByRole('radio', { name: '2' }).click();
  await page.getByRole('button', { name: 'Create table' }).click();
  await expect(page.locator('.seat-cpu')).toHaveCount(2, { timeout: 60_000 });
  const ps = () => page.evaluate(() => (window as unknown as { __fairpoker: { ps: Ps } }).__fairpoker.ps);
  expect((await ps()).table.seats.filter((s) => s?.computer).map((s) => s!.name)).toEqual(['Ada', 'Alan']);

  await page.getByRole('button', { name: 'Start game' }).click();
  // Ava calls or checks; the computers decide for themselves. Three hands go by.
  await expect
    .poll(
      async () => {
        if (await page.getByRole('group', { name: 'Your action' }).isVisible().catch(() => false)) await page.keyboard.press('c');
        return (await ps()).table.handNumber;
      },
      { timeout: 180_000, intervals: [400] },
    )
    .toBeGreaterThanOrEqual(3);

  // The table menu lists them; Alan leaves (after the hand, if he's in one).
  await page.getByRole('button', { name: 'Table menu' }).click();
  await expect(page.getByRole('menuitem', { name: /Add a computer player/ })).toBeEnabled();
  await page.getByRole('menuitem', { name: 'Remove Alan' }).click();
  await expect
    .poll(
      async () => {
        if (await page.getByRole('group', { name: 'Your action' }).isVisible().catch(() => false)) await page.keyboard.press('c');
        return (await ps()).table.seats.filter((s) => s?.computer).map((s) => s!.name);
      },
      { timeout: 90_000, intervals: [400] },
    )
    .toEqual(['Ada']);

  // Archived under bots/, not sessions/ (part files while it plays).
  await expect.poll(async () => (await keys()).some((k) => /^bots\/\d{4}-\d\d-\d\d\/computers-test(-\d+)?[/.]/.test(k)), { timeout: 120_000, intervals: [5000] }).toBe(true);
  expect((await keys()).some((k) => /^sessions\/.*computers-test/.test(k))).toBe(false);
  expect(errors).toEqual([]);
  await context.close();
});
