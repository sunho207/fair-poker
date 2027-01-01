import type { CSSProperties } from 'react';
import { useFmt } from '../format';
import { useAnimatedNumber } from '../hooks';

/**
 * Chip values in cents, largest first: $100, $25, $10, $5, $1, 25¢, 10¢, 5¢.
 * Colours are in styles.css (.chip-v*).
 */
export const DENOMINATIONS = [10000, 2500, 1000, 500, 100, 25, 10, 5] as const;

/** Real chips stack about this many high before you start a new stack. */
const PER_STACK = 20;

/** Stacks per row in a player's pile before they start a row behind it. */
const PER_ROW = 4;

/** A small deterministic random generator, so a pile looks the same on every render. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A stable number from a string, e.g. a player's name. */
export function seedOf(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * The chips a dealer would use for an amount: the fewest chips, largest first
 * (e.g. $12.65 → $10, $1, $1, 25¢, 25¢, 10¢, 5¢). Anything under 5¢ has no chip.
 */
export function breakdown(amount: number): number[] {
  const chips: number[] = [];
  let left = Math.max(0, Math.floor(amount));
  for (const d of DENOMINATIONS) {
    while (left >= d) {
      chips.push(d);
      left -= d;
    }
  }
  return chips;
}

/**
 * The chips a player would have in front of them: a playing mix rather than the
 * fewest chips. A few stacks of the small values first, then larger chips for the
 * rest; how many of each varies by player (the seed).
 */
export function playingMix(amount: number, smallBlind: number, seed = 0): number[] {
  // The smallest chip worth keeping: about half the small blind (5¢ at the lowest).
  const unit = [...DENOMINATIONS].reverse().filter((d) => d <= Math.max(5, smallBlind / 2)).pop() ?? 5;
  const ascending = [...DENOMINATIONS].reverse().filter((d) => d >= unit);
  // Everyone keeps a slightly different mix: some hoard small chips, some colour up.
  const r = random(seed ^ 0x9e3779b9);
  const pick = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  // Few of the smallest chips (only needed for odd amounts), most in the chips around the big blind.
  const targets = seed
    ? [pick(2, 6), pick(4, 10), pick(6, 14), pick(4, 12), pick(0, 3)]
    : [4, 7, 10, 8, 1];
  const chips: number[] = [];
  let left = Math.max(0, Math.floor(amount));
  ascending.forEach((d, i) => {
    const k = Math.min(targets[i] ?? 0, Math.floor(left / d));
    for (let j = 0; j < k; j++) chips.push(d);
    left -= k * d;
  });
  return [...chips, ...breakdown(left)];
}

/** Group chips into stacks: one per value, split into stacks of about PER_STACK (uneven when r is given). */
function stacks(chips: number[], r?: () => number, compact = false): { value: number; count: number }[] {
  const out: { value: number; count: number }[] = [];
  for (const value of DENOMINATIONS) {
    let n = chips.filter((c) => c === value).length;
    while (n > 0) {
      const size = r ? (compact ? 7 + Math.floor(r() * 4) : 9 + Math.floor(r() * 5)) : PER_STACK;
      out.push({ value, count: Math.min(size, n) });
      n -= size;
    }
  }
  // Smallest value on the left, like chips laid out in front of a player.
  return out.reverse();
}

/** How many ways round a chip can be drawn (.chip-turn-*). */
const TURNS = 4;

/** A single chip, seen from a low angle or (flat) from straight above. `turn`: how far round it is. */
export function Chip({ value, turn = 0, flat = false, style }: { value: number; turn?: number; flat?: boolean; style?: CSSProperties }) {
  return <span className={`chip chip-v${value} chip-turn-${turn % TURNS} ${flat ? 'chip-flat' : ''}`} style={style} />;
}

interface PileProps {
  amount?: number;
  chips?: number[];
  /** A player's seed: uneven stack heights, wider and irregular spacing. Without it, a tidy pile. */
  seed?: number;
  /** Shorter stacks, for cramped layouts (phones). */
  compact?: boolean;
  className?: string;
}

/**
 * The actual chips for an amount, in stacks by value. Stacks sit a little apart and
 * chips are never perfectly aligned; the irregularity is seeded so it doesn't flicker.
 */
export function ChipPile({ amount, chips, seed, compact = false, className = '' }: PileProps) {
  const all = chips ?? breakdown(amount ?? 0);
  const loose = seed !== undefined;
  const r = random(seed ?? Math.imul(all.length + 1, 2654435761) ^ (amount ?? 0));
  const columns = stacks(all, loose ? r : undefined, compact).slice(loose ? -12 : -8);
  if (loose) return <RowsPile columns={columns} r={r} perRow={compact ? 3 : PER_ROW} className={className} />;
  return (
    <div className={`chip-pile ${className}`} aria-hidden>
      {columns.map((s, i) => {
        const style = {
          '--n': s.count,
          // Gap before this stack, and a little depth (some stacks sit slightly further back).
          '--gap': i === 0 ? '0px' : `${loose ? 3 + r() * 5 : 3 + r() * 1.5}px`,
          marginBottom: loose ? `${r() * 3}px` : undefined,
        } as CSSProperties;
        return (
          <div key={i} className="chip-column" data-value={s.value} data-count={s.count} style={style}>
            {Array.from({ length: s.count }, (_, j) => (
              <Chip key={j} value={s.value} turn={(j * 7 + i * 3 + (j >> 2)) % TURNS} style={{ '--j': j, '--dx': `${(r() - 0.5) * (loose ? 0.9 : 0.6)}px` } as CSSProperties} />
            ))}
          </div>
        );
      })}
    </div>
  );
}

/**
 * A player's pile: stacks in rows of PER_ROW, the next row set behind the first (higher
 * up and half a chip over), as chips sit on a real table. Positions are in CSS so they
 * scale with the chip size (--chip, --thick) of wherever the pile is drawn.
 */
function RowsPile({
  columns,
  r,
  perRow,
  className,
}: {
  columns: { value: number; count: number }[];
  r: () => number;
  perRow: number;
  className: string;
}) {
  // Shortest stacks in the front row, tallest at the back, so nothing is hidden behind a
  // taller stack; within a row, stacks stay in order of value.
  const byHeight = [...columns].sort((a, b) => a.count - b.count);
  const order = new Map(columns.map((c, i) => [c, i]));
  const rows: (typeof columns)[] = [];
  for (let i = 0; i < byHeight.length; i += perRow) {
    rows.push(byHeight.slice(i, i + perRow).sort((a, b) => order.get(a)! - order.get(b)!));
  }
  const widest = Math.max(...rows.map((row, k) => row.length + (k % 2) * 0.5));
  const tallest = Math.max(0, ...rows.map((row, k) => Math.max(...row.map((c) => c.count)) + k * 3.4));
  const style = {
    '--cols': widest,
    '--tall': tallest,
    '--rows': rows.length,
  } as CSSProperties;
  // Back rows first, so the front row is drawn over them.
  const placed = rows.flatMap((row, k) =>
    row.map((c, i) => ({ c, k, i, gap: r() * 4, lift: r() * 2 })),
  );
  placed.sort((a, b) => b.k - a.k);
  return (
    <div className={`chip-pile chip-rows ${className}`} style={style} aria-hidden>
      {placed.map(({ c, k, i, gap, lift }) => (
        <div
          key={`${k}-${i}`}
          className="chip-column"
          data-value={c.value}
          data-count={c.count}
          style={
            {
              '--n': c.count,
              // Across: one chip per stack plus a little air, back rows shifted half a chip.
              '--x': `calc(var(--chip) * ${(i * 1.18 + (k % 2) * 0.55).toFixed(2)} + ${gap.toFixed(1)}px)`,
              // Up: each row behind sits a bit higher on the felt.
              '--y': `calc(var(--chip) * ${(k * 0.46).toFixed(2)} + ${lift.toFixed(1)}px)`,
            } as CSSProperties
          }
        >
          {Array.from({ length: c.count }, (_, j) => (
            <Chip key={j} value={c.value} turn={(j * 7 + i * 3 + k + (j >> 2)) % TURNS} style={{ '--j': j, '--dx': `${((r() - 0.5) * 0.9).toFixed(2)}px` } as CSSProperties} />
          ))}
        </div>
      ))}
    </div>
  );
}

/** A bet or the pot: the real chips plus the amount. */
/** An amount in chips with its value beside it. `chips`: the exact chips to draw (else the fewest). */
export function ChipStack({ amount, chips, variant = 'bet' }: { amount: number; chips?: number[]; variant?: 'bet' | 'pot' | 'win' }) {
  const fmt = useFmt();
  const shown = useAnimatedNumber(amount, 420);
  if (amount <= 0) return null;
  return (
    <div className={`chipstack chipstack-${variant}`}>
      <ChipPile amount={amount} chips={chips} />
      <span className="chip-amount">{fmt(shown)}</span>
    </div>
  );
}
