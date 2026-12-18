import { describe, expect, it } from 'vitest';
import {
  type Bodies,
  type RelayRecord,
  type SessionFile,
  TableSession,
  canonicalize,
  checkResume,
  hashOf,
  legalActions,
  newSigner,
  recordHash,
  resumeFrom,
  signRecord,
  verifySession,
  RULES_VERSION,
} from '../src/index.js';
import { CONFIG, type Harness, nameOf, setup } from './harness.js';
import { Mental, backend } from './mental.js';
import { seededRandom } from './dealer.js';

/** Play `hands` complete mental poker hands, everyone calling or checking, with receipts signed. */
async function play(h: Harness, hands: number) {
  const m = new Mental(h);
  for (let n = 0; n < hands; n++) {
    await m.playHand((seat) => {
      h.relay.now += 300;
      return legalActions(h.ps.table, seat)!.canCheck ? { kind: 'check' } : { kind: 'call' };
    });
    const hr = h.ps.handRecords.at(-1)!;
    for (const s of hr.record.stacks) {
      await h.send(nameOf(h, s.pub), 'SIGN_HAND', { hand: hr.record.hand, hash: hr.hash });
    }
  }
}

function exported(h: Harness): SessionFile {
  return h.client.export();
}

describe('record chain (M3)', () => {
  it('an honest session verifies, with every hand signed by every player', async () => {
    const h = await setup(3);
    await play(h, 3);
    const report = await verifySession(exported(h), backend);
    expect(report.error).toBeNull();
    expect(report.ok).toBe(true);
    expect(report.hands.map((x) => [x.hand, x.signed, x.players])).toEqual([
      [1, 3, 3],
      [2, 3, 3],
      [3, 3, 3],
    ]);
    expect(report.stacks.reduce((s, p) => s + p.stack, 0)).toBe(3 * CONFIG.startingStack);
  }, 60_000);

  it('any changed byte in an exported session fails verification', async () => {
    const h = await setup(2);
    await play(h, 1);
    const text = JSON.stringify(exported(h));
    const random = seededRandom(42);
    let tried = 0;
    for (let i = 0; i < 400; i++) {
      const at = random(text.length);
      const c = text[at]!;
      // Change one character to another that keeps the JSON parseable where possible.
      const swap = /[0-9]/.test(c) ? String((Number(c) + 1 + random(8)) % 10) : /[a-z]/i.test(c) ? (c === 'a' ? 'b' : 'a') : null;
      if (swap === null) continue;
      const mutated = text.slice(0, at) + swap + text.slice(at + 1);
      let file: SessionFile;
      try {
        file = JSON.parse(mutated);
      } catch {
        continue; // not even JSON: fails trivially
      }
      tried++;
      const report = await verifySession(file, backend);
      expect(report.ok, `byte ${at} (${c}→${swap}) still verified`).toBe(false);
    }
    expect(tried).toBeGreaterThan(200);
  }, 180_000);

  it('a seat that signs two different actions for one decision is faulted', async () => {
    const h = await setup(3);
    await new Mental(h).until('turn');
    const w = h.ps.wait!;
    if (w.kind !== 'turn') throw new Error('expected a turn');
    const cheat = `p${w.seat}`;
    const callFirst = await h.envelope(cheat, 'ACT', { action: { kind: 'call' } });
    const foldSecond = await h.envelope(cheat, 'ACT', { action: { kind: 'fold' } });
    const a = await h.deliver(callFirst);
    expect(a.kind === 'applied' && a.outcome).toBe('APPLY');
    const b = await h.deliver(foldSecond);
    expect(b.kind === 'applied' && b.outcome).toBe('FAULT');
    const result = h.ps.table.hand!.result!;
    expect(result.outcome).toBe('FORFEIT');
    expect(result.faultSeats).toEqual([w.seat]);
    // An exact repeat is harmless.
    const again = await h.deliver(callFirst);
    expect(again.kind === 'applied' && again.outcome).toBe('IGNORE');
  });

  it('the relay cannot inject or alter a move', async () => {
    const h = await setup(2);
    await new Mental(h).until('turn');
    const w = h.ps.wait!;
    if (w.kind !== 'turn') throw new Error('expected a turn');
    const real = await h.envelope(`p${w.seat}`, 'ACT', { action: { kind: 'call' } });

    // Altered: the relay turns a call into an all-in, keeping the player's signature.
    const altered = { ...real, body: { action: { kind: 'allin' as const } } };
    const client = new TableSession('tbl', backend);
    for (const r of h.relay.records) await client.ingest(r);
    const forged = await signRecord(h.relay.key, {
      table: 'tbl',
      seq: h.relay.records.length,
      prev: h.relay.lastHash,
      ts: h.relay.now,
      kind: 'env',
      env: altered,
    });
    const r = await client.ingest(forged);
    expect(r.kind).toBe('halted');
    if (r.kind === 'halted') expect(r.halt.reason).toMatch(/seat signature/);
    // The hand in progress is void: everyone gets their chips back.
    expect(client.ps.table.hand!.result!.outcome).toBe('VOID');
    expect(client.ps.halted).not.toBeNull();

    // Injected: a move signed by a key the relay made up, claiming the player's identity.
    const fake = await newSigner();
    const injected = { ...real, sig: (await fake.sign(new TextEncoder().encode(canonicalize({ ...real, sig: undefined })))) };
    const client2 = new TableSession('tbl', backend);
    for (const rec of h.relay.records) await client2.ingest(rec);
    const rec2 = await signRecord(h.relay.key, { table: 'tbl', seq: h.relay.records.length, prev: h.relay.lastHash, ts: h.relay.now, kind: 'env', env: injected });
    expect((await client2.ingest(rec2)).kind).toBe('halted');
  });

  it('halts on a broken link, time going backwards, or another relay key', async () => {
    const h = await setup(2);
    const base = { table: 'tbl', seq: h.relay.records.length, kind: 'tick' as const };
    const fresh = async () => {
      const c = new TableSession('tbl', backend);
      for (const r of h.relay.records) await c.ingest(r);
      return c;
    };
    const badLink = await signRecord(h.relay.key, { ...base, prev: 'x', ts: h.relay.now });
    expect((await (await fresh()).ingest(badLink)).kind).toBe('halted');
    const backwards = await signRecord(h.relay.key, { ...base, prev: h.relay.lastHash, ts: 1 });
    expect((await (await fresh()).ingest(backwards)).kind).toBe('halted');
    const other = await signRecord(await newSigner(), { ...base, prev: h.relay.lastHash, ts: h.relay.now });
    expect((await (await fresh()).ingest(other)).kind).toBe('halted');
  });

  it('a relay that shows two players different histories is caught, with proof', async () => {
    const h = await setup(2);
    // The relay forks after the setup: Alice's branch gets a SIT_OUT from p1, Bob's branch a tick.
    const alice = new TableSession('tbl', backend);
    const bob = new TableSession('tbl', backend);
    for (const r of h.relay.records) {
      await alice.ingest(r);
      await bob.ingest(r);
    }
    const seq = h.relay.records.length;
    const prev = h.relay.lastHash;
    const sitOut = await h.envelope('p1', 'SIT_OUT', {});
    const branchA = await signRecord(h.relay.key, { table: 'tbl', seq, prev, ts: h.relay.now, kind: 'env', env: sitOut });
    const branchB = await signRecord(h.relay.key, { table: 'tbl', seq, prev, ts: h.relay.now, kind: 'tick' });
    expect((await alice.ingest(branchA)).kind).toBe('applied');
    expect((await bob.ingest(branchB)).kind).toBe('applied');
    // Bob sends a move built on his branch; the relay passes it on to Alice's branch.
    const bobMsg = await h.envelope('p0', 'BACK', {}, { base: recordHash(branchB) });
    const toAlice = await signRecord(h.relay.key, {
      table: 'tbl',
      seq: seq + 1,
      prev: recordHash(branchA),
      ts: h.relay.now,
      kind: 'env',
      env: bobMsg,
    });
    const r = await alice.ingest(toAlice);
    expect(r.kind).toBe('missingBase');
    // Alice asks the relay for that base; whatever it answers, she halts.
    const caught = await alice.resolve(toAlice, branchB);
    expect(caught.kind).toBe('halted');
    if (caught.kind !== 'halted') return;
    expect(caught.halt.reason).toMatch(/fork/);
    // The proof: two records, both signed by the relay, for the same place in the chain.
    const [mine, theirs] = caught.halt.evidence as RelayRecord[];
    expect(mine!.seq).toBe(theirs!.seq);
    expect(recordHash(mine!)).not.toBe(recordHash(theirs!));
    // If the relay won't produce the base at all, she halts too.
    const carol = new TableSession('tbl', backend);
    for (const rec of [...h.relay.records, branchA]) await carol.ingest(rec);
    expect((await carol.ingest(toAlice)).kind).toBe('missingBase');
    expect((await carol.resolve(toAlice, null)).kind).toBe('halted');
  });

  it('a new table resumes from an exported hand record', async () => {
    const h = await setup(3);
    await play(h, 2);
    // Make the stacks uneven so the resume is visible.
    const before = Object.fromEntries(h.ps.handRecords.at(-1)!.record.stacks.map((s) => [s.pub, s.stack]));
    const resume = await resumeFrom(exported(h), backend);
    expect(resume.record.hand).toBe(2);
    expect(await checkResume(resume)).toEqual({ valid: 3, total: 3 });

    // Same players, a new table on another relay.
    const { Harness } = await import('./harness.js');
    const h2 = await Harness.create('tbl2', backend);
    for (const name of ['p0', 'p1', 'p2']) h2.keys.set(name, h.keys.get(name)!);
    await h2.send('p0', 'CREATE', { name: 'Again', config: CONFIG, relayPub: h2.relay.key.pub, cards: 'mental', rules: RULES_VERSION, resume });
    // They sit in different seats this time; stacks follow the keys.
    await h2.send('p2', 'JOIN', { name: 'Two', seat: 0 });
    await h2.send('p0', 'JOIN', { name: 'Zero', seat: 4 });
    await h2.send('p1', 'JOIN', { name: 'One', seat: 2 });
    expect(h2.ps.table.seats[0]!.stack).toBe(before[h.pub('p2')]);
    expect(h2.ps.table.seats[4]!.stack).toBe(before[h.pub('p0')]);
    expect(h2.ps.table.seats[2]!.stack).toBe(before[h.pub('p1')]);
    // A newcomer gets the ordinary buy-in.
    await h2.send('p9', 'JOIN', { name: 'New', seat: 1 });
    expect(h2.ps.table.seats[1]!.stack).toBe(CONFIG.startingStack);
    // Hands continue the numbering, and the hand chain links to the old session.
    expect(h2.ps.table.handNumber).toBe(2);
    expect(h2.ps.lastHandHash).toBe(hashOf(resume.record));
    await h2.send('p0', 'START', {});
    expect(h2.ps.wait).toMatchObject({ kind: 'start', hand: 3 });
    // And the new session verifies, reporting the resume's receipts.
    const report = await verifySession(h2.client.export(), backend);
    expect(report.ok).toBe(true);
    expect(report.resume).toEqual({ valid: 3, total: 3 });
  });

  it('receipts for a different record are ignored and never change results', async () => {
    const h = await setup(2);
    await play(h, 1);
    const hr = h.ps.handRecords[0]!;
    const before = JSON.stringify(h.ps.table);
    const r = await h.send('p0', 'SIGN_HAND', { hand: hr.record.hand, hash: 'not-the-hash' } as Bodies['SIGN_HAND']);
    expect(r.kind === 'applied' && r.outcome).toBe('FAULT'); // p0 already signed the real one: equivocation
    expect(JSON.stringify(h.ps.table.hand!.result)).toBe(JSON.stringify(JSON.parse(before).hand.result));
  });
});

describe('halt proofs', () => {
  it('a fork proof checks out offline; a doctored one does not', async () => {
    const { checkHaltProof } = await import('../src/index.js');
    const h = await setup(2);
    const a = new TableSession('tbl', backend);
    for (const r of h.relay.records) await a.ingest(r);
    const seq = h.relay.records.length;
    const one = await signRecord(h.relay.key, { table: 'tbl', seq, prev: h.relay.lastHash, ts: h.relay.now, kind: 'tick' });
    const two = await signRecord(h.relay.key, { table: 'tbl', seq, prev: h.relay.lastHash, ts: h.relay.now + 1, kind: 'tick' });
    await a.ingest(one);
    const r = await a.ingest(two);
    expect(r.kind).toBe('halted');
    if (r.kind !== 'halted') return;
    expect(await checkHaltProof(r.halt)).toMatchObject({ proven: true });
    const doctored = { ...r.halt, evidence: [one, { ...two, ts: two.ts + 5 }] };
    expect(await checkHaltProof(doctored)).toMatchObject({ proven: false });
  });
});
