import type { ProtocolState } from './protocol.js';

/**
 * Money and seats changing hands outside of play, for everyone at the table to see: who joined,
 * rebought, is leaving, left, or moved to a new device. Worked out from the state before and after a
 * record, so every browser derives the same notices from the same records. Amounts are chips.
 * Also the blinds: set by the host for the next hand ('blinds-next', or 'blinds-kept' when a
 * change is called off), and in effect once that hand is dealt ('blinds'). And practice mode turned
 * on or off, or (rules 7) the real game starting.
 */
export type TableNotice =
  | { t: 'join'; name: string; amount: number; back: boolean }
  | { t: 'rebuy'; name: string; amount: number; total: number }
  | { t: 'leaving'; name: string }
  | { t: 'left'; name: string; amount: number }
  | { t: 'moved'; name: string }
  | { t: 'blinds-next' | 'blinds-kept' | 'blinds'; smallBlind: number; bigBlind: number }
  | { t: 'practice'; on: boolean }
  /** Rules 7: the host started the real game: after this hand ('real-next'), or now ('real'). */
  | { t: 'real-next' | 'real' };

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
  // The real game starting resets the ledger: that's one notice, not a join or rebuy per player.
  const real = next.realFrom !== prev.realFrom;
  for (const [pub, e] of Object.entries(next.ledger)) {
    if (moved.has(pub) || real) continue;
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
  // Blinds (not when the table is made: the config before CREATE is a placeholder).
  const [was, now] = [prev.table, next.table];
  const pending = now.nextBlinds;
  if (prev.host !== null && pending && (pending.smallBlind !== was.nextBlinds?.smallBlind || pending.bigBlind !== was.nextBlinds?.bigBlind)) {
    out.push({ t: 'blinds-next', ...pending });
  }
  if (prev.host === null) {
    // Just created.
  } else if (was.config.smallBlind !== now.config.smallBlind || was.config.bigBlind !== now.config.bigBlind) {
    out.push({ t: 'blinds', smallBlind: now.config.smallBlind, bigBlind: now.config.bigBlind });
  } else if (was.nextBlinds && !pending) {
    out.push({ t: 'blinds-kept', smallBlind: now.config.smallBlind, bigBlind: now.config.bigBlind });
  }
  // Rules 7: the real game, after this hand or now. Before: practice mode, on or off (the host's switch).
  if (!prev.goLive && next.goLive) out.push({ t: 'real-next' });
  if (real) out.push({ t: 'real' });
  else if (!!prev.practice !== !!next.practice) out.push({ t: 'practice', on: !!next.practice });
  // Leaving during a hand: the seat goes when the hand ends.
  next.table.seats.forEach((p, seat) => {
    if (p?.leaving && !prev.table.seats[seat]?.leaving) out.push({ t: 'leaving', name: p.name });
  });
  return out;
}
