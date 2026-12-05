// A screen's conversations: what chat_get answers, the passing events laid over it, and the two
// arriving in either order.

import { describe, expect, it } from "vitest";
import { createEffect, createRoot, flush } from "solid-js";
import type { ChatEvent, ChatItem, ChatView } from "../core/types.ts";
import { createConversations } from "./conversations.ts";

const view = (fields: Partial<ChatView> = {}): ChatView => ({ agent: "zimmo", items: [], more: false, state: "idle", queue: [], held: false, usage: null, commands: [], ...fields });
const user = (n: number, text: string): ChatItem => ({ n, at: n, kind: "user", text });
const words = (n: number, text: string, streaming = false): ChatItem => ({ n, at: n, kind: "assistant", text, ...(streaming ? { streaming } : {}) });
const heard = (fields: Partial<ChatEvent>): ChatEvent => ({ agent: "zimmo", ...fields });

/** Conversations whose Core answers when the test says so. */
function deferred() {
	const waiting: { resolve: (v: ChatView) => void; agent: string; before?: number }[] = [];
	const conversations = createConversations((agent, before) => new Promise((resolve) => waiting.push({ resolve, agent, before })));
	return { ...conversations, waiting, answer: async (v: ChatView) => (waiting.shift()?.resolve(v), await Promise.resolve(), await Promise.resolve()) };
}

describe("a conversation follows its events", () => {
	it("items are added, changed in place and taken away", async () => {
		const c = deferred();
		c.load("zimmo");
		await c.answer(view({ items: [user(1, "hello")], commands: [{ name: "help" }] }));
		expect(c.chatOf("zimmo").loaded).toBe(true);
		c.hear(heard({ item: words(2, "", true), state: "streaming" }));
		const row = c.chatOf("zimmo").items[1]!;
		createRoot(() => createEffect(() => (row as { text: string }).text, () => {}));
		flush();
		c.hear(heard({ n: 2, field: "text", delta: "Hel" }));
		c.hear(heard({ n: 2, field: "text", delta: "lo." }));
		c.hear(heard({ n: 2, field: "thinking", delta: "hm" }));
		expect(c.chatOf("zimmo").items[1]).toMatchObject({ text: "Hello.", thinking: "hm", streaming: true });
		c.hear(heard({ item: words(2, "Hello."), state: "idle" }));
		expect(c.chatOf("zimmo").items[1]).toBe(row); // the same row, settled
		expect((row as { streaming?: boolean }).streaming).toBeUndefined();
		expect(c.chatOf("zimmo").state).toBe("idle");
		c.hear(heard({ gone: 1 }));
		expect(c.chatOf("zimmo").items.map((i) => i.n)).toEqual([2]);
	});

	it("how things stand follows: the queue, held, the reading, the commands", () => {
		const c = deferred();
		c.hear(heard({ state: "tool", queue: [{ id: "q1", text: "later", files: [] }], held: true, usage: { used: 10, max: 100, cost: 0, turns: 1, at: 1 }, commands: [{ name: "review" }] }));
		expect(c.chatOf("zimmo")).toMatchObject({ state: "tool", held: true, queue: [{ id: "q1" }], usage: { used: 10 }, commands: [{ name: "review" }] });
	});

	it("a new conversation empties it", async () => {
		const c = deferred();
		c.load("zimmo");
		await c.answer(view({ items: [user(1, "a"), words(2, "b")], more: true }));
		c.hear(heard({ reset: true, state: "idle", queue: [] }));
		expect(c.chatOf("zimmo").items).toEqual([]);
		expect(c.chatOf("zimmo").more).toBe(false);
	});

	it("earlier items go in front, once", async () => {
		const c = deferred();
		c.load("zimmo");
		await c.answer(view({ items: [user(5, "e"), words(6, "f")], more: true }));
		c.load("zimmo", 5);
		await c.answer(view({ items: [user(3, "c"), words(4, "d"), user(5, "e")], more: false }));
		expect(c.chatOf("zimmo").items.map((i) => i.n)).toEqual([3, 4, 5, 6]);
		expect(c.chatOf("zimmo").more).toBe(false);
	});

	it("a conversation nobody asked for reads as empty", () => {
		const c = deferred();
		expect(c.chatOf("nobody")).toMatchObject({ items: [], state: "idle", loaded: false });
		expect(c.chatOf(null).items).toEqual([]);
	});
});

