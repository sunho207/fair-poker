import type { Checkpoint, RelayRecord } from '@fairpoker/core';
import type { TableSnapshot } from './controller';

/**
 * This browser's checkpoint of a table, in IndexedDB (a long night is 10+ MB, past localStorage's
 * limit): the records it has checked, and its state after the last finished hand. A reload picks up
 * from it and asks the relay only for what came after, instead of downloading and replaying the
 * whole night. It only ever stands for this browser's own view: the other players check everything
 * themselves, and Verify session re-checks every record from scratch.
 *
 * Records are stored once each, by (table, seq); the checkpoint itself is rewritten after each hand.
 * A copy from another build of the app is ignored (and dropped), as is anything that doesn't hold
 * together (see TableSession.restore). Storage that is missing or fails just means a full replay.
 */

/** Its own database: 'fairpoker' holds the seat key (seatKey.ts), which this must never touch. */
const DB = 'fairpoker-checkpoints';
const RECORDS = 'records';
const CHECKPOINTS = 'checkpoints';
/** Tables not saved to for this long are forgotten. */
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;

/** The app build: a checkpoint is only read back by the build that wrote it. */
const BUILD = `${(import.meta.env.VITE_APP_VERSION as string | undefined) ?? ''}|${(import.meta.env.VITE_COMMIT as string | undefined) ?? ''}`;

export interface Saved {
  cp: Checkpoint;
  records: RelayRecord[];
  history: TableSnapshot['history'];
  notices: NonNullable<TableSnapshot['notices']>;
}

interface Row {
  table: string;
  build: string;
  savedAt: number;
  cp: Checkpoint;
  history: Saved['history'];
  notices: Saved['notices'];
}

let opening: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  opening ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(RECORDS)) db.createObjectStore(RECORDS, { keyPath: ['table', 'seq'] });
        if (!db.objectStoreNames.contains(CHECKPOINTS)) db.createObjectStore(CHECKPOINTS, { keyPath: 'table' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return opening;
}

function done(tx: IDBTransaction): Promise<boolean> {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
  });
}

function request<T>(req: IDBRequest<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(undefined);
  });
}

const range = (table: string, from = 0) => IDBKeyRange.bound([table, from], [table, Number.MAX_SAFE_INTEGER]);

/** This table's checkpoint and the records it covers, if this build saved one. */
export async function loadCheckpoint(table: string): Promise<Saved | null> {
  try {
    const db = await open();
    if (!db) return null;
    const tx = db.transaction([CHECKPOINTS, RECORDS], 'readonly');
    const row = (await request(tx.objectStore(CHECKPOINTS).get(table))) as Row | undefined;
    if (!row) return null;
    if (row.build !== BUILD) {
      void dropCheckpoint(table);
      return null;
    }
    const stored = ((await request(tx.objectStore(RECORDS).getAll(IDBKeyRange.bound([table, 0], [table, row.cp.seq - 1])))) ?? []) as (RelayRecord & { table: string })[];
    return { cp: row.cp, records: stored, history: row.history, notices: row.notices };
  } catch {
    return null;
  }
}

/**
 * Save a checkpoint with the records it covers that aren't stored yet (from `from` on), in one
 * transaction: a checkpoint is never there without its records.
 */
export async function saveCheckpoint(table: string, cp: Checkpoint, records: readonly RelayRecord[], from: number, history: Saved['history'], notices: Saved['notices']): Promise<boolean> {
  try {
    const db = await open();
    if (!db) return false;
    const tx = db.transaction([CHECKPOINTS, RECORDS], 'readwrite');
    const recs = tx.objectStore(RECORDS);
    for (let seq = from; seq < cp.seq; seq++) recs.put(records[seq]!);
    tx.objectStore(CHECKPOINTS).put({ table, build: BUILD, savedAt: Date.now(), cp, history, notices } satisfies Row);
    const ok = await done(tx);
    if (ok) void forgetOld(table);
    return ok;
  } catch {
    return false;
  }
}

/** Forget this table's checkpoint and records (one that turned out not to fit: replay from the start). */
export async function dropCheckpoint(table: string): Promise<void> {
  try {
    const db = await open();
    if (!db) return;
    const tx = db.transaction([CHECKPOINTS, RECORDS], 'readwrite');
    tx.objectStore(CHECKPOINTS).delete(table);
    tx.objectStore(RECORDS).delete(range(table));
    await done(tx);
  } catch {
    // Nothing to do: the next save overwrites it.
  }
}

/** Other tables not played for two weeks. */
async function forgetOld(except: string): Promise<void> {
  const db = await open();
  if (!db) return;
  const rows = ((await request(db.transaction(CHECKPOINTS, 'readonly').objectStore(CHECKPOINTS).getAll())) ?? []) as Row[];
  for (const row of rows) if (row.table !== except && Date.now() - row.savedAt > KEEP_MS) await dropCheckpoint(row.table);
}
