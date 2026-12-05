// What an agent asks of an open drawing beyond the four plain actions (spec CANVAS-CATCH-UP §2.7):
// to see what it made (`look`, a picture that reaches the agent as an image), the boxes after
// layout and what goes wrong in them (`boxes`), a free place (`room`), several changes in one call
// and one step of undo (`batch`), a copy of an item with changes (`copy`), and the file's variables
// and themes (`variables`).
//
// A change is worked out on a scratch engine loaded with the drawing as it is, and only the
// operations it made are answered: the Core makes them as the agent who asked, so the person's own
// undo and the authorship of each change stay true.

import { Pen } from "./pen/pen.js";
import { measure, pen, pictureOf } from "./main";

declare const zimmo: any;

type Input = Record<string, any>;
type Step = { op: string; [key: string]: any };

const fail = (words: string): never => {
	throw new Error(words);
};

/** Runs steps on a copy of the drawing; answers the operations they made and what each step made. */
function scratch(run: (s: Pen) => unknown[]): { ops: unknown[]; made: unknown[] } {
	const s = new Pen(Date.now() % 2 ** 31);
	try {
		s.set_measure(measure);
		s.set_moves(false);
		s.load(pen.state());
		s.set_viewport(1000, 800);
		const made = run(s);
		// the engine hands its changes over in slices that do not depend on each other, each after the
		// last was taken in: here every slice is taken and acknowledged, in order, until none is left
		const ops: unknown[] = [];
		for (let k = 0; k < 10_000; k++) {
			const change = s.take_change();
			if (!change) break;
			ops.push(...JSON.parse(change));
			s.ack(change);
		}
		return { ops, made };
	} finally {
		s.free();
	}
}

const call = (s: Pen, name: string, args: unknown) => {
	let text = "";
	try {
		text = s.command(name, JSON.stringify(args ?? null));
	} catch (err) {
		fail(String(err));
	}
	return text ? JSON.parse(text) : null;
};

/** The item with this id in a document, and the list it is in. */
function find(children: any[], id: string): { node: any; parent: string | null } | null {
	const walk = (list: any[], parent: string | null): { node: any; parent: string | null } | null => {
		for (const n of list ?? []) {
			if (n?.id === id) return { node: n, parent };
			const deeper = walk(n?.children, n?.id ?? null);
			if (deeper) return deeper;
		}
		return null;
	};
	return walk(children, null);
}

/** One step of a batch on the scratch engine. Answers what it made, if anything. */
function step(s: Pen, st: Step): unknown {
	switch (st.op) {
		case "insert": {
			if (!st.node?.type) fail("insert needs a node with a type");
			const out = call(s, "insert", { node: st.node, parent: st.parent });
			return { op: "insert", id: out?.id ?? st.node.id };
		}
		case "update":
			if (!st.id || typeof st.set !== "object") fail("update needs an id and set");
			call(s, "set", { keys: [st.id], set: st.set });
			return null;
		case "move":
			if (!st.id) fail("move needs an id");
			call(s, "set", { keys: [st.id], set: { x: Number(st.x), y: Number(st.y) } });
			return null;
		case "delete":
			if (!st.id) fail("delete needs an id");
			call(s, "select", { keys: [st.id] });
			call(s, "delete", null);
			return null;
		case "copy": {
			const doc = JSON.parse(s.state());
			const got = find(doc.children, st.id) ?? fail(`There is no item "${st.id}"`);
			const copy = JSON.parse(JSON.stringify(got.node));
			// fresh ids all the way down, the engine makes them; the copy's own may be asked for
			const strip = (n: any) => {
				delete n.id;
				(n.children ?? []).forEach(strip);
			};
			strip(copy);
			if (st.as) copy.id = st.as;
			Object.assign(copy, st.set ?? {});
			if (st.descendants && copy.type === "ref") copy.descendants = { ...(copy.descendants ?? {}), ...st.descendants };
			if (st.x !== undefined) copy.x = Number(st.x);
			if (st.y !== undefined) copy.y = Number(st.y);
			const out = call(s, "insert", { node: copy, parent: st.parent ?? got.parent ?? undefined });
			return { op: "copy", of: st.id, id: out?.id ?? copy.id };
		}
		case "variable":
			if (!st.name) fail("variable needs a name");
			call(s, "variable", { name: st.name, value: st.value ?? null });
			return null;
		case "themes":
			call(s, "themes", { themes: st.themes ?? null });
			return null;
		case "boolean": {
			if (!Array.isArray(st.ids) || st.ids.length < 1) fail("boolean needs ids");
			call(s, "select", { keys: st.ids });
			const out = call(s, "boolean", { how: st.how ?? "union" });
			return { op: "boolean", id: out?.id };
		}
		default:
			return fail(`There is no step "${st.op}": insert, update, move, delete, copy, variable, themes, boolean`);
	}
}

export function agentActions() {
	const on = (name: string, fn: (input: Input) => unknown) => zimmo.onAction(name, fn);

	on("look", async (input) => {
		const keys = input.id ? [String(input.id)] : Array.isArray(input.ids) ? input.ids.map(String) : [];
		for (const k of keys) if (!find(JSON.parse(pen.state()).children, k.split("/")[0])) fail(`There is no item "${k}"`);
		const pic = await pictureOf(keys, Math.max(0.25, Math.min(2, Number(input.scale) || 1)), true);
		return { picture: pic.url, value: { width: pic.width, height: pic.height, of: keys.length ? keys : "the whole canvas" } };
	});

	on("boxes", (input) => ({ value: JSON.parse(pen.command("boxes", JSON.stringify({ key: input.id }))) }));

	on("room", (input) => ({ value: JSON.parse(pen.command("room", JSON.stringify({ width: input.width, height: input.height, near: input.near }))) }));

	on("batch", (input) => {
		const steps: Step[] = Array.isArray(input.steps) ? input.steps : fail("batch needs steps: a list of { op, ... }");
		if (steps.length > 200) fail("A batch is 200 steps at most");
		const { ops, made } = scratch((s) => steps.map((st, k) => {
			try {
				return step(s, st);
			} catch (err) {
				return fail(`Step ${k + 1} (${st?.op}): ${(err as Error)?.message ?? String(err)}`);
			}
		}));
		return { ops, value: { steps: steps.length, made: made.filter(Boolean) } };
	});

	on("copy", (input) => {
		const { ops, made } = scratch((s) => [step(s, { op: "copy", ...input })]);
		return { ops, value: made[0] };
	});

	on("variables", (input) => {
		const doc = JSON.parse(pen.state());
		if (!input.set && !input.themes) return { value: { variables: doc.variables ?? {}, themes: doc.themes ?? {} } };
		const { ops } = scratch((s) => {
			if (input.themes !== undefined) step(s, { op: "themes", themes: input.themes });
			for (const [name, value] of Object.entries(input.set ?? {})) step(s, { op: "variable", name, value });
			return [];
		});
		return { ops, value: { set: Object.keys(input.set ?? {}), themes: input.themes !== undefined } };
	});
}
