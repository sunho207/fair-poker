import { Chain, type Halt, type RelayRecord, type SignedEnvelope, recordHash, verifyEnvelope, verifyRecordSig } from './chain.js';
import {
  type Bodies,
  type HandRecord,
  type ProtocolState,
  type RecordResult,
  type Resume,
  applyRecord,
  haltTable,
  initialProtocolState,
  ledgerNet,
  ledgerNow,
  RULES_VERSION,
  seatOf,
  settle,
} from './protocol.js';
import { type CardCryptoBackend, type CryptoVerdict, CryptoRunner, NeedCrypto } from './cardcrypto.js';
import { hashOf } from './sig.js';
import { handInProgress } from './engine.js';

/**
 * A client's view of one table: the checked record chain plus the game state it produces.
 * The browser, the tests and verify-cli all go through this, so they judge records the same way.
 */

export type IngestResult =
  | ({ kind: 'applied'; hash: string } & RecordResult)
  | { kind: 'dup' }
  | { kind: 'gap' }
  /** The record's envelope builds on a record we don't have: fetch it with `get`, then `resolve`. */
  | { kind: 'missingBase'; base: string; record: RelayRecord }
  | { kind: 'halted'; halt: Halt; result: RecordResult };

/**
 * Verdicts this client already reached for finished hands, so a reload doesn't redo every proof
 * check of the session. Only for hands that are over (`get` must return nothing for the hand in
 * progress, whose verified state the client needs again). A full check (`verifySession`) never uses one.
 */
export interface VerdictCache {
  get(rec: RelayRecord, hash: string): CryptoVerdict[] | undefined;
  put(rec: RelayRecord, hash: string, verdicts: CryptoVerdict[]): void;
}

export class TableSession {
  chain: Chain;
  ps: ProtocolState;
  halt: Halt | null = null;

  /** Mental poker tables need one (the crypto worker, or ziffle in Node); clear tables don't. */
  readonly crypto: CryptoRunner | null;

  constructor(
    readonly tableId: string,
    backend?: CardCryptoBackend,
    private readonly cache?: VerdictCache,
  ) {
    this.chain = new Chain(tableId);
    this.ps = initialProtocolState(tableId);
    this.crypto = backend ? new CryptoRunner(backend, tableId) : null;
  }

  async ingest(rec: RelayRecord): Promise<IngestResult> {
    if (this.halt) return { kind: 'dup' };
    const r = await this.chain.append(rec);
    if ('dup' in r) return { kind: 'dup' };
    if ('gap' in r) return { kind: 'gap' };
    if ('missingBase' in r) return { kind: 'missingBase', base: r.missingBase, record: rec };
    if ('halt' in r) return this.stop(r.halt);
    const result = await this.applyWithCrypto(rec, r.hash);
    this.ps = result.state;
    return { kind: 'applied', hash: r.hash, ...result };
  }

  /** Apply a record, performing each proof check it asks for (mental tables) and applying it again. */
  private async applyWithCrypto(rec: RelayRecord, hash: string): Promise<RecordResult> {
    const cached = this.cache?.get(rec, hash);
    if (cached) {
      try {
        return applyRecord(this.ps, rec, hash, cached);
      } catch (e) {
        if (!(e instanceof NeedCrypto)) throw e; // a stale cache entry: check for real
      }
    }
    const verdicts: CryptoVerdict[] = [];
    for (;;) {
      try {
        const result = applyRecord(this.ps, rec, hash, verdicts);
        if (verdicts.length) this.cache?.put(rec, hash, verdicts);
        return result;
      } catch (e) {
        if (!(e instanceof NeedCrypto)) throw e;
        if (!this.crypto) throw new Error('this table uses mental poker: a crypto backend is needed to check it');
        // Sent together (the worker answers them in order), awaited together.
        verdicts.push(...(await Promise.all(e.requests.map((r) => this.crypto!.run(r)))));
      }
    }
  }

  /** The relay's answer for a missing base (or null if it had none, or didn't answer in time). */
  async resolve(pending: RelayRecord, fetched: RelayRecord | null): Promise<IngestResult> {
    return this.stop((await this.chain.resolveMissingBase(pending, fetched)).halt);
  }

