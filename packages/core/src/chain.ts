import { type Signer, canonicalize, hashOf, signValue, utf8, verifySig } from './sig.js';
import type { Envelope } from './protocol.js';

/**
 * The record chain (spec M3): seats sign envelopes, the relay countersigns each into a record linked
 * to the one before, and every client checks every record before the game sees it.
 *
 * A record that fails a check proves the relay misbehaved, and the table halts with the evidence:
 * a bad relay signature, a broken link, time going backwards, an envelope whose seat signature
 * fails (the relay can't sign as a player, so it can't inject or alter a move), or a record built
 * on a history this client never saw (a fork).
 */

export interface SignedEnvelope extends Envelope {
  /** Ed25519 signature by `pub` over the canonical encoding of every other field. */
  sig: string;
}

export interface RelayRecord {
  table: string;
  seq: number;
  /** Hash of record seq-1; '' for seq 0. */
  prev: string;
  /** Relay time, ms. Never decreases. */
  ts: number;
  kind: 'env' | 'tick';
  env?: SignedEnvelope;
  /** The relay's Ed25519 signature over every other field. */
  rsig: string;
}

export type UnsignedRecord = Omit<RelayRecord, 'rsig'>;

/** Evidence that the relay misbehaved. Anyone can check it offline. */
export interface Halt {
  reason: string;
  /** Relay public key the evidence is signed under. */
  relayPub: string | null;
  /** Records (and envelopes) that prove it. */
  evidence: unknown[];
}

function withoutSig(env: SignedEnvelope): Envelope {
  const { sig: _sig, ...rest } = env;
  return rest;
}

function withoutRsig(rec: RelayRecord): UnsignedRecord {
  const { rsig: _rsig, ...rest } = rec;
  return rest;
}

export async function signEnvelope(signer: Signer, env: Omit<Envelope, 'pub'>): Promise<SignedEnvelope> {
  const full = { ...env, pub: signer.pub } as Envelope;
  return { ...full, sig: await signValue(signer, full) };
}

export function verifyEnvelope(env: SignedEnvelope): Promise<boolean> {
  try {
    return verifySig(env.pub, utf8(canonicalize(withoutSig(env))), env.sig);
  } catch {
    return Promise.resolve(false);
  }
}

export async function signRecord(relay: Signer, rec: UnsignedRecord): Promise<RelayRecord> {
  return { ...rec, rsig: await signValue(relay, rec) };
}

export function verifyRecordSig(relayPub: string, rec: RelayRecord): Promise<boolean> {
  try {
    return verifySig(relayPub, utf8(canonicalize(withoutRsig(rec))), rec.rsig);
  } catch {
    return Promise.resolve(false);
  }
}

/** A record's hash, which the next record's `prev` and envelopes' `base` name. */
export function recordHash(rec: RelayRecord): string {
  return hashOf(rec);
}

export type AppendResult =
  | { ok: true; hash: string }
  /** Already have this exact record (overlap after a reconnect). */
  | { dup: true }
  /** Records are missing before this one: ask the relay for the backlog. */
  | { gap: true }
  /** The envelope builds on a record this client doesn't have: ask the relay for it (`get`). */
  | { missingBase: string }
  | { halt: Halt };

/**
 * One client's copy of a table's chain. `append` checks a record against everything before it.
 * The relay's key is fixed by the table's first record (CREATE), which the host signed.
 */
export class Chain {
  readonly records: RelayRecord[] = [];
  private readonly hashes: string[] = [];
  private readonly index = new Map<string, number>();
  relayPub: string | null = null;

  constructor(readonly table: string) {}

  get lastHash(): string {
    return this.hashes.at(-1) ?? '';
  }

  get length(): number {
    return this.records.length;
  }

  has(hash: string): boolean {
    return this.index.has(hash);
  }

  hashAt(seq: number): string | undefined {
    return this.hashes[seq];
  }

