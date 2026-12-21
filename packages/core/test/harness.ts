import { readyNode, shuffleApi } from '@fairpoker/shuffle-wasm/node';
import {
  type Bodies,
  type IngestResult,
  type MsgType,
  type RelayRecord,
  type Signer,
  type SignedEnvelope,
  type UnsignedRecord,
  type CardCryptoBackend,
  DEFAULT_CONFIG,
  PROTOCOL_VERSION,
  TableSession,
  newSigner,
  recordHash,
  signEnvelope,
  signRecord,
  RULES_VERSION,
} from '../src/index.js';

readyNode();

export const CONFIG = { ...DEFAULT_CONFIG, maxSeats: 6, smallBlind: 5, bigBlind: 10, startingStack: 1000 };

/** A stand-in relay that signs records like the real one. */
export class FakeRelay {
  records: RelayRecord[] = [];
  now = 1_000_000;
  private constructor(
    readonly table: string,
    readonly key: Signer,
  ) {}
  static async create(table = 'tbl'): Promise<FakeRelay> {
    return new FakeRelay(table, await newSigner());
  }
  get lastHash(): string {
    const last = this.records.at(-1);
    return last ? recordHash(last) : '';
  }
  async append(rec: Pick<UnsignedRecord, 'kind' | 'env'>, sign: Signer = this.key): Promise<RelayRecord> {
    const full = await signRecord(sign, {
      table: this.table,
      seq: this.records.length,
      prev: this.lastHash,
      ts: this.now,
      ...rec,
    });
    this.records.push(full);
    return full;
  }
}

/** One relay and one client following it, with players who sign their own messages. */
export class Harness {
  readonly client: TableSession;
  readonly outcomes: string[] = [];
  readonly keys = new Map<string, Signer>();

  private constructor(
    readonly relay: FakeRelay,
    backend?: CardCryptoBackend,
  ) {
    this.client = new TableSession(relay.table, backend);
  }

  static async create(table = 'tbl', backend?: CardCryptoBackend): Promise<Harness> {
    return new Harness(await FakeRelay.create(table), backend);
  }

  async key(name: string): Promise<Signer> {
    let k = this.keys.get(name);
    if (!k) {
      k = await newSigner();
      this.keys.set(name, k);
    }
    return k;
  }

  get ps() {
    return this.client.ps;
  }

  /** Sign as `name` and push through the relay to the client. */
  async send<T extends MsgType>(
    name: string,
    type: T,
    body: Bodies[T],
    extra: { hand?: number; base?: string } = {},
  ): Promise<IngestResult> {
    const env = await this.envelope(name, type, body, extra);
    return this.deliver(env);
  }

  async envelope<T extends MsgType>(
    name: string,
    type: T,
    body: Bodies[T],
    extra: { hand?: number; base?: string } = {},
  ): Promise<SignedEnvelope> {
    const w = this.ps.wait;
    return signEnvelope(await this.key(name), {
      v: PROTOCOL_VERSION,
      table: this.relay.table,
      hand: extra.hand ?? (w && 'hand' in w ? w.hand : this.ps.table.handNumber),
      base: extra.base ?? w?.anchorHash ?? this.relay.lastHash,
      type,
      body,
    });
  }

  async deliver(env: SignedEnvelope): Promise<IngestResult> {
    const rec = await this.relay.append({ kind: 'env', env });
    return this.record(this.client.ingest(rec));
  }

  async tick(): Promise<IngestResult> {
    return this.record(this.client.ingest(await this.relay.append({ kind: 'tick' })));
  }

  private async record(p: Promise<IngestResult>): Promise<IngestResult> {
    const r = await p;
    this.outcomes.push(r.kind === 'applied' ? r.outcome + (r.reason ? `: ${r.reason}` : '') : r.kind);
    return r;
  }

  /** Name of the player in a seat (players are named p0, p1, … by seat). */
  pub(name: string): string {
    return this.keys.get(name)!.pub;
  }
}

/**
 * A mental poker table (the only kind) with `players` seated and the game started. The client checks
 * every proof with the real shuffle module (ziffle in Node).
 */
export async function setup(players: number, table = 'tbl', extra: { readyCheck?: boolean; practice?: boolean; rules?: number } = {}): Promise<Harness> {
  const h = await Harness.create(table, shuffleApi);
  await h.send('p0', 'CREATE', { name: 'Test', config: CONFIG, relayPub: h.relay.key.pub, cards: 'mental', rules: RULES_VERSION, ...extra });
  for (let i = 0; i < players; i++) await h.send(`p${i}`, 'JOIN', { name: `Player ${i}`, seat: i });
  await h.send('p0', 'START', {});
  return h;
}

/** The player whose key is `pub`. */
export function nameOf(h: Harness, pub: string): string {
  for (const [name, k] of h.keys) if (k.pub === pub) return name;
  throw new Error('unknown key');
}
