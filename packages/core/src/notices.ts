import type { ProtocolState } from './protocol.js';

/**
 * Money and seats changing hands outside of play, for everyone at the table to see: who joined,
 * rebought, is leaving, left, or moved to a new device. Worked out from the state before and after a
 * record, so every browser derives the same notices from the same records. Amounts are chips.
 */
export type TableNotice =
  | { t: 'join'; name: string; amount: number; back: boolean }
  | { t: 'rebuy'; name: string; amount: number; total: number }
  | { t: 'leaving'; name: string }
  | { t: 'left'; name: string; amount: number }
  | { t: 'moved'; name: string };

export function tableNotices(prev: ProtocolState, next: ProtocolState): TableNotice[] {
  const out: TableNotice[] = [];
  // A seat now held by another key, both seated: the same player on a new device. Its ledger moved
  // with it, so neither key counts as joining or leaving.
  const moved = new Set<string>();
  prev.pubs.forEach((was, seat) => {
    const now = next.pubs[seat];
    if (was && now && was !== now && next.table.seats[seat]) {
      out.push({ t: 'moved', name: next.table.seats[seat]!.name });
      moved.add(was).add(now);
    }
  });
  for (const [pub, e] of Object.entries(next.ledger)) {
    if (moved.has(pub)) continue;
    const before = prev.ledger[pub];
    if (!before) {
      out.push({ t: 'join', name: e.name, amount: e.bought, back: false });
      continue;
    }
    // Gave up their seat (with whatever they had, even nothing).
    if (prev.pubs.includes(pub) && !next.pubs.includes(pub)) out.push({ t: 'left', name: e.name, amount: e.cashed - before.cashed });
    if (e.bought > before.bought) {
      const wasSeated = prev.pubs.includes(pub);
      out.push(
        wasSeated
          ? { t: 'rebuy', name: e.name, amount: e.bought - before.bought, total: e.bought }
          : { t: 'join', name: e.name, amount: e.bought - before.bought, back: true },
      );
    }
  }
  // Leaving during a hand: the seat goes when the hand ends.
  next.table.seats.forEach((p, seat) => {
    if (p?.leaving && !prev.table.seats[seat]?.leaving) out.push({ t: 'leaving', name: p.name });
  });
  return out;
}
