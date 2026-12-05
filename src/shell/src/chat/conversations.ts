// The conversations as this screen holds them. The Core keeps each agent's conversation; a screen
// asks for the last items (chat_get), earlier ones as the person scrolls back, and follows the
// passing events (shell.chat) that add an item, change one, carry words as they arrive, or say
// how things stand. Each item is laid in by its number, so an item on screen stays the same row
// while its words arrive.

import { createStore, flush, reconcile, snapshot } from "solid-js";
import { call } from "../core/client.ts";
import type { ChatEvent, ChatItem, ChatState, ChatView, Command, Queued, Usage } from "../core/types.ts";

export interface Chat {
	items: ChatItem[];
	state: ChatState;
	queue: Queued[];
	held: boolean;
	usage: Usage | null;
	commands: Command[];
	/** There are earlier items than the first one here. */
	more: boolean;
	/** The Core has answered for this conversation at least once. */
	loaded: boolean;
}

const empty = (): Chat => ({ items: [], state: "idle", queue: [], held: false, usage: null, commands: [], more: false, loaded: false });
const NONE: Chat = Object.freeze(empty()) as Chat;

export const BUSY: ChatState[] = ["thinking", "streaming", "tool", "waiting"];
export const stateWords: Partial<Record<ChatState, string>> = { thinking: "Thinking", streaming: "Writing", tool: "Working", waiting: "Waiting on you" };

/** Takes a passing event into one conversation (a store's draft). */
export function takeChat(c: Chat, e: ChatEvent) {
	if (e.reset) {
		c.items = [];
		c.more = false;
	}
	if (e.item) {
		const item = e.item;
		const at = c.items.findIndex((i) => i.n === item.n);
		if (at >= 0) reconcile(item, "n")(c.items[at] as ChatItem);
		else c.items.push(item);
	}
	if (e.gone !== undefined) {
		const at = c.items.findIndex((i) => i.n === e.gone);
		if (at >= 0) c.items.splice(at, 1);
	}
	if (e.delta && e.field) {
		const item = c.items.find((i) => i.n === e.n);
		if (item?.kind === "assistant") item[e.field] = (item[e.field] ?? "") + e.delta;
	}
	if (e.state !== undefined) c.state = e.state;
	if (e.queue !== undefined) c.queue = e.queue;
	if (e.held !== undefined) c.held = e.held;
	if (e.usage !== undefined) c.usage = e.usage;
	if (e.commands !== undefined) c.commands = e.commands;
}

/** Takes what chat_get answered: the last items, or (with `earlier`) those before the first one here. */
export function takeView(c: Chat, view: ChatView, earlier: boolean) {
	if (earlier) c.items.unshift(...view.items.filter((i) => !c.items.some((x) => x.n === i.n)));
	else {
		c.items = view.items;
		c.state = view.state;
		c.queue = view.queue;
		c.held = view.held;
		c.usage = view.usage;
		c.commands = view.commands;
	}
	c.more = view.more;
	c.loaded = true;
}

