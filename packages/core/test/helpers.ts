import {
  type Action,
  type Card,
  type EngineEvent,
  type TableConfig,
  type TableState,
  DEFAULT_CONFIG,
  applyOrThrow,
  createTable,
  parseCards,
} from '../src/index.js';

export function table(stacks: (number | null)[], config: Partial<TableConfig> = {}): TableState {
  let s = createTable({ ...DEFAULT_CONFIG, maxSeats: stacks.length, ...config });
  stacks.forEach((stack, seat) => {
    if (stack === null) return;
    s = applyOrThrow(s, { type: 'SIT', seat, name: `P${seat}` });
    s.seats[seat]!.stack = stack;
  });
  return s;
}

export function run(s: TableState, ...events: EngineEvent[]): TableState {
  for (const e of events) s = applyOrThrow(s, e);
  return s;
}

/** Start a hand and deal the given hole cards ("AsKs" style, or null/'' for empty seats). */
export function deal(s: TableState, holes: (string | null)[]): TableState {
  s = run(s, { type: 'START_HAND' }, { type: 'DECK_READY' });
  const cards: (Card[] | null)[] = holes.map((h, seat) =>
    s.hand!.players[seat] && h ? parseCards(h.replace(/(..)(..)/, '$1 $2')) : null,
  );
  return run(s, { type: 'DEAL_HOLE', holes: cards });
}

export const act = (seat: number, action: Action): EngineEvent => ({ type: 'ACT', seat, action });
export const fold = (seat: number) => act(seat, { kind: 'fold' });
export const check = (seat: number) => act(seat, { kind: 'check' });
export const call = (seat: number) => act(seat, { kind: 'call' });
export const bet = (seat: number, to: number) => act(seat, { kind: 'bet', to });
export const raise = (seat: number, to: number) => act(seat, { kind: 'raise', to });
export const allin = (seat: number) => act(seat, { kind: 'allin' });
export const reveal = (cards: string): EngineEvent => ({ type: 'REVEAL', cards: parseCards(cards) });
export const showE = (seat: number, cards: string): EngineEvent => ({ type: 'SHOW', seat, cards: parseCards(cards) });

export function totalChips(s: TableState): number {
  let total = 0;
  for (const p of s.seats) if (p) total += p.stack;
  if (s.hand && s.hand.phase !== 'COMPLETE') {
    for (const p of s.hand.players) if (p) total += p.committed;
  }
  return total;
}

export function stacks(s: TableState): (number | null)[] {
  return s.seats.map((p) => p?.stack ?? null);
}
