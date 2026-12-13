/**
 * Holding the relay to real time (spec: Time and timeouts).
 *
 * Every deadline is measured in relay time (record timestamps), and a record only has to be no
 * earlier than the one before it. On its own, that would let a relay run its clock fast (stamping
 * a tick 30 s ahead to time out a player who still had time), or hold a move that arrived in time
 * and stamp it after the deadline. Each browser therefore checks relay time against its own clock
 * while it watches the table.
 *
 * **What relay time can be.** When this browser sends something at local time `S` and the relay
 * stamps it `ts`, the relay's clock read `ts` at some moment after `S`. So relay time minus local
 * time is at most `ts − S`. The smallest such value seen (`bound`) is an upper limit on the relay's
 * clock that the relay can't raise: it comes from the relay's own signatures on this browser's
 * round trips, and a fast or creeping relay only produces larger values. The relay's answer to
 * `hello` counts the same way. Delays in delivering records never enter into it, so a slow
 * network or a frozen background tab can't cause a false alarm.
 *
 * 1. **The relay's clock can't run ahead.** A record that arrives at local time `L` can't carry a
 *    time later than `L + bound` (plus the tolerance).
 * 2. **A move sent in time can't be stamped late.** This browser sent its answer to a wait at
 *    relay time at most `S + bound`. If that is well before the wait's deadline and the relay
 *    closes the wait first (a record at or after the deadline that isn't the answer, or the answer
 *    itself stamped after the deadline), the relay held it back.
 *
 * Either one halts the table, which voids the hand in progress. Both rest on this device's clock,
 * so they protect the player watching. They don't make a proof anyone else can check, unlike a bad
 * signature or a broken link.
 *
 * TOLERANCE_MS absorbs the time a message takes to reach the relay: a move that took up to that
 * long never trips the second check, and the relay's clock can be at most that far ahead.
 */

export const TIME_TOLERANCE_MS = 5000;

export type TimeViolation = { reason: string };

export class TimeGuard {
  /** Upper limit on (relay time − local time); null until a round trip has been seen. */
  private bound: number | null = null;
  /** What this browser sent and the relay hasn't stamped yet, by signature. */
  private pending = new Map<string, { sentAt: number; deadline: number | null }>();

  constructor(private readonly tolerance = TIME_TOLERANCE_MS) {}

  /** Start over, on (re)connecting: messages sent before won't come back on this connection. */
  reset(): void {
    this.bound = null;
    this.pending.clear();
  }

  /** The relay's time, in answer to something this browser sent at `askedAt`. */
  relayTime(relayNow: number, askedAt: number): void {
    this.tighten(relayNow - askedAt);
  }

  /**
   * This browser sent a message at `local`. `deadline` is the relay time by which it must be
   * stamped, if it answers a wait this browser owes. `id` (its signature) lets `record` recognise
   * it coming back.
   */
  sent(id: string, local: number, deadline: number | null = null): void {
    if (!this.pending.has(id)) this.pending.set(id, { sentAt: local, deadline });
    // Keep it small: anything the relay never stamped stops mattering after a while.
    if (this.pending.size > 200) this.pending.delete(this.pending.keys().next().value!);
  }

  /** The relay refused something this browser sent: it won't come back as a record. */
  forgetSent(): void {
    this.pending.clear();
  }

  /**
   * A record arrived live at `local` (this browser's clock). `mine` is the signature of the
   * message it carries, if this browser sent it. Returns why the table must halt, or null.
   */
  record(ts: number, local: number, mine?: string): TimeViolation | null {
    const bound = this.bound;
    if (bound !== null) {
      const ahead = ts - (local + bound);
      if (ahead > this.tolerance) {
        return { reason: `relay clock ran ahead: a record was stamped ${seconds(ahead)} later than this device's clock allows` };
      }
      // A wait closed (a record at or after its deadline) while an answer this browser sent well
      // in time was still unstamped, or the answer itself was stamped after the deadline.
      for (const [id, p] of this.pending) {
        if (p.deadline === null || ts < p.deadline) continue;
        this.pending.delete(id);
        const latestSent = p.sentAt + bound;
        if (latestSent + this.tolerance < p.deadline) {
          return {
            reason: `relay held back a message: it was sent ${seconds(p.deadline - latestSent)} before its deadline, but the relay stamped the deadline as passed first`,
          };
        }
      }
    }
    if (mine !== undefined) {
      const p = this.pending.get(mine);
      if (p) {
        this.pending.delete(mine);
        this.tighten(ts - p.sentAt);
      }
    }
    return null;
  }

  private tighten(v: number): void {
    this.bound = this.bound === null ? v : Math.min(this.bound, v);
  }
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}
