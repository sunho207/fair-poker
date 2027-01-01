import { describe, expect, it } from 'vitest';
import { clearSpots } from '../src/game/betSpots';

const reach = { l: 40, r: 100, t: 16, b: 14 };
const within = { l: 0, t: 0, r: 1000, b: 600 };
const box = (p: { x: number; y: number }) => ({ l: p.x - reach.l, r: p.x + reach.r, t: p.y - reach.t, b: p.y + reach.b });
type B = ReturnType<typeof box>;
const touch = (a: B, b: B) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;

describe('clearSpots', () => {
  it('leaves a bet where it belongs when nothing is in the way', () => {
    expect(clearSpots([{ x: 300, y: 200, within }], reach, [])).toEqual([{ x: 300, y: 200 }]);
  });

  it('keeps bets off the cards and off each other, close to where they belong', () => {
    const cards = { l: 440, t: 380, r: 560, b: 520 };
    const wanted = [{ x: 480, y: 390 }, { x: 490, y: 395 }, { x: 520, y: 400 }];
    const got = clearSpots(wanted.map((p) => ({ ...p, within })), reach, [cards]);
    got.forEach((p, i) => {
      expect(touch(box(p), cards)).toBe(false);
      got.slice(i + 1).forEach((q) => expect(touch(box(p), box(q))).toBe(false));
      expect(Math.hypot(p.x - wanted[i]!.x, p.y - wanted[i]!.y)).toBeLessThan(150);
    });
  });

  it('never leaves its own part of the table, even with no room left', () => {
    const top = { l: 0, t: 0, r: 200, b: 60 };
    const [p] = clearSpots([{ x: 90, y: 200, within: top }], reach, [top]);
    const b = box(p!);
    expect(b.l >= top.l && b.r <= top.r && b.t >= top.t && b.b <= top.b).toBe(true);
  });
});
