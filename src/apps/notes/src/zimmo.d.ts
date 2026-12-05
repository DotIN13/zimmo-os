// The bridge every app's frame speaks to the Core through (system/lib/zimmo.js), as Notes uses it.

interface ZimmoActor {
	id: string;
	name: string;
	kind?: string;
	avatar?: { letter: string; colors: string[] };
}

interface ZimmoInit {
	state: { text?: string } | null;
	rev: number;
	file: string;
	title: string;
	home?: string;
	person?: { id: string; name: string };
	changedBy?: ZimmoActor | null;
	madeBy?: ZimmoActor | null;
	theme?: { mode: string };
	actors?: Record<string, ZimmoActor>;
}

interface Zimmo {
	state: { text?: string } | null;
	rev: number;
	init: ZimmoInit | null;
	ready: Promise<ZimmoInit>;
	expose(options: { schema?: boolean; describe?: (state: { text?: string } | null) => string }): void;
	onChange(fn: (ops: any[] | null, info: { actor?: string | null; rev: number; own: boolean; state: { text?: string } | null }) => void): () => void;
	change(ops: any[]): Promise<unknown>;
	host(method: string, args?: Record<string, unknown>): Promise<any>;
	onAction(name: string, fn: (input: any) => unknown): void;
	net(url: string): string;
	actor(id: string): ZimmoActor;
	avatar(actor: ZimmoActor | string, size?: number): HTMLElement;
	report(): void;
}

declare const zimmo: Zimmo;

declare module "*.mjs";
