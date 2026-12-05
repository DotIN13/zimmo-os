/* tslint:disable */
/* eslint-disable */

export class Replica {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Applies this screen's own change (JSON Patch operations, as JSON text). Returns the
     * operations as applied. Refused, with the same words as the Core's, when the result would not
     * fit the schema.
     */
    change(ops: string): string;
    /**
     * What this replica has, to tell the Core when opening the file again after being away.
     */
    have(): Uint8Array;
    /**
     * Takes an update from the Core. Returns the operations that turn the state before into the
     * state after, as JSON text: what a page applies to what it shows.
     */
    incoming(update: Uint8Array): string;
    /**
     * A replica from the Core's answer to `open`: its `update` bytes, the app's schema as JSON text
     * (or nothing), and the names of the fields that are text whatever the schema says.
     */
    constructor(update: Uint8Array, schema: string | null | undefined, text_fields: string[]);
    /**
     * What this replica has that it has not handed out yet, to push to the Core; empty when there
     * is nothing.
     */
    outgoing(): Uint8Array;
    /**
     * The state, as JSON text.
     */
    state(): string;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_replica_free: (a: number, b: number) => void;
    readonly replica_change: (a: number, b: number, c: number) => [number, number, number, number];
    readonly replica_have: (a: number) => [number, number];
    readonly replica_incoming: (a: number, b: number, c: number) => [number, number, number, number];
    readonly replica_new: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly replica_outgoing: (a: number) => [number, number];
    readonly replica_state: (a: number) => [number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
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
