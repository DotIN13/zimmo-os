// Requirements 3 and 4 of the bridge with the editor's own document: another writer's change is
// laid into the document in place, so the caret stays with its words and undo stays the person's
// own; and pages editing rich text together end on the same note.

import { history, redo, undo } from "@tiptap/pm/history";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { Session } from "../src/bridge/session";
import { NoteSync, type Page } from "../src/bridge/sync";
import { Clock, FakeCore, FakeScreen } from "./fakes";
import { schema, shape } from "./helpers";

/** An editor without a page: a state, the note's session, and the link to the Core. */
class Editor implements Page {
	session = new Session(schema);
	state: EditorState;
	sync: NoteSync;
	whole = 0; // how often a change from outside had to replace the whole document
	shown = 0;

	constructor(screen: FakeScreen, text: string) {
		this.state = EditorState.create({ doc: this.session.open(text), plugins: [history()] });
		this.sync = new NoteSync(screen, this, text);
	}
	text() {
		return this.session.text;
	}
	mayShow() {
		return true;
	}
	show(next: string) {
		const { tr, env, target } = this.session.toShow(this.state, next);
		if (tr.steps.length === 1 && tr.doc.content.size === target.content.size && tr.steps[0].toJSON().from === 0 && tr.steps[0].toJSON().to === this.state.doc.content.size && this.state.doc.childCount > 1) this.whole++;
		this.state = this.state.apply(tr);
		this.shown++;
		if (!this.session.shown(this.state.doc, env, next)) throw new Error("the document does not write the text it was given");
	}
	/** An edit of the person's. */
	edit(make: (tr: Transaction, state: EditorState) => Transaction | void) {
		const tr = this.state.tr;
		const made = make(tr, this.state) ?? tr;
		this.state = this.state.apply(made);
		if (made.docChanged) {
			this.session.wrote(this.state.doc);
			this.sync.changed();
		}
	}
	/** The caret put just after the first place `words` stand. */
	caretAfter(words: string) {
		const at = this.find(words);
		this.edit((tr) => tr.setSelection(TextSelection.create(tr.doc, at + words.length)));
	}
	find(words: string): number {
		let found = -1;
		this.state.doc.descendants((node, pos) => {
			if (found < 0 && node.isText && node.text!.includes(words)) found = pos + node.text!.indexOf(words);
		});
		if (found < 0) throw new Error(`"${words}" is not in ${shape(this.state.doc)}`);
		return found;
	}
	type(text: string) {
		this.edit((tr) => tr.insertText(text));
	}
	/** The letters just before the caret. */
	before(n: number): string {
		const { $head } = this.state.selection;
		return $head.parent.textBetween(Math.max(0, $head.parentOffset - n), $head.parentOffset);
	}
	undo() {
		undo(this.state, (tr) => {
			this.state = this.state.apply(tr);
			this.session.wrote(this.state.doc);
			this.sync.changed();
		});
	}
	redo() {
		redo(this.state, (tr) => {
			this.state = this.state.apply(tr);
			this.session.wrote(this.state.doc);
			this.sync.changed();
		});
	}
}

function setup(text: string, n: number, seed = 1, lag = 15) {
	const clock = new Clock();
	clock.seed = seed;
	const core = new FakeCore(text);
	const editors = Array.from({ length: n }, (_, i) => new Editor(new FakeScreen(core, clock, "ABCDEF"[i], lag), text));
	const agent = (at: number, del: number, ins: string) => core.commit(core.rev, [{ op: "text", path: "/text", at, del, ins }], "agent:scout");
	return { clock, core, editors, agent };
}

const NOTE = "# Trip\n\nFlights are **booked**, the hotel is not.\n\n- [ ] Passport\n- [ ] Adapter\n\n| Day | Plan |\n| --- | --- |\n| Fri | Alfama |\n\nThe end.\n";

