import { describe, expect, it } from 'vitest';
import { handInProgress, handLabel, ledgerNet, legalActions, tableNotices } from '../src/index.js';
import { type Harness, setup } from './harness.js';
import { Mental } from './mental.js';

/**
 * Practice mode. Before rules 7, the host's switch, for the relay (which doesn't archive a practice
 * game); play is the same. Rules 7: a table starts as a practice game (CREATE says so), and the
 * host's PRACTICE off starts the real game, once: stacks back to the buy-in, the ledger anew.
 */

const outcome = (r: Awaited<ReturnType<Harness['send']>>) => (r.kind === 'applied' ? r.outcome + (r.reason ? `: ${r.reason}` : '') : r.kind);
/** Check when free, else fold: the big blind takes the blinds, so the stacks move. */
const passive = (h: Harness) => (s: number) => (legalActions(h.ps.table, s)!.canCheck ? { kind: 'check' as const } : { kind: 'fold' as const });
const stacks = (h: Harness) => h.ps.table.seats.flatMap((p) => (p ? [p.stack] : []));

describe('practice mode (before rules 7)', () => {
  it('only the host turns it on and off, and everyone is told', async () => {
    const h = await setup(3, 'tbl', { rules: 6 });
    expect(h.ps.practice).toBe(false);
    expect(outcome(await h.send('p1', 'PRACTICE', { on: true }))).toMatch(/only the host/);
    const before = h.ps;
    expect(outcome(await h.send('p0', 'PRACTICE', { on: true }))).toBe('APPLY');
    expect(h.ps.practice).toBe(true);
    expect(tableNotices(before, h.ps)).toEqual([{ t: 'practice', on: true }]);
    expect(outcome(await h.send('p0', 'PRACTICE', { on: true }))).toMatch(/already practice/);
    expect(outcome(await h.send('p0', 'PRACTICE', { on: 'yes' } as never))).toMatch(/malformed/);
    const on = h.ps;
    expect(outcome(await h.send('p0', 'PRACTICE', { on: false }))).toBe('APPLY');
    expect(tableNotices(on, h.ps)).toEqual([{ t: 'practice', on: false }]);
  });

  it('changes nothing about the play: a practice hand is dealt and settled the same way', async () => {
    const h = await setup(3, 'tbl', { rules: 6 });
    await h.send('p0', 'PRACTICE', { on: true });
    const m = new Mental(h);
    await m.playHand(passive(h));
    expect(h.ps.table.hand!.phase).toBe('COMPLETE');
    const moved = stacks(h);
    // Mid-hand too, and nothing is reset.
    await m.until('turn');
    expect(outcome(await h.send('p0', 'PRACTICE', { on: false }))).toBe('APPLY');
    expect(h.ps.goLive).toBe(false);
    await m.playHand();
    expect(h.ps.table.hand!.number).toBe(2);
    expect(h.ps.realFrom).toBe(0);
    expect(moved).not.toEqual([1000, 1000, 1000]);
    // A practice CREATE means nothing under these rules.
    const old = await setup(2, 'tbl2', { rules: 6, practice: true });
    expect(old.ps.practice).toBe(false);
  }, 60_000);
});

