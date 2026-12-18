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

test('ready badges show who is ready; on a phone the result sits above the ready button; with everyone on auto ready the result stays up 3 s', async ({ browser }) => {
  test.setTimeout(240_000);
  const a = await player(browser, 'Ava');
  const b = await player(browser, 'Ben');
  await b.page.setViewportSize({ width: 390, height: 800 });
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  const link = a.page.url();
  await b.page.goto(link);
  await b.page.locator('.seat-open').first().click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeEnabled();
  await a.page.getByRole('button', { name: 'Start game' }).click();
  const pages = [a.page, b.page];
  const benSeat = (await debug(b.page)).seat!;
  const avaSeat = (await debug(a.page)).seat!;
  const tag = (p: Page, seat: number) => p.locator(`[data-seat="${seat}"] .ready-tag`);

  // Hand 1 over: nobody is ready yet, and everyone can see that.
  await finishHand(pages, 1);
  await expect(tag(a.page, benSeat)).toHaveClass(/ready-no/);
  await expect(tag(a.page, avaSeat)).toHaveClass(/ready-no/);
  // On Ben's phone, the result is above the ready button (not hidden until he presses it).
  await expect(readyButton(b.page)).toBeVisible();
  await expect(b.page.locator('.controls .dock-caption .result-in-dock')).toBeVisible();
  await b.page.waitForTimeout(1500);
  await b.page.screenshot({ path: 'test-results/ready-phone.png' });
  // Fully faded in, above the ready button.
  await expect(b.page.locator('.controls .result-in-dock')).toHaveCSS('opacity', '1');
  // Ben says ready: Ava sees his tick.
  await readyButton(b.page).click();
  await expect(tag(a.page, benSeat)).toHaveClass(/ready-yes/);
  // He changes his mind: tapping "Ready ✓" takes it back, and everyone sees it.
  await b.page.locator('.controls').getByRole('button', { name: 'Ready ✓' }).click();
  await expect(tag(a.page, benSeat)).toHaveClass(/ready-no/);
  await expect(readyButton(b.page)).toBeVisible();
  // Ready again.
  await readyButton(b.page).click();
  await expect(tag(a.page, benSeat)).toHaveClass(/ready-yes/);
  await a.page.locator('.controls').screenshot({ path: 'test-results/ready-badges-controls.png' });
  await a.page.screenshot({ path: 'test-results/ready-badges.png' });

  // Both turn on auto ready: hands follow one another, each result up at least 3 seconds.
  await autoSwitch(b.page).click();
  await autoSwitch(a.page).click();
  for (let hand = 2; hand <= 3; hand++) {
    const t0 = Date.now();
    let shownAt = 0;
    for (;;) {
      expect(Date.now() - t0, `hand ${hand}`).toBeLessThan(60_000);
      const d = await debug(a.page);
      if (!shownAt && (await a.page.locator('.result-banner').count()) > 0 && d.hand === hand) shownAt = Date.now();
      if (shownAt && d.hand > hand) break;
      if (!shownAt) for (const p of pages) await p.keyboard.press('c').catch(() => {});
      await a.page.waitForTimeout(100);
    }
    const up = Date.now() - shownAt;
    console.log(`hand ${hand}: result up ${up} ms before the next hand began`);
    expect(up).toBeGreaterThanOrEqual(3000);
  }
  await Promise.all([a.context.close(), b.context.close()]);
});

test('the host can deal from the table menu without players who are not ready: they sit out until they are back', async ({ browser }) => {
  test.setTimeout(240_000);
  const a = await player(browser, 'Ava');
  const b = await player(browser, 'Ben');
  const c = await player(browser, 'Cal');
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  const link = a.page.url();
  for (const p of [b, c]) {
    await p.page.goto(link);
    await p.page.locator('.seat-open').first().click();
    await expect(p.page.locator('.seat-open')).toHaveCount(0);
  }
  await a.page.getByRole('button', { name: 'Start game' }).click();
  const pages = [a.page, b.page, c.page];
  await finishHand(pages, 1);
  const calSeat = (await debug(c.page)).seat!;

  // Only Ava is ready: the menu offers Deal now, but it needs two ready.
  await readyButton(a.page).click();
  await a.page.getByRole('button', { name: 'Table menu' }).click();
  const deal = a.page.getByRole('menuitem', { name: /Deal now/ });
  await expect(deal).toContainText('Needs at least two players ready');
  await expect(deal).toBeDisabled();
  await a.page.keyboard.press('Escape');

  // Ben is ready, Cal isn't: Ava deals now; Cal sits this one out.
  await readyButton(b.page).click();
  await a.page.getByRole('button', { name: 'Table menu' }).click();
  await expect(deal).toContainText("Sits out Cal until they're back");
  await deal.click();
  await expect.poll(async () => (await debug(a.page)).hand, { timeout: 30_000 }).toBe(2);
  const dealtIn = await a.page.evaluate((seat) => !!(window as unknown as { __fairpoker: { ps: { table: { hand: { players: unknown[] } } } } }).__fairpoker.ps.table.hand.players[seat], calSeat);
  expect(dealtIn).toBe(false);
  await expect(c.page.locator('.controls').getByRole('button', { name: 'Sit back in' })).toBeVisible({ timeout: 20_000 });

  // Cal is back for the next hand.
  await c.page.locator('.controls').getByRole('button', { name: 'Sit back in' }).click();
  await finishHand([a.page, b.page], 2);
  for (const p of pages) if (await readyButton(p).isVisible().catch(() => false)) await readyButton(p).click();
  await expect.poll(async () => (await debug(a.page)).hand, { timeout: 30_000 }).toBe(3);
  const back = await a.page.evaluate((seat) => !!(window as unknown as { __fairpoker: { ps: { table: { hand: { players: unknown[] } } } } }).__fairpoker.ps.table.hand.players[seat], calSeat);
  expect(back).toBe(true);
  await Promise.all([a.context.close(), b.context.close(), c.context.close()]);
});