/** Makes the conversations of one screen. The shell has one (below); a test makes its own. */
export function createConversations(fetchView: (agent: string, before?: number) => Promise<ChatView> = (agent, before) => call("chat_get", { agent, ...(before ? { before } : {}) })) {
	const [chats, setChats] = createStore<Record<string, Chat>>({});
	const loading = new Set<string>();

	// What is on screen may want to hold its place across a change (the list stays at its foot, or
	// where it was when earlier items arrive): it hears of the change before, and may answer with
	// what to do once the screen has taken it in.
	type Kind = "event" | "view" | "earlier";
	const followers = new Set<(agent: string, kind: Kind) => (() => void) | void>();

	const write = (id: string, kind: Kind, fn: (c: Chat) => void) => {
		const after = [...followers].map((f) => f(id, kind));
		setChats((all) => {
			fn((all[id] ??= empty()));
		});
		flush();
		for (const run of after) run?.();
	};

	// A conversation asked for is answered a moment later, and events for it may be heard in that
	// moment (a message sent just after the composer turned to an agent). The answer is then older
	// than what the screen already holds, so what was heard meanwhile is laid over it again.
	interface Flight {
		items: Set<number>;
		gone: Set<number>;
		fields: Set<"state" | "queue" | "held" | "usage" | "commands">;
		reset: boolean;
	}
	const flights = new Map<string, Flight>();
	const note = (f: Flight, e: ChatEvent) => {
		if (e.reset) (f.reset = true), f.items.clear(), f.gone.clear();
		if (e.item) f.items.add(e.item.n);
		if (e.delta && e.n !== undefined) f.items.add(e.n);
		if (e.gone !== undefined) (f.gone.add(e.gone), f.items.delete(e.gone));
		for (const key of ["state", "queue", "held", "usage", "commands"] as const) if (e[key] !== undefined) f.fields.add(key);
	};
	const overlay = (c: Chat, mine: Chat, f: Flight) => {
		if (f.reset) {
			c.items = mine.items;
			c.more = false;
		} else {
			for (const n of f.items) {
				const item = mine.items.find((i) => i.n === n);
				if (!item) continue;
				const at = c.items.findIndex((i) => i.n === n);
				if (at >= 0) c.items[at] = item;
				else {
					const after = c.items.findIndex((i) => i.n > n);
					c.items.splice(after < 0 ? c.items.length : after, 0, item);
				}
			}
			for (const n of f.gone) {
				const at = c.items.findIndex((i) => i.n === n);
				if (at >= 0) c.items.splice(at, 1);
			}
		}
		for (const key of f.fields) (c as unknown as Record<string, unknown>)[key] = mine[key];
	};

	return {
		chats,
		/** A conversation as it stands; one nobody has asked for yet reads as empty. */
		chatOf: (id: string | null | undefined): Chat => (id && chats[id]) || NONE,
		hear(e: ChatEvent) {
			const flight = flights.get(e.agent);
			if (flight) note(flight, e);
			write(e.agent, "event", (c) => takeChat(c, e));
		},
		/** Hears of every change to a conversation before it lands; the answer runs after. Returns what stops it. */
		follow(fn: (agent: string, kind: Kind) => (() => void) | void) {
			followers.add(fn);
			return () => void followers.delete(fn);
		},
		/** Asks the Core for a conversation, or for the items before `before`. */
		async load(id: string, before?: number) {
			const key = `${id}:${before ?? ""}`;
			if (loading.has(key)) return;
			loading.add(key);
			const flight: Flight | null = before === undefined ? { items: new Set(), gone: new Set(), fields: new Set(), reset: false } : null;
			if (flight) flights.set(id, flight);
			try {
				const view = await fetchView(id, before);
				if (!flight) return write(id, "earlier", (c) => takeView(c, view, true));
				flights.delete(id);
				const heard = flight.reset || flight.items.size || flight.gone.size || flight.fields.size;
				const mine = heard && chats[id] ? structuredClone(snapshot(chats[id])) : null;
				write(id, "view", (c) => {
					takeView(c, view, false);
					if (mine) overlay(c, mine, flight);
				});
			} catch (err) {
				if ((err as { code?: string }).code !== "not_found") console.warn("[zimmo] conversation:", (err as Error).message);
			} finally {
				loading.delete(key);
				if (flight && flights.get(id) === flight) flights.delete(id);
			}
		},
		/** Forgets everything (the person logged out, or another one logged in). */
		clear() {
			setChats((all) => {
				for (const id of Object.keys(all)) delete all[id];
			});
			flush();
		},
	};
}

const own = createConversations();
export const chatOf = own.chatOf;
export const hearChat = own.hear;
export const loadChat = own.load;
export const clearChats = own.clear;
export const followChat = own.follow;
