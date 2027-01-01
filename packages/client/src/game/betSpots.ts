/**
 * Where bets land on the table: as close as possible to where each player's bet belongs, clear of the
 * cards, plates, chips and each other. Worked out from the most room each thing takes, not from what's
 * on the table right now, so a bet never moves because another one arrived.
 */

/** Something on the felt, in px. */
export interface Box {
  l: number;
  t: number;
  r: number;
  b: number;
}

/** How far to look for a free spot, and how finely, in px. */
const FAR = 320;
const STEP = 4;

/** Every step away from a spot, nearest first. */
const STEPS: { x: number; y: number }[] = [];
for (let x = -FAR; x <= FAR; x += STEP) for (let y = -FAR; y <= FAR; y += STEP) STEPS.push({ x, y });
STEPS.sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y));

const area = (a: Box, b: Box) => Math.max(0, Math.min(a.r, b.r) - Math.max(a.l, b.l)) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.t, b.t));

/**
 * The nearest free spot to each wanted one, taken in turn. `reach` is how far a bet reaches from the
 * middle of its chips (its amount is on the right), `within` where that bet may go. With no room left anywhere near, the spot that
 * covers least.
 */
export function clearSpots(wanted: { x: number; y: number; within: Box }[], reach: Box, fixed: Box[]): { x: number; y: number }[] {
  const taken = [...fixed];
  return wanted.map(({ within, ...want }) => {
    let best = want;
    let least = Infinity;
    for (const s of STEPS) {
      const at = { x: want.x + s.x, y: want.y + s.y };
      const me = { l: at.x - reach.l, r: at.x + reach.r, t: at.y - reach.t, b: at.y + reach.b };
      if (me.l < within.l || me.r > within.r || me.t < within.t || me.b > within.b) continue;
      let covers = 0;
      for (const t of taken) {
        covers += area(me, t);
        if (covers >= least) break;
      }
      if (covers < least) {
        least = covers;
        best = at;
        if (covers === 0) break;
      }
    }
    taken.push({ l: best.x - reach.l, r: best.x + reach.r, t: best.y - reach.t, b: best.y + reach.b });
    return best;
  });
}