  /**
   * Take back this browser's own saved copy of the chain (a checkpoint) without checking signatures
   * again: they were checked when the records first arrived. The hash links are checked (cheap: a
   * damaged or partial copy is refused), and the relay key comes from the copy's own CREATE, as in
   * `append`. Only on an empty chain. False if the copy doesn't hold together.
   */
  restore(records: readonly RelayRecord[]): boolean {
    if (this.records.length || !records.length) return false;
    const first = records[0]!;
    const pub = (first.env?.body as { relayPub?: unknown } | undefined)?.relayPub;
    if (first.kind !== 'env' || first.env?.type !== 'CREATE' || typeof pub !== 'string') return false;
    const hashes: string[] = [];
    for (const [i, rec] of records.entries()) {
      if (rec?.seq !== i || rec.table !== this.table || rec.prev !== (hashes[i - 1] ?? '')) return false;
      hashes.push(recordHash(rec));
    }
    this.relayPub = pub;
    for (const [i, rec] of records.entries()) {
      this.records.push(rec);
      this.hashes.push(hashes[i]!);
      this.index.set(hashes[i]!, i);
    }
    return true;
  }

  private halt(reason: string, ...evidence: unknown[]): { halt: Halt } {
    return { halt: { reason, relayPub: this.relayPub, evidence } };
  }

  async append(rec: RelayRecord): Promise<AppendResult> {
    if (!rec || typeof rec !== 'object' || !Number.isInteger(rec.seq)) return this.halt('malformed record', rec);
    if (rec.seq > this.records.length) return { gap: true };

    // The table's first record fixes the relay key: the host's CREATE names it, under the host's signature.
    let relayPub = this.relayPub;
    if (rec.seq === 0 && this.records.length === 0) {
      const pub = (rec.env?.body as { relayPub?: unknown } | undefined)?.relayPub;
      if (rec.kind !== 'env' || rec.env?.type !== 'CREATE' || typeof pub !== 'string') {
        return this.halt('the first record is not a CREATE naming the relay key', rec);
      }
      relayPub = pub;
    }
    if (!relayPub) return this.halt('no relay key', rec);
    if (!(await verifyRecordSig(relayPub, rec))) return this.halt('bad relay signature', rec);

    const hash = recordHash(rec);
    if (rec.seq < this.records.length) {
      // Two relay-signed records for the same place in the chain: the relay equivocated.
      return hash === this.hashes[rec.seq] ? { dup: true } : this.halt('fork: two records with the same seq', this.records[rec.seq], rec);
    }
    if (rec.table !== this.table) return this.halt('record for another table', rec);
    if (rec.prev !== this.lastHash) return this.halt('record does not link to the previous record', this.records.at(-1) ?? null, rec);
    const lastTs = this.records.at(-1)?.ts ?? 0;
    if (!Number.isSafeInteger(rec.ts) || rec.ts < lastTs) return this.halt('relay time went backwards', this.records.at(-1) ?? null, rec);
    if (rec.kind === 'env') {
      const env = rec.env;
      if (!env || !(await verifyEnvelope(env))) return this.halt('envelope with an invalid seat signature', rec);
      if (env.table !== this.table) return this.halt('envelope for another table', rec);
      if (rec.seq > 0 && !this.index.has(env.base)) return { missingBase: env.base };
    } else if (rec.kind !== 'tick' || rec.env !== undefined) {
      return this.halt('malformed record', rec);
    }

    this.relayPub = relayPub;
    this.records.push(rec);
    this.hashes.push(hash);
    this.index.set(hash, rec.seq);
    return { ok: true, hash };
  }

  /**
   * The relay's answer to `get` for an envelope's unknown base. If it is a validly signed record
   * that conflicts with ours, that is proof of a fork; anything else also halts, with the
   * envelope that referred to it.
   */
  async resolveMissingBase(pending: RelayRecord, fetched: RelayRecord | null): Promise<{ halt: Halt }> {
    if (fetched && this.relayPub && (await verifyRecordSig(this.relayPub, fetched))) {
      const mine = this.records[fetched.seq];
      if (mine && recordHash(mine) !== recordHash(fetched)) {
        return this.halt('fork: the relay showed other players a different history', mine, fetched, pending);
      }
    }
    return this.halt('an envelope builds on a record this client never received', pending, fetched);
  }
}