describe("another writer's change is laid into the document in place", () => {
	it("the caret stays with its words while an agent changes the note around it", async () => {
		const { clock, core, editors, agent } = setup(NOTE, 1);
		const [a] = editors;
		a.caretAfter("hotel");
		clock.at(1, () => agent(core.text.indexOf("Flights"), 0, "Both flights and trains. "));
		clock.at(2, () => agent(core.text.indexOf("# Trip"), 6, "# Trip to Lisbon"));
		clock.at(3, () => agent(core.text.indexOf("[ ] Passport"), 3, "[x]"));
		clock.at(4, () => agent(core.text.indexOf("| Fri"), 0, "| Thu | Arrive |\n"));
		clock.at(5, () => agent(core.text.indexOf("The end."), 0, "A new paragraph.\n\n"));
		clock.at(6, () => agent(core.text.indexOf("not."), 4, "*not yet*."));
		await clock.run();
		expect(a.text()).toBe(core.text);
		expect(a.before(5)).toBe("hotel");
		a.type("!");
		await clock.run();
		expect(core.text).toContain("the hotel! is *not yet*.");
		expect(a.whole).toBe(0);
		expect(a.shown).toBeGreaterThan(0);
	});

	it("a paragraph the caret is in can become a heading, a list item, or gain a style, and the caret stays", async () => {
		const { clock, core, editors, agent } = setup("First line\n\nSecond line here\n\nThird\n", 1);
		const [a] = editors;
		a.caretAfter("Second li");
		agent(core.text.indexOf("Second"), 0, "## ");
		await clock.run();
		expect(a.state.selection.$head.parent.type.name).toBe("heading");
		expect(a.before(9)).toBe("Second li");
		agent(core.text.indexOf("## Second"), 3, "- ");
		await clock.run();
		expect(a.state.selection.$head.node(-1).type.name).toBe("listItem");
		expect(a.before(9)).toBe("Second li");
		// the word the caret is inside turns bold: the same letters, another style
		agent(core.text.indexOf("Second"), 6, "**Second**");
		await clock.run();
		expect(a.before(9)).toBe("Second li");
		expect(a.state.doc.rangeHasMark(a.find("Second"), a.find("Second") + 6, schema.marks.bold)).toBe(true);
		// the paragraph above is split in two by an empty line
		agent(core.text.indexOf(" line\n"), 1, "\n\n");
		await clock.run();
		expect(a.before(9)).toBe("Second li");
		expect(a.text()).toBe(core.text);
		expect(a.whole).toBe(0);
	});

	it("undo is the person's own: it takes back their typing and nothing of the other writer's", async () => {
		const { clock, core, editors, agent } = setup(NOTE, 2);
		const [a, b] = editors;
		a.caretAfter("hotel");
		a.type(" by the river");
		await clock.run();
		b.caretAfter("The end");
		b.type(" of the plan");
		agent(core.text.indexOf("Flights"), 0, "Good news. ");
		await clock.run();
		expect(core.text).toContain("Good news. Flights are **booked**, the hotel by the river is not.");
		expect(core.text).toContain("The end of the plan.");
		a.undo();
		await clock.run();
		expect(core.text).toContain("Good news. Flights are **booked**, the hotel is not.");
		expect(core.text).toContain("The end of the plan.");
		a.redo();
		await clock.run();
		expect(core.text).toContain("the hotel by the river is not.");
		// and the other page's undo takes back only its own words too
		b.undo();
		await clock.run();
		expect(core.text).toContain("The end.");
		expect(core.text).toContain("the hotel by the river is not.");
		expect(a.text()).toBe(core.text);
		expect(b.text()).toBe(core.text);
	});

	it("two pages typing in the same paragraph at the same place both keep their words", async () => {
		for (let seed = 1; seed <= 25; seed++) {
			const { clock, core, editors } = setup("Notes\n\nHere:  done.\n", 2, seed, 1 + (seed % 25));
			const words: Record<string, string[]> = {};
			editors.forEach((e, i) => {
				const name = "AB"[i];
				words[name] = [];
				e.caretAfter("Here: ");
				for (let k = 0; k < 30; k++) {
					clock.at(k * (1 + clock.rnd(10)), () => {
						const w = `${name}${k} `;
						words[name].push(w);
						e.type(w);
					});
				}
			});
			await clock.run();
			for (const e of editors) expect(e.text(), `seed ${seed}`).toBe(core.text);
			for (const name of ["A", "B"]) {
				let from = 0;
				for (const w of words[name]) {
					const at = core.text.indexOf(w, from);
					expect(at, `seed ${seed}: ${w}`).toBeGreaterThanOrEqual(0);
					from = at + w.length;
				}
			}
			// each caret is still just after the word its page typed last
			editors.forEach((e, i) => {
				const last = words["AB"[i]].at(-1)!;
				expect(e.before(last.length), `seed ${seed}`).toBe(last);
			});
			expect(editors[0].whole + editors[1].whole).toBe(0);
		}
	});
});

