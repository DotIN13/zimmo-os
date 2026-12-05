// Who the composer talks to, and what it does with a message. The composer is the one place the
// person writes to an agent; this file holds how it stands (which agent, whether the conversation
// is open, the files to send along) and its actions (pick, send, stop, attach). The parts that
// draw it are Composer.tsx and Conversation.tsx; the rest of the shell reaches it through here.
//
//   Enter          sends. While the agent works, the message steers it: it reads it at its next step.
//   ⌘Enter         while the agent works, queues the message for when the turn ends
//   Shift Enter    a new line
//   /              at the start lists commands;  @  at the start names another agent
//   Escape         closes a menu, then the conversation

import { createSignal } from "solid-js";
import { call, upload as uploadFile } from "../core/client.ts";
import { S } from "../core/store.ts";
import type { Agent, Model, SentFile } from "../core/types.ts";
import { reducedMotion } from "../ui/kit.tsx";
import { BUSY, chatOf, loadChat } from "./conversations.ts";

export const MODES = [
	{ id: "ask", label: "Ask first", icon: "shield", note: "Each change waits for your yes: a file it writes, a command it runs, what it changes on the desktop." },
	{ id: "edit", label: "Edit freely", icon: "square-pen", note: "It changes what it can reach without asking. Commands it runs can only write in its folders." },
	{ id: "plan", label: "Plan only", icon: "clipboard-list", note: "It looks and tells you its plan. Nothing is changed until you say go ahead." },
	{ id: "auto", label: "Auto", icon: "zap", note: "It reaches your whole home folder without asking. Parts you locked stay locked." },
] as const;
export const EFFORTS = [null, "low", "medium", "high", "xhigh", "max"] as const;
export type EffortChoice = (typeof EFFORTS)[number];
export const effortWord = (e: string | null | undefined) => ({ low: "Low", medium: "Medium", high: "High", xhigh: "Higher", max: "Max" })[e ?? ""] ?? "Default";

// ── how the composer stands ─────────────────────────────────────────────────

const [to, setTo] = createSignal<string | null>(null);
const [shown, setShown] = createSignal(false);
const [files, setFiles] = createSignal<SentFile[]>([]);
/** What is in the field, as last typed or put there: the field itself is the browser's. */
const [text, setText] = createSignal("");
const [boxOpen, setBoxOpen] = createSignal(false);
/** The conversation's panel: made when first opened and kept; while it closes it is leaving. */
const [panelMade, setPanelMade] = createSignal(false);
const [panelLeaving, setPanelLeaving] = createSignal(false);
let leaveTimer: ReturnType<typeof setTimeout> | undefined;

export { shown, files, text, boxOpen, setBoxOpen, panelMade, panelLeaving };

/** The composer's field and box, once they are on screen. */
export const parts: { input?: HTMLTextAreaElement; box?: HTMLElement; list?: HTMLElement } = {};
/** How a failure is shown: the desktop puts its banner here. */
let failed: (err: unknown) => void = (err) => console.warn("[zimmo]", err);
export const onFailure = (fn: (err: unknown) => void) => (failed = fn);
export const fail = (err: unknown) => failed(err);
/** Opens the accounts sheet: put in by the part that draws it. */
export const sheets: { accounts: () => void } = { accounts: () => {} };

export const agents = (): Agent[] => S.m?.agents.filter((a) => !a.retired) ?? [];
/** The agent the composer talks to: the one picked, else Zimmo, else the first. */
export const agent = (): Agent | null => agents().find((a) => a.id === to()) ?? agents().find((a) => a.id === "zimmo") ?? agents()[0] ?? null;
export const chat = () => chatOf(agent()?.id);
export const busy = () => BUSY.includes(chat().state);

/** The models an agent can be put on: those of the account it spends (each account lists its own), else the first account's. */
export function modelsFor(a: Pick<Agent, "account"> | null | undefined): Model[] {
	const accounts = S.m?.accounts?.accounts ?? [];
	const mine = accounts.find((x) => x.id === a?.account) ?? accounts.find((x) => x.id === S.m?.accounts?.active) ?? accounts[0];
	if (mine?.models?.length) return mine.models;
	return (S.m?.providers ?? []).flatMap((p) => p.list ?? p.models.map((id) => ({ id, model: id.split("/").pop(), label: id.split("/").pop() ?? id })));
}
export const modelLabel = (a: Agent) => (a.model ? (modelsFor(a).find((m) => m.id === a.model)?.label ?? a.model.split("/").pop() ?? a.model) : "No model");

const draftKey = (id: string) => `zimmo.draft.${S.m?.person.id}.${id}`;
const toKey = () => `zimmo.to.${S.m?.person.id}`;

/** Puts words in the field, as if typed. */
export function setField(value: string) {
	if (parts.input) parts.input.value = value;
	setText(value);
	grow();
}

/** The field grows with what is written, to a few lines. */
export function grow() {
	const input = parts.input;
	if (!input) return;
	input.style.height = "auto";
	input.style.height = `${Math.min(input.scrollHeight, 132)}px`;
}

/** The person typed: the draft is kept for this agent, on this browser. */
export function typed(value: string) {
	setText(value);
	const a = agent();
	if (!a) return;
	if (value) localStorage.setItem(draftKey(a.id), value);
	else localStorage.removeItem(draftKey(a.id));
}

