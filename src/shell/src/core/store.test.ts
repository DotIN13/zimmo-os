// The mirror takes events in: each test starts from a mirror the reference Core really gave
// (fixtures/mirror.json, the example desktop) and lays events of the Core's shapes over it.

import { describe, expect, it } from "vitest";
import { createEffect, createRoot, flush } from "solid-js";
import { createShellStore } from "./store.ts";
import type { Agent, CoreEvent, Mirror, Notice, Task, Win } from "./types.ts";
import fixture from "./fixtures/mirror.json" with { type: "json" };

const fresh = () => {
	const store = createShellStore();
	store.load(structuredClone(fixture) as unknown as Mirror);
	return store;
};
/** Reads something as the screen would: an effect that counts how often it ran. */
function observe(read: () => unknown) {
	let runs = 0;
	const dispose = createRoot((d) => {
		createEffect(read, () => void runs++);
		return d;
	});
	flush();
	return { runs: () => runs, dispose };
}
const event = <T extends CoreEvent["type"]>(type: T, fields: object, cursor = 100): CoreEvent => ({ cursor, at: 1, actor: null, task: null, type, ...fields }) as CoreEvent;

describe("windows", () => {
	it("an opened window is added, with its frame address", () => {
		const { M, hear } = fresh();
		const w = { ...structuredClone(fixture.desktop.windows[0]), id: "win_new", frame: "/frame/win_new.abc/" } as unknown as Win;
		hear(event("window.opened", { window: w }));
		expect(M().desktop.windows.at(-1)?.id).toBe("win_new");
		expect(M().desktop.windows.at(-1)?.frame).toBe("/frame/win_new.abc/");
	});

	it("an arranged window keeps its row and its frame address", () => {
		const { M, hear } = fresh();
		const before = M().desktop.windows[1]!;
		observe(() => before.title);
		const moved = { ...structuredClone(fixture.desktop.windows[1]), frame: undefined, place: { desktop: { x: 5, y: 6, w: 300, h: 200 } }, maximized: true } as unknown as Win;
		hear(event("window.arranged", { window: moved }));
		const after = M().desktop.windows[1]!;
		expect(after).toBe(before); // the same row of the store
		expect(after.place.desktop).toEqual({ x: 5, y: 6, w: 300, h: 200 });
		expect(after.maximized).toBe(true);
		expect(after.frame).toBe(fixture.desktop.windows[1]!.frame);
	});

	it("a widget goes to the widgets", () => {
		const { M, hear } = fresh();
		const sticker = { ...structuredClone(fixture.desktop.widgets[0]), id: "win_sticker2" } as unknown as Win;
		hear(event("window.opened", { window: sticker }));
		expect(M().desktop.widgets.some((w) => w.id === "win_sticker2")).toBe(true);
		expect(M().desktop.windows.some((w) => w.id === "win_sticker2")).toBe(false);
	});

	it("a closed window goes, and focus with it", () => {
		const { M, hear } = fresh();
		const focus = M().desktop.focus!;
		hear(event("window.closed", { window: focus, file: "/x" }));
		expect(M().desktop.windows.some((w) => w.id === focus)).toBe(false);
		expect(M().desktop.focus).toBe(null);
	});

	it("focus brings a window to the front", () => {
		const { M, hear } = fresh();
		const back = [...M().desktop.windows].sort((a, b) => a.z - b.z)[0]!;
		const top = Math.max(...M().desktop.windows.map((w) => w.z));
		hear(event("person.focus", { window: back.id, workspace: back.workspace }));
		expect(M().desktop.focus).toBe(back.id);
		expect(M().desktop.windows.find((w) => w.id === back.id)!.z).toBe(top + 1);
	});

	it("the pile is the Core's: an event's order lays every window, and one window's number never does", () => {
		const { M, hear } = fresh();
		const ids = M().desktop.windows.map((w) => w.id);
		// presses counted here alone would let this screen's numbers run away from the Core's
		for (let i = 0; i < 30; i++) hear(event("person.focus", { window: ids[i % ids.length]!, workspace: M().desktop.current }));
		const front = [...M().desktop.windows].sort((a, b) => b.z - a.z)[0]!;
		// a moved window arrives with the Core's own small number: it keeps its place here
		const moved = { ...structuredClone(fixture.desktop.windows.find((w) => w.id === front.id)), frame: undefined, z: 1 } as unknown as Win;
		hear(event("window.arranged", { window: moved }));
		expect([...M().desktop.windows].sort((a, b) => b.z - a.z)[0]!.id).toBe(front.id);
		// with the order, the pile is exactly as told, numbered from 1
		const order = [ids[2]!, ids[0]!, ids[1]!];
		hear(event("window.arranged", { window: moved, order }));
		expect([...M().desktop.windows].sort((a, b) => a.z - b.z).map((w) => w.id)).toEqual(order);
		expect(M().desktop.windows.map((w) => w.z).sort()).toEqual([1, 2, 3]);
		hear(event("person.focus", { window: ids[0]!, workspace: M().desktop.current, order: [ids[2]!, ids[1]!, ids[0]!] }));
		expect([...M().desktop.windows].sort((a, b) => a.z - b.z).map((w) => w.id)).toEqual([ids[2]!, ids[1]!, ids[0]!]);
	});

	it("a change to a file's state moves its windows' revision", () => {
		const { M, hear } = fresh();
		const w = M().desktop.windows[0]!;
		hear(event("state.changed", { file: w.file, id: "d", rev: 41, ops: [], windows: [w.id] }));
		expect(M().desktop.windows[0]!.rev).toBe(41);
	});

	it("held changes show on the window and clear again", () => {
		const { M, hear } = fresh();
		const w = structuredClone(fixture.desktop.windows[1]) as unknown as Win;
		hear(event("shell.held", { window: { ...w, held: { count: 3, by: ["scout"] } } }));
		expect(M().desktop.windows[1]!.held).toEqual({ count: 3, by: ["scout"] });
		hear(event("shell.held", { window: { ...w, held: null } }));
		expect(M().desktop.windows[1]!.held).toBe(null);
	});
});

