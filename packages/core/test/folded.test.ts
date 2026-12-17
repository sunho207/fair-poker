import { describe, expect, it } from 'vitest';
import { type Bodies, ledgerNet, legalActions, streetPositions, streetsStillOwed, verifySession } from '../src/index.js';
import { shuffleApi } from '@fairpoker/shuffle-wasm/node';
import { type Harness, setup } from './harness.js';
import { Mental } from './mental.js';

/**
 * A player who folds and goes (or drops): the chips still add up, a folded seat never pays more than
 * it put in, and a seat that sends its board shares as it folds owes nothing more at all.
 */

const outcome = (r: Awaited<ReturnType<Harness['send']>>) => (r.kind === 'applied' ? r.outcome + (r.reason ? `: ${r.reason}` : '') : r.kind);
const ledgerTotal = (h: Harness) => Object.values(h.ps.ledger).reduce((n, e) => n + e.cashed + e.stack, 0);

/** Everyone but `silent` plays on: two go all-in. `silent` never sends another share. */
async function playOnWithout(h: Harness, m: Mental, silent: number) {
  const act = (s: number) => (legalActions(h.ps.table, s)!.callAmount > 0 ? { kind: 'call' as const } : { kind: 'allin' as const });
  for (let i = 0; i < 100 && h.ps.table.hand!.phase !== 'COMPLETE'; i++) {
    const w = h.ps.wait!;
    if (w.kind === 'shares' && w.owed[silent]) {
      const other = Object.keys(w.owed).map(Number).find((s) => s !== silent);
      if (other !== undefined) await h.send(m.name(other), 'SHARE', await m.tokens(other, w.owed[other]!));
      else {
        h.relay.now = Math.max(h.relay.now, w.deadline);
        await h.tick();
      }
      continue;
    }
    await m.step(act);
  }
  expect(h.ps.table.hand!.phase).toBe('COMPLETE');
}

/** Fold the first seat to act, and return it with what it had put in. */
async function foldFirst(h: Harness, m: Mental) {
  await m.until('turn');
  const x = h.ps.table.hand!.toAct!;
  const committed = h.ps.table.hand!.players[x]!.committed;
  await h.send(m.name(x), 'ACT', { action: { kind: 'fold' } });
  return { x, committed };
}

async function foldShares(h: Harness, m: Mental, seat: number): Promise<Bodies['FOLD_SHARES']> {
  const mh = h.ps.mh!;
  const positions = streetsStillOwed(h.ps.table, mh, seat).flatMap((st) => streetPositions(mh.order, st)).sort((a, b) => a - b);
  return m.tokens(seat, positions);
}

describe('folding and going', () => {
  it('a folded player who leaves and never sends their shares: the chips add up, and they lose only what they put in', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    const { x, committed } = await foldFirst(h, m);
    const stack = h.ps.table.seats[x]!.stack + committed;
    await h.send(m.name(x), 'LEAVE', {});
    await playOnWithout(h, m, x);
    const r = h.ps.table.hand!.result!;
    expect(r.outcome).toBe('FORFEIT');
    expect(r.faultSeats).toEqual([x]);
    expect(r.net[x]! + committed).toBe(0);
    // Gone, cashed out with exactly what they had left.
    expect(h.ps.table.seats[x]).toBeNull();
    const e = h.ps.ledger[h.pub(m.name(x))]!;
    expect(e).toMatchObject({ cashed: stack - committed, stack: 0 });
    expect(ledgerTotal(h)).toBe(3000);
    expect(Object.values(h.ps.ledger).map(ledgerNet).reduce((a, b) => a + b, 0)).toBe(0);
    const report = await verifySession(h.client.export(), shuffleApi);
    expect(report.error).toBeNull();
    expect(report.ok).toBe(true);
  }, 60_000);

  it('a seat that sends its board shares as it folds owes nothing more: the hand plays out without it', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    const { x, committed } = await foldFirst(h, m);
    expect(outcome(await h.send(m.name(x), 'FOLD_SHARES', await foldShares(h, m, x)))).toBe('APPLY');
    expect(streetsStillOwed(h.ps.table, h.ps.mh!, x)).toEqual([]);
    await h.send(m.name(x), 'LEAVE', {});
    await playOnWithout(h, m, x);
    const r = h.ps.table.hand!.result!;
    // A real showdown between the two all-ins: no fault, no refunds.
    expect(r.outcome).toBe('NORMAL');
    expect(r.faultSeats).toEqual([]);
    expect(h.ps.table.hand!.board).toHaveLength(5);
    expect(r.net[x]! + committed).toBe(0);
    expect(ledgerTotal(h)).toBe(3000);
    const report = await verifySession(h.client.export(), shuffleApi);
    expect(report.ok).toBe(true);
  }, 60_000);

  it('only a folded seat may send its board shares early, and a bad one is a fault', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    await m.until('turn');
    // A seat still in the hand.
    const live = (h.ps.table.hand!.toAct! + 1) % 3;
    expect(outcome(await h.send(m.name(live), 'FOLD_SHARES', await foldShares(h, m, live)))).toMatch(/only a seat that has folded/);
    const { x } = await foldFirst(h, m);
    const good = await foldShares(h, m, x);
    const other = (await foldShares(h, m, (x + 2) % 3)).tokens;
    // Another seat's tokens for the same positions don't verify as this seat's.
    const bad = { tokens: good.tokens.map((t, i) => ({ ...t, token: other[i]!.token })) };
    expect(outcome(await h.send(m.name(x), 'FOLD_SHARES', bad))).toMatch(/^FAULT: bad share/);
  }, 60_000);

  it('a player who drops while still in the hand is folded by the timer, and then loses only what they put in', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    await m.until('turn');
    const x = h.ps.table.hand!.toAct!;
    const committed = h.ps.table.hand!.players[x]!.committed;
    // x is gone: its turn times out (a fold, facing the big blind), then the others go all-in.
    h.relay.now = Math.max(h.relay.now, h.ps.wait!.deadline);
    await h.tick();
    expect(h.ps.table.hand!.players[x]!.folded).toBe(true);
    await playOnWithout(h, m, x);
    const r = h.ps.table.hand!.result!;
    expect(r.net[x]! + committed).toBe(0);
    expect(ledgerTotal(h)).toBe(3000);
  }, 60_000);
});
