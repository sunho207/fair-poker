import { type Browser, type Page, expect, test } from '@playwright/test';

/** Ready check tables: Auto ready says ready by itself after every hand, until turned off. */

test.use({ channel: 'chrome' });

type Debug = { hand: number; phase: string | null; seat: number | null; toAct: number | null; queue: number };
const debug = (page: Page) => page.evaluate(() => (window as unknown as { __fairpoker: { debug(): Debug } }).__fairpoker.debug());

async function player(browser: Browser, name: string) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate((name) => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: name, seats: 6, blinds: 1, buyIn: 2500, timer: 15, readyCheck: true }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    localStorage.setItem('fairpoker.nextHandMs', '700');
  }, name);
  return { context, page };
}

/** Both play the current hand to its end (folding), as seen on both screens. */
async function finishHand(pages: Page[], hand: number) {
  const t0 = Date.now();
  for (;;) {
    expect(Date.now() - t0, `hand ${hand} never ended`).toBeLessThan(60_000);
    const ds = await Promise.all(pages.map(debug));
    if (ds.every((d) => d.hand >= hand && d.phase === 'COMPLETE' && d.queue === 0)) return;
    for (const p of pages) await p.keyboard.press('c').catch(() => {});
    await pages[0]!.waitForTimeout(150);
  }
}

const readyButton = (p: Page) => p.locator('.controls').getByRole('button', { name: "I'm ready" });
const autoSwitch = (p: Page) => p.locator('.controls .auto-ready');

test('auto ready says ready after every hand, survives a reload, and can be turned off', async ({ browser }) => {
  test.setTimeout(240_000);
  const a = await player(browser, 'Ava');
  const b = await player(browser, 'Ben');
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  const link = a.page.url();
  await b.page.goto(link);
  await b.page.locator('.seat-open').first().click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeEnabled();
  await a.page.getByRole('button', { name: 'Start game' }).click();
  const pages = [a.page, b.page];

  // Hand 1: both are asked; Ben turns Auto ready on, which says ready for him at once.
  await finishHand(pages, 1);
  await expect(readyButton(b.page)).toBeVisible();
  await expect(autoSwitch(b.page)).toHaveAttribute('aria-pressed', 'false');
  await autoSwitch(b.page).click();
  await expect(b.page.locator('.controls')).toContainText("You're ready · Waiting for Ava");
  await expect(autoSwitch(b.page)).toHaveAttribute('aria-pressed', 'true');
  await b.page.locator('.controls').screenshot({ path: 'test-results/auto-ready-on.png' });
  await readyButton(a.page).click();

  // Hand 2: afterwards Ben is ready without touching anything; Ava is the only one asked.
  await finishHand(pages, 2);
  await expect(b.page.locator('.controls')).toContainText("You're ready · Waiting for Ava", { timeout: 10_000 });
  await expect(readyButton(b.page)).toHaveCount(0);
  await expect(a.page.locator('.controls')).toContainText('Ready for the next hand?');
  await expect(a.page.locator('.controls')).not.toContainText('Also waiting for Ben');

  // A reload keeps it on.
  await b.page.reload();
  await expect.poll(async () => (await debug(b.page)).seat, { timeout: 20_000 }).not.toBeNull();
  await expect(autoSwitch(b.page)).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });

  // Ben turns it off from the table menu; Ava deals hand 3.
  await b.page.getByRole('button', { name: 'Table menu' }).click();
  const menuSwitch = b.page.getByRole('menuitemcheckbox', { name: 'Auto ready' });
  await expect(menuSwitch).toHaveAttribute('aria-checked', 'true');
  await menuSwitch.click();
  await expect(menuSwitch).toHaveAttribute('aria-checked', 'false');
  await b.page.keyboard.press('Escape');
  await readyButton(a.page).click();

  // Hand 3: Ben is asked again.
  await finishHand(pages, 3);
  await expect(readyButton(b.page)).toBeVisible({ timeout: 10_000 });
  await expect(a.page.locator('.controls')).toContainText('Also waiting for Ben');
  await b.page.locator('.controls').screenshot({ path: 'test-results/auto-ready-off.png' });
  await Promise.all([a.context.close(), b.context.close()]);
});