describe("an answer that is older than what was heard", () => {
	it("does not take away a message sent while it was on its way", async () => {
		const c = deferred();
		c.load("zimmo"); // the composer turned to the agent…
		c.hear(heard({ item: user(1, "write a note"), state: "thinking" })); // …and a message went at once
		c.hear(heard({ item: { n: 2, at: 2, kind: "ask", notice: "n1", title: "May it write?", actions: [{ id: "yes", label: "Allow" }] }, state: "waiting" }));
		await c.answer(view({ items: [], state: "idle" })); // the Core's answer, from before the message
		const chat = c.chatOf("zimmo");
		expect(chat.items.map((i) => i.n)).toEqual([1, 2]);
		expect(chat.state).toBe("waiting");
		expect(chat.loaded).toBe(true);
	});

	it("keeps words that arrived meanwhile, and takes the rest from the answer", async () => {
		const c = deferred();
		c.hear(heard({ item: words(4, "So", true) }));
		c.load("zimmo");
		c.hear(heard({ n: 4, field: "text", delta: " far" }));
		c.hear(heard({ gone: 3 }));
		await c.answer(view({ items: [user(1, "old"), words(2, "older"), user(3, "to go"), words(4, "So", true)], commands: [{ name: "help" }], usage: { used: 1, max: 2, cost: 0, turns: 1, at: 1 } }));
		const chat = c.chatOf("zimmo");
		expect(chat.items.map((i) => i.n)).toEqual([1, 2, 4]);
		expect(chat.items[2]).toMatchObject({ text: "So far" });
		expect(chat.commands).toEqual([{ name: "help" }]);
		expect(chat.usage?.used).toBe(1);
	});

	it("after a new conversation heard meanwhile, only what came after it stays", async () => {
		const c = deferred();
		c.load("zimmo");
		c.hear(heard({ reset: true, state: "idle", queue: [], held: false, usage: null, commands: [] }));
		c.hear(heard({ item: user(9, "fresh") }));
		await c.answer(view({ items: [user(1, "old"), words(2, "older")], more: true }));
		expect(c.chatOf("zimmo").items.map((i) => i.n)).toEqual([9]);
		expect(c.chatOf("zimmo").more).toBe(false);
	});

	it("an answer with nothing heard meanwhile is taken as it is", async () => {
		const c = deferred();
		c.hear(heard({ item: user(1, "stale local") }));
		c.load("zimmo");
		await c.answer(view({ items: [user(7, "the Core's")], state: "tool" }));
		expect(c.chatOf("zimmo").items.map((i) => i.n)).toEqual([7]);
		expect(c.chatOf("zimmo").state).toBe("tool");
	});
});

describe("what is on screen holds its place", () => {
	it("is told before a change lands and may answer with what to do after", async () => {
		const c = deferred();
		const seen: string[] = [];
		const stop = c.follow((agent, kind) => {
			seen.push(`before ${kind} ${agent} ${c.chatOf(agent).items.length}`);
			return () => seen.push(`after ${kind} ${c.chatOf(agent).items.length}`);
		});
		c.hear(heard({ item: user(1, "a") }));
		c.load("zimmo");
		await c.answer(view({ items: [user(1, "a"), words(2, "b")] }));
		expect(seen).toEqual(["before event zimmo 0", "after event 1", "before view zimmo 1", "after view 2"]);
		stop();
		c.hear(heard({ item: user(3, "c") }));
		expect(seen).toHaveLength(4);
	});
});
