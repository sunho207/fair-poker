import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Category, bestFive, categoryOf, combinations, describe as describeHand, evaluate, parseCards, rankOf, suitOf } from '../src/index.js';

const ev = (s: string) => evaluate(parseCards(s));

/** Independent reference: score a 5-card hand as a tuple [category, ranks…]. */
function ref5(cards: number[]): number[] {
  const ranks = cards.map(rankOf).sort((a, b) => b - a);
  const flush = cards.every((c) => suitOf(c) === suitOf(cards[0]!));
  const uniq = [...new Set(ranks)];
  let straightHigh = -1;
  if (uniq.length === 5) {
    if (ranks[0]! - ranks[4]! === 4) straightHigh = ranks[0]!;
    else if (ranks.join() === '12,3,2,1,0') straightHigh = 3;
  }
  const groups = uniq
    .map((r) => ({ r, n: ranks.filter((x) => x === r).length }))
    .sort((a, b) => b.n - a.n || b.r - a.r);
  const counts = groups.map((g) => g.n).join('');
  const byGroup = groups.map((g) => g.r);
  if (straightHigh >= 0 && flush) return [8, straightHigh];
  if (counts === '41') return [7, ...byGroup];
  if (counts === '32') return [6, ...byGroup];
  if (flush) return [5, ...ranks];
  if (straightHigh >= 0) return [4, straightHigh];
  if (counts === '311') return [3, ...byGroup];
  if (counts === '221') return [2, ...byGroup];
  if (counts === '2111') return [1, ...byGroup];
  return [0, ...ranks];
}

function cmp(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

function ref7(cards: number[]): number[] {
  return combinations(cards, 5)
    .map(ref5)
    .reduce((best, x) => (cmp(x, best) > 0 ? x : best));
}

const sevenCards = fc.uniqueArray(fc.integer({ min: 0, max: 51 }), { minLength: 7, maxLength: 7 });

describe('evaluate', () => {
  it('ranks categories', () => {
    const order = [
      'As Kd 9h 7c 4s 3d 2c', // high card
      'As Ad 9h 7c 4s 3d 2c', // pair
      'As Ad 9h 9c 4s 3d 2c', // two pair
      'As Ad Ah 7c 4s 3d 2c', // trips
      'As Kd Qh Jc Ts 3d 2c', // straight
      'As 9s 7s 4s 2s Kd Qc', // flush
      'As Ad Ah 7c 7s 3d 2c', // full house
      'As Ad Ah Ac 4s 3d 2c', // quads
      '9s 8s 7s 6s 5s Ad Ac', // straight flush
    ].map(ev);
    order.forEach((s, i) => expect(categoryOf(s)).toBe(i as Category));
    for (let i = 1; i < order.length; i++) expect(order[i]!).toBeGreaterThan(order[i - 1]!);
  });

  it('handles the wheel and broadway', () => {
    expect(describeHand(ev('As 2d 3h 4c 5s Kd Kc'))).toBe('Straight, Five high');
    expect(ev('6s 2d 3h 4c 5s Kd Qc')).toBeGreaterThan(ev('As 2d 3h 4c 5s Kd Qc'));
    expect(describeHand(ev('As Ks Qs Js Ts 2d 2c'))).toBe('Royal flush');
    expect(describeHand(ev('As 2s 3s 4s 5s Kd Qc'))).toBe('Straight flush, Five high');
  });

  it('uses kickers and ignores the sixth and seventh cards', () => {
    expect(ev('As Ad Kh Qc Js 3d 2c')).toBeGreaterThan(ev('As Ad Kh Qc Ts 3d 2c'));
    expect(ev('As Ad Kh Qc Js 3d 2c')).toBe(ev('Ac Ah Kd Qs Jh 4d 2c'));
    // Two trips: best full house is higher trips full of the lower trips.
    expect(describeHand(ev('9s 9d 9h 4c 4s 4d 2c'))).toBe('Full house, Nines full of Fours');
    // Three pairs: the third pair can play as the kicker.
    expect(ev('Ks Kd Qh Qc 5s 5d Ac')).toBeGreaterThan(ev('Ks Kd Qh Qc 5s 5d 4c'));
  });

  it('describes hands', () => {
    expect(describeHand(ev('Ks Kd Kh 7c 7s 3d 2c'))).toBe('Full house, Kings full of Sevens');
    expect(describeHand(ev('Ks Kd 7h 7c 4s 3d 2c'))).toBe('Two pair, Kings and Sevens');
    expect(describeHand(ev('As Kd 9h 7c 4s 3d 2c'))).toBe('Ace high');
  });

  it('agrees with a brute-force reference on random 7-card hands', () => {
    fc.assert(
      fc.property(sevenCards, sevenCards, (a, b) => {
        const ea = evaluate(a);
        const eb = evaluate(b);
        expect(categoryOf(ea)).toBe(ref7(a)[0]);
        expect(Math.sign(ea - eb)).toBe(cmp(ref7(a), ref7(b)));
      }),
      { numRuns: 3000 },
    );
  });

  it('bestFive returns a subset with the same score', () => {
    fc.assert(
      fc.property(sevenCards, (cards) => {
        const five = bestFive(cards);
        expect(five).toHaveLength(5);
        expect(five.every((c) => cards.includes(c))).toBe(true);
        expect(evaluate(five)).toBe(evaluate(cards));
      }),
      { numRuns: 500 },
    );
  });
});
