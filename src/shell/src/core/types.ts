// What the Core says to the shell: the mirror (/api/mirror), the events that keep it current
// (/api/events), and the answers of the calls the shell makes. Written from what the reference
// Core really returns (core/core.mjs mirror(), desk.mjs view(), sessions.mjs roster(),
// notices.mjs, tasks.mjs, chats.mjs, claude.mjs). When contracts/*.json exist these become
// generated types; the names here follow the wire.

// ── actors ──────────────────────────────────────────────────────────────────

export interface Face {
	letter: string;
	colors: [string, string];
	/** a small picture of the person's own choosing, as a data address */
	image?: string;
}

/** Anyone a change can be credited to, as the shell draws them. */
export interface Actor {
	id: string;
	kind: "person" | "agent" | "core" | "app" | "service";
	name: string;
	avatar: Face;
}

export interface Person {
	id: string;
	name: string;
	avatar: Face;
	securityImage?: string;
}

export interface Capability {
	cap: string;
	label: string;
	detail?: string;
}

export type Mode = "ask" | "edit" | "plan" | "auto";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
/** How an agent's conversation stands. */
export type ChatState = "idle" | "thinking" | "streaming" | "tool" | "waiting";

export interface AgentKey {
	id: string;
	expires: number;
	from?: { address?: string; program?: unknown };
	remember?: boolean;
}

export interface Agent {
	id: string;
	name: string;
	avatar: Face;
	role: string | null;
	model: string | null;
	mode: Mode;
	effort: Effort | null;
	account: string | null;
	state: ChatState;
	builtIn: boolean;
	capabilities: Capability[];
	status: "stopped" | "waiting on you" | "working" | "idle";
	stopped: boolean;
	signedIn: boolean;
	keys: AgentKey[];
	tasks: string[];
	retired?: boolean;
	/** the app whose worker this agent is, when an app made it */
	app?: string | null;
}

// ── the desktop ─────────────────────────────────────────────────────────────

