import { type Browser, type Page, expect, test } from '@playwright/test';

/**
 * A player drops out in the middle of a hand and comes back two hands later: on the same device
 * (their seat key is still there), or on a new one (the host moves their seat to it). Either way the
 * table plays on without them, they get their seat and chips back, play again, and every browser
 * agrees on every chip and verifies the whole game.
 */

test.use({ channel: 'chrome' });

type Debug = { seq: number; hand: number; phase: string | null; stacks: (number | null)[]; chips: number; seat: number | null; toAct: number | null; queue: number; status: string };
const BUY_IN = 2500;

async function player(browser: Browser, name: string) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  await prime(page, name);
  return { context, page, name };
}

async function prime(page: Page, name: string) {
  await page.goto('/');
  await page.evaluate((name) => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: name, seats: 6, blinds: 1, buyIn: 2500, timer: 15 }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
    localStorage.setItem('fairpoker.nextHandMs', '700');
  }, name);
}

async function debug(page: Page): Promise<Debug> {
  for (;;) {
    try {
      const handle = await page.waitForFunction(() => (window as unknown as { __fairpoker?: { debug(): Debug } }).__fairpoker?.debug(), null, { timeout: 20_000 });
      return (await handle.jsonValue()) as Debug;
    } catch (e) {
      // The page reloaded between finding the view and reading it: read the new page's.
      if (!/Execution context was destroyed|navigation/i.test(String(e))) throw e;
    }
  }
}

/** Check or call on this browser's turn; sit back in or rebuy between hands. */
async function act(page: Page): Promise<void> {
  const d = await debug(page);
  if (d.seat === null) return;
  if (d.toAct === d.seat && d.phase === 'BET' && d.queue === 0) {
    await page.keyboard.press('c').catch(() => {});
    return;
  }
  for (const name of [/Rebuy/, /Sit back in/]) {
    const b = page.locator('.controls').getByRole('button', { name });
    if (await b.isVisible().catch(() => false)) await b.click({ force: true }).catch(() => {});
  }
}

/** Keep these browsers playing until `until` says stop. */
async function playUntil(pages: Page[], until: () => Promise<boolean>, timeout = 150_000) {
  const start = Date.now();
  while (!(await until())) {
    expect(Date.now() - start, 'table stalled').toBeLessThan(timeout);
    for (const p of pages) await act(p);
    await pages[0]!.waitForTimeout(150);
  }
}

async function setupTable(browser: Browser) {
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
    await expect.poll(async () => (await debug(p.page)).seat).not.toBeNull();
  }
  await a.page.getByRole('button', { name: 'Start game' }).click();
  return { a, b, c, link };
}

/** Cal is in a hand that has got to betting (so Cal holds cards and owes shares): the moment to drop. */
async function midHand(a: Page, b: Page, calSeat: number) {
  await playUntil([a, b], async () => {
    const d = await debug(a);
    return d.phase === 'BET' && d.hand >= 1 && d.toAct !== null && d.toAct !== calSeat;
  });
}

async function agreeAndVerify(pages: Page[], minHand: number) {
  await expect.poll(async () => new Set((await Promise.all(pages.map(debug))).map((d) => d.seq)).size, { timeout: 30_000 }).toBe(1);
  const all = await Promise.all(pages.map(debug));
  for (const d of all) expect(d.stacks).toEqual(all[0]!.stacks);
  expect(all[0]!.chips % BUY_IN).toBe(0);
  expect(all[0]!.hand).toBeGreaterThanOrEqual(minHand);
  for (const p of pages) await expect(p.locator('.halt-banner')).toHaveCount(0);
  const report = await pages[0]!.evaluate(async () => {
    const r = await (window as unknown as { __fairpoker: { verify(): Promise<{ ok: boolean; error: string | null }> } }).__fairpoker.verify();
    return { ok: r.ok, error: r.error };
  });
  expect(report.error).toBeNull();
  expect(report.ok).toBe(true);
}

test('dropped mid-hand, back on the same device two hands later', async ({ browser }) => {
  test.setTimeout(300_000);
  const { a, b, c, link } = await setupTable(browser);
  const calSeat = (await debug(c.page)).seat!;
  await midHand(a.page, b.page, calSeat);
  const dropped = (await debug(a.page)).hand;
  const calStackAtDrop = (await debug(a.page)).stacks[calSeat];
  // The tab closes (storage stays: same device).
  await c.page.close();

  // Ava and Ben play on: the dropped hand ends without Cal, then two more.
  await playUntil([a.page, b.page], async () => {
    const d = await debug(a.page);
    return d.hand >= dropped + 2 && d.phase === 'COMPLETE';
  });
  const meanwhile = await debug(a.page);
  console.log(`dropped in hand ${dropped} with ${calStackAtDrop}; now hand ${meanwhile.hand}, Cal has ${meanwhile.stacks[calSeat]}`);

  // Cal is back on the same device: same seat, sitting out, chips still there.
  const page = await c.context.newPage();
  await page.goto(link);
  await expect.poll(async () => (await debug(page)).status, { timeout: 30_000 }).toBe('live');
  expect((await debug(page)).seat).toBe(calSeat);
  await expect(page.locator('.controls').getByRole('button', { name: /Sit back in/ })).toBeVisible({ timeout: 20_000 });

  // Back in, and Cal plays two full hands with the others.
  const back = (await debug(a.page)).hand;
  await playUntil([a.page, b.page, page], async () => {
    const d = await debug(a.page);
    return d.hand >= back + 2 && d.phase === 'COMPLETE';
  });
  await agreeAndVerify([a.page, b.page, page], back + 2);
  await Promise.all([a.context.close(), b.context.close(), c.context.close()]);
});