  /**
   * Halt on what this browser saw rather than on what a record proves: the relay's clock against
   * this device's (see timeGuard.ts). The record is the evidence; the reason says what was seen.
   */
  haltOnTime(reason: string, rec: RelayRecord): IngestResult {
    return this.stop({ reason, relayPub: this.chain.relayPub, evidence: [rec] });
  }

  private stop(halt: Halt): IngestResult {
    this.halt = halt;
    const result = haltTable(this.ps, halt.reason);
    this.ps = result.state;
    return { kind: 'halted', halt, result };
  }

  /**
   * A checkpoint of this browser's view, to pick up from after a reload instead of replaying the
   * whole session: only between hands (a hand in progress needs the crypto state it built, which
   * isn't saved), never on a halted table. Everything in it came from records this browser checked.
   */
  checkpoint(): Checkpoint | null {
    if (this.halt || this.ps.halted || this.ps.host === null || handInProgress(this.ps.table)) return null;
    // Nor once the next hand's deck is being built: its verified state isn't saved either.
    if (this.ps.next?.mh.keys.length) return null;
    return { v: CHECKPOINT_V, rules: RULES_VERSION, table: this.tableId, seq: this.chain.length, lastHash: this.chain.lastHash, ps: this.ps };
  }

  /**
   * Pick up from a checkpoint and the records up to it (this browser's own, saved after it checked
   * them). False, changing nothing, if they don't belong together or to this table and rules: then
   * replay from the start as before. The relay's next record must link onto the restored chain, as
   * any record must.
   */
  restore(cp: Checkpoint, records: readonly RelayRecord[]): boolean {
    if (this.chain.length || this.ps.lastSeq >= 0) return false;
    if (cp?.v !== CHECKPOINT_V || cp.rules !== RULES_VERSION || cp.table !== this.tableId) return false;
    if (records.length !== cp.seq || cp.ps?.lastSeq !== cp.seq - 1 || cp.ps.tableId !== this.tableId) return false;
    if (!this.chain.restore(records)) return false;
    if (this.chain.lastHash !== cp.lastHash) {
      // Built and checked, but not what the checkpoint was made on: start over empty.
      this.chain = new Chain(this.tableId);
      return false;
    }
    this.ps = structuredClone(cp.ps);
    return true;
  }

  /** Everything needed to check this session offline. */
  export(): SessionFile {
    return { format: 'fairpoker-session', v: 1, table: this.tableId, records: [...this.chain.records] };
  }
}

/** Bumped whenever ProtocolState changes shape: older checkpoints are then ignored. */
const CHECKPOINT_V = 3;

export interface Checkpoint {
  v: number;
  rules: number;
  table: string;
  /** Records it covers: seq 0 to seq - 1. */
  seq: number;
  /** Hash of the last of them. */
  lastHash: string;
  ps: ProtocolState;
}

export interface SessionFile {
  format: 'fairpoker-session';
  v: 1;
  table: string;
  records: RelayRecord[];
}

export interface HandReport {
  hand: number;
  outcome: HandRecord['outcome'];
  hash: string;
  /** Seats in the record that signed it, and how many there were. */
  signed: number;
  players: number;
  /** Mental poker: proofs checked in this hand (hand keys, shuffle passes, card reveal tokens). */
  keys: number;
  shuffles: number;
  reveals: number;
  /** The hand keys this hand was locked with (base64url, compressed secp256k1 points), by player. */
  handKeys: { name: string; key: string }[];
}

/** Everything that was checked, counted (to show what "verified" rests on). */
export interface VerifyChecks {
  /** Records countersigned by the relay, each checked against its key and linked to the one before. */
  relaySignatures: number;
  /** Moves signed by players with their own keys (the relay can't forge these). */
  playerSignatures: number;
  /** Mental poker: each player's hand key proven theirs. */
  handKeys: number;
  /** Mental poker: shuffle passes, each with a zero-knowledge proof that it only reordered and re-masked the deck. */
  shuffles: number;
  /** Mental poker: card reveal tokens, each proven to come from its player's own key. */
  reveals: number;
}