/** Called when the composer comes on screen: who it talked to last, and the draft left for them. */
export function wake() {
	setTo(localStorage.getItem(toKey()));
	setFiles([]);
	setShown(false);
	setPanelLeaving(false);
	setPanelMade(false);
	const a = agent();
	setField(a ? (localStorage.getItem(draftKey(a.id)) ?? "") : "");
	if (a) loadChat(a.id);
}

/** Turns the composer to another agent. The draft for the one before is kept, and this one's comes back. */
export function pick(id: string) {
	const before = agent();
	if (parts.input && before) {
		if (parts.input.value) localStorage.setItem(draftKey(before.id), parts.input.value);
		else localStorage.removeItem(draftKey(before.id));
	}
	setTo(id);
	localStorage.setItem(toKey(), id);
	setField(localStorage.getItem(draftKey(id)) ?? "");
	setFiles([]);
	if (shown()) openChat(id);
	// its commands and its queue are wanted in the composer even while the conversation is closed
	else if (!chatOf(id).loaded) loadChat(id);
}

// ── the conversation above the composer ─────────────────────────────────────

/** Opens the conversation with the agent the composer talks to (or `id`, when it was just picked). */
export function openChat(id?: string) {
	const target = id ?? agent()?.id;
	if (!target) return;
	clearTimeout(leaveTimer);
	setPanelLeaving(false);
	setPanelMade(true);
	setShown(true);
	setBoxOpen(true);
	if (!chatOf(target).loaded) loadChat(target);
	// it opens at its foot: the newest words
	requestAnimationFrame(() => parts.list && (parts.list.scrollTop = parts.list.scrollHeight));
}

/** The conversation shown or hidden, from the composer's own button. */
export const toggleChat = () => (shown() ? closeChat() : openChat());

export function closeChat() {
	if (!shown()) return;
	setShown(false);
	// it leaves, then is hidden (it stays in the page, to open again)
	clearTimeout(leaveTimer);
	if (!reducedMotion()) {
		setPanelLeaving(true);
		leaveTimer = setTimeout(() => setPanelLeaving(false), 180);
	}
	if (!parts.input?.value && !files().length && document.activeElement !== parts.input) setBoxOpen(false);
}

/** Turns to an agent's conversation from elsewhere: a notification whose answer needs the person's own words. */
export function showChat(agentId?: string | null) {
	if (agentId && agentId !== agent()?.id && agents().some((a) => a.id === agentId)) pick(agentId);
	openChat(agentId && agents().some((a) => a.id === agentId) ? agentId : undefined);
}

/** Is the conversation with this agent open on this screen? Its answer needs no banner then. */
export const watching = (agentId: string) => shown() && agent()?.id === agentId && !document.hidden;
/** Is the person writing a message? Banners wait while they are (spec §7, Calm). */
export const typing = () => !!parts.input?.value && document.activeElement === parts.input;
export const focusComposer = () => parts.input?.focus();
/** The composer's box on screen, for something dragged onto it. */
export const composerBox = () => parts.box?.getBoundingClientRect() ?? null;

// ── sending ─────────────────────────────────────────────────────────────────

export async function send({ queue = false } = {}) {
	const a = agent();
	const words = (parts.input?.value ?? "").trim();
	const sending = files();
	if (!a || (!words && !sending.length)) return;
	setField("");
	setFiles([]);
	localStorage.removeItem(draftKey(a.id));
	openChat();
	try {
		const out = await call("task_create", { text: words, to: a.id, ...(queue ? { when: "queue" } : {}), ...(sending.length ? { files: sending.map((f) => f.path) } : {}) });
		if (out.open === "accounts") sheets.accounts();
		if (out.worker && out.worker !== a.id) pick(out.worker); // "@name …" went to someone else: follow it there
	} catch (err) {
		// the Core said no: the words come back, to be sent again or changed
		setField(words);
		typed(words);
		setFiles(sending);
		fail(err);
	}
}

/** Sends a line as if typed, for a button that stands for a command. */
export const ask = (line: string) => {
	const a = agent();
	if (!a) return;
	openChat();
	call("task_create", { text: line, to: a.id }).catch(fail);
};

export const stop = () => {
	const a = agent();
	if (a) call("chat_stop", { agent: a.id }).catch(fail);
};

/** Changes how the agent in the composer works: its mode, model or effort. */
export const update = (fields: Record<string, unknown>) => {
	const a = agent();
	if (a) call("agent_manage", { do: "update", id: a.id, ...fields }).catch(fail);
};

// ── files to send along ─────────────────────────────────────────────────────

/** Files from this computer (picked, pasted or dropped): they are brought in, then sent along. */
export async function upload(list: File[]) {
	for (const file of list.slice(0, 10)) {
		try {
			const out = await uploadFile("~/Documents/Sent to agents", file.name, file);
			attachFile(out.path);
		} catch (err) {
			fail(err instanceof Error && err.message !== "That could not be brought in" ? err : new Error("That file could not be taken"));
		}
	}
}

/** A file of the desktop to send along with the next message (a Desktop icon dropped on the composer). */
export function attachFile(path: string) {
	if (files().some((f) => f.path === path) || files().length >= 10) return;
	setFiles((list) => [...list, { path, name: path.split("/").pop() ?? path }]);
	setBoxOpen(true);
	parts.input?.focus();
}

export const dropFile = (file: SentFile) => setFiles((list) => list.filter((f) => f.path !== file.path));

/** Puts a message back in the field with its files (going back to before it). */
export function restore(words: string, sent: SentFile[]) {
	setField(words);
	setFiles(sent.map((f) => ({ path: f.path, name: f.name })));
	parts.input?.focus();
}
