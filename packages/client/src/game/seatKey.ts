import { type KeyPair, type Signer, generateKeys, signerFromKeyPair } from '@fairpoker/core';

/**
 * This browser's seat key: an Ed25519 key pair made on first visit and kept in IndexedDB. The private
 * key is non-extractable, so it can sign but can never be read out, not even by this app. Its public
 * key is your identity at every table, which is how a reload (or a resumed table) gives you your seat.
 */

const DB = 'fairpoker';
const STORE = 'keys';
const ID = 'seat';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // Version 2: an experimental build upgraded this database in some browsers, and opening an older
    // version than the browser holds fails, which would lose the seat key.
    const req = indexedDB.open(DB, 2);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run<T>(db: IDBDatabase, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = fn(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let signer: Promise<Signer> | null = null;

export function seatSigner(): Promise<Signer> {
  return (signer ??= load());
}

async function load(): Promise<Signer> {
  try {
    const db = await open();
    let keys = (await run(db, 'readonly', (s) => s.get(ID))) as KeyPair | undefined;
    if (!keys) {
      keys = await generateKeys(false);
      await run(db, 'readwrite', (s) => s.put(keys, ID));
    }
    return signerFromKeyPair(keys);
  } catch (e) {
    // No IndexedDB (e.g. some private windows): a key for this page only. Reloading loses the seat.
    console.warn('[seat key] not stored, this tab only:', e);
    return signerFromKeyPair(await generateKeys(false));
  }
}
