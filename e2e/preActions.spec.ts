import { type Browser, type Page, expect, test } from '@playwright/test';

/**
 * Pre-selected moves: "Call 15¢" is for that bet only (a raise before your turn cancels it and you
 * decide); "Call any" calls whatever the bet has become.
 */

test.use({ channel: 'chrome' });

async function player(browser: Browser, name: string) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate((name) => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: name, seats: 6, blinds: 1, buyIn: 2500, timer: 60 }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    localStorage.setItem('fairpoker.nextHandMs', '1500');
  }, name);
  return { context, page };
}

type H = { number: number; phase: string; toAct: number | null; sb: number | null; currentBet: number; log: { t: string; seat?: number; kind?: string }[] };
type Fp = { ps: { table: { hand: H | null } }; mySeat(): number; snapshot: { preAction: string | null } };
const fp = <T,>(p: Page, f: (x: Fp) => T) => p.evaluate((src) => (0, eval)(src)((window as unknown as { __fairpoker: Fp }).__fairpoker), `(${f})`) as Promise<T>;
const hand = (p: Page) => fp(p, (x) => x.ps.table.hand);

test('a pre-selected call is for that bet only; call any calls a raise', async ({ browser }) => {
  test.setTimeout(180_000);
  const ps = [await player(browser, 'Ava'), await player(browser, 'Ben'), await player(browser, 'Cal')];
  const a = ps[0]!;
  await a.page.reload();
  await a.page.getByRole('button', { name: 'Create table' }).click();
  await expect(a.page.getByRole('button', { name: 'Start game' })).toBeVisible();
  for (const x of ps.slice(1)) {
    await x.page.goto(a.page.url());
    await x.page.locator('.seat-open').first().click();
  }
  await a.page.waitForTimeout(1500);
  await a.page.getByRole('button', { name: 'Start game' }).click();

  for (const [round, pick] of [
    [1, 'call'],
    [2, 'call-any'],
  ] as const) {
    await expect.poll(async () => (await hand(a.page))?.number === round && (await hand(a.page))?.phase === 'BET', { timeout: 40_000 }).toBe(true);
    const h = (await hand(a.page))!;
    const pages = new Map<number, Page>();
    for (const x of ps) pages.set(await fp(x.page, (y) => y.mySeat()), x.page);
    const first = pages.get(h.toAct!)!; // first to act preflop
    const sb = pages.get(h.sb!)!; // small blind: acts after the raise
    await expect(sb.locator('.btn-pre')).not.toHaveCount(0, { timeout: 10_000 });
    if (pick === 'call') await sb.locator('.btn-pre', { hasText: /^Call 15¢/ }).click();
    else await sb.locator('.btn-pre', { hasText: 'Call any' }).click();
    await expect.poll(() => fp(sb, (x) => x.snapshot.preAction)).toBe(pick);

    // The first player raises to $2.
    await first.locator('.controls input[inputmode="decimal"], .controls input[type="text"]').first().fill('2');
    await first.getByRole('button', { name: /Raise to \$2/ }).click();

    const sbSeat = h.sb!;
    if (pick === 'call') {
      // Ben's call was for 15¢: cancelled, and it's his turn to decide.
      await expect.poll(async () => (await hand(a.page))?.toAct, { timeout: 15_000 }).toBe(sbSeat);
      await sb.waitForTimeout(2000);
      expect((await hand(a.page))!.toAct).toBe(sbSeat);
      expect(await fp(sb, (x) => x.snapshot.preAction)).toBeNull();
      await expect(sb.getByRole('button', { name: /Call \$1\.90/ })).toBeVisible();
      await sb.getByRole('button', { name: /^Fold/ }).click();
    } else {
      // Call any: he calls the raise by himself.
      await expect
        .poll(async () => (await hand(a.page))?.log.some((e) => e.t === 'act' && e.seat === sbSeat && e.kind === 'call'), { timeout: 15_000 })
        .toBe(true);
    }
    // Play the hand out: everyone folds or checks.
    const t0 = Date.now();
    while ((await hand(a.page))?.number === round && (await hand(a.page))?.phase !== 'COMPLETE') {
      expect(Date.now() - t0).toBeLessThan(60_000);
      for (const x of ps) await x.page.keyboard.press('c').catch(() => {});
      await a.page.waitForTimeout(300);
    }
  }
  for (const x of ps) await x.context.close();
});
