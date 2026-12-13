import type { CryptoVerdict, RelayRecord, VerdictCache } from '@fairpoker/core';

/**
 * This browser's own proof-check verdicts for a table's finished hands (localStorage), so a reload
 * late in a session replays the backlog without checking every past proof again. Verdicts for the
 * hand in progress stay in memory until it ends: after a reload that hand is checked for real, which
 * also rebuilds the verified state this browser needs to keep playing it.
 *
 * Only this browser's view is at stake: Verify session (and verify-cli) re-checks everything.
 */
const KEEP_HANDS = 200;

export class StoredVerdicts implements VerdictCache {
  private through = 0;
  private stored: Record<string, { hand: number; v: CryptoVerdict[] }> = {};
  private pending = new Map<string, { hand: number; v: CryptoVerdict[] }>();
  private readonly key: string;

  constructor(table: string) {
    this.key = `fairpoker.vc.${table}`;
    try {
      const raw = JSON.parse(localStorage.getItem(this.key) ?? 'null') as { through: number; stored: StoredVerdicts['stored'] } | null;
      if (raw && Number.isInteger(raw.through) && raw.stored) {
        this.through = raw.through;
        this.stored = raw.stored;
      }
    } catch {
      // Nothing usable: check everything.
    }
  }

  get(rec: RelayRecord, hash: string): CryptoVerdict[] | undefined {
    const hand = rec.env?.hand;
    if (hand === undefined || hand > this.through) return undefined;
    return this.stored[hash]?.v;
  }

  put(rec: RelayRecord, hash: string, v: CryptoVerdict[]): void {
    const hand = rec.env?.hand ?? 0;
    if (hand <= this.through) this.stored[hash] = { hand, v };
    else this.pending.set(hash, { hand, v });
  }

  /** Hand `hand` is over: its verdicts can be kept. */
  finished(hand: number): void {
    if (hand <= this.through) return;
    this.through = hand;
    for (const [hash, e] of this.pending) {
      if (e.hand > hand) continue;
      this.stored[hash] = e;
      this.pending.delete(hash);
    }
    for (const [hash, e] of Object.entries(this.stored)) if (e.hand <= hand - KEEP_HANDS) delete this.stored[hash];
    try {
      localStorage.setItem(this.key, JSON.stringify({ through: this.through, stored: this.stored }));
    } catch {
      // Full or unavailable: a reload just checks more.
    }
  }
}
