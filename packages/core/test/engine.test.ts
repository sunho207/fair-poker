import { describe, expect, it } from 'vitest';
import { applyOrThrow, apply, couldWinAPot, legalActions, parseCards, potTotal } from '../src/index.js';
import { allin, bet, call, check, deal, fold, raise, reveal, run, showE, stacks, table, totalChips } from './helpers.js';

describe('blinds and action order', () => {
  it('heads-up: button posts the small blind, acts first preflop and last after', () => {
    let s = deal(table([1000, 1000]), ['AsKs', 'QdQc']);
    expect(s.hand!.button).toBe(0);
    expect(s.hand!.sb).toBe(0);
    expect(s.hand!.bb).toBe(1);
    expect(stacks(s)).toEqual([990, 980]);
    expect(s.hand!.toAct).toBe(0);
    s = run(s, call(0), check(1));
    expect(s.hand!.phase).toBe('REVEAL');
    s = run(s, reveal('2c 7d 9h'));
    expect(s.hand!.toAct).toBe(1);
  });

  it('3-handed: UTG acts first, big blind gets the option', () => {
    let s = deal(table([1000, 1000, 1000]), ['AsKs', 'QdQc', '7h7d']);
    expect([s.hand!.button, s.hand!.sb, s.hand!.bb]).toEqual([0, 1, 2]);
    expect(s.hand!.toAct).toBe(0);
    s = run(s, call(0), call(1));
    expect(s.hand!.toAct).toBe(2);
    expect(legalActions(s, 2)!.canCheck).toBe(true);
    s = run(s, check(2));
    expect(s.hand!.phase).toBe('REVEAL');
  });

  it('moves the button each hand', () => {
    let s = deal(table([1000, 1000, 1000]), ['AsKs', 'QdQc', '7h7d']);
    s = run(s, fold(0), fold(1));
    expect(s.hand!.phase).toBe('COMPLETE');
    s = deal(s, ['AsKs', 'QdQc', '7h7d']);
    expect([s.hand!.button, s.hand!.sb, s.hand!.bb]).toEqual([1, 2, 0]);
  });

  it('rejects acting out of turn', () => {
    const s = deal(table([1000, 1000, 1000]), ['AsKs', 'QdQc', '7h7d']);
    const r = apply(s, call(1));
    expect(r.ok).toBe(false);
  });
});

describe('raising', () => {
  it('enforces the minimum raise', () => {
    let s = deal(table([1000, 1000, 1000]), ['AsKs', 'QdQc', '7h7d']);
    s = run(s, raise(0, 60)); // +40
    expect(apply(s, raise(1, 80)).ok).toBe(false); // +20 < 40
    s = run(s, raise(1, 100));
    expect(legalActions(s, 2)!.minTo).toBe(140);
  });

  it('an all-in for less does not reopen betting for players who already acted', () => {
    let s = deal(table([1000, 1000, 130]), ['AsKs', 'QdQc', '7h7d']);
    s = run(s, raise(0, 100), call(1), allin(2)); // seat 2 all-in to 130: +30, less than +80
    const l0 = legalActions(s, 0)!;
    expect(l0.canBetOrRaise).toBe(false);
    expect(l0.callAmount).toBe(30);
    expect(apply(s, raise(0, 300)).ok).toBe(false);
    s = run(s, call(0), call(1));
    expect(s.hand!.phase).toBe('REVEAL');
  });

  it('a full all-in raise does reopen betting', () => {
    let s = deal(table([1000, 1000, 300]), ['AsKs', 'QdQc', '7h7d']);
    s = run(s, raise(0, 100), call(1), allin(2)); // +200 >= +80
    expect(legalActions(s, 0)!.canBetOrRaise).toBe(true);
  });

  it('caps the minimum raise at the stack', () => {
    let s = deal(table([1000, 1000, 50]), ['AsKs', 'QdQc', '7h7d']);
    s = run(s, raise(0, 100), call(1));
    const l = legalActions(s, 2)!;
    expect(l.canBetOrRaise).toBe(false); // 50 < 100: can only call all-in
    expect(l.callAmount).toBe(30);
    expect(l.callIsAllIn).toBe(true);
  });

  it('does not offer a raise when everyone else is all-in', () => {
    let s = deal(table([1000, 100]), ['AsKs', 'QdQc']);
    s = run(s, raise(0, 1000 - 0)); // button (SB) shoves effectively
    const l = legalActions(s, 1)!;
    expect(l.canBetOrRaise).toBe(false);
  });
});