test('dropped mid-hand, back on a new device two hands later: the host moves the seat', async ({ browser }) => {
  test.setTimeout(300_000);
  const { a, b, c, link } = await setupTable(browser);
  const calSeat = (await debug(c.page)).seat!;
  await midHand(a.page, b.page, calSeat);
  const dropped = (await debug(a.page)).hand;
  // The laptop is gone for good (its seat key with it).
  await c.context.close();

  await playUntil([a.page, b.page], async () => {
    const d = await debug(a.page);
    return d.hand >= dropped + 2 && d.phase === 'COMPLETE';
  });
  const calChips = (await debug(a.page)).stacks[calSeat];

  // Cal on a phone: asks for the seat; Ava allows it (between Cal's hands: Cal is sat out).
  const phone = await player(browser, 'Cal');
  await phone.page.goto(link);
  await phone.page.getByRole('button', { name: 'Already playing on another device?' }).click();
  await phone.page.getByRole('button', { name: "I'm Cal" }).click();
  const allow = a.page.locator('.move-banner').getByRole('button', { name: 'Allow' });
  await expect(allow).toBeEnabled({ timeout: 20_000 });
  await allow.click();
  await expect.poll(async () => (await debug(phone.page)).seat, { timeout: 20_000 }).toBe(calSeat);
  expect((await debug(phone.page)).stacks[calSeat]).toBe(calChips);

  const back = (await debug(a.page)).hand;
  await playUntil([a.page, b.page, phone.page], async () => {
    const d = await debug(a.page);
    return d.hand >= back + 2 && d.phase === 'COMPLETE';
  });
  await agreeAndVerify([a.page, b.page, phone.page], back + 2);
  await Promise.all([a.context.close(), b.context.close(), phone.context.close()]);
});

test('a player who folds and closes the app owes nothing: the hand plays out at once, with no penalty', async ({ browser }) => {
  test.setTimeout(300_000);
  const { a, b, c } = await setupTable(browser);
  const calSeat = (await debug(c.page)).seat!;
  type Peek = { outcome: string | null; hand: number; owes: boolean; committed: number };
  const peek = (page: Page, seat: number) =>
    page.evaluate((seat) => {
      const ps = (window as unknown as { __fairpoker: { ps: { table: { hand: { number: number; phase: string; board: unknown[]; result?: { outcome: string }; players: ({ committed: number } | null)[] } | null }; mh: { shared: Record<string, number[]> } | null } } }).__fairpoker.ps;
      const hand = ps.table.hand;
      const need = { flop: 3, turn: 4, river: 5 } as Record<string, number>;
      const owes = !!hand && !!ps.mh && ['flop', 'turn', 'river'].some((st) => (hand.board.length < need[st]!) && !(ps.mh!.shared[st] ?? []).includes(seat));
      return { outcome: hand?.result?.outcome ?? null, hand: hand?.number ?? 0, owes, committed: hand?.players[seat]?.committed ?? 0 };
    }, seat) as Promise<Peek>;

  // Ava bets or raises whenever she can; Ben calls; Cal checks until he faces a bet, then folds.
  const aSeat = (await debug(a.page)).seat!;
  const t0 = Date.now();
  for (let folded = false; !folded; ) {
    expect(Date.now() - t0, 'never folded').toBeLessThan(120_000);
    const d = await debug(a.page);
    if (d.phase === 'BET' && d.queue === 0 && d.toAct === aSeat) await a.page.keyboard.press('r');
    // Cal presses once his own screen shows his turn (a key pressed while it still deals is lost).
    else if (d.phase === 'BET' && d.toAct === calSeat) {
      if ((await debug(c.page)).queue > 0) {
        await a.page.waitForTimeout(100);
        continue;
      }
      const facing = await c.page.evaluate(() => {
        const t = (window as unknown as { __fairpoker: { ps: { table: { hand: { currentBet: number; players: ({ streetBet: number } | null)[]; toAct: number } } } } }).__fairpoker.ps.table;
        return t.hand.currentBet > t.hand.players[t.hand.toAct]!.streetBet;
      });
      await c.page.keyboard.press(facing ? 'f' : 'c');
      folded = facing;
    } else await act(b.page);
    await a.page.waitForTimeout(200);
  }
  await expect.poll(async () => (await debug(a.page)).toAct !== calSeat).toBe(true);
  const hand = (await debug(a.page)).hand;
  // His browser sends his shares for the rest of the board straight away; then he closes the app.
  await expect.poll(async () => (await peek(a.page, calSeat)).owes, { timeout: 20_000 }).toBe(false);
  const committed = (await peek(a.page, calSeat)).committed;
  const before = (await debug(a.page)).stacks[calSeat]!;
  await c.page.close();

  // The hand plays out between Ava and Ben, well inside the 30 s share timer, to a real result.
  const started = Date.now();
  await playUntil([a.page, b.page], async () => {
    const p = await peek(a.page, calSeat);
    return p.hand === hand && p.outcome !== null;
  }, 60_000);
  expect((await peek(a.page, calSeat)).outcome).toBe('NORMAL');
  expect(Date.now() - started).toBeLessThan(25_000);
  // Cal lost only what he had put in before folding.
  expect((await debug(a.page)).stacks[calSeat]).toBe(before);
  expect(committed).toBeGreaterThanOrEqual(0);
  await agreeAndVerify([a.page, b.page], hand);
  await Promise.all([a.context.close(), b.context.close(), c.context.close()]);
});
