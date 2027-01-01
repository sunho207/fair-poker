import { type Page, expect, test } from '@playwright/test';

/**
 * Things that must not get in each other's way: bets and the cards, plates and chips around them, at
 * window sizes from squarish to tall; the lobby's choices on narrow phones; and the keyboard, which
 * mustn't play your hand while "How is this fair?" is open over the table.
 */

test.use({ channel: 'chrome' });

async function tableWithComputer(page: Page) {
  await page.goto('/');
  await page.evaluate(() => {
    localStorage.setItem('fairpoker.lobby', JSON.stringify({ heroName: 'Ava', tableName: 'Layout test', seats: 6, blinds: 1, buyIn: 5000, timer: 60, computers: 1 }));
    localStorage.setItem('fairpoker.settings', JSON.stringify({ speed: 'fast', sound: false }));
  });
  await page.reload();
  await page.getByRole('button', { name: 'Create table' }).click();
  await expect(page.locator('.seat-cpu')).toHaveCount(1, { timeout: 60_000 });
  // The page keeps the getSnapshot of its last render, so `fill` can't swap in a new one each time:
  // one function, in place before the game's renders, shows the table `fill` set last.
  await page.evaluate(() => {
    const w = window as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    const real = w.__fairpoker.getSnapshot.bind(w.__fairpoker);
    w.__fairpoker.getSnapshot = () => w.__filled ?? real();
  });
  await page.getByRole('button', { name: 'Start game' }).click();
  await expect(page.getByRole('group', { name: 'Your action' })).toBeVisible({ timeout: 60_000 });
}

/** Everyone in, with chips and a bet: the table as `n` seats would show it. */
const fill = async (page: Page, n: number, button: number) => {
  await page.evaluate(
    ([n, button]) => {
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const w = window as any;
      const f = w.__fairpoker;
      w.__real ??= f.getSnapshot();
      const state = structuredClone(w.__real.state);
      const hero = w.__real.hero;
      const me = state.seats[hero];
      const mine = state.hand.players[hero];
      state.config.maxSeats = n;
      state.button = state.hand.button = button;
      state.hand.board = [1, 14, 27, 40, 50];
      state.seats = Array.from({ length: n }, (_, i) => ({ ...structuredClone(me), name: `Player ${i}`, stack: 4975 + i * 130 }));
      state.hand.players = Array.from({ length: n }, (_, i) => ({ ...structuredClone(mine), seat: i, folded: false, streetBet: 1475, hole: i === hero ? mine.hole : null, lastAction: { kind: 'raise', amount: 1475 } }));
      state.hand.toAct = (hero + 1) % n;
      w.__filled = { ...w.__real, state };
      for (const l of f.listeners) l();
    },
    [n, button] as const,
  );
  await expect(page.locator('.seat-plate')).toHaveCount(n);
};

/** Bets over cards, plates, other bets or anyone's chips; and chips over cards. */
const collisions = (page: Page) =>
  page.evaluate(() => {
    const seat = (el: Element) => (el.closest('[data-seat]') as HTMLElement | null)?.dataset.seat ?? (el.closest('[data-bet]') as HTMLElement | null)?.dataset.bet ?? '';
    const all = (sel: string, kind: string) =>
      [...document.querySelectorAll(sel)].map((el) => ({ kind, seat: seat(el), r: el.getBoundingClientRect() })).filter((x) => x.r.width > 0);
    const bets = [...all('.bet .chip-column', 'bet'), ...all('.bet .chip-amount', 'bet')];
    const stacks = all('.seat-chips .chip-column', 'stack');
    const cards = [...all('.seat-card', 'cards'), ...all('.board .board-card', 'board')];
    const over = (a: (typeof bets)[0], b: (typeof bets)[0]) =>
      Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left) > 3 && Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top) > 3;
    const out = new Set<string>();
    for (const a of bets) for (const b of [...cards, ...stacks, ...all('.seat-plate', 'plate'), ...bets.filter((x) => x.seat !== a.seat)]) if (over(a, b)) out.add(`${a.kind} ${a.seat} over ${b.kind} ${b.seat}`);
    for (const a of stacks) for (const b of cards) if (over(a, b)) out.add(`stack ${a.seat} over ${b.kind} ${b.seat}`);
    return [...out];
  });

