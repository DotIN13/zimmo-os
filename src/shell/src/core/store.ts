// The mirror: one reactive store that holds what the Core knows (/api/mirror) and takes in every
// event that changes it. The shell holds no truth of its own; every part of the screen reads from
// here, and a change touches only what reads the field that changed.
//
// Events replace whole lists (the roster, the apps) or one row (a window, a task, a notification).
// Each is laid into the store by id, so a row that is still there stays the same row: its part of
// the screen is not drawn again, only the fields that differ.

import { createStore, flush, reconcile, snapshot } from "solid-js";
import { boot, transport } from "./client.ts";
import type { Actor, CoreEvent, Mirror, Win } from "./types.ts";
import { metActor } from "../share/shares.ts";

export interface ShellStore {
	/** The mirror; null until the person is logged in. */
	m: Mirror | null;
	/** Is this the phone's one column? */
	phone: boolean;
}

/** Makes a store and what works on it. The shell has one (below); a test makes its own. */
export function createShellStore() {
	const [S, setS] = createStore<ShellStore>({ m: null, phone: false });
	const listeners = new Set<(e: CoreEvent) => void>();
	let cursor = 0;

	/** The mirror, for code that only runs once it is loaded. */
	const M = (): Mirror => {
		if (!S.m) throw new Error("The mirror is not loaded");
		return S.m;
	};

	return {
		S,
		M,
		/** The last event taken in. */
		cursor: () => cursor,
		/** Puts a whole mirror in (after login), or takes it out (null). */
		load(m: Mirror | null) {
			cursor = m?.cursor ?? 0;
			setS((s) => {
				s.m = m;
			});
			flush();
		},
		setPhone(phone: boolean) {
			setS((s) => {
				s.phone = phone;
			});
			flush();
		},
		/** A change the shell makes itself, ahead of the Core's word: a window dragged, an icon placed. */
		change(fn: (m: Mirror) => void) {
			setS((s) => {
				if (s.m) fn(s.m);
			});
			flush();
		},
		/** Takes one event into the mirror, then tells everyone who listens. */
		hear(e: CoreEvent) {
			if (!e.passing) cursor = Math.max(cursor, e.cursor);
			setS((s) => {
				if (s.m) take(s.m, e);
			});
			// what listens reads the mirror as it is after the event
			flush();
			for (const fn of [...listeners]) fn(e);
		},
		/** Hears every event after the mirror has taken it in. The answer stops it. */
		onEvent(fn: (e: CoreEvent) => void) {
			listeners.add(fn);
			return () => void listeners.delete(fn);
		},
	};
}

/** Lays `next` into a list of the mirror by id: rows that stay keep their place in the store. */
function lay<T extends { id: string }>(list: T[], next: T[]) {
	reconcile(next, "id")(list);
}

/** Puts one row into a list by id: laid over the row that is there, or added. */
function put<T extends { id: string }>(list: T[], row: T) {
	const at = list.findIndex((x) => x.id === row.id);
	if (at >= 0) reconcile(row, "id")(list[at] as T);
	else list.push(row);
}

/**
 * Windows the person closed here that the Core has not said are closed yet. Until it has, nothing
 * the Core says of such a window (it moved, a change is held) brings it back onto the screen.
 */
export const closing = new Set<string>();

function putWindow(m: Mirror, w: Win) {
	if (closing.has(w.id)) return;
	const list = w.widget ? m.desktop.widgets : m.desktop.windows;
	const old = list.find((x) => x.id === w.id);
	// only the mirror and window.opened carry a window's frame address: it is kept. So is its place
	// in the pile: one window's number says nothing by itself (the event's `order` says how they lie).
	put(list, old ? { ...w, frame: w.frame ?? old.frame, z: old.z } : w);
}

/** Lays the windows as the Core says they lie, back to front. */
function pile(m: Mirror, order: string[] | undefined) {
	if (!Array.isArray(order)) return;
	const at = new Map(order.map((id, i) => [id, i + 1]));
	for (const w of m.desktop.windows) {
		const z = at.get(w.id);
		if (z !== undefined && w.z !== z) w.z = z;
	}
}

const windowIn = (m: Mirror, id: string | null | undefined) => m.desktop.windows.find((w) => w.id === id) ?? m.desktop.widgets.find((w) => w.id === id);

