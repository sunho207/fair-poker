import { describe, expect, it } from 'vitest';
import { holePositions, verifySession } from '../src/index.js';
import { shuffleApi } from '@fairpoker/shuffle-wasm/node';
import { type Harness, setup } from './harness.js';
import { Mental } from './mental.js';

/** After everyone else folds, the winner may show their cards: verified, display only, no chips move. */

const outcome = (r: Awaited<ReturnType<Harness['send']>>) => (r.kind === 'applied' ? r.outcome + (r.reason ? `: ${r.reason}` : '') : r.kind);

async function foldedTo(h: Harness, m: Mental) {
  // The first to act raises; everyone else folds to it.
  let raiser = -1;
  await m.playHand((s) => {
    if (raiser < 0) raiser = s;
    return s === raiser ? { kind: 'raise', to: 100 } : { kind: 'fold' };
  });
  return raiser;
}

describe('showing after everyone folds', () => {
  it('the winner can show their real cards, once, and no chips move', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    const winner = await foldedTo(h, m);
    const stacks = h.ps.table.seats.map((p) => p?.stack);
    const real = await m.myCards(winner);
    const tokens = await m.tokens(winner, holePositions(h.ps.lastMh!.order, winner));
    // Not the winner: nothing to show.
    const loser = h.ps.table.hand!.players.findIndex((p) => p && p.folded);
    expect(outcome(await h.send(m.name(loser), 'SHOW_CARDS', await m.tokens(loser, holePositions(h.ps.lastMh!.order, loser)), { hand: 1 }))).toMatch(/nothing to show/);
    expect(outcome(await h.send(m.name(winner), 'SHOW_CARDS', tokens, { hand: 1 }))).toBe('APPLY');
    expect(h.ps.table.hand!.players[winner]!.shown).toEqual(real);
    expect(h.ps.table.hand!.log.at(-1)).toEqual({ t: 'show', seat: winner, cards: real });
    expect(h.ps.table.seats.map((p) => p?.stack)).toEqual(stacks);
    // Again: ignored.
    expect(outcome(await h.send(m.name(winner), 'SHOW_CARDS', tokens, { hand: 1 }))).toMatch(/nothing to show/);
    const report = await verifySession(h.client.export(), shuffleApi);
    expect(report.ok).toBe(true);
  }, 60_000);

  it("someone else's tokens are refused, and it is too late once the next hand has begun", async () => {
    const h = await setup(3);
    const m = new Mental(h);
    const winner = await foldedTo(h, m);
    const other = (winner + 1) % 3;
    const fake = await m.tokens(other, holePositions(h.ps.lastMh!.order, winner));
    expect(outcome(await h.send(m.name(winner), 'SHOW_CARDS', fake, { hand: 1 }))).toMatch(/bad share/);
    const tokens = await m.tokens(winner, holePositions(h.ps.lastMh!.order, winner));
    // The next hand starts (its first key).
    await m.step();
    expect(h.ps.mh).not.toBeNull();
    expect(outcome(await h.send(m.name(winner), 'SHOW_CARDS', tokens, { hand: 1 }))).toMatch(/too late/);
  }, 60_000);

  it('not after a showdown, nor by a player who was in it', async () => {
    const h = await setup(2);
    const m = new Mental(h);
    await m.playHand();
    const hand = h.ps.table.hand!;
    if (hand.players.every((p) => !p || !p.folded)) {
      const seat = hand.players.findIndex((p) => p && !p.shown);
      if (seat >= 0) expect(outcome(await h.send(m.name(seat), 'SHOW_CARDS', await m.tokens(seat, holePositions(h.ps.lastMh!.order, seat)), { hand: 1 }))).toMatch(/nothing to show|only after/);
    }
  }, 60_000);
});
