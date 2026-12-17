import { describe, expect, it } from 'vitest';
import { type Action, type SessionFile, handInProgress, ledgerNet, legalActions, RULES_VERSION, signRecord, streetPositions, streetsStillOwed, verifySession } from '../src/index.js';
import { shuffleApi } from '@fairpoker/shuffle-wasm/node';
import { seededRandom } from './dealer.js';
import { CONFIG, Harness, setup } from './harness.js';
import { Mental } from './mental.js';

/**
 * Money under stress: random games with real cryptography, where players do everything that can go
 * wrong. They time out at every kind of deadline, send bad shares, equivocate, fold and vanish, leave
 * mid-hand, join late, rebuy, sit out, move to new devices, and the host ends the game. After every
 * single record the money must add up, and at the end the whole game must verify and the payments
 * must settle everyone exactly.
 */

const SEEDS = Number(process.env.MONEY_SEEDS) || 8;

function check(h: Harness, where: string) {
  const ps = h.ps;
  const t = ps.table;
  const hand = t.hand;
  const live = hand && handInProgress(t);
  const inPot = live ? hand.players.reduce((n, p) => n + (p?.committed ?? 0), 0) : 0;
  const entries = Object.values(ps.ledger);
  const bought = entries.reduce((n, e) => n + e.bought, 0);
  const cashed = entries.reduce((n, e) => n + e.cashed, 0);
  const onTable = t.seats.reduce((n, p) => n + (p?.stack ?? 0), 0);
  // Every chip bought in is on the table, in the pot, or cashed out.
  expect(onTable + inPot + cashed, `${where}: chips on table + pot + cashed out = bought in`).toBe(bought);
  // The ledger agrees with the table, seat by seat; nobody unseated holds chips.
  t.seats.forEach((p, seat) => {
    const pub = ps.pubs[seat];
    if (!p) {
      expect(pub, `${where}: empty seat ${seat} has a key`).toBeNull();
      return;
    }
    expect(p.stack, `${where}: seat ${seat} stack`).toBeGreaterThanOrEqual(0);
    expect(pub, `${where}: seated ${seat} has no key`).toBeTruthy();
    expect(ps.ledger[pub!]?.stack, `${where}: ledger stack for seat ${seat}`).toBe(p.stack);
  });
  for (const [pub, e] of Object.entries(ps.ledger)) {
    if (!ps.pubs.includes(pub)) expect(e.stack, `${where}: ${e.name} is gone but has chips in the ledger`).toBe(0);
    expect(e.cashed).toBeGreaterThanOrEqual(0);
  }
  if (hand?.result) expect(hand.result.net.reduce((a, b) => a + b, 0), `${where}: hand ${hand.number} nets`).toBe(0);
  if (live) for (const p of hand.players) if (p) expect(p.committed).toBeGreaterThanOrEqual(0);
}

