import { type Browser, type Page, expect, test } from '@playwright/test';

/**
 * A shuffle pass sent into a dying connection never reaches the relay. After reconnecting, the
 * browser must send it again (the same signed message), so the hand goes on: no void, nobody sat out.
 */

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

type Ps = { wait: { kind: string; seat?: number } | null; table: { handNumber: number; seats: ({ sittingOut: boolean } | null)[]; hand: { number: number; phase: string; log: { t: string }[] } | null } };
const ps = (p: Page) => p.evaluate(() => (window as unknown as { __fairpoker: { ps: Ps } }).__fairpoker.ps);

test('a shuffle pass lost with the connection is sent again after reconnecting', async ({ browser }) => {
  test.setTimeout(120_000);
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
  await expect.poll(async () => (await ps(a.page)).table.seats.filter(Boolean).length).toBe(3);

  // Ben's browser: his first SHUFFLE goes out on a connection that drops at that moment (the relay
  // never gets it), as when a phone switches networks or apps mid-shuffle.
  await b.page.evaluate(() => {
    const proto = WebSocket.prototype;
    const send = proto.send;
    let dropped = false;
    proto.send = function (this: WebSocket, data: string) {
      if (!dropped && typeof data === 'string' && data.includes('"type":"SHUFFLE"')) {
        dropped = true;
        (window as unknown as { __dropped: boolean }).__dropped = true;
        this.close();
        return;
      }
      return send.call(this, data);
    };
  });

  await a.page.getByRole('button', { name: 'Start game' }).click();
  await expect.poll(() => b.page.evaluate(() => (window as unknown as { __dropped?: boolean }).__dropped ?? false), { timeout: 30_000 }).toBe(true);

  // Well before the 30 s shuffle deadline, the deal goes on: hand 1 reaches the betting, with no fault.
  await expect.poll(async () => (await ps(a.page)).table.hand?.phase, { timeout: 20_000 }).toBe('BET');
  const s = await ps(a.page);
  expect(s.table.hand!.number).toBe(1);
  expect(s.table.hand!.log.some((e) => e.t === 'fault')).toBe(false);
  expect(s.table.seats.filter(Boolean).every((p) => !p!.sittingOut)).toBe(true);
  for (const x of [a, b, c]) await x.context.close();
});