describe("workspaces", () => {
	it("switching changes the current one and drops focus", () => {
		const { M, hear } = fresh();
		const other = M().desktop.workspaces[1]!.id;
		hear(event("workspace.switched", { workspace: other }));
		expect(M().desktop.current).toBe(other);
		expect(M().desktop.focus).toBe(null);
	});

	it("the list is laid in by id: a renamed workspace is the same row", () => {
		const { M, hear } = fresh();
		const first = M().desktop.workspaces[0]!;
		observe(() => first.name);
		const next = structuredClone(fixture.desktop.workspaces);
		next[0]!.name = "Lisbon";
		next.push({ id: "w_new", name: "Workspace 4", creator: "ana" });
		hear(event("workspace.changed", { workspaces: next }));
		expect(M().desktop.workspaces[0]).toBe(first);
		expect(first.name).toBe("Lisbon");
		expect(M().desktop.workspaces).toHaveLength(4);
	});
});

describe("notifications, tasks, the roster", () => {
	it("a notification is added, changed in place by id, and cleared", () => {
		const { M, hear } = fresh();
		const count = M().notifications.length;
		const n: Notice = { id: "n_x", from: "scout", kind: "info", title: "Hello", priority: "normal", created: 5, read: false, actions: [] };
		hear(event("shell.notification", { notification: n, banner: true }));
		expect(M().notifications).toHaveLength(count + 1);
		const row = M().notifications.at(-1)!;
		observe(() => row.title);
		hear(event("shell.notification", { notification: { ...n, title: "Hello again", answer: { action: "ok", by: "ana", at: 9 } }, banner: false }));
		expect(M().notifications).toHaveLength(count + 1);
		expect(M().notifications.at(-1)).toBe(row);
		expect(row.title).toBe("Hello again");
		expect(row.answer?.action).toBe("ok");
		hear(event("shell.notification", { cleared: "n_x" }));
		expect(M().notifications).toHaveLength(count);
	});

	it("a task changes in place by id, or is added", () => {
		const { M, hear } = fresh();
		const first = M().tasks[0]!;
		observe(() => first.status);
		const changed = { ...structuredClone(fixture.tasks[0]), status: "done", result: "All booked." } as unknown as Task;
		hear(event("task.changed", { value: changed }));
		expect(M().tasks[0]).toBe(first);
		expect(first.status).toBe("done");
		expect(first.result).toBe("All booked.");
		hear(event("task.changed", { value: { ...changed, id: "t_new" } }));
		expect(M().tasks.at(-1)?.id).toBe("t_new");
	});

	it("the roster is laid in by id: an agent that stays is the same row", () => {
		const { M, hear } = fresh();
		const scout = M().agents.find((a) => a.id === "scout")!;
		observe(() => scout.state);
		const next = (structuredClone(fixture.agents) as unknown as Agent[]).filter((a) => a.id !== "echo");
		next.find((a) => a.id === "scout")!.state = "thinking";
		hear(event("shell.agents", { agents: next }));
		expect(M().agents.find((a) => a.id === "scout")).toBe(scout);
		expect(scout.state).toBe("thinking");
		expect(M().agents.some((a) => a.id === "echo")).toBe(false);
	});

	it("the look, the accounts, the grants and Do Not Disturb follow", () => {
		const { M, hear } = fresh();
		hear(event("shell.changed", { shell: { ...structuredClone(fixture.shell), theme: { mode: "dark", accent: "#ff0000" }, desktop: { places: { "Trip plan.trip": { x: 10, y: 20 } } } } }));
		expect(M().shell?.theme?.mode).toBe("dark");
		expect(M().shell?.desktop?.places?.["Trip plan.trip"]).toEqual({ x: 10, y: 20 });
		hear(event("shell.accounts", { accounts: { accounts: [{ id: "machine", email: "a@b.c", models: [] }], active: "machine", installed: true, signingIn: null }, providers: [{ models: ["anthropic/sonnet"] }] }));
		expect(M().accounts.accounts[0]?.email).toBe("a@b.c");
		expect(M().providers[0]?.models).toEqual(["anthropic/sonnet"]);
		hear(event("shell.grants", { grants: [{ id: "g1", actor: "scout", allow: "post to mastodon.social" }] }));
		expect(M().grants).toHaveLength(1);
		hear(event("shell.dnd", { dnd: true }));
		expect(M().dnd).toBe(true);
	});
});