export interface VerifyReport {
  ok: boolean;
  /** Why it failed. */
  error: string | null;
  table: string;
  records: number;
  hands: HandReport[];
  /** A practice table that started the real game: its first real hand (0 = none). Show hand numbers with `handLabel`. */
  realFrom: number;
  /** Records the protocol ignored (stale, out of turn…): kept in the log, never applied. */
  ignored: number;
  /** Seats faulted for equivocation. */
  faults: string[];
  /** Final stacks by name. */
  stacks: { name: string; stack: number }[];
  /** Everyone who played, recomputed from the records: chips bought in, ended with, and net (in cents). */
  results: { name: string; bought: number; ended: number; net: number }[];
  /** Who pays whom to settle up (the same fewest payments the app shows), by name, in cents. */
  settlement: { from: string; to: string; amount: number }[];
  /** A hand still in progress where the records end: its bets count as returned in the results. */
  openHand: number | null;
  /** The relay broke the rules (the report fails), but results up to the halt are given. */
  halted: boolean;
  /** If the table resumed from another session: receipts that check out, of those included. */
  resume: { valid: number; total: number } | null;
  checks: VerifyChecks;
  /** Hash of the last record: one value for the whole history, the same on every honest screen. */
  fingerprint: string;
  /** The keys everything was checked against (base64url): the relay's and each player's seat key. */
  keys: { relay: string; seats: { name: string; key: string }[] };
}

/**
 * Check a whole exported session offline: every relay signature and link, every seat signature,
 * every record's effect on the game (so every pot is recomputed from the actions), and every hand
 * record's receipts. Any changed byte makes it fail.
 */