describe('pots and showdown', () => {
  it('builds side pots and returns the uncalled bet', () => {
    let s = deal(table([100, 300, 1000]), ['AsAd', 'KsKd', 'QsQd']);
    s = run(s, allin(0), allin(1), call(2));
    expect(potTotal(s.hand!)).toBe(700);
    // Nobody can bet any more: every hand is turned up before the board (all-in runout).
    expect(s.hand!.phase).toBe('SHOWDOWN');
    expect(s.hand!.runout).toBe(true);
    expect(s.hand!.toAct).toBe(1); // first left of the button
    s = run(s, showE(1, 'Ks Kd'), showE(2, 'Qs Qd'), showE(0, 'As Ad'));
    expect(s.hand!.phase).toBe('REVEAL');
    s = run(s, reveal('2c 7d 9h'), reveal('Jc'), reveal('3s'));
    expect(s.hand!.phase).toBe('COMPLETE');
    const r = s.hand!.result!;
    expect(r.pots.map((p) => p.amount)).toEqual([300, 400]);
    expect(stacks(s)).toEqual([300, 400, 700]);
  });

  it('an all-in on the flop: the caller and the all-in player show, then the turn and river come', () => {
    let s = deal(table([200, 1000, 1000]), ['AsAd', 'KsKd', 'QsQd']);
    s = run(s, call(0), call(1), check(2), reveal('2c 7d 9h'));
    // Seat 2 checks, seat 0 shoves, seat 1 calls, seat 2 folds: two hands left, nobody can bet.
    s = run(s, check(1), check(2), allin(0), call(1), fold(2));
    expect(s.hand!.runout).toBe(true);
    expect(s.hand!.phase).toBe('SHOWDOWN');
    s = run(s, showE(s.hand!.toAct!, s.hand!.toAct === 0 ? 'As Ad' : 'Ks Kd'));
    s = run(s, showE(s.hand!.toAct!, s.hand!.toAct === 0 ? 'As Ad' : 'Ks Kd'));
    expect(s.hand!.players[0]!.shown).not.toBeNull();
    expect(s.hand!.players[1]!.shown).not.toBeNull();
    expect(s.hand!.players[2]!.shown).toBeNull(); // folded: never shown
    s = run(s, reveal('Jc'), reveal('3s'));
    expect(s.hand!.phase).toBe('COMPLETE');
    expect(stacks(s)[0]).toBe(420); // aces hold: both stacks of 200 plus the big blind folded by seat 2
  });

  it('gives the odd chip to the first winner left of the button', () => {
    let s = deal(table([1000, 1000, 1000], { smallBlind: 5, bigBlind: 10 }), ['2c3d', '4h5h', '2d3c']);
    s = run(s, call(0), fold(1), check(2));
    s = run(s, reveal('As Ks Qs'), check(2), check(0), reveal('Js'), check(2), check(0), reveal('Ts'));
    s = run(s, check(2), check(0));
    s = run(s, showE(2, '2d 3c'), showE(0, '2c 3d'));
    expect(stacks(s)).toEqual([1002, 995, 1003]);
  });

  it('the river aggressor shows first and the caller may muck', () => {
    let s = deal(table([1000, 1000]), ['AsKs', 'QdQc']);
    s = run(s, call(0), check(1), reveal('2c 7d 9h'), check(1), check(0), reveal('Jc'), check(1), check(0));
    s = run(s, reveal('3s'), bet(1, 100), call(0));
    expect(s.hand!.toAct).toBe(1);
    s = run(s, showE(1, 'Qd Qc'), { type: 'MUCK', seat: 0 });
    expect(s.hand!.phase).toBe('COMPLETE');
    expect(stacks(s)).toEqual([880, 1120]);
    expect(s.hand!.players[0]!.shown).toBeNull();
  });

  it('a seat whose opponents all mucked wins without showing', () => {
    let s = deal(table([1000, 1000]), ['AsKs', 'QdQc']);
    s = run(s, call(0), check(1), reveal('2c 7d 9h'), check(1), check(0), reveal('Jc'), check(1), check(0));
    s = run(s, reveal('3s'), bet(1, 100), call(0), { type: 'MUCK', seat: 1 });
    expect(s.hand!.phase).toBe('COMPLETE');
    expect(s.hand!.players[0]!.shown).toBeNull();
    expect(stacks(s)).toEqual([1120, 880]);
  });

  it('rejects showing cards that are not the hole cards', () => {
    let s = deal(table([1000, 1000]), ['AsKs', 'QdQc']);
    s = run(s, call(0), check(1), reveal('2c 7d 9h'), check(1), check(0), reveal('Jc'), check(1), check(0));
    s = run(s, reveal('3s'), check(1), check(0));
    expect(apply(s, showE(1, 'Ah Ad')).ok).toBe(false);
  });

  it('awards the pot when everyone else folds', () => {
    let s = deal(table([1000, 1000, 1000]), ['AsKs', 'QdQc', '7h7d']);
    s = run(s, raise(0, 60), fold(1), fold(2));
    expect(s.hand!.phase).toBe('COMPLETE');
    expect(stacks(s)).toEqual([1030, 990, 980]);
  });
});

