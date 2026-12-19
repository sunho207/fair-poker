import { describe, expect, it } from 'vitest';
import { holePositions, verifySession } from '../src/index.js';
import { shuffleApi } from '@fairpoker/shuffle-wasm/node';
import { type Harness, setup } from './harness.js';
import { Mental } from './mental.js';

/**
 * Rules 6: the next hand's deck is built between hands, while the last result is shown, and the hand
 * is dealt from it at once. If the players change first, it's built again for the new ones.
 */

const outcome = (r: Awaited<ReturnType<Harness['send']>>) => (r.kind === 'applied' ? r.outcome + (r.reason ? `: ${r.reason}` : '') : r.kind);

/** Play the first hand, so the table is between hands with its result up. */
async function afterHand(players: number) {
  const h = await setup(players);
  const m = new Mental(h);
  await m.playHand();
  return { h, m };
}

/** At the next hand's start time, a seat deals it. */
async function deal(h: Harness, m: Mental, seat = h.ps.next?.mh.order[0] ?? 0) {
  const w = h.ps.wait!;
  if (w.kind !== 'start') throw new Error(`expected the start, not ${w.kind}`);
  h.relay.now = Math.max(h.relay.now, w.readyAt);
  return h.send(m.name(seat), 'DEAL', {}, { hand: w.hand });
}