async function game(seed: number) {
  const r = seededRandom(seed);
  const chance = (pct: number) => r(1000) < pct * 10;
  const players = 2 + (seed % 4);
  const h = await setup(players);
  const m = new Mental(h);
  let guests = 0;
  let hands = 0;
  let records = 0;
  const events: Record<string, number> = {};
  const note = (k: string) => (events[k] = (events[k] ?? 0) + 1);
  const send = async (...a: Parameters<Harness['send']>) => {
    const res = await h.send(...a);
    records++;
    check(h, `seed ${seed}, record ${records} (${a[1]} from ${a[0]})`);
    return res;
  };
  const timeout = async () => {
    const w = h.ps.wait!;
    h.relay.now = Math.max(h.relay.now, w.deadline);
    await h.tick();
    records++;
    check(h, `seed ${seed}, record ${records} (tick past ${w.kind})`);
  };
  const seated = () => h.ps.pubs.flatMap((p, s) => (p ? [s] : []));
  const empty = () => h.ps.pubs.flatMap((p, s) => (!p && !h.ps.table.seats[s] ? [s] : []));
  const host = () => h.ps.pubs.indexOf(h.ps.host);

  /** Something a player does that isn't an answer to the wait. */
  async function social() {
    const roll = r(7);
    const others = seated().filter((s) => s !== host());
    if (roll === 0 && others.length) {
      note('leave');
      await send(m.name(others[r(others.length)]!), 'LEAVE', {});
    } else if (roll === 1 && empty().length) {
      note('join');
      const seat = empty()[r(empty().length)]!;
      await send(`g${++guests}`, 'JOIN', { name: `Guest ${guests}`, seat });
    } else if (roll === 2 && seated().length) {
      note('sit out');
      await send(m.name(seated()[r(seated().length)]!), 'SIT_OUT', {});
    } else if (roll === 3 && seated().length) {
      note('back');
      await send(m.name(seated()[r(seated().length)]!), 'BACK', {});
    } else if (roll === 4 && seated().length) {
      note('rebuy');
      await send(m.name(seated()[r(seated().length)]!), 'REBUY', {});
    } else if (roll === 5 && others.length) {
      note('move seat');
      const seat = others[r(others.length)]!;
      const phone = `g${++guests}`;
      await send(phone, 'MOVE_SEAT', { seat });
      await send(m.name(host()), 'ANSWER_MOVE', { pub: h.pub(phone), allow: chance(70) });
    } else if (roll === 6) {
      // A folded seat sends its board shares early (or a stale one is sent again).
      const t = h.ps.table;
      const mh = h.ps.mh;
      if (mh && handInProgress(t) && t.hand!.phase !== 'SHUFFLE') {
        const folded = mh.order.filter((s) => t.hand!.players[s]?.folded && h.ps.pubs[s] && streetsStillOwed(t, mh, s).length);
        const w = h.ps.wait;
        const seat = folded.find((s) => !(w?.kind === 'shares' && w.owed[s]));
        if (seat !== undefined) {
          note('fold shares');
          const positions = streetsStillOwed(t, mh, seat).flatMap((st) => streetPositions(mh.order, st)).sort((a, b) => a - b);
          await send(m.name(seat), 'FOLD_SHARES', await m.tokens(seat, positions));
        }
      }
    }
  }

  for (let step = 0; step < 6000 && hands < 14; step++) {
    if (chance(4)) await social();
    const w = h.ps.wait;
    if (!w) {
      // Between hands with nothing to wait for: bring people back, buy back in, fill seats.
      if (h.ps.ending) break;
      for (const s of seated()) {
        const p = h.ps.table.seats[s]!;
        if (p.stack === 0) await send(m.name(s), 'REBUY', {});
        if (p.sittingOut) await send(m.name(s), 'BACK', {});
      }
      if (!h.ps.wait && empty().length) await send(`g${++guests}`, 'JOIN', { name: `Guest ${guests}`, seat: empty()[0]! });
      if (!h.ps.wait) break;
      continue;
    }
    switch (w.kind) {
      case 'start':
        hands++;
        if (chance(3)) {
          note('nobody starts');
          await timeout();
        } else {
          h.relay.now = Math.max(h.relay.now, w.readyAt);
          await m.sendKey(h.ps.table.seats.findIndex((p, s) => p && !p.sittingOut && !p.leaving && p.stack > 0 && h.ps.pubs[s]));
          records++;
          check(h, `seed ${seed}, record ${records} (first hand key)`);
        }
        break;
      case 'keys':
        if (chance(3)) {
          note('missing hand key');
          await timeout();
        } else {
          await m.sendKey(w.seats[0]!);
          records++;
          check(h, `seed ${seed}, record ${records} (hand key)`);
        }
        break;
      case 'pass':
        if (chance(2)) {
          note('missing shuffle');
          await timeout();
        } else if (chance(1)) {
          note('bad shuffle');
          await send(m.name(w.seat), 'SHUFFLE', { deck: 'AAAA', proof: 'AAAA' });
        } else await send(m.name(w.seat), 'SHUFFLE', await m.pass(w.seat));
        break;
      case 'shares': {
        const [seat, positions] = Object.entries(w.owed).map(([s, p]) => [Number(s), p] as const)[r(Object.keys(w.owed).length)]!;
        const roll = r(100);
        if (roll < 4) {
          note('missing shares');
          await timeout();
        } else if (roll < 6) {
          note('bad share');
          const other = h.ps.mh!.order.find((s) => s !== seat)!;
          await send(m.name(seat), 'SHARE', await m.tokens(other, positions));
        } else {
          await send(m.name(seat), 'SHARE', await m.tokens(seat, positions));
          if (roll < 7) {
            // The same decision again, freshly signed (new proofs): equivocation.
            note('equivocation');
            await send(m.name(seat), 'SHARE', await m.tokens(seat, positions), { base: w.anchorHash });
          }
        }
        break;
      }
      case 'show': {
        const roll = r(10);
        if (roll < 6) await send(m.name(w.seat), 'SHARE', await m.tokens(w.seat, w.positions));
        else if (roll < 9) {
          note('muck');
          await send(m.name(w.seat), 'MUCK', {});
        } else {
          note('showdown timeout');
          await timeout();
        }
        break;
      }
      case 'turn': {
        const roll = r(100);
        if (roll < 5) {
          note('turn timeout');
          await timeout();
          break;
        }
        const legal = legalActions(h.ps.table, w.seat)!;
        const action: Action =
          roll < 22
            ? { kind: 'fold' }
            : roll < 40 && legal.canBetOrRaise
              ? { kind: legal.isBet ? 'bet' : 'raise', to: legal.minTo + r(Math.max(1, legal.maxTo - legal.minTo)) }
              : roll < 46
                ? { kind: 'allin' }
                : legal.canCheck
                  ? { kind: 'check' }
                  : { kind: 'call' };
        await send(m.name(w.seat), 'ACT', { action });
        break;
      }
    }
    // Late in the game the host ends it (a hand in progress is played out).
    if (hands >= 12 && !h.ps.ending && chance(20)) await send(m.name(host()), 'END', {});
  }
  // Finish: end the game and play out whatever is left honestly.
  if (!h.ps.ending) await send(m.name(host()), 'END', {});
  for (let i = 0; i < 400 && h.ps.wait; i++) {
    await m.step();
    records++;
    check(h, `seed ${seed}, finishing record ${records}`);
  }
  expect(h.ps.wait).toBeNull();

  // The whole game verifies, and its results are the ledger's.
  const report = await verifySession(h.client.export(), shuffleApi);
  expect(report.error, `seed ${seed}`).toBeNull();
  expect(report.ok).toBe(true);
  expect(report.results.reduce((n, x) => n + x.net, 0)).toBe(0);
  expect(report.results).toHaveLength(Object.keys(h.ps.ledger).length);
  for (const e of Object.values(h.ps.ledger)) {
    expect(report.results).toContainEqual({ name: e.name, bought: e.bought, ended: e.cashed + e.stack, net: ledgerNet(e) });
  }
  // Paying as told leaves everyone exactly square.
  const balance = new Map(report.results.map((x) => [x.name, x.net]));
  for (const p of report.settlement) {
    balance.set(p.from, balance.get(p.from)! + p.amount);
    balance.set(p.to, balance.get(p.to)! - p.amount);
    expect(p.amount).toBeGreaterThan(0);
  }
  for (const [name, left] of balance) expect(left, `${name} after paying up`).toBe(0);
  // Names are unique here, so results by name lose nothing.
  expect(new Set(report.results.map((x) => x.name)).size).toBe(report.results.length);
  return { hands: h.ps.handRecords.length, records, events, outcomes: h.outcomes };
}

