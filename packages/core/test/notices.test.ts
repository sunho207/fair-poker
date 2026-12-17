import { describe, expect, it } from 'vitest';
import { type TableNotice, legalActions, tableNotices } from '../src/index.js';
import { type Harness, setup } from './harness.js';
import { Mental } from './mental.js';

/** What everyone at the table is told when money or seats change hands outside of play. */

async function said(h: Harness, run: () => Promise<unknown>): Promise<TableNotice[]> {
  const before = h.ps;
  await run();
  return tableNotices(before, h.ps);
}

describe('table notices', () => {
  it('joining, rebuying, leaving mid-hand and after, and coming back', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    // A late joiner.
    expect(await said(h, () => h.send('dee', 'JOIN', { name: 'Dee', seat: 3 }))).toEqual([{ t: 'join', name: 'Dee', amount: 1000, back: false }]);

    // Everyone folds to the big blind: the small blind is down a little, and tops back up.
    await m.playHand(() => ({ kind: 'fold' }));
    const seat = h.ps.table.seats.findIndex((p) => p && p.stack < 1000);
    const short = 1000 - h.ps.table.seats[seat]!.stack;
    const sbName = h.ps.table.seats[seat]!.name;
    expect(await said(h, () => h.send(m.name(seat), 'REBUY', {}))).toEqual([{ t: 'rebuy', name: sbName, amount: short, total: 1000 + short }]);

    // Leaving during a hand: first "will leave", then "left with" when the hand ends.
    await m.until('turn');
    const hand = h.ps.table.hand!;
    const leaver = [0, 1, 2, 3].find((s) => s !== hand.toAct && hand.players[s] && h.ps.pubs[s] !== h.ps.host)!;
    const name = h.ps.table.seats[leaver]!.name;
    const key = m.name(leaver);
    expect(await said(h, () => h.send(key, 'LEAVE', {}))).toEqual([{ t: 'leaving', name }]);
    const before = h.ps;
    await m.playHand();
    const left = tableNotices(before, h.ps).find((x) => x.t === 'left') as { amount: number } | undefined;
    expect(left).toMatchObject({ t: 'left', name });
    expect(left!.amount).toBe(h.ps.ledger[h.pub(key)]!.cashed);

    // Back again with the same key: a new buy-in.
    expect(await said(h, () => h.send(key, 'JOIN', { name, seat: leaver }))).toEqual([{ t: 'join', name, amount: 1000, back: true }]);
  }, 120_000);

  it('a player who leaves with nothing is still announced', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    // Seat 2 goes all-in and is called; play until someone is out of chips.
    for (let i = 0; i < 20 && !h.ps.table.seats.some((p) => p && p.stack === 0); i++) {
      await m.playHand((s) => (legalActions(h.ps.table, s)!.callAmount > 0 ? { kind: 'call' } : { kind: 'allin' }));
    }
    const bust = h.ps.table.seats.findIndex((p) => p && p.stack === 0);
    expect(bust).toBeGreaterThanOrEqual(0);
    const name = h.ps.table.seats[bust]!.name;
    expect(await said(h, () => h.send(m.name(bust), 'LEAVE', {}))).toEqual([{ t: 'left', name, amount: 0 }]);
  }, 120_000);

  it('a seat moved to a new device is a move, not a join and a leave', async () => {
    const h = await setup(3);
    await h.send('p1-phone', 'MOVE_SEAT', { seat: 1 });
    const n = await said(h, () => h.send('p0', 'ANSWER_MOVE', { pub: h.pub('p1-phone'), allow: true }));
    // (If hand 1 had already dealt seat 1 in, the move waits; the harness starts the game but deals only when asked.)
    expect(n).toEqual([{ t: 'moved', name: 'Player 1' }]);
  });
});
