import { describe, expect, it } from 'vitest';
import { type ProtocolState, TableSession, fullDeck, legalActions, seatOf } from '../src/index.js';
import { seededRandom } from './dealer.js';
import { CONFIG, type Harness, setup } from './harness.js';
import { Mental, backend } from './mental.js';

/**
 * The table protocol: every record's meaning for the game. Tables are mental poker tables (the only
 * kind): cards are dealt from players' keys, proven shuffles and proven shares (see mental.test.ts for
 * the cryptography's own cases).
 */

const total = (ps: ProtocolState) => {
  let sum = 0;
  for (const p of ps.table.seats) if (p) sum += p.stack;
  for (const p of ps.table.hand?.players ?? []) if (p && ps.table.hand!.phase !== 'COMPLETE') sum += p.committed;
  return sum;
};

const outcome = (r: Awaited<ReturnType<Harness['send']>>) => (r.kind === 'applied' ? r.outcome : r.kind);

/** Answer every crypto obligation honestly until it's someone's turn to bet. */
const toTurn = (h: Harness) => new Mental(h).until('turn');

/** Everyone to act folds until the hand is over (crypto answered along the way). */
async function foldOut(h: Harness) {
  await new Mental(h).playHand(() => ({ kind: 'fold' }));
}

describe('protocol', () => {
  it('creates a mental poker table, seats players and deals the first hand', async () => {
    const h = await setup(3);
    expect(h.ps.host).toBe(h.pub('p0'));
    expect(h.ps.relayPub).toBe(h.relay.key.pub);
    expect(h.ps.pubs.slice(0, 3)).toEqual(['p0', 'p1', 'p2'].map((n) => h.pub(n)));
    expect(h.ps.wait).toMatchObject({ kind: 'start', hand: 1 });
    await toTurn(h);
    const hand = h.ps.table.hand!;
    expect(hand.phase).toBe('BET');
    // Hole cards never appear in the shared state: only their owners can open them.
    expect(hand.players.filter(Boolean).every((p) => p!.hole === null)).toBe(true);
    expect(h.ps.wait).toMatchObject({ kind: 'turn', seat: hand.toAct });
  });

  it('a table that is not a mental poker table is never created', async () => {
    const { Harness } = await import('./harness.js');
    const h = await Harness.create('plain', backend);
    const r = await h.send('p0', 'CREATE', { name: 'Plain', config: CONFIG, relayPub: h.relay.key.pub } as never);
    expect(outcome(r)).toBe('IGNORE');
    expect(h.ps.host).toBeNull();
  });

  it('a deck sent in the clear is never accepted: only proven shuffle passes', async () => {
    const h = await setup(3);
    await new Mental(h).until('pass');
    const w = h.ps.wait!;
    if (w.kind !== 'pass') throw new Error('expected a pass');
    const plain = await h.send(`p${w.seat}`, 'SHUFFLE', { deck: fullDeck() } as never);
    expect(outcome(plain)).not.toBe('APPLY');
    expect(h.ps.table.hand?.phase ?? 'none').not.toBe('BET');
  });

  it('ignores actions out of turn, stale actions and strangers', async () => {
    const h = await setup(3);
    await toTurn(h);
    const toAct = h.ps.table.hand!.toAct!;
    expect(outcome(await h.send(`p${(toAct + 1) % 3}`, 'ACT', { action: { kind: 'call' } }))).toBe('IGNORE');
    expect(outcome(await h.send(`p${toAct}`, 'ACT', { action: { kind: 'call' } }, { base: h.client.chain.hashAt(0) }))).toBe('IGNORE');
    expect(outcome(await h.send('stranger', 'ACT', { action: { kind: 'call' } }))).toBe('IGNORE');
    expect(outcome(await h.send(`p${toAct}`, 'ACT', { action: { kind: 'call' } }))).toBe('APPLY');
  });

  it('times out only on a record at or past the deadline, then ignores the late action', async () => {
    const h = await setup(3);
    await toTurn(h);
    const w = h.ps.wait!;
    if (w.kind !== 'turn') throw new Error('expected a turn');
    h.relay.now = w.deadline - 1;
    await h.tick();
    expect(h.ps.wait!.key).toBe(w.key); // too early: nothing changes
    h.relay.now = w.deadline;
    const late = await h.send(`p${w.seat}`, 'ACT', { action: { kind: 'raise', to: 100 } }, { base: w.anchorHash });
    expect(outcome(late)).toBe('IGNORE');
    expect(h.ps.table.hand!.players[w.seat]!.folded).toBe(true); // timed out facing the big blind
  });

  it('ready check: the next hand waits for every player, and the host can deal without the rest', async () => {
    const h = await setup(3, 'tbl', { readyCheck: true });
    expect(h.ps.readyCheck).toBe(true);
    // The first hand starts after the host's START, as usual.
    expect(h.ps.wait).toMatchObject({ kind: 'start', hand: 1 });
    expect(outcome(await h.send('p1', 'READY', { hand: 2 }))).toBe('IGNORE'); // not between hands
    await foldOut(h);
    expect(h.ps.table.hand!.phase).toBe('COMPLETE');
    // Between hands: no next hand until everyone is ready.
    expect(h.ps.wait).toBeNull();
    expect(outcome(await h.send('p0', 'READY', { hand: 3 }))).toBe('IGNORE'); // wrong hand
    expect(outcome(await h.send('p0', 'READY', { hand: 2 }))).toBe('APPLY');
    expect(outcome(await h.send('p0', 'READY', { hand: 2 }))).toBe('IGNORE'); // already
    expect(outcome(await h.send('p1', 'READY', { hand: 2 }))).toBe('APPLY');
    expect(h.ps.wait).toBeNull();
    // Only the host may deal without p2, and only with two ready.
    expect(outcome(await h.send('p1', 'DEAL_NOW', {}))).toBe('IGNORE');
    expect(outcome(await h.send('p2', 'READY', { hand: 2 }))).toBe('APPLY');
    expect(h.ps.wait).toMatchObject({ kind: 'start', hand: 2 });
    await toTurn(h);
    expect(h.ps.ready).toEqual([]);
    await foldOut(h);
    // Hand 3: p2 is away. The host deals without them: they are sat out, and the hand goes ahead.
    await h.send('p0', 'READY', { hand: 3 });
    expect(outcome(await h.send('p0', 'DEAL_NOW', {}))).toBe('IGNORE'); // only one ready
    await h.send('p1', 'READY', { hand: 3 });
    expect(outcome(await h.send('p0', 'DEAL_NOW', {}))).toBe('APPLY');
    expect(h.ps.table.seats[2]!.sittingOut).toBe(true);
    expect(h.ps.wait).toMatchObject({ kind: 'start', hand: 3 });
    await toTurn(h);
    expect(h.ps.table.hand!.players[2]).toBeNull();
  });

  it('ready check: a player can take back their ready before the next hand is dealt', async () => {
    const h = await setup(2, 'tbl', { readyCheck: true });
    await foldOut(h);
    expect(outcome(await h.send('p0', 'UNREADY', { hand: 2 }))).toBe('IGNORE'); // wasn't ready
    await h.send('p0', 'READY', { hand: 2 });
    await h.send('p1', 'READY', { hand: 2 });
    // Everyone ready: the deal is due...
    expect(h.ps.wait).toMatchObject({ kind: 'start', hand: 2 });
    // ...until one takes it back: nothing is dealt, and they're waited for again.
    expect(outcome(await h.send('p1', 'UNREADY', { hand: 3 }))).toBe('IGNORE'); // the wrong hand
    expect(outcome(await h.send('p1', 'UNREADY', { hand: 2 }))).toBe('APPLY');
    expect(h.ps.ready).toEqual([h.pub('p0')]);
    expect(h.ps.wait).toBeNull();
    // Ready again: the deal is due again, and goes ahead.
    await h.send('p1', 'READY', { hand: 2 });
    expect(h.ps.wait).toMatchObject({ kind: 'start', hand: 2 });
    await toTurn(h);
    // Not during a hand.
    expect(outcome(await h.send('p0', 'UNREADY', { hand: 3 }))).toBe('IGNORE');
  });

  it('without the ready check, READY is ignored and hands follow on', async () => {
    const h = await setup(2);
    await foldOut(h);
    expect(outcome(await h.send('p0', 'READY', { hand: 2 }))).toBe('IGNORE');
    expect(h.ps.wait).toMatchObject({ kind: 'start', hand: 2 });
  });

  it('folds for a player who leaves, and frees their seat after the hand', async () => {
    const h = await setup(3);
    await toTurn(h);
    const leaver = [0, 1, 2].find((s) => s !== h.ps.table.hand!.toAct)!;
    await h.send(`p${leaver}`, 'LEAVE', {});
    expect(seatOf(h.ps, h.pub(`p${leaver}`))).toBe(leaver);
    await new Mental(h).playHand();
    expect(h.ps.table.hand!.players[leaver]!.folded).toBe(true);
    expect(h.ps.table.seats[leaver]).toBeNull();
    expect(seatOf(h.ps, h.pub(`p${leaver}`))).toBeNull();
  });

  it('random sessions conserve chips, and another client replaying the log agrees', async () => {
    for (let seed = 1; seed <= 3; seed++) {
      const players = 2 + (seed % 3);
      const h = await setup(players);
      const m = new Mental(h);
      const random = seededRandom(seed);
      const start = total(h.ps);
      let hands = 0;
      for (let step = 0; step < 3000 && hands < 6; step++) {
        const w = h.ps.wait;
        if (!w) {
          for (const [s, p] of h.ps.table.seats.entries()) {
            if (p && p.stack === 0) await h.send(`p${s}`, 'REBUY', {});
            if (p?.sittingOut) await h.send(`p${s}`, 'BACK', {});
          }
          if (!h.ps.wait) break;
          continue;
        }
        if (w.kind !== 'turn') {
          // Crypto obligations are met honestly (their failures are mental.test.ts's).
          if (w.kind === 'start') hands++;
          await m.step();
          continue;
        }
        const roll = random(100);
        const name = `p${w.seat}`;
        if (roll < 4) {
          h.relay.now = w.deadline;
          await h.tick();
        } else if (roll < 6) {
          await h.send(name, 'ACT', { action: { kind: 'fold' } }, { base: h.client.chain.hashAt(0) }); // stale
        } else {
          const legal = legalActions(h.ps.table, w.seat)!;
          const action =
            roll < 20
              ? { kind: 'fold' as const }
              : roll < 35 && legal.canBetOrRaise
                ? { kind: legal.isBet ? ('bet' as const) : ('raise' as const), to: legal.minTo }
                : roll < 38
                  ? { kind: 'allin' as const }
                  : legal.canCheck
                    ? { kind: 'check' as const }
                    : { kind: 'call' as const };
          await h.send(name, 'ACT', { action });
        }
        h.relay.now += 500;
      }
      expect(hands).toBeGreaterThan(3);
      const appliedRebuys = h.outcomes.filter((o, i) => o === 'APPLY' && h.relay.records[i]!.env?.type === 'REBUY').length;
      expect(total(h.ps)).toBe(start + appliedRebuys * CONFIG.startingStack);
      // Another client replaying the same records (checking every proof) reaches the same state.
      const other = new TableSession('tbl', backend);
      for (const r of h.relay.records) await other.ingest(r);
      expect(other.ps).toEqual(h.ps);
      // Every finished hand has a record, chained to the one before.
      const hrs = h.ps.handRecords;
      hrs.forEach((hr, i) => expect(hr.record.prev).toBe(i === 0 ? '' : hrs[i - 1]!.hash));
    }
  }, 120_000);
});
