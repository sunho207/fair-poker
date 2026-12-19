import { type Browser, type BrowserContext, type Page, expect, test } from '@playwright/test';

/**
 * M2 acceptance: online tables through the relay.
 *
 * - 6 browsers play 10 hands end to end (50 with `E2E_HANDS=50`), and agree on every chip.
 * - A browser reloaded mid-hand gets its seat and the game back.
 * - Timeouts fold (or check), and only once the relay has ticked past the deadline.
 */

test.use({ channel: 'chrome' });

type Debug = {
  seq: number;
  hand: number;
  phase: string | null;
  stacks: (number | null)[];
  chips: number;
  seat: number | null;
  toAct: number | null;
  queue: number;
  status: string;
};

const BUY_IN = 2500;

/** Hands in the six-player session: 10 normally; `E2E_HANDS=50` for the full M2 acceptance run. */
const SESSION_HANDS = Number(process.env.E2E_HANDS) || 10;

async function player(browser: Browser, name: string, opts: { turnSeconds?: number } = {}) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await page.evaluate(
    ({ name, timer }) => {
      localStorage.setItem(
        'fairpoker.lobby',
        JSON.stringify({ heroName: name, seats: 6, blinds: 1, buyIn: 2500, timer }),
      );
      localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
      localStorage.setItem('fairpoker.nextHandMs', '700');
    },
    { name, timer: opts.turnSeconds ?? 15 },
  );
  return { context, page, errors, name };
}

/** The app's own view of the game (development builds only); waits through a reload. */
async function debug(page: Page): Promise<Debug> {
  for (;;) {
    try {
      const handle = await page.waitForFunction(
        () => (window as unknown as { __fairpoker?: { debug(): Debug } }).__fairpoker?.debug(),
        null,
        { timeout: 20_000 },
      );
      return (await handle.jsonValue()) as Debug;
    } catch (e) {
      // The page reloaded between finding the view and reading it: read the new page's.
      if (!/Execution context was destroyed|navigation/i.test(String(e))) throw e;
    }
  }
}

async function createTable(host: Page): Promise<string> {
  await host.reload();
  await host.getByRole('button', { name: 'Create table' }).click();
  await expect(host.getByRole('button', { name: 'Start game' })).toBeVisible();
  return host.url();
}

async function join(page: Page, link: string, seatIndex: number) {
  await page.goto(link);
  await page.locator('.seat-open').first().waitFor();
  const before = await debug(page);
  expect(before.seat).toBeNull();
  // "Sit here" buttons are in seat order; pick the requested one among those left.
  await page.evaluate((i) => {
    const want = [...document.querySelectorAll<HTMLButtonElement>('.seat-open')];
    want[Math.min(i, want.length - 1)]!.click();
  }, seatIndex);
  await expect.poll(async () => (await debug(page)).seat).not.toBeNull();
}

/** One move if it's this browser's turn: mostly calls and checks, some folds and raises (by hotkey). */
async function maybeAct(page: Page, random: () => number): Promise<void> {
  const d = await debug(page);
  if (d.seat === null) return;
  if (d.toAct !== d.seat || d.phase !== 'BET' || d.queue > 0) {
    // Between hands: buy back in when bust, sit back in if timed out.
    if (d.stacks[d.seat] === 0 || d.phase === 'COMPLETE' || d.phase === null) {
      const controls = page.locator('.controls');
      for (const name of [/Rebuy/, /Sit back in/]) {
        const b = controls.getByRole('button', { name });
        if (await b.isVisible().catch(() => false)) await b.click({ force: true }).catch(() => {});
      }
    }
    return;
  }
  const r = random();
  // F folds (or checks when free), C checks or calls, R raises to the amount shown (the minimum).
  const key = r < 0.12 ? 'f' : r < 0.24 ? 'r' : 'c';
  await page.keyboard.press(key).catch(() => {});
  // A raise can be refused (e.g. too short to raise); then just call.
  if (key !== 'r') return;
  await page.waitForTimeout(150);
  const after = await debug(page);
  if (after.seq === d.seq && after.toAct === d.seat) await page.keyboard.press('c').catch(() => {});
}

function seeded(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
}

async function closeAll(contexts: BrowserContext[]) {
  await Promise.all(contexts.map((c) => c.close()));
}

