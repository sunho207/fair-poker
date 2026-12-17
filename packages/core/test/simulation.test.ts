import { describe, expect, it } from 'vitest';
import {
  type Action,
  type EngineEvent,
  type TableState,
  applyOrThrow,
  canStartHand,
  createTable,
  DEFAULT_CONFIG,
  legalActions,
} from '../src/index.js';
import { type RandomInt, TrustedDealer, seededRandom } from './dealer.js';
import { totalChips } from './helpers.js';

const HANDS = Number(process.env.SIM_HANDS ?? 3000);

/** A random but legal next event: dealer, player action, timeout or fault. */
function randomEvent(s: TableState, dealer: TrustedDealer, rnd: RandomInt): EngineEvent {
  const hand = s.hand!;
  // Occasional faults in any phase.
  if (rnd(400) === 0) {
    const inHand = hand.players.filter((p) => p !== null).map((p) => p!.seat);
    const k = 1 + rnd(2);
    const seats = Array.from({ length: k }, () => inHand[rnd(inHand.length)]!);
    return { type: 'FAULT', seats, reason: 'simulated' };
  }
  const d = dealer.nextEvent(s);
  if (d) return d;
  const seat = hand.toAct!;
  if (rnd(50) === 0) return { type: 'TIMEOUT', seat };
  if (hand.phase === 'SHOWDOWN') {
    return rnd(4) === 0 ? { type: 'MUCK', seat } : { type: 'SHOW', seat, cards: hand.players[seat]!.hole! };
  }
  const l = legalActions(s, seat)!;
  const options: EngineEvent[] = [];
  const act = (action: Action): EngineEvent => ({ type: 'ACT', seat, action });
  options.push(act({ kind: 'fold' }));
  options.push(l.canCheck ? act({ kind: 'check' }) : act({ kind: 'call' }));
  options.push(l.canCheck ? act({ kind: 'check' }) : act({ kind: 'call' }));
  if (l.canBetOrRaise) {
    const to = l.minTo + rnd(Math.max(1, l.maxTo - l.minTo + 1));
    options.push(act({ kind: l.isBet ? 'bet' : 'raise', to: Math.min(to, l.maxTo) }));
    options.push(act({ kind: 'allin' }));
  }
  return options[rnd(options.length)]!;
}

function newTable(rnd: RandomInt): TableState {
  const players = 2 + rnd(8);
  let s = createTable({ ...DEFAULT_CONFIG, ante: rnd(3) === 0 ? 5 : 0, maxSeats: 9 });
  for (let i = 0; i < players; i++) {
    const seat = i;
    s = applyOrThrow(s, { type: 'SIT', seat, name: `P${seat}` });
    s.seats[seat]!.stack = 20 + rnd(3000); // uneven stacks exercise side pots
  }
  return s;
}

describe('random simulation', () => {
  it(`${HANDS} hands conserve chips and never go negative`, () => {
    const rnd = seededRandom(12345);
    const dealer = new TrustedDealer(seededRandom(999));
    let s = newTable(rnd);
    let chips = totalChips(s);
    const outcomes = { NORMAL: 0, VOID: 0, FORFEIT: 0 };
    for (let h = 0; h < HANDS; h++) {
      if (!canStartHand(s)) {
        s = newTable(rnd);
        chips = totalChips(s);
        dealer.reset();
      }
      // Bring back players sat out by faults or timeouts.
      s.seats.forEach((p, seat) => {
        if (p?.sittingOut && rnd(2) === 0) s = applyOrThrow(s, { type: 'SIT_IN', seat });
      });
      if (!canStartHand(s)) continue;
      s = applyOrThrow(s, { type: 'START_HAND' });
      let steps = 0;
      while (s.hand!.phase !== 'COMPLETE') {
        s = applyOrThrow(s, randomEvent(s, dealer, rnd));
        expect(totalChips(s)).toBe(chips);
        for (const p of s.seats) if (p) expect(p.stack).toBeGreaterThanOrEqual(0);
        if (++steps > 500) throw new Error('hand did not finish');
      }
      const r = s.hand!.result!;
      outcomes[r.outcome]++;
      expect(r.net.reduce((a, b) => a + b, 0)).toBe(0);
      if (r.outcome === 'FORFEIT') {
        for (const f of r.faultSeats) {
          const hs = s.hand!.players[f]!;
          // A seat that had folded loses what it put in; one still in the hand pays at least a big
          // blind (or everything, if short).
          if (hs.folded) expect(r.net[f]! + hs.committed).toBe(0);
          else expect(r.net[f]).toBeLessThanOrEqual(-Math.min(hs.startStack, s.config.bigBlind));
        }
      }
    }
    expect(outcomes.NORMAL).toBeGreaterThan(0);
    expect(outcomes.FORFEIT).toBeGreaterThan(0);
  }, 600_000);

  it('is deterministic: replaying the same events gives the same state', () => {
    const rnd = seededRandom(7);
    const dealer = new TrustedDealer(seededRandom(8));
    const start = newTable(rnd);
    let s = start;
    const events: EngineEvent[] = [];
    for (let h = 0; h < 50 && canStartHand(s); h++) {
      events.push({ type: 'START_HAND' });
      s = applyOrThrow(s, events[events.length - 1]!);
      while (s.hand!.phase !== 'COMPLETE') {
        const e = randomEvent(s, dealer, rnd);
        events.push(e);
        s = applyOrThrow(s, e);
      }
    }
    let replay = start;
    for (const e of events) replay = applyOrThrow(replay, e);
    expect(JSON.stringify(replay)).toBe(JSON.stringify(s));
  });
});
