/* tslint:disable */
/* eslint-disable */

export class Pen {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * The Core took the change in flight, as these operations.
     */
    ack(ops: string): void;
    ancestors(key: string): string;
    apply_remote(ops: string): void;
    /**
     * The view as [x, y, zoom]: a stage point is on screen at `stage * zoom + (x, y)`.
     */
    camera(): Float64Array;
    /**
     * Runs a command by name with JSON arguments; answers JSON, or throws what went wrong in words.
     */
    command(name: string, args: string): string;
    cursor(x: number, y: number): string;
    describe(): string;
    display(): Float32Array;
    /**
     * The display list of some items alone (all, for an empty list), after four numbers: the box
     * it covers, as x, y, width, height.
     */
    display_of(keys_json: string): Float32Array;
    /**
     * The file as pen.dev saves it: two-space indents and a closing newline.
     */
    file(): string;
    gesture(): string;
    inspect(): string;
    layers(open_json: string): string;
    load(state: string): void;
    /**
     * Whether the Core's changes could not be followed, so that its whole state is needed (`reconcile`).
     */
    lost(): boolean;
    /**
     * The icons and pictures some items draw: { icons: ["lucide/rocket"], images: [url] }.
     */
    needs(keys_json: string): string;
    constructor(seed: number);
    /**
     * The strings the display lists name that the page has not been given yet, in order.
     */
    new_strings(): string[];
    overlay(): string;
    pan_by(dx: number, dy: number): void;
    pending(): boolean;
    pointer_down(x: number, y: number, mods: number, button: number, clicks: number): void;
    pointer_move(x: number, y: number, mods: number): void;
    pointer_up(x: number, y: number, mods: number): void;
    reconcile(state: string): boolean;
    /**
     * The Core refused the change in flight, and this is its state: what was on its way is made again on it.
     * `again`: the Core said the change was written on a state that has moved on, so it is worth making again.
     */
    refused(state: string, again: boolean): void;
    remeasure(): void;
    repairs(): number;
    set_dark(dark: boolean): void;
    set_measure(measure: Function): void;
    /**
     * Whether a reorder leaves as one `move`, or as a removal and an insert.
     */
    set_moves(moves: boolean): void;
    set_viewport(w: number, h: number): void;
    /**
     * With nothing on its way, makes what is shown what the Core holds; answers whether it differed.
     */
    settle(): boolean;
    state(): string;
    /**
     * Some items (all, for an empty list) as an SVG document. `assets` is
     * { icons: { "lucide/rocket": markup }, images: { url: address } }.
     */
    svg(keys_json: string, assets: string, background?: string | null): string;
    take_change(): string | undefined;
    /**
     * The text being typed in, for the page to put a field over it; nothing when there is none.
     */
    text_field(): string | undefined;
    /**
     * Counters that tell what changed: [picture, selection, marks over the picture, document].
     */
    versions(): Float64Array;
    zoom_at(sx: number, sy: number, factor: number): void;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_pen_free: (a: number, b: number) => void;
    readonly pen_ack: (a: number, b: number, c: number) => [number, number];
    readonly pen_ancestors: (a: number, b: number, c: number) => [number, number];
    readonly pen_apply_remote: (a: number, b: number, c: number) => [number, number];
    readonly pen_camera: (a: number) => [number, number];
    readonly pen_command: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly pen_cursor: (a: number, b: number, c: number) => [number, number];
    readonly pen_describe: (a: number) => [number, number];
    readonly pen_display: (a: number) => [number, number];
    readonly pen_display_of: (a: number, b: number, c: number) => [number, number];
    readonly pen_file: (a: number) => [number, number];
    readonly pen_gesture: (a: number) => [number, number];
    readonly pen_inspect: (a: number) => [number, number];
    readonly pen_layers: (a: number, b: number, c: number) => [number, number];
    readonly pen_load: (a: number, b: number, c: number) => [number, number];
    readonly pen_lost: (a: number) => number;
    readonly pen_needs: (a: number, b: number, c: number) => [number, number];
    readonly pen_new: (a: number) => number;
    readonly pen_new_strings: (a: number) => [number, number];
    readonly pen_overlay: (a: number) => [number, number];
    readonly pen_pan_by: (a: number, b: number, c: number) => void;
    readonly pen_pending: (a: number) => number;
    readonly pen_pointer_down: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly pen_pointer_move: (a: number, b: number, c: number, d: number) => void;
    readonly pen_pointer_up: (a: number, b: number, c: number, d: number) => void;
    readonly pen_reconcile: (a: number, b: number, c: number) => [number, number, number];
    readonly pen_refused: (a: number, b: number, c: number, d: number) => [number, number];
    readonly pen_remeasure: (a: number) => void;
    readonly pen_repairs: (a: number) => number;
    readonly pen_set_dark: (a: number, b: number) => void;
    readonly pen_set_measure: (a: number, b: any) => void;
    readonly pen_set_moves: (a: number, b: number) => void;
    readonly pen_set_viewport: (a: number, b: number, c: number) => void;
    readonly pen_settle: (a: number) => number;
    readonly pen_state: (a: number) => [number, number];
    readonly pen_svg: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly pen_take_change: (a: number) => [number, number];
    readonly pen_text_field: (a: number) => [number, number];
    readonly pen_versions: (a: number) => [number, number];
    readonly pen_zoom_at: (a: number, b: number, c: number, d: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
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
