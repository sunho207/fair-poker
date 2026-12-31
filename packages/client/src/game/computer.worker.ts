/// <reference lib="webworker" />
/**
 * One computer player, in its own Web Worker.
 *
 * It plays exactly as a person at another device would: the same NetTable, its own seat key and its
 * own hand keys (made here, kept in this worker's memory), its own copy of the shuffle module, its own
 * connection to the relay. It shuffles, sends tokens and checks every proof like anyone else. A worker
 * has memory of its own, so the page that started it can't reach its hand keys, and it can't reach the
 * page's: it sees your cards only if you show them.
 *
 * Its seat key (non-extractable: it signs, it can't be read) is kept in IndexedDB, so after a reload the
 * page starts it again and it picks up its seat.
 */
import { type KeyPair, generateKeys, signerFromKeyPair } from '@fairpoker/core';
import { ready, shuffleApi } from '@fairpoker/shuffle-wasm';
import { type ComputerStyle, decide } from './computerBrain';
import { type ComputerSeat, NetTable } from './netTable';

export type ToComputer =
  | { type: 'start'; tableId: string; id: string; name: string; seat: number; style: ComputerStyle }
  | { type: 'leave' };
export type FromComputer = { type: 'seated'; seat: number; name: string } | { type: 'left' } | { type: 'error'; message: string };

const post = (m: FromComputer) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

/** The crypto module, in this worker (the same calls as the page's crypto worker). */
const crypto = Object.fromEntries(
  Object.entries(shuffleApi).map(([name, fn]) => [
    name,
    async (...args: unknown[]) => {
      await ready();
      return (fn as (...a: unknown[]) => unknown)(...args);
    },
  ]),
) as unknown as ComputerSeat['crypto'];

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('fairpoker-computers', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('keys');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** This computer player's seat key: made once, then kept (by table and id). */
async function seatKeys(tableId: string, id: string): Promise<KeyPair> {
  const key = `${tableId}/${id}`;
  try {
    const d = await db();
    const saved = await new Promise<KeyPair | undefined>((resolve, reject) => {
      const r = d.transaction('keys').objectStore('keys').get(key);
      r.onsuccess = () => resolve(r.result as KeyPair | undefined);
      r.onerror = () => reject(r.error);
    });
    if (saved) return saved;
    const made = await generateKeys(false);
    await new Promise<void>((resolve, reject) => {
      const t = d.transaction('keys', 'readwrite');
      t.objectStore('keys').put(made, key);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
    return made;
  } catch {
    // No IndexedDB: a key for this run only (a reload loses the seat).
    return generateKeys(false);
  }
}

let table: NetTable | null = null;
let leaving = false;

async function start(m: Extract<ToComputer, { type: 'start' }>): Promise<void> {
  const signer = await signerFromKeyPair(await seatKeys(m.tableId, m.id));
  const t = new NetTable({ tableId: m.tableId, computer: { signer, crypto } });
  table = t;
  let joinedAs: number | null = null;
  let asked = 0;
  let thinking: string | null = null;
  let chose: string | null = null;
  let lastFix = 0;
  let name = m.name;

  t.subscribe(() => {
    const snap = t.getSnapshot();
    const online = snap.online;
    if (!online || online.status !== 'live') return;
    const state = snap.state;
    const seat = snap.hero;

    // Not seated yet: take the seat asked for, or the first free one (once a second at most).
    if (seat < 0) {
      if (joinedAs !== null) {
        post({ type: 'left' });
        t.destroy();
        close();
        return;
      }
      if (leaving) {
        post({ type: 'left' });
        t.destroy();
        close();
        return;
      }
      if (Date.now() - asked < 1500) return;
      const free = online.freeSeats;
      if (!free.length) return post({ type: 'error', message: 'no free seat' });
      asked = Date.now();
      const want = free.includes(m.seat) ? m.seat : free[0]!;
      const taken = t.takeSeat(want, name);
      if (taken) name = `${m.name} ${Math.floor(Math.random() * 90) + 10}`;
      return;
    }
    if (joinedAs === null) {
      joinedAs = seat;
      post({ type: 'seated', seat, name: state.seats[seat]?.name ?? name });
    }
    const me = state.seats[seat];
    if (!me) return;

    // Between hands: back in after a fault or a timeout, and buy back in when broke.
    if (!leaving && Date.now() - lastFix > 3000) {
      const between = !state.hand || state.hand.phase === 'COMPLETE';
      if (me.sittingOut) {
        lastFix = Date.now();
        t.sitIn();
      } else if (between && me.stack === 0) {
        lastFix = Date.now();
        t.rebuy();
      }
    }

    // Show or muck: what the table suggests (show a winner, muck a loser).
    if (snap.showdown && chose !== `${state.handNumber}`) {
      chose = `${state.handNumber}`;
      const suggest = snap.showdown.suggest;
      setTimeout(() => t.chooseShowdown(suggest), 500 + Math.random() * 700);
    }

    // Its turn: think for a moment, then move (once per decision).
    const hand = state.hand;
    if (hand?.phase === 'BET' && hand.toAct === seat) {
      const key = `${hand.number}|${hand.log.length}`;
      if (thinking === key) return;
      thinking = key;
      const move = decide(state, seat, m.style);
      if (!move) {
        thinking = null;
        return;
      }
      const delay = 700 + Math.random() * 1600;
      setTimeout(() => {
        const now = t.getSnapshot().state.hand;
        // Still the same decision (a timeout or a reload may have moved the hand on).
        if (now?.number !== hand.number || now.log.length !== hand.log.length || now.toAct !== seat) return;
        t.act(move);
      }, delay);
    }
  });
}

self.onmessage = (e: MessageEvent<ToComputer>) => {
  const m = e.data;
  if (m.type === 'start') {
    start(m).catch((err: unknown) => post({ type: 'error', message: String(err) }));
  } else if (m.type === 'leave') {
    leaving = true;
    if (!table || table.getSnapshot().hero < 0) {
      post({ type: 'left' });
      close();
    } else table.leave();
  }
};
