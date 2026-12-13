import { b64url, fromB64url } from '@fairpoker/core';

/**
 * This browser's hand keys (mental poker), kept per table and hand so a reload mid-hand can still
 * make its shares and resend exactly the key it sent. Only the last few hands are kept: a hand key
 * is worthless once its hand is over.
 *
 * Stored in localStorage (the seat key, which signs, lives in IndexedDB as a non-extractable key).
 */
export interface StoredHandKey {
  secret: Uint8Array;
  public: Uint8Array;
  proof: Uint8Array;
}

const PREFIX = 'fairpoker.hk.';
const KEEP = 3;

export function loadHandKey(table: string, hand: number): StoredHandKey | null {
  try {
    const raw = localStorage.getItem(`${PREFIX}${table}.${hand}`);
    if (!raw) return null;
    const k = JSON.parse(raw) as { secret: string; public: string; proof: string };
    return { secret: fromB64url(k.secret), public: fromB64url(k.public), proof: fromB64url(k.proof) };
  } catch {
    return null;
  }
}

export function saveHandKey(table: string, hand: number, k: StoredHandKey): void {
  try {
    localStorage.setItem(
      `${PREFIX}${table}.${hand}`,
      JSON.stringify({ secret: b64url(k.secret), public: b64url(k.public), proof: b64url(k.proof) }),
    );
    // Forget this table's older hands.
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(`${PREFIX}${table}.`)) continue;
      const n = Number(key.slice(`${PREFIX}${table}.`.length));
      if (Number.isInteger(n) && n <= hand - KEEP) localStorage.removeItem(key);
    }
  } catch {
    // Storage unavailable: a reload mid-hand would mean missing shares (a fault), nothing worse.
  }
}
