/* tslint:disable */
/* eslint-disable */
export const memory: WebAssembly.Memory;
export const __wbg_keypair_free: (a: number, b: number) => void;
export const __wbg_table_free: (a: number, b: number) => void;
export const keygen: (a: number, b: number, c: number, d: number) => [number, number, number];
export const keypair_proof: (a: number) => [number, number];
export const keypair_public: (a: number) => [number, number];
export const keypair_secret: (a: number) => [number, number];
export const table_addKey: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
export const table_addToken: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
export const table_new: (a: number, b: number) => number;
export const table_open: (a: number, b: number) => [number, number, number];
export const table_openWith: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
export const table_revealToken: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
export const table_sealKeys: (a: number) => [number, number, number, number];
export const table_shuffle: (a: number, b: number, c: number) => [number, number, number, number];
export const table_verifyShuffle: (a: number, b: number, c: number, d: number, e: number) => [number, number];
export const __wbindgen_externrefs: WebAssembly.Table;
export const __wbindgen_malloc: (a: number, b: number) => number;
export const __wbindgen_free: (a: number, b: number, c: number) => void;
export const __externref_table_dealloc: (a: number) => void;
export const __wbindgen_start: () => void;