describe('practice, then the real game (rules 7)', () => {
  it('starts as practice; only the host starts the real game, once, and it cannot go back', async () => {
    const h = await setup(3, 'tbl', { practice: true });
    expect(h.ps.practice).toBe(true);
    expect(outcome(await h.send('p0', 'PRACTICE', { on: true }))).toMatch(/practice starts with the table/);
    expect(outcome(await h.send('p1', 'PRACTICE', { on: false }))).toMatch(/only the host/);
    expect(outcome(await h.send('p0', 'PRACTICE', { on: false }))).toBe('APPLY');
    expect(h.ps.practice).toBe(false);
    expect(outcome(await h.send('p0', 'PRACTICE', { on: false }))).toMatch(/the real game has started/);
    expect(outcome(await h.send('p0', 'PRACTICE', { on: true }))).toMatch(/practice starts with the table/);
    // Without practice at creation there is nothing to leave.
    const real = await setup(2, 'tbl2');
    expect(real.ps.practice).toBe(false);
    expect(outcome(await real.send('p0', 'PRACTICE', { on: false }))).toMatch(/the real game has started/);
  });

  it('between hands: everyone back to the buy-in, the ledger starts again, results count from the next hand', async () => {
    const h = await setup(3, 'tbl', { practice: true });
    const m = new Mental(h);
    await m.playHand(passive(h));
    await m.playHand(passive(h));
    expect(stacks(h)).not.toEqual([1000, 1000, 1000]);
    // A rebuy during practice is forgotten too.
    const before = h.ps;
    expect(outcome(await h.send('p0', 'PRACTICE', { on: false }))).toBe('APPLY');
    expect(stacks(h)).toEqual([1000, 1000, 1000]);
    expect(h.ps.realFrom).toBe(3);
    expect([1, 2, 3, 4].map((n) => handLabel(n, h.ps.realFrom))).toEqual(['Practice #1', 'Practice #2', '#1', '#2']);
    expect(Object.values(h.ps.ledger).map((e) => [e.bought, e.cashed, e.stack])).toEqual([
      [1000, 0, 1000],
      [1000, 0, 1000],
      [1000, 0, 1000],
    ]);
    expect(tableNotices(before, h.ps)).toEqual([{ t: 'real' }]);
    // The practice hands' records keep what happened in them.
    expect(h.ps.handRecords.map((r) => r.record.hand)).toEqual([1, 2]);
    expect(h.ps.handRecords[1]!.record.stacks.map((s) => s.stack)).not.toEqual([1000, 1000, 1000]);
    // The real game plays on, and its results add up.
    await m.playHand(passive(h));
    expect(h.ps.table.hand!.number).toBe(3);
    expect(Object.values(h.ps.ledger).reduce((s, e) => s + ledgerNet(e), 0)).toBe(0);
    expect(Object.values(h.ps.ledger).some((e) => ledgerNet(e) !== 0)).toBe(true);
  }, 90_000);

  it('during a hand: the hand is played out as practice, then the real game starts', async () => {
    const h = await setup(3, 'tbl', { practice: true });
    const m = new Mental(h);
    await m.until('turn');
    const before = h.ps;
    expect(outcome(await h.send('p0', 'PRACTICE', { on: false }))).toBe('APPLY');
    expect(tableNotices(before, h.ps)).toEqual([{ t: 'real-next' }]);
    expect(h.ps.goLive).toBe(true);
    expect(h.ps.practice).toBe(true);
    expect(outcome(await h.send('p0', 'PRACTICE', { on: false }))).toMatch(/the real game has started/);
    await m.playHand(passive(h));
    expect(handInProgress(h.ps.table)).toBe(false);
    expect(h.ps.goLive).toBe(false);
    expect(h.ps.practice).toBe(false);
    expect(h.ps.realFrom).toBe(2);
    expect(stacks(h)).toEqual([1000, 1000, 1000]);
    // The practice hand's record has the stacks it ended with, not the reset.
    expect(h.ps.handRecords[0]!.record.stacks.map((s) => s.stack)).not.toEqual([1000, 1000, 1000]);
    await m.playHand(passive(h));
    expect(h.ps.table.hand!.number).toBe(2);
  }, 90_000);

  it('players who left during practice are not in the real game\'s results', async () => {
    const h = await setup(3, 'tbl', { practice: true });
    const m = new Mental(h);
    await m.playHand(passive(h));
    await h.send('p2', 'LEAVE', {});
    expect(Object.keys(h.ps.ledger)).toHaveLength(3);
    await h.send('p0', 'PRACTICE', { on: false });
    expect(Object.keys(h.ps.ledger).sort()).toEqual([h.pub('p0'), h.pub('p1')].sort());
  }, 60_000);
});
