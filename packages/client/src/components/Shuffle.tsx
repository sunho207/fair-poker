import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { SHUFFLE, speedFactor } from '../game/pacing';
import { prefersReducedMotion } from '../hooks';
import { play } from '../sound';

/**
 * A dealer's shuffle in the middle of the felt.
 *
 * The deck (and the discard pile) fly to the centre; then each cycle: cut into two halves, riffle them
 * together card by card, bridge the deck into an arch so the cards cascade back down, and square it up
 * with a tap. Cycles repeat while `active`, and the one in progress always finishes; then the deck
 * flies back to its place beside the board.
 *
 * Every card follows its own Web Animations timeline, built from where it sits in the riffle.
 */

const CARDS = 18;
const HALF = CARDS / 2;
/** Card thickness in the stack, em. */
const STACK = 0.034;
/** Fractions of a cycle. */
const T = {
  cut: 0.12,
  lift: 0.24,
  riffleFrom: 0.28,
  riffleTo: 0.56,
  pushed: 0.64,
  arch: 0.75,
  fallFrom: 0.79,
  fallTo: 0.88,
  tap: 0.92,
};

interface Props {
  active: boolean;
  /** The deck and discard pile, where the cards come from and go back to. */
  deckRef: RefObject<HTMLElement | null>;
  pileRef: RefObject<HTMLElement | null>;
}

type Phase = 'off' | 'on';

const ease = 'cubic-bezier(0.45, 0, 0.25, 1)';

const pos = (x: number, y: number, r = 0, s = 1) =>
  `translate(${x.toFixed(3)}em, ${y.toFixed(3)}em) rotate(${r.toFixed(2)}deg) scale(${s})`;

/** Where card `i` (0 = bottom) lands in the riffle: alternately from the left and right halves. */
function riffleOrder(i: number): number {
  return i < HALF ? 2 * i : 2 * (i - HALF) + 1;
}

/** One cycle's keyframes for card `i`. */
function cycleFrames(i: number): Keyframe[] {
  const left = i < HALF;
  const side = left ? -1 : 1;
  const j = left ? i : i - HALF; // place within its half, 0 = bottom
  const k = riffleOrder(i);
  const n = CARDS - 1;
  const stacked = (idx: number) => pos(-idx * STACK * 0.5, -idx * STACK);
  // Each half keeps its thickness: cards stepped up and inward, so the edges show.
  const half = (lift: number, turn: number) => pos(side * 2.15 - side * j * 0.03, -j * 0.06 - lift, side * turn);
  // Each card drops from its half at its own moment in the riffle.
  const land = T.riffleFrom + (k / n) * (T.riffleTo - T.riffleFrom);
  // Landed cards sit a hair off-centre, alternately, as in a real riffle before it's pushed square.
  const landed = pos(side * 0.18, -k * STACK, side * 1.5);
  // The bridge: an arch that the cards then fall out of, first to last.
  const u = k / n - 0.5;
  const arch = pos(u * 3.1, -0.95 * Math.sin(Math.PI * (k / n)) - 0.15, u * 38);
  const fall = T.fallFrom + (k / n) * (T.fallTo - T.fallFrom);
  const z = (v: number) => String(v);
  return [
    { offset: 0, transform: stacked(i), zIndex: z(i), easing: ease },
    { offset: T.cut, transform: half(0, 6), zIndex: z(left ? i : 40 + j), easing: ease },
    { offset: Math.min(land - 0.035, T.lift), transform: half(0.12, 9), zIndex: z(left ? i : 40 + j) },
    // Thumbs bend the corners up just before the card is released.
    { offset: land - 0.02, transform: half(0.3 - j * 0.01, 13), zIndex: z(60 + j), easing: 'cubic-bezier(0.5, 0, 0.9, 0.6)' },
    { offset: land, transform: landed, zIndex: z(100 + k), easing: ease },
    { offset: T.pushed, transform: stacked(k), zIndex: z(100 + k), easing: ease },
    { offset: T.arch, transform: arch, zIndex: z(100 + k), easing: 'ease-in-out' },
    { offset: Math.max(T.arch + 0.005, fall - 0.025), transform: arch, zIndex: z(100 + k), easing: 'cubic-bezier(0.4, 0, 0.6, 1.4)' },
    { offset: fall, transform: stacked(k), zIndex: z(100 + k) },
    { offset: T.tap - 0.02, transform: stacked(k), zIndex: z(100 + k) },
    { offset: T.tap, transform: pos(-k * STACK * 0.5, -k * STACK + 0.06), zIndex: z(100 + k), easing: 'ease-out' },
    { offset: 1, transform: stacked(k), zIndex: z(100 + k) },
  ];
}

/** Riffle, cascade and tap sounds for one cycle starting `atMs` from now. */
function cycleSounds(atMs: number, cycleMs: number) {
  const n = CARDS - 1;
  for (let k = 0; k <= n; k += 2) {
    play('riffle', atMs + (T.riffleFrom + (k / n) * (T.riffleTo - T.riffleFrom)) * cycleMs);
  }
  for (let k = 0; k <= n; k += 3) {
    play('riffle', atMs + (T.fallFrom + (k / n) * (T.fallTo - T.fallFrom)) * cycleMs);
  }
  play('tap', atMs + T.tap * cycleMs);
}