describe('stopping mid-hand', () => {
  /** Two hands played, then a third under way with a raise in, and seat `leaver` leaving it. */
  async function midHand(leaver: number | null) {
    const h = await setup(4);
    const m = new Mental(h);
    const honest = (s: number) => (legalActions(h.ps.table, s)!.canCheck ? { kind: 'check' as const } : { kind: 'call' as const });
    await m.playHand((s) => (s === 1 ? { kind: 'fold' } : honest(s)));
    await m.playHand();
    await m.until('turn');
    const w = h.ps.wait as { seat: number };
    await h.send(m.name(w.seat), 'ACT', { action: { kind: 'raise', to: 100 } });
    if (leaver !== null) await h.send(m.name(leaver), 'LEAVE', {});
    check(h, 'mid-hand');
    return { h, m };
  }

  it('a halt voids the hand in progress, and the ledger follows: everyone has their bets back, a leaver is cashed out', async () => {
    const { h } = await midHand(3);
    const before = h.ps.table.hand!.players.map((p) => p?.startStack ?? null);
    h.client.haltOnTime('test halt', h.client.chain.records.at(-1)!);
    expect(h.ps.halted).toBe('test halt');
    check(h, 'after the halt');
    // Back to where the hand started, ledger and all.
    before.forEach((stack, seat) => {
      if (stack === null) return;
      const pub = h.pub(`p${seat}`);
      const e = h.ps.ledger[pub]!;
      expect(e.cashed + e.stack, `seat ${seat}`).toBe(stack);
    });
    expect(h.ps.table.seats[3]).toBeNull();
    expect(h.ps.ledger[h.pub('p3')]!.stack).toBe(0);
  }, 60_000);

  it('a session that proves the relay cheated mid-hand fails, but still gives the results up to the halt', async () => {
    const { h } = await midHand(null);
    const starts = h.ps.table.hand!.players.map((p, seat) => (p ? { name: h.ps.table.seats[seat]!.name, stack: p.startStack } : null));
    // The relay signs a record that goes back in time: proof it broke the rules.
    const backwards = await signRecord(h.relay.key, { table: 'tbl', seq: h.relay.records.length, kind: 'tick', prev: h.relay.lastHash, ts: 1 });
    const file: SessionFile = { ...h.client.export(), records: [...h.relay.records, backwards] };
    const report = await verifySession(file, shuffleApi);
    expect(report.ok).toBe(false);
    expect(report.halted).toBe(true);
    expect(report.error).toMatch(/record/);
    expect(report.results.reduce((n, x) => n + x.net, 0)).toBe(0);
    for (const st of starts) if (st) expect(report.results.find((x) => x.name === st.name)!.ended).toBe(st.stack);
  }, 60_000);

  it('records that end mid-hand verify with results that add up: the open hand counts as void', async () => {
    const { h } = await midHand(null);
    const report = await verifySession(h.client.export(), shuffleApi);
    expect(report.ok).toBe(true);
    expect(report.openHand).toBe(h.ps.table.hand!.number);
    expect(report.results.reduce((n, x) => n + x.net, 0)).toBe(0);
    // Each player ends with what they had when the hand began.
    for (const [seat, p] of h.ps.table.hand!.players.entries()) {
      if (!p) continue;
      const name = h.ps.table.seats[seat]!.name;
      expect(report.results.find((x) => x.name === name)!.ended).toBe(p.startStack);
    }
  }, 60_000);
});

describe('rules versions', () => {
  it('a table records its rules; a game played under other rules is not checked against these', async () => {
    const h = await Harness.create('old', shuffleApi);
    await h.send('p0', 'CREATE', { name: 'Old', config: CONFIG, relayPub: h.relay.key.pub, cards: 'mental' });
    await h.send('p0', 'JOIN', { name: 'Ava', seat: 0 });
    expect(h.ps.rules).toBe(0);
    const report = await verifySession(h.client.export(), shuffleApi);
    expect(report.ok).toBe(false);
    expect(report.error).toMatch(/rules version 0/);
    const now = await setup(2);
    expect(now.ps.rules).toBe(RULES_VERSION);
  });
});

describe('money under stress', () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}: the money adds up after every record, and the game settles exactly`, async () => {
      const g = await game(seed);
      const faults = g.outcomes.filter((o) => o.startsWith('FAULT')).length;
      console.log(`seed ${seed}: ${g.hands} hands, ${g.records} records, ${faults} faults`, JSON.stringify(g.events));
      expect(g.hands).toBeGreaterThan(3);
    }, 300_000);
  }
});
