import { describe, expect, it } from 'vitest';
import { ledgerNet, seatOf, verifySession } from '../src/index.js';
import { shuffleApi } from '@fairpoker/shuffle-wasm/node';
import { type Harness, setup } from './harness.js';
import { Mental } from './mental.js';

/**
 * A player back on a new device (no seat key there) asks for their seat; the host allows it. The seat,
 * its chips and its ledger move to the new key, and the old key is no longer seated.
 */

const outcome = (r: Awaited<ReturnType<Harness['send']>>) => (r.kind === 'applied' ? r.outcome + (r.reason ? `: ${r.reason}` : '') : r.kind);
const nets = (h: Harness) => Object.values(h.ps.ledger).map(ledgerNet).reduce((a, b) => a + b, 0);

describe('moving a seat to a new device', () => {
  it('the host allows it between hands: chips, ledger and turns follow the new key', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    await m.playHand();
    const old = h.pub('p1');
    const before = { ...h.ps.ledger[old]! };

    expect(outcome(await h.send('p1-phone', 'MOVE_SEAT', { seat: 1 }))).toBe('APPLY');
    expect(h.ps.moves).toEqual([{ pub: h.pub('p1-phone'), seat: 1 }]);
    // Only the host decides.
    expect(outcome(await h.send('p2', 'ANSWER_MOVE', { pub: h.pub('p1-phone'), allow: true }))).toMatch(/^IGNORE/);
    expect(seatOf(h.ps, h.pub('p1-phone'))).toBeNull();

    // Between hands: allowed. (Hand 2 may already be starting; if seat 1 is in it, wait it out.)
    let r = await h.send('p0', 'ANSWER_MOVE', { pub: h.pub('p1-phone'), allow: true });
    if (outcome(r).startsWith('IGNORE')) {
      expect(outcome(r)).toMatch(/move it after the hand/);
      await m.playHand();
      r = await h.send('p0', 'ANSWER_MOVE', { pub: h.pub('p1-phone'), allow: true });
    }
    expect(outcome(r)).toBe('APPLY');
    expect(seatOf(h.ps, h.pub('p1-phone'))).toBe(1);
    expect(seatOf(h.ps, old)).toBeNull();
    expect(h.ps.moves).toEqual([]);
    // One ledger entry, under the new key, with everything the old one had.
    expect(h.ps.ledger[old]).toBeUndefined();
    expect(h.ps.ledger[h.pub('p1-phone')]).toMatchObject({ name: before.name, bought: before.bought, cashed: before.cashed, stack: h.ps.table.seats[1]!.stack });
    expect(nets(h)).toBe(0);

    // The old device is just a watcher now.
    expect(outcome(await h.send('p1', 'SIT_OUT', {}))).toMatch(/not seated/);
    // The new key plays the next hands (Mental signs for whoever holds each seat).
    await m.playHand();
    await m.playHand();
    expect(nets(h)).toBe(0);

    await h.send('p0', 'END', {});
    const report = await verifySession(h.client.export(), shuffleApi);
    expect(report.ok).toBe(true);
    expect(report.results.filter((x) => x.name === before.name)).toHaveLength(1);
    expect(report.keys.seats.map((s) => s.name)).toContain(before.name);
  }, 120_000);

  it('refusing clears the request; nobody can ask for an empty seat or the host seat, or while seated', async () => {
    const h = await setup(3);
    expect(outcome(await h.send('x', 'MOVE_SEAT', { seat: 1 }))).toBe('APPLY');
    expect(outcome(await h.send('p0', 'ANSWER_MOVE', { pub: h.pub('x'), allow: false }))).toBe('APPLY');
    expect(h.ps.moves).toEqual([]);
    expect(seatOf(h.ps, h.pub('x'))).toBeNull();
    expect(outcome(await h.send('x', 'MOVE_SEAT', { seat: 5 }))).toMatch(/nobody in that seat/);
    expect(outcome(await h.send('x', 'MOVE_SEAT', { seat: 0 }))).toMatch(/host's seat/);
    expect(outcome(await h.send('p2', 'MOVE_SEAT', { seat: 1 }))).toMatch(/already seated/);
  });

  it('a seat in the hand in progress can only move after it', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    await m.until('turn');
    await h.send('p1-phone', 'MOVE_SEAT', { seat: 1 });
    expect(outcome(await h.send('p0', 'ANSWER_MOVE', { pub: h.pub('p1-phone'), allow: true }))).toMatch(/after the hand/);
    // The request is still there for the host to allow later.
    expect(h.ps.moves).toHaveLength(1);
    await m.playHand();
    // Sit seat 1 out so it isn't dealt into the next hand, then allow.
    await h.send('p1', 'SIT_OUT', {});
    const r = await h.send('p0', 'ANSWER_MOVE', { pub: h.pub('p1-phone'), allow: true });
    expect(outcome(r)).toBe('APPLY');
    expect(seatOf(h.ps, h.pub('p1-phone'))).toBe(1);
    // Back in from the new device.
    expect(outcome(await h.send('p1-phone', 'BACK', {}))).toBe('APPLY');
  }, 120_000);
});

describe('names', () => {
  it('one name per player: a second "ben" is refused, the same player rejoining is not', async () => {
    const h = await setup(2);
    await h.send('ben', 'JOIN', { name: 'Ben', seat: 3 });
    expect(outcome(await h.send('ben2', 'JOIN', { name: '  BEN ', seat: 4 }))).toMatch(/name taken/);
    // A name someone used earlier stays theirs after they leave.
    await h.send('ben', 'LEAVE', {});
    expect(outcome(await h.send('ben2', 'JOIN', { name: 'ben', seat: 4 }))).toMatch(/name taken/);
    expect(outcome(await h.send('ben', 'JOIN', { name: 'Ben', seat: 3 }))).toBe('APPLY');
  });
});