export async function verifySession(file: SessionFile, crypto?: CardCryptoBackend): Promise<VerifyReport> {
  const report: VerifyReport = {
    ok: false,
    error: null,
    table: String(file?.table ?? ''),
    records: 0,
    hands: [],
    realFrom: 0,
    ignored: 0,
    faults: [],
    stacks: [],
    results: [],
    settlement: [],
    openHand: null,
    halted: false,
    resume: null,
    checks: { relaySignatures: 0, playerSignatures: 0, handKeys: 0, shuffles: 0, reveals: 0 },
    fingerprint: '',
    keys: { relay: '', seats: [] },
  };
  if (!file || file.format !== 'fairpoker-session' || file.v !== 1 || !Array.isArray(file.records)) {
    report.error = 'not a Fair Poker session file';
    return report;
  }
  // Count each proof as the backend checks it, by hand (the hand is named in the proof's context).
  const perHand = new Map<number, { keys: number; shuffles: number; reveals: number }>();
  let current = -1;
  const tally = (k: 'keys' | 'shuffles' | 'reveals') => {
    const c = perHand.get(current) ?? { keys: 0, shuffles: 0, reveals: 0 };
    c[k]++;
    perHand.set(current, c);
  };
  const counted: CardCryptoBackend | undefined = crypto && {
    openHand: (ctx) => {
      current = Number(new TextDecoder().decode(ctx).split('/').pop());
      return crypto.openHand(ctx);
    },
    closeHand: (h) => crypto.closeHand(h),
    verifyKey: async (h, k, p) => {
      const r = await crypto.verifyKey(h, k, p);
      tally('keys');
      return r;
    },
    sealKeys: (h) => crypto.sealKeys(h),
    verifyShuffle: async (h, d, p) => {
      await crypto.verifyShuffle(h, d, p);
      tally('shuffles');
    },
    verifyRevealToken: async (h, pos, pl, t, p) => {
      await crypto.verifyRevealToken(h, pos, pl, t, p);
      tally('reveals');
    },
    unmask: (h, pos) => crypto.unmask(h, pos),
  };
  const session = new TableSession(file.table, counted);
  const names = new Map<string, string>();
  const handKeys = new Map<number, { pub: string; key: string }[]>();
  for (const rec of file.records) {
    let r;
    try {
      r = await session.ingest(rec);
    } catch (e) {
      report.error = `record ${rec?.seq}: ${(e as Error).message}`;
      return report;
    }
    if (r.kind === 'halted') {
      report.error = `record ${rec?.seq}: ${r.halt.reason}`;
      // The relay broke the rules here: the hand in progress is void. What was played before it still
      // stands, so its results are given (the report still fails).
      report.halted = true;
      const money = moneyOf(session.ps);
      if (!money.error) Object.assign(report, money.results);
      return report;
    }
    if (r.kind !== 'applied') {
      report.error = `record ${rec?.seq}: ${r.kind === 'missingBase' ? 'builds on a record not in the session' : r.kind === 'gap' ? 'records missing' : 'duplicate record'}`;
      return report;
    }
    if (rec.seq === 0 && session.ps.host !== null && session.ps.rules !== RULES_VERSION) {
      report.error = `this game was played under rules version ${session.ps.rules}, and this checker has version ${RULES_VERSION}: check it with verify-cli from the release it was played on`;
      return report;
    }
    report.records++;
    report.checks.relaySignatures++;
    if (rec.env) report.checks.playerSignatures++;
    if (r.outcome === 'IGNORE') report.ignored++;
    if (r.outcome === 'FAULT') report.faults.push(`record ${rec.seq}: ${r.reason}`);
    const env = rec.env;
    if (env && r.outcome !== 'IGNORE' && r.outcome !== 'FAULT') {
      if (env.type === 'JOIN' && !names.has(env.pub)) names.set(env.pub, (env.body as Bodies['JOIN']).name);
      if (env.type === 'ANSWER_MOVE') {
        const moved = (env.body as Bodies['ANSWER_MOVE']).pub;
        const seat = seatOf(r.state, moved);
        if (seat !== null && !names.has(moved)) names.set(moved, r.state.table.seats[seat]?.name ?? '');
      }
      if (env.type === 'HAND_KEY') {
        const list = handKeys.get(env.hand) ?? [];
        list.push({ pub: env.pub, key: (env.body as Bodies['HAND_KEY']).publicKey });
        handKeys.set(env.hand, list);
      }
    }
  }
  const nameOf = (pub: string) => names.get(pub) ?? `${pub.slice(0, 6)}…`;
  report.keys = {
    relay: create0(file)?.relayPub ?? '',
    seats: [...names].map(([key, name]) => ({ name, key })),
  };
  const ps = session.ps;
  report.realFrom = ps.realFrom ?? 0;
  const create = file.records[0]?.env?.body as Bodies['CREATE'] | undefined;
  if (create?.resume) report.resume = await checkResume(create.resume);
  for (const { hash, record } of ps.handRecords) {
    report.hands.push({
      hand: record.hand,
      outcome: record.outcome,
      hash,
      signed: new Set(ps.receipts[record.hand] ?? []).size,
      players: record.stacks.length,
      ...(perHand.get(record.hand) ?? { keys: 0, shuffles: 0, reveals: 0 }),
      handKeys: (handKeys.get(record.hand) ?? []).map((k) => ({ name: nameOf(k.pub), key: k.key })),
    });
  }
  for (const c of perHand.values()) {
    report.checks.handKeys += c.keys;
    report.checks.shuffles += c.shuffles;
    report.checks.reveals += c.reveals;
  }
  report.fingerprint = session.chain.lastHash;
  report.stacks = ps.table.seats.flatMap((p) => (p ? [{ name: p.name, stack: p.stack }] : []));
  const money = moneyOf(ps);
  if (money.error) {
    report.error = money.error;
    return report;
  }
  Object.assign(report, money.results);
  report.ok = true;
  return report;
}

/**
 * Results and payments from a game's state, with a hand still in progress counted as void. Fails
 * if the chips don't add up: everything bought in is cashed out, in front of someone, or in the pot,
 * and the ledger agrees with the table.
 */
function moneyOf(ps: ProtocolState): { error: string | null; results: Pick<VerifyReport, 'results' | 'settlement' | 'openHand'> } {
  const now = ledgerNow(ps);
  const open = ps.table.hand;
  const results: Pick<VerifyReport, 'results' | 'settlement' | 'openHand'> = {
    openHand: open && open.phase !== 'COMPLETE' ? open.number : null,
    results: Object.values(now)
      .map((e) => ({ name: e.name, bought: e.bought, ended: e.cashed + e.stack, net: ledgerNet(e) }))
      .sort((a, b) => b.net - a.net),
    settlement: settle(now).map((t) => ({ from: now[t.from]?.name ?? t.from, to: now[t.to]?.name ?? t.to, amount: t.amount })),
  };
  const entries = Object.values(ps.ledger);
  const hand = ps.table.hand;
  const inPot = hand && hand.phase !== 'COMPLETE' ? hand.players.reduce((n, p) => n + (p?.committed ?? 0), 0) : 0;
  const bought = entries.reduce((n, e) => n + e.bought, 0);
  const accounted = entries.reduce((n, e) => n + e.cashed + e.stack, 0) + inPot;
  if (accounted !== bought)
    return { error: `the chips don't add up: ${bought} bought in, but ${accounted} cashed out, in front of players or in the pot`, results };
  const onTable = ps.table.seats.reduce((n, p) => n + (p?.stack ?? 0), 0);
  const inLedger = entries.reduce((n, e) => n + e.stack, 0);
  if (onTable !== inLedger) return { error: `the chips don't add up: ${onTable} on the table, but the ledger has ${inLedger} in front of players`, results };
  return { error: null, results };
}

