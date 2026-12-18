import { describe, expect, it } from 'vitest';
import { readyNode, shuffleApi } from '@fairpoker/shuffle-wasm/node';
import { type Checkpoint, TableSession, legalActions } from '../src/index.js';
import { setup } from './harness.js';
import { Mental } from './mental.js';

/**
 * A browser saves a checkpoint between hands, and after a reload picks up from it instead of
 * replaying the whole session. It must end exactly where a full replay would.
 */

readyNode();
const call = (h: Awaited<ReturnType<typeof setup>>) => (s: number) => (legalActions(h.ps.table, s)!.canCheck ? { kind: 'check' as const } : { kind: 'call' as const });

describe('checkpoints', () => {
  it('restoring and then taking the rest of the records ends where a full replay does', async () => {
    const h = await setup(3);
    const m = new Mental(h);
    await m.playHand(call(h));
    await m.playHand(call(h));
    const cp = structuredClone(h.client.checkpoint()!);
    expect(cp).not.toBeNull();
    await m.playHand(call(h));
    await m.until('turn'); // and into the next hand

    // Mid-hand: no checkpoint.
    expect(h.client.checkpoint()).toBeNull();

    const all = h.client.export().records;
    const s = new TableSession(h.ps.tableId, shuffleApi);
    expect(s.restore(cp, all.slice(0, cp.seq))).toBe(true);
    for (const r of all.slice(cp.seq)) expect((await s.ingest(r)).kind).toBe('applied');
    expect(s.ps).toEqual(h.ps);
    expect(s.chain.lastHash).toBe(h.client.chain.lastHash);
    expect(s.export()).toEqual(h.client.export());
  }, 120_000);

  it('a checkpoint that does not fit its records, this table or these rules is refused, changing nothing', async () => {
    const h = await setup(2);
    const m = new Mental(h);
    await m.playHand(call(h));
    const cp = h.client.checkpoint()!;
    const recs = h.client.export().records.slice(0, cp.seq);
    const fresh = () => new TableSession(h.ps.tableId, shuffleApi);
    const refused = (c: Checkpoint, r = recs) => {
      const s = fresh();
      expect(s.restore(c, r)).toBe(false);
      expect(s.chain.length).toBe(0);
      expect(s.ps.lastSeq).toBe(-1);
    };
    refused({ ...cp, rules: cp.rules - 1 });
    refused({ ...cp, v: 0 });
    refused({ ...cp, table: 'other' });
    refused({ ...cp, lastHash: 'x' });
    refused(cp, recs.slice(0, -1));
    // A record changed on disk: its hash no longer matches the next record's link.
    const tampered = structuredClone(recs);
    tampered[3] = { ...tampered[3]!, ts: tampered[3]!.ts + 1 };
    refused(cp, tampered);
    // A record dropped from the middle.
    refused({ ...cp, seq: cp.seq - 1 }, [...recs.slice(0, 2), ...recs.slice(3)]);
    // And the real thing works.
    expect(fresh().restore(cp, recs)).toBe(true);
  }, 120_000);
});