test('bets and chips keep clear of cards and each other in squarish and tall windows', async ({ page }) => {
  test.setTimeout(180_000);
  await tableWithComputer(page);
  await page.addStyleTag({ content: '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;transition:none!important}' });
  for (const n of [6, 9])
    for (const [width, height] of [[800, 760], [900, 860], [860, 900], [1100, 1000], [1280, 800], [800, 1000], [768, 1024]] as const) {
      await page.setViewportSize({ width, height });
      for (const button of [0, 1, n - 1]) {
        await fill(page, n, button);
        await expect.poll(() => collisions(page), { message: `${n} seats, ${width}×${height}, button ${button}`, timeout: 4000 }).toEqual([]);
      }
    }
  // The logo is printed on the felt: it stays, under the bets.
  await page.setViewportSize({ width: 1100, height: 1000 });
  await expect(page.locator('.table-logo')).toHaveCSS('opacity', '1');
  await page.setViewportSize({ width: 820, height: 1100 });
  await expect(page.locator('.table-logo')).toBeVisible();
});

test('every chip on the table is the same size', async ({ page }) => {
  test.setTimeout(120_000);
  await tableWithComputer(page);
  for (const [width, height] of [[1440, 900], [1000, 1000], [820, 1100]] as const) {
    await page.setViewportSize({ width, height });
    await fill(page, 6, 0);
    const widths = (sel: string) => page.locator(`${sel} .chip-column`).evaluateAll((els) => [...new Set(els.map((el) => Math.round(el.getBoundingClientRect().width * 10) / 10))]);
    const size = Math.max(...(await widths('.seat:not(.seat-hero) .seat-chips')));
    expect(size).toBeGreaterThan(5);
    for (const where of ['.seat-chips', '.bet'])
      await expect.poll(async () => Math.max(...(await widths(where)).map((w) => Math.abs(w - size))), { message: `${where} at ${width}x${height}` }).toBeLessThan(0.5);
  }
});

test("pointing at a stack shows a chip's value and the stack's total", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await tableWithComputer(page);
  await fill(page, 6, 0);
  const money = (c: number) => (c < 100 ? `${c}¢` : `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`);
  // A player's own chips, then every bet (the middle of the table is laid over some of them).
  const bets = page.locator('.bet .chip-column');
  await expect(bets.first()).toBeVisible();
  for (const stack of [page.locator('.seat-hero .seat-chips .chip-column').last(), ...(await bets.all())]) {
    const value = Number(await stack.getAttribute('data-value'));
    const count = Number(await stack.getAttribute('data-count'));
    await stack.hover();
    await expect(page.locator('.chip-tip')).toHaveText(`${count} × ${money(value)} ${money(value * count)}`);
    await page.mouse.move(2, 2);
    await expect(page.locator('.chip-tip')).toHaveCount(0);
  }
});

test('no key plays your hand while "How is this fair?" is open', async ({ page }) => {
  test.setTimeout(120_000);
  await tableWithComputer(page);
  const moves = () =>
    page.evaluate(() => {
      const s = (window as unknown as { __fairpoker: { getSnapshot(): { hero: number; state: { hand: { number: number; log: { t: string; seat?: number }[] } } } } }).__fairpoker.getSnapshot();
      return s.state.hand.log.filter((l) => l.t === 'act' && l.seat === s.hero).length;
    });
  expect(await moves()).toBe(0);
  await page.getByRole('button', { name: 'How is this fair?' }).click();
  const count = page.locator('.fx-count');
  for (const key of ['f', 'c', 'r', 'k', 'b', 'Enter', '5', 'Enter', 's', 'h']) await page.keyboard.press(key);
  // The explainer's own keys work, and Enter and Space press its buttons.
  await expect(count).toHaveText('1 of 9');
  await page.locator('.fx').getByRole('button', { name: 'Next' }).focus();
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('2 of 9');
  await page.keyboard.press('Space');
  await expect(count).toHaveText('3 of 9');
  await page.keyboard.press('ArrowRight');
  await expect(count).toHaveText('4 of 9');
  await page.keyboard.press('ArrowLeft');
  await expect(count).toHaveText('3 of 9');
  // Tab stays off the table behind.
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => !!document.activeElement?.closest('#root'))).toBe(false);
  }
  expect(await moves()).toBe(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.fx')).toHaveCount(0);
  // Opened once, it leaves the table's corner.
  await expect(page.locator('.fair-link')).toHaveCount(0);
  // Closed, the keys are the table's again.
  await page.keyboard.press('c');
  await expect.poll(moves).toBe(1);
});

test("the lobby's choices fit on narrow phones", async ({ page }) => {
  for (const width of [320, 360, 375, 390, 412]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    const spill = await page.evaluate(() =>
      [...document.querySelectorAll('.segmented')].flatMap((row) => {
        const box = row.getBoundingClientRect();
        return [...row.querySelectorAll('button')].filter((b) => b.scrollWidth > b.clientWidth + 1 || b.getBoundingClientRect().right > box.right + 0.5).map((b) => b.textContent);
      }),
    );
    expect(spill, `${width}px wide`).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
});