export interface Place {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface Held {
	count: number;
	by: string[];
}

/** A window or a widget, as desk.view() gives it. `frame` comes with the mirror and with window.opened. */
export interface Win {
	id: string;
	file: string;
	rev: number;
	app: string;
	workspace: string;
	place: { desktop: Place; tablet?: Place; phone?: Place };
	z: number;
	minimized: boolean;
	maximized: boolean;
	suspended: boolean;
	opener: string;
	summary: string | null;
	exposes: boolean;
	widget: boolean;
	network: boolean;
	task: string | null;
	rotation: number;
	title: string;
	appName: string | null;
	appId: string | null;
	held: Held | null;
	live: string[];
	frame?: string;
}

export interface Workspace {
	id: string;
	name: string;
	creator: string;
}

export interface Desktop {
	workspaces: Workspace[];
	current: string;
	focus: string | null;
	windows: Win[];
	widgets: Win[];
	devices: string[];
	online: Actor[];
}

/** ~/Settings/Shell.shell: the look of the base interface (spec §5.1). */
export interface ShellState {
	theme?: { mode?: "light" | "dark" | "auto"; accent?: string; corners?: "tight" | "soft" | "round"; font?: string; density?: string; tokens?: Record<string, string>; textSize?: "small" | "medium" | "large"; reduceMotion?: boolean; reduceTransparency?: boolean };
	wallpaper?: { image?: string | null; fit?: "fill" | "fit" };
	menubar?: { left?: string[]; right?: string[]; clock?: { format?: "24h" | "12h"; date?: boolean; seconds?: boolean } };
	dock?: { items?: string[]; position?: "bottom" | "left" | "right"; size?: number; autohide?: boolean };
	desktop?: { icons?: string[]; places?: Record<string, { x: number; y: number }>; widgets?: unknown[]; iconSize?: "small" | "medium" | "large"; grid?: boolean };
	lock?: { image?: string | null; widgets?: string[]; after?: number };
	composer?: { position?: "bottom" | "top"; suggestions?: string[] };
	notifications?: { dnd?: boolean; banners?: boolean };
	defaults?: Record<string, string>;
	workspaces?: Record<string, { wallpaper?: { image?: string | null; fit?: "fill" | "fit" } }>;
	devices?: Record<string, unknown>;
	locked?: string[];
}

export interface AppOpens {
	mime?: string;
	ext?: string;
	role?: string;
}

export interface App {
	id: string;
	ref: string;
	name: string;
	label: string | null;
	commit: string;
	folder: string;
	builtIn: boolean;
	disabled: boolean;
	author: string;
	opens: AppOpens[];
	creates?: { ext: string; state?: unknown } | null;
	slots: string[];
	capabilities: string[];
	actions: string[];
	icon: string | null;
	window?: { w?: number; h?: number; widget?: boolean; slot?: "desktop" | "menubar"; bar?: boolean };
	runsOn?: { browser?: boolean; backend?: string; devices?: string[]; input?: string[] };
	exposes: boolean;
	/** The large files its page starts with: the shell fetches them ahead of the first window (frames/pack.ts). */
	ahead?: string[];
	/** Changes when any file of the app's package does: the shell keeps the app's files under it. */
	stamp?: string | null;
}

// ── notifications, tasks ────────────────────────────────────────────────────

export interface NoticeAction {
	id: string;
	label: string;
	style?: "primary" | "danger";
	detail?: string;
	input?: boolean;
}

export interface SignInRequest {
	name: string;
	avatar?: Face;
	purpose?: string;
	known?: boolean;
	code: string;
	capabilities: { label: string; detail?: string; caps: string[] }[];
	dropped?: string[];
	from?: { address?: string; program?: { executable: string; parent?: string; pid: number } };
}

export interface NoticeData {
	verb?: string;
	allow?: string;
	grantLabel?: string;
	undo?: { path: string; rev: number };
	chat?: string;
	multiple?: boolean;
	request?: SignInRequest;
	sample?: boolean;
	[key: string]: unknown;
}

export interface Notice {
	id: string;
	from: string;
	about?: string | null;
	task?: string | null;
	kind: string;
	title: string;
	body?: string;
	link?: { window?: string; file?: string; task?: string };
	actions?: NoticeAction[];
	priority: "quiet" | "normal" | "urgent";
	created: number;
	updated?: number;
	read: boolean;
	answer?: { action: string; by: string; at: number };
	expired?: boolean;
	expires?: number;
	data?: NoticeData;
}

export interface Grant {
	id: string;
	actor: string;
	allow: string;
	task?: string | null;
	until?: number | null;
}

export interface TaskStep {
	id: number;
	title: string;
	status: "active" | "done" | "failed" | string;
	at: number;
	by: string;
	logs: { at: number; text: string; file?: string; times?: number }[];
}

export interface TaskChange {
	path: string;
	fromRev: number;
	created: boolean;
	count: number;
	last: number;
}

export interface Task {
	id: string;
	title: string;
	by: string;
	worker: string;
	workspace: string | null;
	parent: string | null;
	standing: boolean;
	undoOf: string | null;
	status: "asked" | "working" | "waiting" | "done" | "failed" | "stopped" | "undone" | string;
	created: number;
	updated: number;
	changes: Record<string, TaskChange>;
	windows: string[];
	bindings: unknown[];
	apps: unknown[];
	steps: TaskStep[];
	undone: unknown | null;
	result?: string;
}

// ── models and accounts ─────────────────────────────────────────────────────

export interface Model {
	id: string;
	model?: string;
	label: string;
	note?: string;
	effort?: boolean;
	levels?: Effort[];
}

export interface Account {
	id: string;
	email?: string | null;
	org?: string | null;
	plan?: string | null;
	kind?: "api" | "subscription" | string | null;
	where?: string;
	limit?: { status?: string; percent?: number | null; window?: string } | null;
	models?: Model[];
}

export interface Accounts {
	accounts: Account[];
	active: string | null;
	installed?: boolean;
	signingIn: { method: string; url: string } | null;
}

export interface Provider {
	id?: string;
	kind?: string;
	via?: string;
	models: string[];
	list?: Model[];
}

// ── the mirror ──────────────────────────────────────────────────────────────

/** Everything the shell needs to draw the desktop, in one answer. */
export interface Mirror {
	person: Person;
	locked: boolean;
	home: string;
	cursor: number;
	desktop: Desktop;
	shell: ShellState | null;
	apps: App[];
	agents: Agent[];
	notifications: Notice[];
	grants: Grant[];
	tasks: Task[];
	dnd: boolean;
	away: { since: number; done: number; waiting: number } | null;
	providers: Provider[];
	accounts: Accounts;
	monitor: { model: string | null };
}

/** /api/boot: what is known before login. */
export interface Boot {
	setup: boolean;
	signedIn: boolean;
	person: { name: string; avatar: Face; securityImage?: string } | null;
	away: { since?: number; done: number; waiting: number } | null;
	wallpaper: string;
	providers?: Provider[];
	/** At first run: the Zimmo Cloud the new account will be registered with, when one is set. */
	cloud?: string | null;
	/** Which build this Core is, and what it has beyond the reference build's doors. */
	core?: { build?: string; version?: string; features?: string[] };
}

export interface CoreError {
	code?: string;
	message: string;
	[key: string]: unknown;
}

// ── conversations (chat_get and shell.chat) ─────────────────────────────────

export interface SentFile {
	path: string;
	name: string;
}

interface ItemBase {
	n: number;
	at: number;
}
export interface UserItem extends ItemBase {
	kind: "user";
	text?: string;
	files?: SentFile[];
	steer?: boolean;
	command?: boolean;
	from?: { id: string } | null;
}
export interface AssistantItem extends ItemBase {
	kind: "assistant";
	text: string;
	thinking?: string;
	streaming?: boolean;
	plan?: boolean;
}
export interface ToolItem extends ItemBase {
	kind: "tool";
	name?: string;
	title: string;
	detail?: string;
	state: "running" | "done" | "error";
	result?: string;
	full?: boolean;
}
export interface NoticeItem extends ItemBase {
	kind: "notice";
	level: string;
	text: string;
}
export interface AskItem extends ItemBase {
	kind: "ask";
	notice: string;
	title: string;
	body?: string;
	actions: NoticeAction[];
	multiple?: boolean;
	answer?: { label?: string; closed?: boolean };
}
export type ChatItem = UserItem | AssistantItem | ToolItem | NoticeItem | AskItem;

export interface Queued {
	id: string;
	text: string;
	files: SentFile[];
}

export interface Usage {
	used: number | null;
	max: number | null;
	cost: number | null;
	turns: number;
	at: number;
}

export interface Command {
	name: string;
	hint?: string;
	arg?: string;
	aliases?: string[];
	source?: string;
}

/** What chat_get answers. */
export interface ChatView {
	agent: string;
	items: ChatItem[];
	more: boolean;
	state: ChatState;
	queue: Queued[];
	held: boolean;
	usage: Usage | null;
	commands: Command[];
}

// ── events ──────────────────────────────────────────────────────────────────

/** One operation on a file's state, as apps and agents send them. */
export interface Op {
	op: "add" | "replace" | "remove" | "text" | string;
	path: string;
	value?: unknown;
	at?: number;
	ins?: string;
	del?: number;
}

interface EventBase {
	cursor: number;
	at: number;
	actor: string | null;
	task: string | null;
	/** A passing event: it has no cursor of its own and is not kept. */
	passing?: boolean;
}

export type CoreEvent = EventBase &
	(
		| { type: "window.opened"; window: Win; order?: string[] }
		| { type: "window.arranged"; window: Win; reload?: boolean; order?: string[] }
		| { type: "window.closed"; window: string; file: string; order?: string[] }
		| { type: "shell.held"; window: Win; applied?: unknown; discarded?: unknown; order?: string[] }
		| { type: "state.changed"; file: string; id: string; rev: number; ops: Op[]; windows: string[]; origin?: string }
		| { type: "person.focus"; window: string | null; workspace: string; order?: string[] }
		| { type: "workspace.changed"; workspaces: Workspace[] }
		| { type: "workspace.switched"; workspace: string }
		| { type: "shell.notification"; notification?: Notice; banner?: boolean; cleared?: string }
		| { type: "task.changed"; value: Task }
		| { type: "shell.agents"; agents: Agent[] }
		| { type: "shell.changed"; shell: ShellState }
		| { type: "shell.accounts"; accounts: Accounts; providers?: Provider[] }
		| { type: "shell.apps"; apps: App[] }
		| { type: "shell.grants"; grants: Grant[] }
		| { type: "shell.dnd"; dnd: boolean }
		| { type: "shell.person"; person: Person }
		| { type: "share.changed" | "share.presence" | "share.line"; ended?: boolean }
		| { type: "shell.act"; window: string; call: string; action: string; input: unknown }
		| { type: "ui.action"; window: string; file: string; action: string; input: unknown; to: string }
		| { type: "file.changed"; path: string; from?: string; change: string }
		| ({ type: "shell.chat" } & ChatEvent)
		| { type: "notification.answered"; notification: string; action: string; to: string; result?: unknown }
		| { type: "session.locked" }
		| { type: "session.unlocked" }
		| { type: "shell.backends"; app: string; running: boolean }
		| { type: "shell.parts"; part: string; commit?: string; disabled?: boolean }
	);

export type EventOf<T extends CoreEvent["type"]> = Extract<CoreEvent, { type: T }>;

/** A passing event of one conversation: an item added or changed, words arriving, or how things stand. */
export interface ChatEvent {
	agent: string;
	reset?: boolean;
	item?: ChatItem;
	gone?: number;
	n?: number;
	field?: "text" | "thinking";
	delta?: string;
	state?: ChatState;
	queue?: Queued[];
	held?: boolean;
	usage?: Usage | null;
	commands?: Command[];
}

// ── files ───────────────────────────────────────────────────────────────────

export interface FileItem {
	name: string;
	path: string;
	kind: "file" | "folder";
	type: string | null;
	size: number | null;
	changed: number;
	madeBy: string | null;
	changedBy: string | null;
	app: string | null;
	role: string | null;
	draft: boolean;
}

/** /api/state: a window's file state, for its frame. */
export interface WindowState {
	rev: number;
	state: unknown;
	file: string;
	type?: string;
	madeBy: unknown;
	changedBy: unknown;
	frame?: string;
	error?: CoreError;
}

export interface UndoResult {
	task: string;
	restored: unknown[];
	trashed: unknown[];
	left: { path: string; reason: string }[];
}

/** The answers of the calls the shell makes, by tool. A tool not listed answers `unknown`. */
export interface Answers {
	chat_get: ChatView;
	chat_tool: { n: number; name?: string; title: string; detail?: string; state: string; output: string };
	chat_rewind: { text?: string; files?: SentFile[] };
	chat_fork: { agent: string };
	task_create: { id?: string; worker?: string; open?: string };
	task_undo: UndoResult;
	window_create: Win;
	window_held: { changes: { actor: Actor; op: Op }[] };
	file_list: { path: string; items: FileItem[] };
	file_history: { history: { version: number; by: string; at: number; summary: string }[] };
	file_meta: { path: string; name: string; kind: string; type?: string | null; appName?: string | null; app?: string | null; role?: string | null; update?: { to: string } | null };
	file_read: { content?: string; type?: string; version?: number };
	log_query: { calls: { at: number; tool: string; ok: boolean; code?: string; preview: string }[] };
	account_list: Accounts;
	account_add: Accounts;
	account_code: Accounts;
	account_use: Accounts;
	agent_manage: { id?: string } | null;
}
export type AnswerOf<T extends string> = T extends keyof Answers ? Answers[T] : any;