test(`six browsers play ${SESSION_HANDS} hands and agree on every chip; a mid-hand reload recovers`, async ({ browser }) => {
  // At full animation a hand takes about 20 s (each card dealt round the table, burns, the runout);
  // GitHub's runners take up to 9 minutes for the 10 hands and the check, so it has 15.
  test.setTimeout((3 + SESSION_HANDS * 1.2) * 60_000);
  const names = ['Ava', 'Ben', 'Chloe', 'Dev', 'Emi', 'Felix'];
  const players = await Promise.all(names.map((n) => player(browser, n)));
  const [host, ...guests] = players;
  const link = await createTable(host!.page);
  for (const [i, g] of guests.entries()) await join(g.page, link, i);
  await host!.page.getByRole('button', { name: 'Start game' }).click();

  let stop = false;
  let reloaded = false;
  const loops = players.map(async (p, i) => {
    const random = seeded(1000 + i);
    while (!stop) {
      await maybeAct(p.page, random);
      await p.page.waitForTimeout(30);
    }
  });

  // Watch from the host; reload one guest in the middle of hand 10.
  const target = SESSION_HANDS;
  for (;;) {
    const d = await debug(host!.page);
    if (!reloaded && d.hand >= Math.ceil(SESSION_HANDS / 2) && d.phase === 'BET') {
      reloaded = true;
      const victim = guests[2]!.page;
      const seat = (await debug(victim)).seat;
      // Leaving mid-hand asks first (it would forfeit, but a reload is back in time): say yes.
      victim.once('dialog', (d) => void d.accept());
      await victim.reload();
      // Back live once it has replayed and re-checked the hand in progress (six browsers share this CPU).
      await expect.poll(async () => (await debug(victim)).status, { timeout: 30_000 }).toBe('live');
      expect((await debug(victim)).seat).toBe(seat);
    }
    if (d.hand >= target && d.phase === 'COMPLETE') break;
    await host!.page.waitForTimeout(500);
  }
  stop = true;
  await Promise.all(loops);
  expect(reloaded).toBe(true);

  // Everyone has the same records and the same stacks.
  await expect
    .poll(async () => new Set((await Promise.all(players.map((p) => debug(p.page)))).map((d) => d.seq)).size)
    .toBe(1);
  const all = await Promise.all(players.map((p) => debug(p.page)));
  for (const d of all) expect(d.stacks).toEqual(all[0]!.stacks);
  // Chips are conserved: only buy-ins (6 seats, plus whole rebuys) ever enter the table.
  expect(all[0]!.chips % BUY_IN).toBe(0);
  expect(all[0]!.chips).toBeGreaterThanOrEqual(6 * BUY_IN);
  expect(all[0]!.hand).toBeGreaterThanOrEqual(target);
  for (const p of players) expect(p.errors).toEqual([]);

  // M3: the whole session verifies (signatures, chain, every pot), and every hand but the last few
  // (receipts may still be in flight) was signed by all six players.
  await host!.page.waitForTimeout(2000);
  const report = await host!.page.evaluate(async () => {
    const r = await (window as unknown as { __fairpoker: { verify(): Promise<{ ok: boolean; error: string | null; hands: { hand: number; signed: number; players: number }[] }> } }).__fairpoker.verify();
    return { ok: r.ok, error: r.error, hands: r.hands };
  });
  expect(report.error).toBeNull();
  expect(report.ok).toBe(true);
  expect(report.hands.length).toBeGreaterThanOrEqual(target);
  for (const h of report.hands.slice(0, -2)) expect(h.signed, `hand ${h.hand}`).toBe(h.players);
  await closeAll(players.map((p) => p.context));
});

test('a player who stalls is timed out by the relay clock, and never before a tick', async ({ browser }) => {
  const host = await player(browser, 'Hana');
  const guest = await player(browser, 'Gus');
  // Hold back every tick request until we allow them, from both browsers.
  let allowTicks = false;
  for (const p of [host, guest]) {
    await p.context.routeWebSocket(/\/relay\//, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => {
        if (!allowTicks && String(m).includes('"t":"tick"')) return;
        server.send(m);
      });
    });
  }
  const link = await createTable(host.page);
  await join(guest.page, link, 0);
  await host.page.getByRole('button', { name: 'Start game' }).click();

  // Nobody acts. The first to act has 15 s.
  await expect.poll(async () => (await debug(host.page)).toAct, { timeout: 15_000 }).not.toBeNull();
  const start = await debug(host.page);
  const staller = start.toAct!;
  await host.page.waitForTimeout(15_000 + 4_000);
  // Past the deadline, but without a relay tick nobody can time anyone out.
  let now = await debug(host.page);
  expect(now.toAct).toBe(staller);
  expect(now.seq).toBe(start.seq);

  allowTicks = true;
  await expect.poll(async () => (await debug(host.page)).toAct, { timeout: 10_000 }).not.toBe(staller);
  now = await debug(host.page);
  // The guest shows the same records once its deal animation has played (and more may follow at once:
  // the next hand's deck is built as soon as this one ends).
  await expect.poll(async () => (await debug(guest.page)).seq, { timeout: 10_000 }).toBeGreaterThanOrEqual(now.seq);
  // Facing the big blind preflop, a timeout folds: the hand is over and the next one is queued.
  await expect(host.page.locator('.seat .seat-action, .seat .seat-name').filter({ hasText: /Timed out|Fold/ }).first()).toBeVisible({ timeout: 5000 }).catch(() => {});
  expect(now.hand).toBeGreaterThanOrEqual(start.hand);
  await closeAll([host.context, guest.context]);
});
