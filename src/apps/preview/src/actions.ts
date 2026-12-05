// What an agent can do here: everything a person can, by name (public/actions.json lists them
// with what each takes). The page carries them out, since reading a PDF's text and finding
// where a passage lies need the PDF open; what changes the file is answered as operations, which
// the Core applies in the agent's name.

import { passage, wordsOf } from "./find.ts";
import { foreign, hasForm } from "./links.ts";
import { COLORS, marksOf, newId, NOTE, put, take, words, wrapped, type Mark, type State } from "./model.ts";
import { pageOps, turnOps } from "./pages.ts";
import { current, goTo, V } from "./view.ts";
import type { Acted, Op } from "./zimmo.d.ts";

type Input = Record<string, unknown>;
type Who = { actor: string | null } | undefined;

const state = () => zimmo.state as State;
const fail = (why: string): never => {
	throw new Error(why);
};

/** A page number an agent gave: checked, and waited for until that page has been read. */
async function pageOf(input: Input, key = "page"): Promise<number> {
	// a PDF that is opening, or opening again after its pages changed, is waited for first
	for (let i = 0; i < 600 && V.loading; i++) await new Promise((r) => setTimeout(r, 25));
	const n = Number(input[key] ?? current());
	if (!Number.isInteger(n) || n < 1 || n > V.slots.length) fail(`There is no page ${String(input[key])}: this PDF has ${V.slots.length}`);
	for (let i = 0; i < 400 && !V.slots[n - 1]?.page; i++) await new Promise((r) => setTimeout(r, 25));
	return n;
}
const pagesOf = async (input: Input): Promise<number[]> => {
	const list = Array.isArray(input.pages) ? input.pages : input.page !== undefined ? [input.page] : fail("Say which pages: pages is a list of page numbers");
	const out: number[] = [];
	for (const p of list as unknown[]) out.push(await pageOf({ page: p }));
	return out;
};
const colour = (input: Input, otherwise: string): string => {
	const c = String(input.color ?? "");
	return /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : ((COLORS as Record<string, string>)[c] ?? otherwise);
};
/** Who a mark made by this action is signed by. */
const signed = (who: Who) => (who?.actor ? { by: who.actor, as: zimmo.actor(who.actor).name, at: Date.now() } : { at: Date.now() });

const listed = (id: string, m: Mark) => ({ id, page: V.byRef.get(m.p)?.n ?? null, kind: m.k, color: m.c, words: m.k === "text" ? m.text : m.text, note: m.note, by: m.as ?? m.by, says: words(m) });