export function ShuffleShow({ active, deckRef, pileRef }: Props) {
  const [phase, setPhase] = useState<Phase>(active ? 'on' : 'off');
  const box = useRef<HTMLDivElement>(null);
  const anims = useRef<Animation[]>([]);
  const ending = useRef(false);
  const reduced = prefersReducedMotion();

  useEffect(() => {
    if (active) {
      ending.current = false;
      setPhase('on');
    }
  }, [active]);

  // Fly in from the deck and pile, then loop the riffle.
  useLayoutEffect(() => {
    if (phase !== 'on' || reduced) return;
    const el = box.current;
    if (!el) return;
    const factor = speedFactor();
    const inMs = SHUFFLE.inMs * factor;
    const cycleMs = SHUFFLE.cycleMs * factor;
    const em = parseFloat(getComputedStyle(el).fontSize) || 16;
    const centre = el.getBoundingClientRect();
    const from = (ref: RefObject<HTMLElement | null>) => {
      const r = ref.current?.getBoundingClientRect();
      if (!r || r.width === 0) return { x: 0, y: 0 };
      return { x: (r.left + r.width / 2 - centre.left) / em, y: (r.top + r.height / 2 - centre.top) / em };
    };
    const deck = from(deckRef);
    const pile = from(pileRef);
    const deckEl = deckRef.current;
    if (deckEl) deckEl.style.visibility = 'hidden';

    const cards = [...el.querySelectorAll<HTMLElement>('.shuffle-card')];
    const list: Animation[] = [];
    cards.forEach((card, i) => {
      // The top few cards are last hand's discards, gathered back in.
      const src = i >= CARDS - 4 && pileRef.current ? pile : deck;
      const spin = i >= CARDS - 4 ? ((i * 37) % 50) - 25 : 0;
      list.push(
        card.animate(
          [
            { transform: pos(src.x, src.y - i * 0.012, spin, 0.82), opacity: 0.9 },
            { transform: pos(-i * STACK * 0.5, -i * STACK), opacity: 1 },
          ],
          { duration: inMs, delay: i * 8, easing: 'cubic-bezier(0.3, 0.7, 0.3, 1)', fill: 'backwards' },
        ),
      );
      list.push(
        card.animate(cycleFrames(i), {
          duration: cycleMs,
          delay: inMs + CARDS * 8,
          iterations: Infinity,
          fill: 'both',
        }),
      );
    });
    anims.current = list;

    // Sounds, one cycle at a time while it runs.
    let timer: ReturnType<typeof setTimeout>;
    const startAt = inMs + CARDS * 8;
    const schedule = () => {
      if (ending.current) return;
      cycleSounds(0, cycleMs);
      timer = setTimeout(schedule, cycleMs);
    };
    timer = setTimeout(schedule, startAt);

    return () => {
      clearTimeout(timer);
      list.forEach((a) => a.cancel());
      if (deckEl) deckEl.style.visibility = '';
    };
  }, [phase, reduced, deckRef, pileRef]);

  // Stop: finish the cycle in progress, then fly back to the deck.
  useEffect(() => {
    if (active || phase !== 'on' || ending.current) return;
    ending.current = true;
    const loops = anims.current.filter((_, i) => i % 2 === 1);
    const el = box.current;
    if (!loops.length || !el) {
      setPhase('off');
      return;
    }
    let cancelled = false;
    for (const a of loops) {
      const t = a.effect?.getComputedTiming();
      const it = t?.currentIteration ?? 0;
      // Just started a new cycle (cards are still square): end here rather than play another.
      const stopAfter = it > 0 && (t?.progress ?? 0) < 0.12 ? it : it + 1;
      a.effect?.updateTiming({ iterations: Math.max(1, stopAfter) });
    }
    Promise.all(loops.map((a) => a.finished.catch(() => undefined))).then(() => {
      if (cancelled) return;
      const em = parseFloat(getComputedStyle(el).fontSize) || 16;
      const c = el.getBoundingClientRect();
      const r = deckRef.current?.getBoundingClientRect();
      const to = r ? { x: (r.left + r.width / 2 - c.left) / em, y: (r.top + r.height / 2 - c.top) / em } : { x: 0, y: 0 };
      const outMs = SHUFFLE.outMs * speedFactor();
      const cards = [...el.querySelectorAll<HTMLElement>('.shuffle-card')];
      const back = cards.map((card, i) =>
        card.animate([{}, { transform: pos(to.x, to.y - i * 0.01, 0, 0.82), opacity: 1 }], {
          duration: outMs,
          delay: (CARDS - i) * 4,
          easing: 'cubic-bezier(0.5, 0, 0.3, 1)',
          fill: 'forwards',
        }),
      );
      Promise.all(back.map((a) => a.finished.catch(() => undefined))).then(() => {
        if (!cancelled) setPhase('off');
      });
    });
    return () => {
      cancelled = true;
    };
  }, [active, phase, deckRef]);

  if (phase === 'off' || reduced) return null;
  return (
    <div className="shuffle-show" ref={box} aria-hidden>
      {Array.from({ length: CARDS }, (_, i) => (
        <span key={i} className="deck-card shuffle-card" />
      ))}
    </div>
  );
}