describe('timeouts', () => {
  it('checks when possible, folds otherwise, and sits out after three in a row', () => {
    let s = deal(table([1000, 1000, 1000]), ['AsKs', 'QdQc', '7h7d']);
    s = run(s, { type: 'TIMEOUT', seat: 0 });
    expect(s.hand!.players[0]!.folded).toBe(true);
    s = run(s, call(1), { type: 'TIMEOUT', seat: 2 });
    expect(s.hand!.players[2]!.folded).toBe(false); // checked the option
    expect(s.seats[0]!.consecutiveTimeouts).toBe(1);
    expect(apply(s, { type: 'TIMEOUT', seat: 0 }).ok).toBe(false); // not being waited on
  });
});

describe('fault settlement', () => {
  /** Seat 0 raises to 100, seat 1 folds the SB, seat 2 calls; flop bet 200 called; turn dealt. */
  function bigPot() {
    let s = deal(table([1000, 1000, 1000]), ['AsKs', 'QdQc', '7h7d']);
    s = run(s, raise(0, 100), fold(1), call(2), reveal('2c 8d 9h'), bet(2, 200), call(0), reveal('Jc'));
    return s;
  }

  it('voids a hand that faults while shuffling', () => {
    let s = table([1000, 1000, 1000]);
    s = run(s, { type: 'START_HAND' }, { type: 'FAULT', seats: [1], reason: 'missed shuffle' });
    expect(s.hand!.result!.outcome).toBe('VOID');
    expect(stacks(s)).toEqual([1000, 1000, 1000]);
    expect(s.seats[1]!.sittingOut).toBe(true);
  });

  it('a live staller pays at least what the biggest live opponent put in', () => {
    const s = run(bigPot(), { type: 'FAULT', seats: [2], reason: 'missed river share' });
    expect(s.hand!.result!.outcome).toBe('FORFEIT');
    expect(stacks(s)).toEqual([1310, 990, 700]);
  });

  it('a folded staller loses only what it put in: the live seats get their bets back and split it', () => {
    // Seat 1 folded its small blind (10); seats 0 and 2 have 300 each in.
    const s = run(bigPot(), { type: 'FAULT', seats: [1], reason: 'missed river share' });
    expect(s.hand!.result!.outcome).toBe('FORFEIT');
    expect(stacks(s)).toEqual([1005, 990, 1005]);
  });

  it('a staller still in the hand pays as if they had called the biggest live commitment', () => {
    const s = run(bigPot(), { type: 'FAULT', seats: [2], reason: 'missed river share' });
    // Seat 2 pays 300; seat 1's folded 10 joins it; seat 0, the only live seat, gets its 300 back and all 310.
    expect(stacks(s)).toEqual([1310, 990, 700]);
  });

  it('pays at least a big blind even with nothing committed', () => {
    let s = deal(table([1000, 1000, 1000, 1000]), ['AsKs', 'QdQc', '7h7d', '2c3c']);
    // button 0, sb 1, bb 2; seat 3 (UTG) has nothing in.
    s = run(s, { type: 'FAULT', seats: [3], reason: 'missed hole share' });
    expect(s.hand!.result!.net[3]).toBe(-20);
    expect(totalChips(s)).toBe(4000);
  });

  it('voids when nobody is left to pay', () => {
    const s = run(bigPot(), { type: 'FAULT', seats: [0, 2], reason: 'relay partition' });
    expect(s.hand!.result!.outcome).toBe('VOID');
    expect(stacks(s)).toEqual([1000, 1000, 1000]);
  });
});

