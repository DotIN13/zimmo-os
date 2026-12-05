// The bridge as an app's page sees it: `window.zimmo`, set up by @lib/zimmo.js before the app's
// own script runs. These are the types of what that file does; the file itself is the system's
// (system/lib/zimmo.js) and is the definition. The same text sits in each built-in app's source.

/** One operation of a change: JSON Patch, or a splice of a text field (positions in UTF-16 units). */
export type Op =
	| { op: "add" | "replace"; path: string; value: unknown }
	| { op: "remove"; path: string }
	| { op: "test"; path: string; value: unknown }
	| { op: "text"; path: string; at: number; del?: number; ins?: string };

/** Anyone a change can be credited to, as the shell hands them over. */
export interface Actor {
	id: string;
	name: string;
	kind?: "person" | "agent" | "app" | "service" | "core" | string;
	avatar?: { letter: string; colors: [string, string] };
}

export interface Theme {
	mode: "light" | "dark";
	accent?: string;
	tokens?: Record<string, string>;
}

/** What `zimmo.ready` resolves with. */
export interface Init<S> {
	state: S;
	rev: number;
	file: string;
	title: string;
	madeBy: Actor | null;
	changedBy: Actor | null;
	person: { id: string; name: string };
	home: string;
	theme: Theme;
	actors: Record<string, Actor>;
}

/** What comes with every change the page hears of. */
export interface ChangeInfo<S> {
	actor: string | null;
	rev: number;
	/** made by this page, on this screen */
	own: boolean;
	state: S;
}

/** What a page answers when the Core asks it to carry out one of its actions. */
export interface Acted {
	ops?: Op[];
	write?: string;
	value?: unknown;
}

export interface Snapshot {
	text: string;
	forms: { name: string; value: string | boolean }[];
	focus: string | null;
	scroll: { x: number; y: number };
	tree: { depth: number; role: string; name: string; state?: string }[];
}

export interface Zimmo<S = unknown> {
	state: S;
	rev: number;
	init: Init<S> | null;
	ready: Promise<Init<S>>;
	expose(options?: { schema?: boolean; describe?: (state: S) => string }): void;
	onChange(fn: (ops: Op[], info: ChangeInfo<S>) => void): () => void;
	change(ops: Op[]): Promise<{ rev: number; applied?: number }>;
	action(name: string, input?: unknown): void;
	host<T = unknown>(method: string, args?: Record<string, unknown>): Promise<T>;
	onAction(name: string, fn: (input: Record<string, unknown>) => Acted | void | Promise<Acted | void>): void;
	net(url: string): string;
	resize(size: { w?: number; h?: number }): void;
	actor(id: string): Actor;
	avatar(actor: string | Actor, size?: number): HTMLSpanElement;
	picture(): Promise<{ picture: string }>;
	snapshot(): Snapshot;
	report(): void;
	applyOps<T>(state: T, ops: Op[]): T;
}

declare global {
	interface Window {
		zimmo: Zimmo<any>;
	}
	// eslint-disable-next-line no-var
	var zimmo: Zimmo<any>;
}