function create0(file: SessionFile): Bodies['CREATE'] | undefined {
  const env = file.records[0]?.env;
  return env?.type === 'CREATE' ? (env.body as Bodies['CREATE']) : undefined;
}

/** How many of a resume's receipts are valid signatures, by players in the record, over its hash. */
export async function checkResume(resume: Resume): Promise<{ valid: number; total: number }> {
  const hash = hashOf(resume.record);
  const players = new Set(resume.record.stacks.map((s) => s.pub));
  const signers = new Set<string>();
  for (const env of resume.receipts ?? []) {
    const body = env.body as Bodies['SIGN_HAND'];
    if (env.type !== 'SIGN_HAND' || body?.hash !== hash || !players.has(env.pub)) continue;
    if (await verifyEnvelope(env as SignedEnvelope)) signers.add(env.pub);
  }
  return { valid: signers.size, total: players.size };
}

/** The last hand record of a session and its receipts: what a new table resumes from. */
export async function resumeFrom(file: SessionFile, crypto?: CardCryptoBackend): Promise<Resume> {
  const session = new TableSession(file.table, crypto);
  for (const rec of file.records) {
    const r = await session.ingest(rec);
    if (r.kind !== 'applied') throw new Error('the session does not verify');
  }
  const last = session.ps.handRecords.at(-1);
  if (!last) throw new Error('the session has no finished hands');
  const receipts = file.records
    .map((r) => r.env)
    .filter(
      (e): e is SignedEnvelope =>
        !!e && e.type === 'SIGN_HAND' && (e.body as Bodies['SIGN_HAND']).hash === last.hash,
    );
  return { record: last.record, receipts };
}

/**
 * Check a halt proof on its own: is the evidence really signed by the relay, and does it show the
 * rule broken? (A record with a bad relay signature proves nothing by itself: anyone can make one.)
 */
export async function checkHaltProof(proof: Halt): Promise<{ proven: boolean; why: string }> {
  const relayPub = proof?.relayPub;
  const ev = (proof?.evidence ?? []) as (RelayRecord | null)[];
  if (!relayPub) return { proven: false, why: 'the proof names no relay key' };
  const signed = async (r: RelayRecord | null | undefined) => !!r && (await verifyRecordSig(relayPub, r));
  const [a, b] = ev;
  if (/^fork/.test(proof.reason)) {
    if ((await signed(a)) && (await signed(b)) && a!.seq === b!.seq && recordHash(a!) !== recordHash(b!)) {
      return { proven: true, why: `the relay signed two different records for seq ${a!.seq}` };
    }
    return { proven: false, why: 'the two records are not both relay-signed for the same seq' };
  }
  if (/seat signature/.test(proof.reason)) {
    if ((await signed(a)) && a!.env && !(await verifyEnvelope(a!.env))) {
      return { proven: true, why: `the relay countersigned record ${a!.seq} whose player signature is invalid` };
    }
    return { proven: false, why: 'the record is not relay-signed, or its player signature is valid' };
  }
  if (/link|time went backwards/.test(proof.reason)) {
    if ((await signed(a)) && (await signed(b)) && b!.seq === a!.seq + 1) {
      if (/link/.test(proof.reason) && b!.prev !== recordHash(a!)) return { proven: true, why: `relay-signed record ${b!.seq} does not link to ${a!.seq}` };
      if (/time/.test(proof.reason) && b!.ts < a!.ts) return { proven: true, why: `relay-signed record ${b!.seq} is earlier than ${a!.seq}` };
    }
    return { proven: false, why: 'the records do not show it' };
  }
  return { proven: false, why: `"${proof.reason}" can be reported but not proven to someone else` };
}