describe("pages editing rich text together end on the same note", () => {
	const WORDS = ["alpha", "beta", "*", "_x_", "[link]", "1.", "#", "tram 28", "a|b", "<b>", "&amp;", "東京", "😀"];

	function someEdit(e: Editor, clock: Clock, name: string, k: number) {
		const doc = e.state.doc;
		// a place in some text
		const places: number[] = [];
		doc.descendants((node, pos) => {
			if (node.isTextblock) places.push(pos + 1 + clock.rnd(node.content.size + 1));
		});
		const at = places[clock.rnd(places.length)];
		const kind = clock.rnd(12);
		e.edit((tr, state) => {
			const $at = tr.doc.resolve(at);
			if (kind < 5) return tr.insertText(`${WORDS[clock.rnd(WORDS.length)]}${name}${k} `, at);
			if (kind < 7) {
				const to = Math.min($at.end(), at + 1 + clock.rnd(6));
				return to > at ? tr.delete(at, to) : tr;
			}
			if (kind < 8 && $at.parent.type.name === "paragraph" && $at.depth === 1) return tr.split(at);
			if (kind < 9 && !$at.parent.type.spec.code) {
				const to = Math.min($at.end(), at + 1 + clock.rnd(8));
				const mark = [schema.marks.bold, schema.marks.italic, schema.marks.code, schema.marks.strike][clock.rnd(4)].create();
				return to > at ? tr.addMark(at, to, mark) : tr;
			}
			if (kind < 10 && $at.parent.type.name === "paragraph" && $at.depth === 1) return tr.setNodeMarkup($at.before(), schema.nodes.heading, { level: 1 + clock.rnd(3) });
			if (kind < 11 && $at.depth === 1 && $at.index(0) > 0) {
				// join with the block before, when they can join
				const before = $at.before();
				try {
					return tr.join(before);
				} catch {
					return tr;
				}
			}
			void state;
			return tr.insertText("\n", at);
		});
	}

	it("three pages and an agent, on a note with every kind of block", async () => {
		const start = "# Plan\n\nA paragraph with **bold** and a [link](https://example.com).\n\n- one\n- two\n  - nested\n\n> quoted\n\n```js\ncode();\n```\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nLast line.\n";
		let whole = 0;
		let shown = 0;
		for (let seed = 1; seed <= 60; seed++) {
			const { clock, core, editors, agent } = setup(start, 3, 500 + seed, 1 + (seed % 30));
			editors.forEach((e, i) => {
				for (let k = 0; k < 14; k++) clock.at(clock.rnd(500), () => someEdit(e, clock, "ABC"[i], k));
			});
			for (let k = 0; k < 6; k++) {
				clock.at(clock.rnd(500), () => {
					const lines = core.text.split("\n");
					const line = clock.rnd(lines.length);
					const at = lines.slice(0, line).join("\n").length + (line ? 1 : 0);
					agent(at, 0, ["Agent line.\n\n", "- [ ] agent task\n", "## Agent heading\n\n", "> agent quote\n\n"][clock.rnd(4)]);
				});
			}
			await clock.run();
			for (const e of editors) {
				expect(e.text(), `seed ${seed}`).toBe(core.text);
				expect(e.session.bridge.write(e.state.doc, e.session.env).text, `seed ${seed}: the document writes its text`).toBe(e.text());
				whole += e.whole;
				shown += e.shown;
			}
		}
		console.log(`rich text: ${shown} changes from outside laid in, ${whole} of them by replacing everything`);
	}, 240_000);
});

export type { PMNode };
