import { sha256 } from '@noble/hashes/sha2.js';

/**
 * Canonical encoding, hashing and Ed25519 signatures (spec: Messages, records and hand log).
 *
 * - Canonical JSON is RFC 8785 (JCS) for the values the protocol uses: objects with keys sorted by
 *   UTF-16 code units, arrays, strings, booleans, null and safe integers. Anything else is refused,
 *   so a signer and a verifier can never disagree about the bytes.
 * - Hashes are SHA-256 (synchronous, @noble/hashes) of the canonical bytes, base64url-encoded.
 * - Signatures are Ed25519 through Web Crypto, which every target runtime has: current browsers,
 *   Node and Cloudflare Workers.
 */

export function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isSafeInteger(value)) throw new Error(`canonical JSON: not a safe integer: ${value}`);
      return String(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
    }
    default:
      throw new Error(`canonical JSON: unsupported ${typeof value}`);
  }
}

const enc = new TextEncoder();

export function utf8(text: string): Uint8Array {
  return enc.encode(text);
}

export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('not base64url');
  const b = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

/** SHA-256 of a value's canonical JSON, base64url. */
export function hashOf(value: unknown): string {
  return b64url(sha256(utf8(canonicalize(value))));
}

/** Something that can sign as one Ed25519 key. */
export interface Signer {
  /** Raw 32-byte public key, base64url. */
  pub: string;
  sign(message: Uint8Array): Promise<string>;
}

const ED = { name: 'Ed25519' } as const;

/** A Web Crypto key pair (named here so this module needs no DOM types). */
export interface KeyPair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

type Bytes = Uint8Array<ArrayBuffer>;
const bytes = (b: Uint8Array): Bytes => (b.buffer instanceof ArrayBuffer ? (b as Bytes) : new Uint8Array(b));

export async function signerFromKeyPair(keys: KeyPair): Promise<Signer> {
  const pub = b64url(new Uint8Array((await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer));
  return {
    pub,
    sign: async (message) => b64url(new Uint8Array(await crypto.subtle.sign(ED, keys.privateKey, bytes(message)))),
  };
}

/** A new key pair. Non-extractable by default: the private key can sign but never be read out. */
export async function generateKeys(extractable = false): Promise<KeyPair> {
  return (await crypto.subtle.generateKey(ED, extractable, ['sign', 'verify'])) as unknown as KeyPair;
}

export async function newSigner(): Promise<Signer> {
  return signerFromKeyPair(await generateKeys());
}

const keyCache = new Map<string, Promise<CryptoKey>>();

function publicKey(pub: string): Promise<CryptoKey> {
  let k = keyCache.get(pub);
  if (!k) {
    k = crypto.subtle.importKey('raw', bytes(fromB64url(pub)), ED, false, ['verify']);
    keyCache.set(pub, k);
    if (keyCache.size > 512) keyCache.delete(keyCache.keys().next().value!);
  }
  return k;
}

/** True if `sig` is a valid Ed25519 signature by `pub` over `message`. Never throws. */
export async function verifySig(pub: string, message: Uint8Array, sig: string): Promise<boolean> {
  try {
    const raw = fromB64url(pub);
    const s = fromB64url(sig);
    if (raw.length !== 32 || s.length !== 64) return false;
    return await crypto.subtle.verify(ED, await publicKey(pub), bytes(s), bytes(message));
  } catch {
    return false;
  }
}

/** Sign the canonical encoding of `value` (which must not contain the signature field). */
export async function signValue(signer: Signer, value: unknown): Promise<string> {
  return signer.sign(utf8(canonicalize(value)));
}
