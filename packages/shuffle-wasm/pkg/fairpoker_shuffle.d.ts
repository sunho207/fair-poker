/* tslint:disable */
/* eslint-disable */

/**
 * A player's hand key: secret scalar, public key and proof of owning it.
 */
export class KeyPair {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    readonly proof: Uint8Array;
    readonly public: Uint8Array;
    readonly secret: Uint8Array;
}

/**
 * One hand's verified state.
 */
export class Table {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Check a player's ownership proof and add their key. Returns the player's index.
     */
    addKey(_public: Uint8Array | number[], proof: Uint8Array | number[]): number;
    /**
     * Verify a player's reveal token for a position and keep it.
     */
    addToken(position: number, player: number, token: Uint8Array | number[], proof: Uint8Array | number[]): void;
    constructor(ctx: Uint8Array | number[]);
    /**
     * Open a position privately with one more player's token (verified here, not stored): how a
     * hole card's owner sees it from everyone else's published tokens plus its own, which it keeps
     * to itself unless it shows the card.
     */
    openWith(position: number, player: number, token: Uint8Array | number[], proof: Uint8Array | number[]): number;
    /**
     * Open a position once every player's token is in: the card's index 0–51 in the open deck.
     */
    open(position: number): number;
    /**
     * This player's reveal token for a deck position, with its DLEQ proof (token ‖ proof).
     */
    revealToken(seed: Uint8Array | number[], position: number, secret: Uint8Array | number[], player: number): Uint8Array;
    /**
     * Fix the set of players and compute the joint key. Returns it (for logs).
     */
    sealKeys(): Uint8Array;
    /**
     * Shuffle and re-mask the current deck (the open deck if none yet).
     * Returns the new deck followed by its proof; the caller publishes both,
     * and everyone (the caller included) applies it with `verifyShuffle`.
     */
    shuffle(seed: Uint8Array | number[]): Uint8Array;
    /**
     * Verify a shuffle pass against the current deck; on success it becomes the current deck.
     */
    verifyShuffle(deck: Uint8Array | number[], proof: Uint8Array | number[]): void;
}

/**
 * Generate a hand key bound to `ctx` (e.g. "fairpoker/v2/<table>/<hand>").
 */
export function keygen(seed: Uint8Array | number[], ctx: Uint8Array | number[]): KeyPair;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_keypair_free: (a: number, b: number) => void;
    readonly __wbg_table_free: (a: number, b: number) => void;
    readonly keygen: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly keypair_proof: (a: number) => [number, number];
    readonly keypair_public: (a: number) => [number, number];
    readonly keypair_secret: (a: number) => [number, number];
    readonly table_addKey: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly table_addToken: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly table_new: (a: number, b: number) => number;
    readonly table_open: (a: number, b: number) => [number, number, number];
    readonly table_openWith: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly table_revealToken: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly table_sealKeys: (a: number) => [number, number, number, number];
    readonly table_shuffle: (a: number, b: number, c: number) => [number, number, number, number];
    readonly table_verifyShuffle: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