describe("how the store tells", () => {
	it("listeners hear an event after the mirror has taken it in, and the cursor moves", () => {
		const store = fresh();
		const seen: (string | null)[] = [];
		const stop = store.onEvent((e) => e.type === "workspace.switched" && seen.push(store.M().desktop.current));
		const other = store.M().desktop.workspaces[2]!.id;
		store.hear(event("workspace.switched", { workspace: other }, 77));
		expect(seen).toEqual([other]);
		expect(store.cursor()).toBe(77);
		stop();
		store.hear(event("workspace.switched", { workspace: store.M().desktop.workspaces[0]!.id }, 78));
		expect(seen).toHaveLength(1);
	});

	it("a passing event does not move the cursor back", () => {
		const store = fresh();
		store.hear(event("shell.dnd", { dnd: true }, 90));
		store.hear({ ...event("shell.chat", { agent: "scout", state: "thinking" }, 12), passing: true });
		expect(store.cursor()).toBe(90);
	});

	it("only what reads a changed field runs again", () => {
		const store = fresh();
		const title = observe(() => store.M().desktop.windows[1]!.title);
		const place = observe(() => store.M().desktop.windows[1]!.place.desktop.x);
		const agents = observe(() => store.M().agents.map((a) => a.state).join());
		const base = [title.runs(), place.runs(), agents.runs()];
		const moved = { ...structuredClone(fixture.desktop.windows[1]), place: { desktop: { ...fixture.desktop.windows[1]!.place.desktop, x: 999 } } } as unknown as Win;
		store.hear(event("window.arranged", { window: moved }));
		expect([title.runs(), place.runs(), agents.runs()]).toEqual([base[0], base[1]! + 1, base[2]]);
		// the roster sent again as it was changes nothing on screen
		store.hear(event("shell.agents", { agents: structuredClone(fixture.agents) }));
		expect(agents.runs()).toBe(base[2]);
	});

	it("a change the shell makes itself shows at once", () => {
		const store = fresh();
		store.change((m) => {
			m.desktop.windows[0]!.place.desktop.x = 321;
		});
		expect(store.M().desktop.windows[0]!.place.desktop.x).toBe(321);
	});
});