export function startActions() {
	const on = (name: string, fn: (input: Input, who: Who) => Promise<Acted | void> | Acted | void) => (zimmo.onAction as unknown as (name: string, fn: (input: Input, who: Who) => unknown) => void)(name, fn);

	on("info", async () => {
		const pdf = V.pdf ?? fail("The PDF is still opening");
		const meta = await pdf.getMetadata().catch(() => null);
		const info = (meta?.info ?? {}) as Record<string, unknown>;
		const outline = ((await pdf.getOutline().catch(() => null)) ?? []) as { title: string }[];
		const first = V.slots[0];
		return {
			value: {
				name: zimmo.init?.title,
				pages: V.slots.length,
				page: current(),
				title: info.Title || null,
				author: info.Author || null,
				size: state().size,
				firstPage: first ? { width: Math.round(first.pts[0]), height: Math.round(first.pts[1]), unit: "points" } : null,
				outline: outline.slice(0, 40).map((o) => o.title),
				marks: marksOf(state()).length,
				cameWith: foreign.length,
				form: hasForm,
				filled: Object.keys(state().fields ?? {}).length,
			},
		};
	});

	on("text", async (input) => {
		const from = await pageOf(input.from !== undefined ? { page: input.from } : input);
		const to = input.to !== undefined ? await pageOf({ page: input.to }) : from;
		const out: { page: number; text: string }[] = [];
		let budget = 40_000;
		for (let n = from; n <= to && budget > 0; n++) {
			const text = (await wordsOf(n)).slice(0, budget);
			budget -= text.length;
			out.push({ page: n, text });
		}
		return { value: { pages: out, cut: budget <= 0 } };
	});

	on("find", async (input) => {
		const query = String(input.query ?? "").trim() || fail("Say what to find: query");
		const hits: { page: number; around: string }[] = [];
		const needle = query.toLowerCase();
		for (const slot of V.slots) {
			if (hits.length >= 50) break;
			await pageOf({ page: slot.n });
			const text = (await wordsOf(slot.n)).replace(/\s+/g, " ");
			const lower = text.toLowerCase();
			for (let i = lower.indexOf(needle); i >= 0 && hits.length < 50; i = lower.indexOf(needle, i + needle.length)) hits.push({ page: slot.n, around: text.slice(Math.max(0, i - 60), i + needle.length + 60) });
		}
		return { value: { matches: hits, more: hits.length >= 50 } };
	});

	on("go_to", async (input) => {
		const n = await pageOf(input);
		goTo(n);
		return { value: { page: n } };
	});

	on("marks", () => ({
		value: {
			marks: marksOf(state()).map(([id, m]) => listed(id, m)),
			cameWith: foreign.map((f) => ({ id: f.ref, page: f.n, kind: f.kind, words: f.words, by: f.who, removed: !!state().gone?.[f.ref] })),
		},
	}));

	// a passage marked by its words: highlight (the default), underline, or a line through
	on("mark_text", async (input, who) => {
		const n = await pageOf(input);
		const quote = String(input.text ?? "").trim() || fail("Say which words: text is a passage as the page has it");
		const kind = input.kind === "underline" || input.kind === "strike" ? input.kind : "highlight";
		const found = (await passage(n, quote)) ?? fail(`Page ${n} does not have those words. Read the page with "text" and give a passage exactly as it is there.`);
		const id = newId();
		const note = String(input.note ?? "").trim();
		const mark: Mark = { p: V.slots[n - 1]!.ref, k: kind, c: colour(input, kind === "highlight" ? COLORS.yellow : COLORS.red), q: found.quads, text: found.text.slice(0, 2000), ...(note ? { note } : {}), ...signed(who) };
		return { ops: put(state(), "marks", id, mark), value: { id, page: n, words: found.text } };
	});

	on("note", async (input, who) => {
		const n = await pageOf(input);
		const slot = V.slots[n - 1]!;
		const note = String(input.text ?? "").trim() || fail("A note needs words: text");
		const [x0, y0, x1, y1] = slot.page!.view as number[];
		// where asked, in points from the page's bottom left; else the top right corner, each new one a little lower
		const there = marksOf(state()).filter(([, m]) => m.p === slot.ref && m.k === "note").length;
		const x = Number.isFinite(Number(input.x)) && input.x !== undefined ? Number(input.x) : x1! - NOTE - 16;
		const y = Number.isFinite(Number(input.y)) && input.y !== undefined ? Number(input.y) : y1! - NOTE - 16 - there * (NOTE + 6);
		const id = newId();
		const mark: Mark = { p: slot.ref, k: "note", c: colour(input, COLORS.yellow), r: [Math.max(x0!, Math.min(x1! - NOTE, x)), Math.max(y0!, Math.min(y1! - NOTE, y))], note, ...signed(who) };
		return { ops: put(state(), "marks", id, mark), value: { id, page: n } };
	});

	on("write", async (input, who) => {
		const n = await pageOf(input);
		const slot = V.slots[n - 1]!;
		const text = String(input.text ?? "").replace(/\s+$/, "") || fail("Say what to write: text");
		const size = Math.max(6, Math.min(72, Number(input.size) || 12));
		const x = Number(input.x);
		const y = Number(input.y);
		if (!Number.isFinite(x) || !Number.isFinite(y)) fail("Say where: x and y are the top left of the words, in points from the page's bottom left (a US Letter page is 612 by 792)");
		const width = Math.max(40, Math.min(Number(input.width) || 240, slot.pts[0]));
		const ctx = document.createElement("canvas").getContext("2d")!;
		ctx.font = `${size}px Helvetica, Arial, sans-serif`;
		const lines = wrapped(text, width - 4, (run) => ctx.measureText(run).width);
		const id = newId();
		const mark: Mark = { p: slot.ref, k: "text", c: colour(input, COLORS.ink), r: [x, y - lines.length * size * 1.25 - 4, x + width, y].map((v) => Math.round(v * 100) / 100), text, size, lines, ...signed(who) };
		return { ops: put(state(), "marks", id, mark), value: { id, page: n, lines: lines.length } };
	});

	on("remove_mark", (input) => {
		const id = String(input.id ?? "");
		if (state().marks?.[id]) return { ops: take(state(), "marks", [id]), value: { removed: id } };
		if (foreign.some((f) => f.ref === id)) return { ops: put(state(), "gone", id, true), value: { removed: id } };
		return fail(`There is no mark ${id}: "marks" lists them`);
	});

	on("turn", async (input) => {
		const by = Number(input.by ?? 90);
		if (!Number.isInteger(by) || by % 90 !== 0) fail("A page turns by quarter turns: by is 90, 180 or -90");
		const ns = await pagesOf(input);
		return { ops: turnOps(ns, by), value: { turned: ns, by } };
	});

	on("remove_pages", async (input) => {
		const ns = await pagesOf(input);
		return { ops: (await pageOps.remove(ns)) ?? [], value: { removed: ns, pages: V.slots.length - new Set(ns).size } };
	});

	on("move_pages", async (input) => {
		const ns = await pagesOf(input);
		const before = Number(input.before);
		if (!Number.isInteger(before) || before < 1 || before > V.slots.length + 1) fail(`before is the page they should stand in front of, from 1 to ${V.slots.length + 1} (one past the last page puts them at the end)`);
		return { ops: (await pageOps.move(ns, before)) ?? [], value: { moved: ns, before } };
	});

	on("add_blank_page", async (input) => {
		const after = input.after === undefined ? V.slots.length : Number(input.after);
		if (!Number.isInteger(after) || after < 0 || after > V.slots.length) fail(`after is a page number from 0 (at the front) to ${V.slots.length}`);
		return { ops: (await pageOps.blank(after)) ?? [], value: { page: after + 1 } };
	});

	on("fields", async () => {
		const out: { name: string; kind: string; value: unknown; page: number; choices?: string[] }[] = [];
		const seen = new Set<string>();
		for (const slot of V.slots) {
			await pageOf({ page: slot.n });
			for (const a of (await slot.page!.getAnnotations()) as unknown as { subtype: string; fieldName?: string; fieldType?: string; fieldValue?: unknown; checkBox?: boolean; radioButton?: boolean; exportValue?: string; buttonValue?: string; options?: { exportValue: string }[] }[]) {
				if (a.subtype !== "Widget" || !a.fieldName) continue;
				const kind = a.fieldType === "Tx" ? "text" : a.checkBox ? "tick box" : a.radioButton ? "one of" : a.fieldType === "Ch" ? "choice" : "other";
				const choices = a.radioButton ? [a.buttonValue ?? ""] : a.options?.map((o) => o.exportValue);
				const had = out.find((f) => f.name === a.fieldName);
				if (had && a.radioButton) had.choices?.push(a.buttonValue ?? "");
				if (seen.has(a.fieldName)) continue;
				seen.add(a.fieldName);
				out.push({ name: a.fieldName, kind, value: state().fields?.[a.fieldName] ?? a.fieldValue ?? null, page: slot.n, ...(choices ? { choices } : {}) });
			}
		}
		return { value: { fields: out } };
	});

	on("fill", (input) => {
		const ops: Op[] = [];
		let now = state();
		const values = (input.values && typeof input.values === "object" ? input.values : input.field !== undefined ? { [String(input.field)]: input.value } : fail("Say what to fill: values is an object of field name to value")) as Record<string, unknown>;
		for (const [name, value] of Object.entries(values)) {
			const kept = typeof value === "boolean" ? value : String(value ?? "");
			const made = put(now, "fields", name, kept);
			ops.push(...made);
			now = zimmo.applyOps(structuredClone(now), made);
		}
		return { ops, value: { filled: Object.keys(values) } };
	});
}