describe('seating', () => {
  it('a player leaving mid-hand stays until the hand ends', () => {
    let s = deal(table([1000, 1000, 1000]), ['AsKs', 'QdQc', '7h7d']);
    s = run(s, { type: 'LEAVE', seat: 1 });
    expect(s.seats[1]).not.toBeNull();
    s = run(s, fold(0), fold(1));
    expect(s.seats[1]).toBeNull();
  });

  it('does not mutate its input', () => {
    const s = deal(table([1000, 1000]), ['AsKs', 'QdQc']);
    const before = JSON.stringify(s);
    applyOrThrow(s, call(0));
    expect(JSON.stringify(s)).toBe(before);
  });
});

describe('showdown edge cases', () => {
  it('a side pot whose contenders all muck goes to the seat that mucked last', () => {
    // Seat 0 is all-in short (main pot only); seats 1 and 2 build a side pot.
    let s = deal(table([100, 1000, 1000]), ['AsAd', 'KsKd', 'QsQd']);
    s = run(s, allin(0), call(1), call(2)); // 100 each
    s = run(s, reveal('2c 7d 9h'), bet(1, 200), call(2), reveal('Jc'), check(1), check(2), reveal('3s'));
    s = run(s, bet(1, 100), call(2));
    // Order: seat 1 (river aggressor), then 2, then 0.
    s = run(s, { type: 'MUCK', seat: 1 }, showE(2, 'Qs Qd'), showE(0, 'As Ad'));
    expect(s.hand!.phase).toBe('COMPLETE');
    // Main pot 300 to seat 0; side pot 600 to seat 2 (seat 1 conceded it); seats 1 and 2 put in 400 each.
    expect(stacks(s)).toEqual([300, 600, 1200]);
  });

  it('a better hand shown by the short all-in does not make the side-pot winner concede', () => {
    // Seat 1 is all-in short (main pot only); seats 2 and 0 keep betting into a side pot.
    let s = deal(table([1000, 100, 1000]), ['QsQd', 'AsAd', 'KsKd']);
    s = run(s, call(0), allin(1), call(2), call(0)); // 100 each
    s = run(s, reveal('2c 7d 9h'), bet(2, 200), call(0), reveal('Jc'), check(2), check(0), reveal('3s'), check(2), check(0));
    // Showdown starts left of the button: the short stack shows aces first.
    expect(s.hand!.toAct).toBe(1);
    s = run(s, showE(1, 'As Ad'));
    expect(s.hand!.toAct).toBe(2);
    // Kings lose the main pot to the aces but still win the side pot from the queens.
    expect(couldWinAPot(s.hand!, 2, parseCards('Ks Kd'))).toBe(true);
    s = run(s, showE(2, 'Ks Kd'));
    // Now the queens can win nothing: muck.
    expect(couldWinAPot(s.hand!, 0, parseCards('Qs Qd'))).toBe(false);
    s = run(s, { type: 'MUCK', seat: 0 });
    expect(s.hand!.phase).toBe('COMPLETE');
    // Main pot 300 to the aces; side pot 400 to the kings.
    expect(stacks(s)).toEqual([700, 300, 1100]);
  });

  it('a seat conceding the main pot keeps a side pot its rival already conceded', () => {
    let s = deal(table([100, 1000, 1000]), ['AsAd', 'KsKd', 'QsQd']);
    s = run(s, allin(0), call(1), call(2));
    s = run(s, reveal('2c 7d 9h'), bet(1, 200), call(2), reveal('Jc'), check(1), check(2), reveal('3s'));
    s = run(s, bet(1, 100), call(2));
    s = run(s, { type: 'MUCK', seat: 1 }, { type: 'MUCK', seat: 2 });
    // Seat 0 is uncontested in the main pot; seat 2 mucked last in the side pot.
    expect(s.hand!.phase).toBe('COMPLETE');
    expect(stacks(s)).toEqual([300, 600, 1200]);
  });
});