/** Takes one event into a mirror (the store's draft). */
export function take(m: Mirror, e: CoreEvent) {
	const d = m.desktop;
	switch (e.type) {
		case "window.opened":
		case "window.arranged":
		case "shell.held":
			if (e.window?.id) putWindow(m, e.window);
			pile(m, e.order);
			break;
		case "window.closed":
			closing.delete(e.window);
			for (const list of [d.windows, d.widgets]) {
				const at = list.findIndex((w) => w.id === e.window);
				if (at >= 0) list.splice(at, 1);
			}
			if (d.focus === e.window) d.focus = null;
			pile(m, e.order);
			break;
		case "state.changed":
			for (const id of e.windows ?? []) {
				const w = windowIn(m, id);
				if (w) w.rev = e.rev;
			}
			break;
		case "person.focus":
			d.focus = e.window;
			if (e.window) {
				const top = Math.max(0, ...d.windows.map((w) => w.z));
				const w = windowIn(m, e.window);
				if (w && !w.widget) w.z = top + 1;
			}
			pile(m, e.order);
			break;
		case "workspace.changed":
			lay(d.workspaces, e.workspaces);
			break;
		case "workspace.switched":
			d.current = e.workspace;
			d.focus = null;
			break;
		case "shell.notification":
			if (e.cleared) {
				const at = m.notifications.findIndex((n) => n.id === e.cleared);
				if (at >= 0) m.notifications.splice(at, 1);
			} else if (e.notification) put(m.notifications, e.notification);
			break;
		case "task.changed":
			put(m.tasks, e.value);
			break;
		case "shell.agents":
			lay(m.agents, e.agents);
			break;
		case "shell.changed":
			if (m.shell) reconcile(e.shell, "id")(m.shell);
			else m.shell = e.shell;
			break;
		case "shell.accounts":
			reconcile(e.accounts, "id")(m.accounts);
			if (e.providers) m.providers = e.providers;
			break;
		case "shell.apps":
			lay(m.apps, e.apps);
			break;
		case "shell.grants":
			lay(m.grants, e.grants);
			break;
		case "shell.dnd":
			m.dnd = e.dnd;
			break;
		case "shell.person":
			m.person = { ...m.person, ...e.person };
			break;
	}
}

// ── the shell's own store ───────────────────────────────────────────────────

const own = createShellStore();
export const S = own.S;
export const M = own.M;
export const onEvent = own.onEvent;
export const change = own.change;
export const hear = own.hear;
export const setPhone = own.setPhone;

export async function loadMirror(): Promise<Mirror> {
	const m = await transport().mirror();
	if (m.error) throw Object.assign(new Error(m.error.message), m.error);
	own.load(m);
	return m;
}

let close: (() => void) | null = null;
/** Opens the event stream from the mirror's cursor. `onLost` runs when the session ends (lock, logout). */
export function connect(onLost: () => void) {
	close?.();
	const stop = (close = transport().events(own.cursor(), own.hear, async () => {
		// the stream reconnects by itself; if the session is gone, go back to the login window
		const b = await boot().catch(() => null);
		if (b && !b.signedIn && close === stop) {
			stop();
			onLost();
		}
	}));
}
export function disconnect() {
	close?.();
	close = null;
}

// ── reading the mirror ──────────────────────────────────────────────────────

const GREY: [string, string] = ["#b9bcc4", "#8a8e97"];

/** Who an id is, as the shell draws them: the person, an agent, the Core, an app, or a service. */
export function actorOf(id: string | null | undefined): Actor | null {
	const m = S.m;
	if (!id || !m) return null;
	if (id === m.person.id) return { id, name: m.person.name, avatar: m.person.avatar, kind: "person" };
	const agent = m.agents.find((a) => a.id === id);
	if (agent) return { id, kind: "agent", name: agent.name, avatar: agent.avatar };
	if (id === "zimmo.core") return { id, kind: "core", name: "ZimmoOS", avatar: { letter: "Z", colors: ["#3a3a3c", "#1d1d1f"] } };
	// someone met through a share
	const met = metActor(id);
	if (met) return met;
	if (id.startsWith("app:")) {
		const app = m.apps.find((a) => a.id === id.slice(4));
		return { id, kind: "app", name: app?.name ?? id.slice(4), avatar: { letter: (app?.name ?? "A")[0] ?? "A", colors: ["#5ac8fa", "#007aff"] } };
	}
	return { id, kind: "service", name: id === "disk" ? "Disk" : id, avatar: { letter: (id[0] ?? "?").toUpperCase(), colors: GREY } };
}

export const allWindows = (): Win[] => (S.m ? [...S.m.desktop.windows, ...S.m.desktop.widgets] : []);
export const windowById = (id: string | null | undefined): Win | undefined => (S.m && id ? windowIn(S.m, id) : undefined);
export const appOf = (w: { appId: string | null } | undefined) => (w ? S.m?.apps.find((a) => a.id === w.appId) : undefined);

/** A plain copy of a part of the mirror, to send somewhere or to keep past a change. */
export const plain = <T>(value: T): T => structuredClone(snapshot(value));
/** The window the person is in. */
export const focused = (): Win | undefined => windowById(S.m?.desktop.focus);
