import { describe, expect, it } from 'vitest';
import { tableNotices } from '../src/index.js';
import { type Harness, setup } from './harness.js';
import { Mental } from './mental.js';

/** Practice mode: the host's switch, for the relay (which doesn't archive a practice game). Play is the same. */

const outcome = (r: Awaited<ReturnType<Harness['send']>>) => (r.kind === 'applied' ? r.outcome + (r.reason ? `: ${r.reason}` : '') : r.kind);

describe('practice mode', () => {
  it('only the host turns it on and off, and everyone is told', async () => {
    const h = await setup(3);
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
    const h = await setup(3);
    await h.send('p0', 'PRACTICE', { on: true });
    const m = new Mental(h);
    await m.playHand();
    expect(h.ps.table.hand!.phase).toBe('COMPLETE');
    const chips = h.ps.table.seats.reduce((s, p) => s + (p?.stack ?? 0), 0);
    expect(chips).toBe(3 * 1000);
    // Mid-hand too.
    await m.until('turn');
    expect(outcome(await h.send('p0', 'PRACTICE', { on: false }))).toBe('APPLY');
    await m.playHand();
    expect(h.ps.table.hand!.number).toBe(2);
  }, 60_000);
});
