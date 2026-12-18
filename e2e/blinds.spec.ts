import { type Browser, type Page, expect, test } from '@playwright/test';

/** The host raises the blinds mid-game: everyone is told, and the next hand posts them. */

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

type T = { handNumber: number; config: { smallBlind: number; bigBlind: number }; nextBlinds?: unknown; hand: { number: number; players: ({ committed: number } | null)[] } | null };
const table = (p: Page) => p.evaluate(() => (window as unknown as { __fairpoker: { ps: { table: T } } }).__fairpoker.ps.table);
const notice = (p: Page) => p.locator('.toast-notice');

test('the host changes the blinds from the menu; they apply from the next hand', async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await player(browser, 'Ava');
  const b = await player(browser, 'Ben');
  const c = await player(browser, 'Cal');
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  const link = a.page.url();
  for (const p of [b.page, c.page]) {
    await p.goto(link);
    await p.locator('.seat-open').first().click();
  }
  await expect(notice(a.page)).toContainText('Cal joined');

  // Only the host has the item.
  await b.page.getByRole('button', { name: 'Table menu' }).click();
  await expect(b.page.getByRole('menuitem', { name: /Change blinds/ })).toHaveCount(0);
  await b.page.keyboard.press('Escape');

  await a.page.getByRole('button', { name: 'Start game' }).click();
  await expect.poll(async () => (await table(a.page)).hand?.number ?? 0, { timeout: 30_000 }).toBe(1);

  // Mid-hand: 10¢/25¢ → 20¢/50¢ with the ×2 button.
  await a.page.getByRole('button', { name: 'Table menu' }).click();
  await a.page.getByRole('menuitem', { name: /Change blinds/ }).click();
  await a.page.getByRole('button', { name: '×2' }).click();
  await expect(a.page.getByLabel('Big blind in dollars')).toHaveValue('0.50');
  await a.page.getByRole('button', { name: 'Set', exact: true }).click();
  for (const p of [a.page, b.page, c.page]) {
    await expect(notice(p)).toContainText('Blinds will be 20¢/50¢ from the next hand', { timeout: 20_000 });
  }
  // The menu's table line says what's coming.
  await b.page.getByRole('button', { name: 'Table menu' }).click();
  await expect(b.page.getByText(/Blinds 10¢\/25¢ → 20¢\/50¢ next hand/)).toBeVisible();
  await b.page.keyboard.press('Escape');
  // This hand keeps its blinds.
  expect((await table(b.page)).config).toMatchObject({ smallBlind: 10, bigBlind: 25 });

  // Everyone checks or calls the hand down; the next hand posts 20¢/50¢.
  const t0 = Date.now();
  while ((await table(a.page)).handNumber < 2) {
    expect(Date.now() - t0, 'hand 2 never came').toBeLessThan(90_000);
    for (const p of [a.page, b.page, c.page]) await p.keyboard.press('c').catch(() => {});
    await a.page.waitForTimeout(250);
  }
  for (const p of [a.page, b.page, c.page]) {
    await expect(notice(p)).toContainText('Blinds are now 20¢/50¢', { timeout: 20_000 });
  }
  const t = await table(c.page);
  expect(t.config).toMatchObject({ smallBlind: 20, bigBlind: 50 });
  expect(t.nextBlinds ?? null).toBeNull();
  // Blinds are posted once the shuffle is done.
  const posted = async () => ((await table(c.page)).hand?.players ?? []).filter(Boolean).map((p) => p!.committed).sort((x, y) => x - y);
  await expect.poll(posted, { timeout: 30_000 }).toEqual([0, 20, 50]);
  await c.page.getByRole('button', { name: 'Table menu' }).click();
  await expect(c.page.getByText(/Blinds 20¢\/50¢ · Hand #2/)).toBeVisible();
  for (const x of [a, b, c]) await x.context.close();
});
