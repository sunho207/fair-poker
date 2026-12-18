import { describe, expect, it } from 'vitest';
import { tableNotices } from '../src/index.js';
import { setup } from './harness.js';
import { Mental } from './mental.js';

/** The host raises the blinds as the night goes on: from the next hand, never the one in progress. */

describe('changing the blinds', () => {
  it('takes effect when the next hand is dealt, and everyone is told', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    await m.until('turn');
    const hand = h.ps.table.hand!.number;

    // Mid-hand: the change waits; this hand's blinds and min raise stay as they were.
    let before = h.ps;
    await h.send('p0', 'SET_BLINDS', { smallBlind: 10, bigBlind: 20 });
    expect(h.outcomes.at(-1)).toBe('APPLY');
    expect(h.ps.table.config).toMatchObject({ smallBlind: 5, bigBlind: 10 });
    expect(h.ps.table.nextBlinds).toEqual({ smallBlind: 10, bigBlind: 20 });
    expect(h.ps.table.hand!.minRaise).toBe(10);
    expect(tableNotices(before, h.ps)).toEqual([{ t: 'blinds-next', smallBlind: 10, bigBlind: 20 }]);

    await m.playHand();
    expect(h.ps.table.hand!.number).toBe(hand);

    // The next hand posts the new blinds.
    before = h.ps;
    await m.until('turn');
    const next = h.ps.table.hand!;
    expect(next.number).toBe(hand + 1);
    expect(h.ps.table.config).toMatchObject({ smallBlind: 10, bigBlind: 20 });
    expect(h.ps.table.nextBlinds).toBeNull();
    expect(next.currentBet).toBe(20);
    expect(next.players.filter((p) => p).map((p) => p!.committed).sort((a, b) => a - b)).toEqual([0, 10, 20]);
    expect(tableNotices(before, h.ps)).toContainEqual({ t: 'blinds', smallBlind: 10, bigBlind: 20 });
  }, 120_000);

  it('only the host, only sensible blinds; setting the current ones calls a change off', async () => {
    const h = await setup(3);
    await h.send('p1', 'SET_BLINDS', { smallBlind: 10, bigBlind: 20 });
    expect(h.outcomes.at(-1)).toMatch(/^IGNORE: only the host/);
    await h.send('p0', 'SET_BLINDS', { smallBlind: 30, bigBlind: 20 });
    expect(h.outcomes.at(-1)).toMatch(/^IGNORE: .*small blind cannot exceed big blind/);
    await h.send('p0', 'SET_BLINDS', { smallBlind: 5, bigBlind: 0 });
    expect(h.outcomes.at(-1)).toMatch(/^IGNORE/);
    await h.send('p0', 'SET_BLINDS', {} as never);
    expect(h.outcomes.at(-1)).toMatch(/^IGNORE/);
    await h.send('p0', 'SET_BLINDS', { smallBlind: 5, bigBlind: 10 });
    expect(h.outcomes.at(-1)).toMatch(/^IGNORE: .*already/);

    await h.send('p0', 'SET_BLINDS', { smallBlind: 25, bigBlind: 50 });
    const before = h.ps;
    await h.send('p0', 'SET_BLINDS', { smallBlind: 5, bigBlind: 10 });
    expect(h.ps.table.nextBlinds).toBeNull();
    expect(tableNotices(before, h.ps)).toEqual([{ t: 'blinds-kept', smallBlind: 5, bigBlind: 10 }]);
  });
});

describe('blinds notices', () => {
  it('creating a table announces no blinds change', async () => {
    const { initialProtocolState } = await import('../src/index.js');
    const h = await setup(2);
    const notices = tableNotices(initialProtocolState(h.ps.tableId), h.ps);
    expect(notices.filter((n) => n.t.startsWith('blinds'))).toEqual([]);
  });
});
