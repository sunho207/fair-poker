import { describe, expect, it } from 'vitest';
import { type ProtocolState, TableSession, b64url, fromB64url, verifySession } from '../src/index.js';
import { Mental, backend } from './mental.js';

const total = (ps: ProtocolState) => {
  let sum = 0;
  for (const p of ps.table.seats) if (p) sum += p.stack;
  for (const p of ps.table.hand?.players ?? []) if (p && ps.table.hand!.phase !== 'COMPLETE') sum += p.committed;
  return sum;
};
const outcome = (r: { kind: string; outcome?: string }) => (r.kind === 'applied' ? r.outcome : r.kind);

/** Flip one bit in a base64url string's bytes. */
function tamper(s: string, at: number): string {
  const b = fromB64url(s);
  b[at % b.length]! ^= 1 << (at % 8);
  return b64url(b);
}

describe('mental poker (M5)', () => {
  it('deals a hand nobody can see: keys, proven passes, shares, private hole cards, a showdown', async () => {
    const m = await Mental.setup(3);
    expect(m.ps.wait?.kind).toBe('start');
    await m.until('pass');
    expect(m.mh.keys.map((k) => k.seat).sort()).toEqual([0, 1, 2]);
    await m.until('shares');
    expect(m.mh.passes).toBe(3);
    expect(m.ps.table.hand!.phase).toBe('DEAL_HOLE'); // blinds posted once the deck is final
    await m.until('turn');
    // The public state holds no hole cards at all; each owner opens its own.
    expect(m.ps.table.hand!.players.every((p) => !p || p.hole === null)).toBe(true);
    const holes = await Promise.all([0, 1, 2].map((s) => m.myCards(s)));
    const all = holes.flat();
    expect(new Set(all).size).toBe(6);
    await m.playHand();
    const hand = m.ps.table.hand!;
    expect(hand.phase).toBe('COMPLETE');
    expect(hand.result!.outcome).toBe('NORMAL');
    expect(hand.board).toHaveLength(5);
    expect(new Set([...hand.board, ...all]).size).toBe(11);
    // Showdown: what each seat showed is what it privately held.
    for (const p of hand.players) if (p?.shown) expect([...p.shown].sort()).toEqual([...holes[p.seat]!].sort());
    expect(total(m.ps)).toBe(3000);
  }, 30_000);

  it('a folded hand is never revealed, and folded seats still owe their board shares', async () => {
    const m = await Mental.setup(3);
    let folded = -1;
    await m.playHand((seat) => {
      if (folded < 0) {
        folded = seat;
        return { kind: 'fold' };
      }
      return m.ps.table.hand!.currentBet > m.ps.table.hand!.players[seat]!.streetBet ? { kind: 'call' } : { kind: 'check' };
    });
    const hand = m.ps.table.hand!;
    expect(hand.players[folded]!.folded).toBe(true);
    expect(hand.players[folded]!.shown).toBeNull();
    expect(hand.players[folded]!.hole).toBeNull();
    expect(hand.board).toHaveLength(5);
  }, 30_000);

  it('another client replaying the log reaches the same state; verify-cli style checks need the crypto', async () => {
    const m = await Mental.setup(2);
    await m.playHand();
    await m.playHand();
    const other = new TableSession(m.h.relay.table, backend);
    for (const r of m.h.relay.records) await other.ingest(r);
    expect(JSON.stringify(other.ps)).toBe(JSON.stringify(m.ps));
    const file = m.h.client.export();
    const report = await verifySession(file, backend);
    expect(report.error).toBeNull();
    expect(report.hands).toHaveLength(2);
    // What "verified" rests on, counted: both players' keys and shuffle passes per hand, every reveal token.
    for (const h of report.hands) expect(h).toMatchObject({ keys: 2, shuffles: 2 });
    for (const h of report.hands) expect(h.reveals).toBeGreaterThan(0);
    expect(report.checks).toMatchObject({ handKeys: 4, shuffles: 4, relaySignatures: file.records.length });
    expect(report.checks.reveals).toBe(report.hands.reduce((a, h) => a + h.reveals, 0));
    expect(report.checks.playerSignatures).toBe(file.records.filter((r) => r.env).length);
    expect(report.fingerprint).toBe(m.h.client.chain.lastHash);
    const without = await verifySession(file);
    expect(without.ok).toBe(false);
    expect(without.error).toMatch(/crypto backend/);
  }, 30_000);

  it('a bad shuffle (one byte changed) faults the shuffler before any card is dealt: VOID', async () => {
    const m = await Mental.setup(3);
    await m.until('pass');
    const w = m.ps.wait as { seat: number };
    const good = await m.pass(w.seat);
    const r = await m.h.send(m.name(w.seat), 'SHUFFLE', { deck: tamper(good.deck, 1234), proof: good.proof });
    expect(outcome(r)).toBe('FAULT');
    const hand = m.ps.table.hand!;
    expect(hand.result!.outcome).toBe('VOID');
    expect(hand.result!.faultSeats).toEqual([w.seat]);
    expect(m.ps.table.seats[w.seat]!.sittingOut).toBe(true);
    expect(total(m.ps)).toBe(3000);
  }, 30_000);

  it('a valid pass replayed from another hand is rejected', async () => {
    const m = await Mental.setup(2);
    await m.until('pass');
    const first = m.ps.wait as { seat: number };
    const old = await m.pass(first.seat);
    // Fold the hand away quickly, then replay the old pass in the next hand.
    await m.playHand((s) => ({ kind: 'fold' }));
    await m.until('pass');
    const w = m.ps.wait as { seat: number };
    const r = await m.h.send(m.name(w.seat), 'SHUFFLE', old);
    expect(outcome(r)).toBe('FAULT');
    expect(m.ps.table.hand!.result!.outcome).toBe('VOID');
  }, 30_000);

  it('a false share after the deal forfeits: the seat is named and pays the penalty', async () => {
    const m = await Mental.setup(3);
    await m.until('shares');
    const w = m.ps.wait as { owed: Record<number, number[]> };
    const seat = Number(Object.keys(w.owed)[0]);
    const share = await m.tokens(seat, w.owed[seat]!);
    share.tokens[0]!.token = tamper(share.tokens[0]!.token, 77);
    const r = await m.h.send(m.name(seat), 'SHARE', share);
    expect(outcome(r)).toBe('FAULT');
    const res = m.ps.table.hand!.result!;
    expect(res.outcome).toBe('FORFEIT');
    expect(res.faultSeats).toEqual([seat]);
    expect(total(m.ps)).toBe(3000);
  }, 30_000);

  it('a share claimed for another player, or for the wrong positions, is rejected', async () => {
    const m = await Mental.setup(3);
    await m.until('shares');
    const w = m.ps.wait as { owed: Record<number, number[]> };
    const [a, b] = Object.keys(w.owed).map(Number);
    // Seat a sends b's tokens (b's player index): the proofs don't verify for a's key.
    const stolen = await m.tokens(b!, w.owed[a!]!);
    expect(outcome(await m.h.send(m.name(a!), 'SHARE', stolen))).toBe('FAULT');
    const m2 = await Mental.setup(3, 'mtbl2');
    await m2.until('shares');
    const w2 = m2.ps.wait as { owed: Record<number, number[]> };
    const s2 = Number(Object.keys(w2.owed)[0]);
    const wrong = await m2.tokens(s2, w2.owed[s2]!.map((p) => p + 1));
    expect(outcome(await m2.h.send(m2.name(s2), 'SHARE', wrong))).toBe('IGNORE');
  }, 30_000);

  it('stalling at each obligation gets the specified outcome', async () => {
    // Hand key: VOID, the staller named.
    let m = await Mental.setup(3, 'stall1');
    m.h.relay.now = (m.ps.wait as { readyAt: number }).readyAt;
    await m.sendKey(0);
    await m.sendKey(1);
    m.h.relay.now = m.ps.wait!.deadline;
    await m.h.tick();
    expect(m.ps.table.hand!.result).toMatchObject({ outcome: 'VOID', faultSeats: [2] });

    // Shuffle pass: VOID.
    m = await Mental.setup(3, 'stall2');
    await m.until('pass');
    const passer = (m.ps.wait as { seat: number }).seat;
    m.h.relay.now = m.ps.wait!.deadline;
    await m.h.tick();
    expect(m.ps.table.hand!.result).toMatchObject({ outcome: 'VOID', faultSeats: [passer] });

    // Hole-card shares: FORFEIT, chips conserved.
    m = await Mental.setup(3, 'stall3');
    await m.until('shares');
    const owed = Object.keys((m.ps.wait as { owed: object }).owed).map(Number);
    await m.step(); // one seat sends; the others stall
    m.h.relay.now = m.ps.wait!.deadline;
    await m.h.tick();
    expect(m.ps.table.hand!.result!.outcome).toBe('FORFEIT');
    expect(m.ps.table.hand!.result!.faultSeats).toEqual(owed.slice(1).sort());
    expect(total(m.ps)).toBe(3000);

    // Showdown share: a muck, not a fault.
    m = await Mental.setup(2, 'stall4');
    await m.until('show');
    const shower = (m.ps.wait as { seat: number }).seat;
    m.h.relay.now = m.ps.wait!.deadline;
    await m.h.tick();
    const hand = m.ps.table.hand!;
    expect(hand.players[shower]!.mucked).toBe(true);
    expect(hand.result?.outcome ?? 'NORMAL').toBe('NORMAL');
  }, 60_000);

  it('an all-in hand turns every hand up through shares, then runs out the board', async () => {
    const m = await Mental.setup(2);
    await m.playHand((seat) => {
      const hand = m.ps.table.hand!;
      return hand.currentBet > hand.players[seat]!.streetBet && hand.players.some((p) => p?.allIn) ? { kind: 'call' } : { kind: 'allin' };
    });
    const hand = m.ps.table.hand!;
    expect(hand.runout).toBe(true);
    expect(hand.players.filter((p) => p?.shown).length).toBe(2);
    expect(hand.board).toHaveLength(5);
    expect(total(m.ps)).toBe(2000);
  }, 30_000);
});

