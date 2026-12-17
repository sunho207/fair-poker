import { type Browser, expect, test } from '@playwright/test';

/**
 * A player back on a new device (no seat key there) taps their name; the host allows it; the seat
 * and its chips move to the new device, which then plays.
 */

test.use({ channel: 'chrome' });

async function player(browser: Browser, name: string) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate((name) => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: name, seats: 6, blinds: 1, buyIn: 2500, timer: 15 }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    localStorage.setItem('fairpoker.nextHandMs', '700');
  }, name);
  return { context, page };
}

type Debug = { phase: string | null; toAct: number | null; seat: number | null };
const debug = (page: import('@playwright/test').Page) =>
  page.evaluate(() => (window as unknown as { __fairpoker: { debug(): Debug } }).__fairpoker.debug());

test('a player on a new device asks for their seat, the host allows it, and they play on', async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await player(browser, 'Ava');
  const b = await player(browser, 'Ben');
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  const link = a.page.url();
  await b.page.goto(link);
  await b.page.locator('.seat-open').first().click();
  await expect.poll(async () => (await debug(b.page)).seat, { timeout: 20_000 }).not.toBeNull();
  const bensSeat = (await debug(b.page)).seat;

  // Ben's laptop goes away; Ben opens the link on his phone (a new key).
  await b.context.close();
  const phone = await player(browser, 'Ben');
  await phone.page.goto(link);
  // Sitting down fresh as "Ben" is refused: that name is taken, and the message points to the seat move.
  await phone.page.locator('.seat-open').first().click();
  await expect(phone.page.locator('.toast')).toContainText('already called Ben');
  expect((await debug(phone.page)).seat).toBeNull();
  await phone.page.getByRole('button', { name: 'Already playing on another device?' }).click();
  await phone.page.getByRole('button', { name: "I'm Ben" }).click();
  await expect(phone.page.locator('.dock')).toContainText("Asked the host to move Ben's seat");

  // Ava is asked, and allows it.
  const banner = a.page.locator('.move-banner');
  await expect(banner).toContainText("says they're Ben");
  await banner.getByRole('button', { name: 'Allow' }).click();
  await expect(banner).toHaveCount(0);
  await expect.poll(async () => (await debug(phone.page)).seat, { timeout: 20_000 }).toBe(bensSeat);

  // The game starts and the phone plays Ben's seat.
  await a.page.getByRole('button', { name: 'Start game' }).click();
  await expect.poll(async () => (await debug(phone.page)).phase, { timeout: 60_000 }).toBe('BET');
  await expect.poll(async () => (await debug(a.page)).phase, { timeout: 60_000 }).toBe('BET');
  await expect(a.page.locator('.halt-banner')).toHaveCount(0);
  await a.context.close();
  await phone.context.close();
});