describe('the next deck, built between hands', () => {
  it('is built while the result is shown, and the hand is dealt from it at once', async () => {
    const { h, m } = await afterHand(3);
    const nx = h.ps.next!;
    expect(nx.mh.hand).toBe(2);
    expect(nx.mh.order).toHaveLength(3);
    expect(h.ps.wait).toMatchObject({ kind: 'start', hand: 2 });
    await m.buildNext();
    expect(h.ps.next!.mh.passes).toBe(3);
    expect(h.ps.table.hand!.number).toBe(1); // nothing dealt before its time
    expect(outcome(await deal(h, m))).toBe('APPLY');
    const hand = h.ps.table.hand!;
    expect(hand.number).toBe(2);
    // Dealt from the built deck in this one record: the blinds are in and hole-card shares are owed.
    expect(hand.phase).toBe('DEAL_HOLE');
    expect(h.ps.wait).toMatchObject({ kind: 'shares', hand: 2 });
    expect(h.ps.next).toBeNull();
    await m.playHand();
    expect(h.ps.table.hand!.phase).toBe('COMPLETE');
    const report = await verifySession(h.client.export(), shuffleApi);
    expect(report.ok).toBe(true);
    expect(report.hands).toHaveLength(2);
  }, 60_000);

  it('a deck only partly built is finished after the deal, with the usual deadlines', async () => {
    const { h, m } = await afterHand(3);
    await m.buildNext(1); // every key, one pass
    expect(outcome(await deal(h, m))).toBe('APPLY');
    expect(h.ps.table.hand!.phase).toBe('SHUFFLE');
    expect(h.ps.mh!.keys).toHaveLength(3);
    expect(h.ps.wait).toMatchObject({ kind: 'pass', hand: 2, seat: h.ps.mh!.order[1] });
    await m.playHand();
    expect((await verifySession(h.client.export(), shuffleApi)).ok).toBe(true);
  }, 60_000);

  it('is never dealt early, and only by a seat that will be dealt in', async () => {
    const { h, m } = await afterHand(3);
    await m.buildNext();
    const w = h.ps.wait!;
    if (w.kind !== 'start') throw new Error('expected the start');
    h.relay.now = w.readyAt - 1;
    expect(outcome(await h.send(m.name(0), 'DEAL', {}, { hand: 2 }))).toMatch(/too early/);
    h.relay.now = w.readyAt;
    expect(outcome(await h.send('stranger', 'DEAL', {}, { hand: 2 }))).toMatch(/not seated/);
    expect(outcome(await h.send(m.name(0), 'DEAL', {}, { hand: 3 }))).toMatch(/not dealing now/);
    expect(outcome(await h.send(m.name(0), 'DEAL', {}, { hand: 2 }))).toBe('APPLY');
    // A second deal is too late.
    expect(outcome(await h.send(m.name(1), 'DEAL', {}, { hand: 2 }))).toMatch(/not dealing now/);
  }, 60_000);

  it('is built again when someone sits out first, and the same keys are sent again for it', async () => {
    const { h, m } = await afterHand(3);
    await m.buildNext(2);
    const first = h.ps.next!;
    const out = first.mh.order[2]!;
    expect(outcome(await h.send(m.name(out), 'SIT_OUT', {}))).toBe('APPLY');
    const again = h.ps.next!;
    expect(again.anchorHash).not.toBe(first.anchorHash);
    expect(again.mh.order).not.toContain(out);
    expect(again.mh.keys).toHaveLength(0);
    expect(again.mh.deckId).not.toBe(first.mh.deckId);
    // Once the new deck is open, a late ask for the old one (a pass started just before) is refused.
    await h.client.crypto!.handle(2, again.mh.deckId);
    await expect(h.client.crypto!.handle(2, first.mh.deckId)).rejects.toThrow(/replaced/);
    // The same key, for the new deck: a new decision, not two answers to one.
    for (const seat of again.mh.order) expect(outcome(await m.nextKey(seat))).toBe('APPLY');
    await m.buildNext();
    expect(outcome(await deal(h, m))).toBe('APPLY');
    expect(h.ps.table.hand!.players[out]).toBeNull();
    expect(h.ps.table.hand!.phase).toBe('DEAL_HOLE');
    await m.playHand();
    expect((await verifySession(h.client.export(), shuffleApi)).ok).toBe(true);
  }, 60_000);

  it('is built again when someone comes back first', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    expect(outcome(await h.send('p2', 'SIT_OUT', {}))).toBe('APPLY');
    await m.playHand();
    expect(h.ps.next!.mh.order).not.toContain(2);
    await m.buildNext();
    expect(outcome(await h.send('p2', 'BACK', {}))).toBe('APPLY');
    expect(h.ps.next!.mh.order).toContain(2);
    expect(h.ps.next!.mh.keys).toHaveLength(0);
    // Not built at all this time: dealt as before, with every key and pass owed after the deal.
    expect(outcome(await deal(h, m))).toBe('APPLY');
    expect(h.ps.wait).toMatchObject({ kind: 'keys', hand: 2 });
    await m.playHand();
    expect(h.ps.table.hand!.players[2]).not.toBeNull();
    expect((await verifySession(h.client.export(), shuffleApi)).ok).toBe(true);
  }, 60_000);

  it('takes passes only in order, each naming the record it followed', async () => {
    const { h, m } = await afterHand(3);
    const nx = h.ps.next!;
    // No pass before every key is in.
    await m.nextKey(nx.mh.order[0]!);
    // (Refused before any proof is checked, so any well-formed body will do.)
    expect(outcome(await h.send(m.name(nx.mh.order[0]!), 'SHUFFLE', { deck: 'AAAA', proof: 'AAAA' }, { hand: 2, base: h.ps.next!.passBase }))).toMatch(/not every key/);
    await m.buildNext(0);
    // Out of turn, and naming a stale record.
    const p = shuffleApi.shuffle(await m.handle(h.ps.next!.mh));
    const body = { deck: Buffer.from(p.deck).toString('base64url'), proof: Buffer.from(p.proof).toString('base64url') };
    expect(outcome(await h.send(m.name(nx.mh.order[1]!), 'SHUFFLE', body, { hand: 2, base: h.ps.next!.passBase }))).toMatch(/not your shuffle/);
    expect(outcome(await h.send(m.name(nx.mh.order[0]!), 'SHUFFLE', body, { hand: 2, base: h.ps.next!.anchorHash }))).toMatch(/stale shuffle/);
    expect(outcome(await h.send(m.name(nx.mh.order[0]!), 'SHUFFLE', body, { hand: 2, base: h.ps.next!.passBase }))).toBe('APPLY');
    expect(h.ps.next!.mh.passes).toBe(1);
  }, 60_000);

  it('a bad shuffle between hands sits that seat out, and the deck is built again without it', async () => {
    const { h, m } = await afterHand(3);
    await m.buildNext(0);
    const nx = h.ps.next!;
    const cheat = nx.mh.order[0]!;
    // A pass made on some other deck: its proof doesn't hold for this one.
    const other = shuffleApi.openHand(new TextEncoder().encode('some other deck'));
    const k1 = shuffleApi.keygen(new TextEncoder().encode('some other deck'));
    const k2 = shuffleApi.keygen(new TextEncoder().encode('some other deck'));
    shuffleApi.verifyKey(other, k1.public, k1.proof);
    shuffleApi.verifyKey(other, k2.public, k2.proof);
    shuffleApi.sealKeys(other);
    const bad = shuffleApi.shuffle(other);
    const r = await h.send(m.name(cheat), 'SHUFFLE', { deck: Buffer.from(bad.deck).toString('base64url'), proof: Buffer.from(bad.proof).toString('base64url') }, { hand: 2, base: nx.passBase });
    expect(outcome(r)).toMatch(/^FAULT: bad shuffle/);
    expect(h.ps.table.seats[cheat]!.sittingOut).toBe(true);
    expect(h.ps.next!.mh.order).not.toContain(cheat);
    expect(h.ps.next!.mh.keys).toHaveLength(0);
  }, 60_000);

  it('two different keys for one deck are a fault', async () => {
    const { h, m } = await afterHand(3);
    const nx = h.ps.next!;
    const seat = nx.mh.order[0]!;
    expect(outcome(await m.nextKey(seat))).toBe('APPLY');
    const k = shuffleApi.keygen(new TextEncoder().encode('fairpoker/v2/tbl/2'));
    const r = await h.send(m.name(seat), 'HAND_KEY', { publicKey: Buffer.from(k.public).toString('base64url'), proof: Buffer.from(k.proof).toString('base64url') }, { hand: 2, base: nx.anchorHash });
    expect(outcome(r)).toMatch(/^FAULT: equivocation/);
  }, 60_000);

  it('the winner of a hand everyone folded to can still show while the next deck is built', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    let raiser = -1;
    await m.playHand((s) => {
      if (raiser < 0) raiser = s;
      return s === raiser ? { kind: 'raise', to: 100 } : { kind: 'fold' };
    });
    const real = await m.myCards(raiser);
    const tokens = await m.tokens(raiser, holePositions(h.ps.lastMh!.order, raiser));
    await m.buildNext();
    expect(outcome(await h.send(m.name(raiser), 'SHOW_CARDS', tokens, { hand: 1 }))).toBe('APPLY');
    expect(h.ps.table.hand!.players[raiser]!.shown).toEqual(real);
    expect(outcome(await deal(h, m))).toBe('APPLY');
    await m.playHand();
    expect((await verifySession(h.client.export(), shuffleApi)).ok).toBe(true);
  }, 60_000);

  it('no checkpoint is taken once the next deck has keys (its verified state is not saved)', async () => {
    const { h, m } = await afterHand(3);
    expect(h.client.checkpoint()).not.toBeNull();
    await m.nextKey(h.ps.next!.mh.order[0]!);
    expect(h.client.checkpoint()).toBeNull();
  }, 60_000);

  it('tables made under earlier rules never build one', async () => {
    const h = await setup(3, 'old', { rules: 5 } as never);
    const m = new Mental(h);
    expect(h.ps.rules).toBe(5);
    await m.playHand();
    expect(h.ps.next).toBeNull();
    expect(outcome(await deal(h, m, 0))).toMatch(/not on this table/);
    await m.playHand();
    expect(h.ps.table.hand!.number).toBe(2);
  }, 60_000);
});
