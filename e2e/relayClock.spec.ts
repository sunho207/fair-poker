import { type Browser, expect, test } from '@playwright/test';

/**
 * The relay is held to real time: a browser that sees relay time run ahead of its own clock halts
 * the table. Pausing one browser's clock while the relay's keeps going looks, to that browser,
 * exactly like a relay whose clock runs fast (the attack: stamping a tick early to time someone out).
 */

test.use({ channel: 'chrome' });

async function player(browser: Browser, name: string) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  // Fake timers that run at normal speed until paused (installed before the app loads).
  await page.clock.install();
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

test('a relay clock that runs ahead of a browser halts the table there, and honest browsers play on', async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await player(browser, 'Ava');
  const b = await player(browser, 'Ben');
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  await b.page.goto(a.page.url());
  await b.page.locator('.seat-open').first().click();
  await a.page.getByRole('button', { name: 'Start game' }).click();

  // Into the first betting round, with both browsers having made round trips to the relay.
  await expect.poll(async () => (await debug(a.page)).phase, { timeout: 60_000 }).toBe('BET');
  await expect.poll(async () => (await debug(b.page)).phase, { timeout: 60_000 }).toBe('BET');

  // Ben's clock stands still; the relay's (and Ava's) keeps going. Ava keeps playing.
  // (A moment ahead: the page's clock moves on while this call travels, and can't be paused in the past.)
  await b.page.clock.pauseAt((await b.page.evaluate(() => Date.now())) + 500);
  const started = Date.now();
  while (!(await b.page.locator('.halt-banner').isVisible()) && Date.now() - started < 60_000) {
    await a.page.keyboard.press('c').catch(() => {});
    await a.page.waitForTimeout(500);
  }
  const banner = b.page.locator('.halt-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('relay clock ran ahead');
  // It took more than the tolerance to trip, and not much more.
  const tripped = (Date.now() - started) / 1000;
  expect(tripped).toBeGreaterThan(4);
  expect(tripped).toBeLessThan(40);

  // Ava's clock agrees with the relay's: her table is not halted.
  await expect(a.page.locator('.halt-banner')).toHaveCount(0);
  await a.context.close();
  await b.context.close();
});
