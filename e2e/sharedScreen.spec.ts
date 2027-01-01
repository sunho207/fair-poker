import { type Browser, type Page, devices, expect, test } from '@playwright/test';

/**
 * A table on a shared screen, played on phones: a laptop opens the link and shows the table for
 * everyone (no seat, no controls, a QR code to join); phones are controllers, with your cards and
 * the controls (Cards) or the table as a list (Board), where you take a seat.
 */

test.use({ channel: 'chrome' });

async function phone(browser: Browser, name: string) {
  const { defaultBrowserType: _, ...iphone } = devices['iPhone 14'];
  const context = await browser.newContext({ ...iphone });
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate((name) => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: name, tableName: 'Shared screen test', seats: 6, blinds: 1, buyIn: 2500, timer: 15 }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    localStorage.setItem('fairpoker.nextHandMs', '1500');
  }, name);
  return { context, page };
}

type Snap = { table: { hand: { phase: string; toAct: number | null } | null } };
const ps = (p: Page) => p.evaluate(() => (window as unknown as { __fairpoker: { ps: Snap } }).__fairpoker.ps);

test('a laptop shows the table for two phones: QR to join, Cards and Board on the phones, no cards on the shared screen', async ({ browser }) => {
  test.setTimeout(240_000);
  const a = await phone(browser, 'Ava');
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible({ timeout: 30_000 });
  const link = a.page.url();
  // The host's phone is a controller: no drawn table, the Cards view.
  await expect(a.page.locator('.felt')).toHaveCount(0);
  await expect(a.page.locator('.phone-cards')).toBeVisible();

  // The laptop shows the table: the address says so (a reload keeps it), a QR code, no seat buttons.
  const tvContext = await browser.newContext({ viewport: { width: 1280, height: 760 } });
  const tv = await tvContext.newPage();
  await tv.goto(link);
  await tv.getByRole('button', { name: 'Show the table for phones' }).click();
  await expect(tv).toHaveURL(/\/show$/);
  await expect(tv.locator('.table-qr')).toContainText('Scan to join');
  await expect(tv.locator('.seat-open')).toHaveCount(0);
  await expect(tv.locator('.join-name')).toBeHidden();

  // Ben joins on his phone from the Board view.
  const b = await phone(browser, 'Ben');
  await b.page.goto(link);
  await expect(b.page.locator('.phone-board')).toBeVisible();
  await b.page.locator('.join-name').fill('Ben');
  await b.page.locator('.phone-seat-open').first().getByRole('button', { name: 'Sit here' }).click();
  await expect(b.page.locator('.phone-cards')).toBeVisible({ timeout: 20_000 });
  await expect(tv.locator('.seat')).toHaveCount(2);

  await a.page.getByRole('button', { name: 'Start game' }).click();
  // Each phone sees its own two cards and the numbers it acts on; the shared screen shows nobody's.
  for (const p of [a.page, b.page]) await expect(p.locator('.phone-hole .card:not(.card-slot)')).toHaveCount(2, { timeout: 60_000 });
  await expect(a.page.locator('.phone-figures')).toContainText('Your stack');
  // Your cards are face down unless you hold them.
  for (const p of [a.page, b.page]) await expect(p.locator('.phone-hole .card-down')).toHaveCount(2);
  // That's all the line under them says: not what you're holding.
  await expect(a.page.locator('.phone-hand-name')).toHaveText('Hold to show');
  await a.page.getByRole('button', { name: 'Hold to show your cards' }).hover();
  await a.page.mouse.down();
  await expect(a.page.locator('.phone-hole .card-down')).toHaveCount(0);
  await a.page.mouse.up();
  await expect(a.page.locator('.phone-hole .card-down')).toHaveCount(2);
  // Or, by choice, a tap turns them up, and they stay up after a look at the Board.
  await a.page.getByRole('button', { name: 'Table menu' }).click();
  await a.page.getByRole('menuitemcheckbox', { name: 'Tap to show cards' }).click();
  await a.page.getByRole('button', { name: 'Table menu' }).click();
  await expect(a.page.locator('.phone-hint')).toHaveText('Tap to show');
  await a.page.getByRole('button', { name: 'Show your cards', exact: true }).click();
  await expect(a.page.locator('.phone-hole .card-down')).toHaveCount(0);
  await a.page.getByRole('tab', { name: 'Board' }).click();
  await a.page.getByRole('tab', { name: 'Cards' }).click();
  await expect(a.page.locator('.phone-hole .card:not(.card-down)')).toHaveCount(2);
  await expect(b.page.locator('.phone-hole .card-down')).toHaveCount(2);
  await expect(tv.locator('.seat .card:not(.card-down)')).toHaveCount(0);
  await expect(tv.locator('.controls .btn')).toHaveCount(0);

  // Play to the flop: the phones' Board view lists the seats and shows the flop; Cards has no board.
  const t0 = Date.now();
  while (Date.now() - t0 < 60_000 && (await tv.locator('.board .board-card').count()) < 3) {
    for (const p of [a.page, b.page]) await p.getByRole('button', { name: /^(Check|Call)\b/ }).first().click({ timeout: 300 }).catch(() => {});
    await a.page.waitForTimeout(250);
  }
  await expect(a.page.locator('.phone-cards .board-card, .phone-cards .phone-board-cards')).toHaveCount(0);
  await b.page.getByRole('tab', { name: 'Board' }).click();
  await expect(b.page.locator('.phone-board-cards .card:not(.card-slot)')).toHaveCount(3, { timeout: 20_000 });
  await expect(b.page.locator('.phone-seat')).toHaveCount(2);
  await expect(b.page.locator('.phone-seat').filter({ hasText: '(you)' })).toContainText('Ben');
  await b.page.getByRole('tab', { name: 'Cards' }).click();
  await expect(b.page.locator('.phone-cards')).toBeVisible();
  await tv.screenshot({ path: 'test-results/shared-screen.png' });
  await a.page.screenshot({ path: 'test-results/shared-phone-cards.png' });

  // Whoever's turn it is: Call across the width, Fold and Raise under it; Raise opens the size sheet.
  const turn = (await a.page.locator('.phone-band-turn').count()) ? a.page : b.page;
  await expect(turn.locator('.phone-band-turn')).toContainText('Your turn', { timeout: 20_000 });
  await expect(turn.locator('.phone-act-main')).toBeVisible();
  const raise = turn.getByRole('button', { name: /^(Raise|Bet)$/ });
  await raise.click();
  await expect(turn.getByRole('dialog')).toContainText(/Raise to|Bet/);
  // The shortcut styles open from the sheet's top right, all of them on the screen.
  const sheet = (await turn.locator('.raise-sheet').boundingBox())!;
  const pick = turn.getByRole('button', { name: /^Shortcut style/ });
  const at = (await pick.boundingBox())!;
  expect(at.x).toBeGreaterThan(sheet.width / 2);
  expect(at.y - sheet.y).toBeLessThan(60);
  await pick.click();
  const menu = (await turn.locator('.sizing-menu').boundingBox())!;
  const screen = turn.viewportSize()!;
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.y).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(screen.width);
  expect(menu.y + menu.height).toBeLessThanOrEqual(screen.height);
  await turn.getByRole('menuitemradio', { name: /^Chips/ }).click();
  await expect(pick).toContainText('Chips');
  await turn.getByRole('button', { name: 'Cancel' }).click();
  await expect(turn.getByRole('dialog')).toHaveCount(0);
  const before = await ps(a.page);
  expect(before.table.hand?.phase).toBeDefined();

  // The laptop can go back to being a playing screen.
  await tv.getByRole('button', { name: 'Table menu' }).click();
  await tv.getByRole('menuitem', { name: /Play here instead/ }).click();
  await expect(tv).not.toHaveURL(/\/show$/);
  await expect(tv.locator('.table-qr')).toHaveCount(0);

  // "How is this fair?" walks through every chapter, on a phone.
  await b.page.getByRole('button', { name: 'Table menu' }).click();
  await b.page.getByRole('menuitem', { name: 'How is this fair?' }).click();
  const fair = b.page.getByRole('dialog', { name: 'No dealer to trust' });
  await expect(fair).toBeVisible();
  for (let i = 0; i < 8; i++) await b.page.locator('.fx').getByRole('button', { name: 'Next' }).click();
  await expect(b.page.getByRole('dialog', { name: 'Checking the whole game' })).toBeVisible();
  await b.page.locator('.fx').getByRole('button', { name: 'Done' }).click();
  await expect(b.page.locator('.fx')).toHaveCount(0);

  for (const c of [a.context, b.context, tvContext]) await c.close();
});
