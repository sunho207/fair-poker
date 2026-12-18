import { describe, expect, it } from 'vitest';
import {
  type Bodies,
  type MsgType,
  type Signer,
  Chain,
  DEFAULT_CONFIG,
  PROTOCOL_VERSION,
  newSigner,
  recordHash,
  signEnvelope,
} from '@fairpoker/core';
import { RelayCore, TICK_INTERVAL_MS, parseFrame } from '../src/core';

async function relay(clock: () => number = Date.now) {
  return new RelayCore('t', await newSigner(), [], clock);
}

function env<T extends MsgType>(signer: Signer, type: T, body: Bodies[T], base: string, table = 't') {
  return signEnvelope(signer, { v: PROTOCOL_VERSION, table, hand: 0, base, type, body });
}

async function create(core: RelayCore, host: Signer) {
  const r = await core.accept(await env(host, 'CREATE', { name: 'x', config: DEFAULT_CONFIG, relayPub: core.relayPub, cards: 'mental' }, ''));
  if (!('rec' in r)) throw new Error(r.reject);
  return r.rec;
}

describe('relay core', () => {
  it('sequences, links and countersigns envelopes, with time that never goes back', async () => {
    let clock = 1000;
    const core = await relay(() => clock);
    const alice = await newSigner();
    const first = await create(core, alice);
    expect(first).toMatchObject({ seq: 0, prev: '', ts: 1000, kind: 'env' });
    clock = 500; // the wall clock jumps back
    const r = await core.accept(await env(alice, 'JOIN', { name: 'A', seat: 0 }, recordHash(first)));
    expect(r).toMatchObject({ rec: { seq: 1, ts: 1000, prev: recordHash(first) } });
    // A client accepts the relay's records.
    const chain = new Chain('t');
    for (const rec of core.backlog(0)) expect(await chain.append(rec)).toMatchObject({ ok: true });
    expect(core.get(recordHash(first))).toEqual(first);
    expect(core.get('nope')).toBeNull();
  });

  it('checks structure and signatures, never game rules', async () => {
    const core = await relay();
    const a = await newSigner();
    expect(await core.accept(await env(a, 'JOIN', { name: 'A', seat: 0 }, ''))).toEqual({ reject: 'no such table' });
    expect(await core.accept(await env(a, 'CREATE', { name: 'x', config: DEFAULT_CONFIG, relayPub: 'someone-else', cards: 'mental' }, ''))).toEqual({
      reject: 'CREATE names another relay key',
    });
    const first = await create(core, a);
    const base = recordHash(first);
    expect(await core.accept(await env(a, 'CREATE', { name: 'x', config: DEFAULT_CONFIG, relayPub: core.relayPub, cards: 'mental' }, ''))).toEqual({ reject: 'table exists' });
    expect(await core.accept(await env(a, 'JOIN', { name: 'A', seat: 0 }, base, 'x'))).toEqual({ reject: 'wrong table' });
    expect(await core.accept(await env(a, 'JOIN', { name: 'A', seat: 0 }, 'unknown'))).toEqual({ reject: 'base names no record of this table' });
    const tampered = { ...(await env(a, 'JOIN', { name: 'A', seat: 0 }, base)), body: { name: 'B', seat: 0 } };
    expect(await core.accept(tampered)).toEqual({ reject: 'bad signature' });
    // Game rules are the clients' business: an absurd raise still becomes a record.
    expect('rec' in (await core.accept(await env(a, 'ACT', { action: { kind: 'raise', to: 1e9 } }, base)))).toBe(true);
  });

  it('gives concurrent envelopes distinct seqs', async () => {
    const core = await relay();
    const a = await newSigner();
    const first = await create(core, a);
    const results = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => core.accept(await env(a, 'JOIN', { name: `P${i}`, seat: i }, recordHash(first)))),
    );
    const seqs = results.map((r) => ('rec' in r ? r.rec.seq : -1)).sort((x, y) => x - y);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const chain = new Chain('t');
    for (const rec of core.backlog(0)) expect('ok' in (await chain.append(rec))).toBe(true);
  });

  it('rate-limits ticks', async () => {
    let clock = 0;
    const core = await relay(() => clock);
    expect(await core.tick()).toBeNull(); // no table yet
    await create(core, await newSigner());
    expect(await core.tick()).not.toBeNull();
    clock += TICK_INTERVAL_MS - 1;
    expect(await core.tick()).toBeNull();
    clock += 1;
    expect(await core.tick()).toMatchObject({ kind: 'tick', seq: 2 });
  });

  it('parses frames defensively', () => {
    expect(parseFrame('nope')).toEqual({ error: 'not JSON' });
    expect(parseFrame(JSON.stringify({ t: 'hello', pub: 'short' }))).toEqual({ error: 'bad key' });
    expect(parseFrame('x'.repeat(70_000))).toEqual({ error: 'frame too large' });
    expect(parseFrame(JSON.stringify({ t: 'get', hash: 'abc' }))).toEqual({ t: 'get', hash: 'abc' });
  });
});

describe('archiveName', () => {
  it('starts with the table name', async () => {
    const { archiveName } = await import('../src/core');
    const core = await relay();
    const host = await newSigner();
    await core.accept(await env(host, 'CREATE', { name: 'Friday Night Poker!', config: DEFAULT_CONFIG, relayPub: core.relayPub, cards: 'mental' }, ''));
    expect(archiveName(core.records, 't')).toBe('friday-night-poker');
  });


  it('falls back to the default table name', async () => {
    const { archiveName } = await import('../src/core');
    const core = await relay();
    await core.accept(await env(await newSigner(), 'CREATE', { name: '', config: DEFAULT_CONFIG, relayPub: core.relayPub, cards: 'mental' }, ''));
    expect(archiveName(core.records, 't')).toBe('poker-night');
  });
});
