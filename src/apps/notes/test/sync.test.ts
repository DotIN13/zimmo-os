// Requirements 2 to 4 of the bridge, on the texts alone: several pages on one note, each typing
// while the others' changes arrive, and an agent changing the note through the Core, in every
// order the clock can deal. At rest every page shows the Core's text, and in runs where nobody
// deletes, every word anyone typed is in it.

import { describe, expect, it } from "vitest";
import { NoteSync, type Page } from "../src/bridge/sync";
import { Clock, FakeCore, FakeScreen } from "./fakes";

class TextPage implements Page {
	shows = 0;
	held = false; // as while composing: nothing may be shown
	constructor(public value: string) {}
	text() {
		return this.value;
	}
	show(next: string) {
		this.value = next;
		this.shows++;
	}
	mayShow() {
		return !this.held;
	}
}

interface Writer {
	name: string;
	page: TextPage;
	sync: NoteSync;
	screen: FakeScreen;
	caret: number;
	typed: string[];
}

function setup(seed: number, text: string, n: number, lag = 20) {
	const clock = new Clock();
	clock.seed = seed;
	const core = new FakeCore(text);
	const writers: Writer[] = [];
	for (let i = 0; i < n; i++) {
		const name = "ABCDEF"[i];
		const screen = new FakeScreen(core, clock, name, lag);
		const page = new TextPage(text);
		const sync = new NoteSync(screen, page, text);
		writers.push({ name, page, sync, screen, caret: 0, typed: [] });
	}
	return { clock, core, writers };
}

describe("pages on one note", () => {
	it("two typing fast at the same place both keep their words, in order", async () => {
		for (let seed = 1; seed <= 40; seed++) {
			const { clock, core, writers } = setup(seed, "start  end", 2, 1 + (seed % 30));
			for (const w of writers) {
				w.caret = 6;
				for (let k = 0; k < 40; k++) {
					clock.at(k * (1 + clock.rnd(12)), () => {
						// the caret follows the page's own typing; another's words before it move it along
						const word = `${w.name}${k} `;
						const at = Math.min(w.page.value.length, w.page.value.indexOf("end") >= 0 ? (w.typed.length ? w.page.value.indexOf(w.typed[w.typed.length - 1]) + w.typed[w.typed.length - 1].length : 6) : 0);
						w.page.value = w.page.value.slice(0, at) + word + w.page.value.slice(at);
						w.typed.push(word);
						w.sync.changed();
					});
				}
			}
			await clock.run();
			for (const w of writers) {
				expect(w.page.value, `seed ${seed}: page ${w.name} shows the Core's text`).toBe(core.text);
				let from = 0;
				for (const word of w.typed) {
					const at = core.text.indexOf(word, from);
					expect(at, `seed ${seed}: ${word.trim()} is in the note, after the words before it`).toBeGreaterThanOrEqual(0);
					from = at + word.length;
				}
				expect(w.sync.atRest).toBe(true);
			}
			expect(core.text.length).toBe("start  end".length + writers.reduce((n, w) => n + w.typed.join("").length, 0));
		}
	});

	it("three writers and an agent, typing and deleting anywhere, end on the same text", async () => {
		for (let seed = 1; seed <= 150; seed++) {
			const { clock, core, writers } = setup(1000 + seed, "The quick brown fox\njumps over\nthe lazy dog.\n", 3, 1 + (seed % 40));
			for (const w of writers) {
				for (let k = 0; k < 25; k++) {
					clock.at(clock.rnd(600), () => {
						const t = w.page.value;
						const at = clock.rnd(t.length + 1);
						const kind = clock.rnd(10);
						if (kind < 6) w.page.value = t.slice(0, at) + `${w.name}${k}` + t.slice(at);
						else if (kind < 9) w.page.value = t.slice(0, at) + t.slice(Math.min(t.length, at + 1 + clock.rnd(5)));
						else {
							// several places at once, as replace-all does
							w.page.value = t.replace(/o/g, "0").replace(/e/g, "E");
						}
						w.sync.changed();
					});
				}
			}
			for (let k = 0; k < 8; k++) {
				clock.at(clock.rnd(600), () => {
					// an agent, through a tool: a splice on the newest text, or the whole text written anew
					const t = core.text;
					const at = clock.rnd(t.length + 1);
					if (clock.rnd(3)) core.commit(core.rev, [{ op: "text", path: "/text", at, del: Math.min(clock.rnd(3), t.length - at), ins: `<agent${k}>` }], "agent:scout");
					else core.commit(core.rev, [{ op: "replace", path: "/text", value: t.slice(0, at) + `<wrote${k}>` + t.slice(at) }], "agent:scout");
				});
			}
			await clock.run();
			for (const w of writers) {
				expect(w.page.value, `seed ${seed}: page ${w.name}`).toBe(core.text);
				expect(w.sync.atRest, `seed ${seed}: page ${w.name} at rest`).toBe(true);
			}
		}
	});

	it("an agent's change arrives while a person types: both land, and the page never shows a text the Core did not make", async () => {
		const { clock, core, writers } = setup(7, "Shopping\n- milk\n- eggs\n", 1, 25);
		const w = writers[0];
		for (let k = 0; k < 30; k++) {
			clock.at(k * 7, () => {
				w.page.value = w.page.value.replace(/(- milk[a-z]*)/, "$1" + "abcdefghijklmnopqrstuvwxyz"[k % 26]);
				w.sync.changed();
			});
		}
		clock.at(60, () => core.commit(core.rev, [{ op: "text", path: "/text", at: core.text.length, del: 0, ins: "- bread\n" }], "agent:scout"));
		clock.at(110, () => core.commit(core.rev, [{ op: "text", path: "/text", at: 0, del: 8, ins: "Groceries" }], "agent:scout"));
		await clock.run();
		expect(w.page.value).toBe(core.text);
		expect(core.text).toBe("Groceries\n- milkabcdefghijklmnopqrstuvwxyzabcd\n- eggs\n- bread\n");
	});

	it("a refused change puts the page back on the Core's text", async () => {
		const { clock, core, writers } = setup(3, "kept", 1);
		const w = writers[0];
		let refused = 0;
		(w.sync as unknown as { events: { onRefused: () => void } }).events.onRefused = () => refused++;
		core.refuseNext = true;
		w.page.value = "kept and more";
		w.sync.changed();
		await clock.run();
		expect(refused).toBe(1);
		expect(w.page.value).toBe("kept");
		expect(core.text).toBe("kept");
		// and the next change goes through
		w.page.value = "kept!";
		w.sync.changed();
		await clock.run();
		expect(core.text).toBe("kept!");
	});

	it("while a page cannot show changes (a character being composed), they wait, and nothing is lost", async () => {
		const { clock, core, writers } = setup(5, "one two", 2);
		const [a, b] = writers;
		clock.at(0, () => {
			a.page.held = true;
			a.page.value = "one ni two";
			a.sync.changed();
		});
		clock.at(5, () => {
			b.page.value = "ONE two";
			b.sync.changed();
		});
		clock.at(300, () => {
			expect(a.page.value).toBe("one ni two");
			a.page.value = "one 你 two";
			a.page.held = false;
			a.sync.changed();
			a.sync.resume();
		});
		await clock.run();
		expect(core.text).toBe("ONE 你 two");
		expect(a.page.value).toBe(core.text);
		expect(b.page.value).toBe(core.text);
	});

	it("changes leave as the smallest splices, one at a time", async () => {
		const { clock, core, writers } = setup(9, "alpha beta gamma\n".repeat(50), 1);
		const w = writers[0];
		const sent: unknown[][] = [];
		const change = w.screen.change.bind(w.screen);
		let inFlight = 0;
		let most = 0;
		w.screen.change = (ops) => {
			sent.push(ops);
			most = Math.max(most, ++inFlight);
			return change(ops).finally(() => inFlight--);
		};
		w.page.value = w.page.value.replace("beta", "bet");
		w.sync.changed();
		await clock.run();
		w.page.value = w.page.value.replace(/gamma\n$/, "gamma!\n").replace(/^alpha/, "Alpha");
		w.sync.changed();
		await clock.run();
		expect(sent).toEqual([[{ op: "text", path: "/text", at: 9, del: 1, ins: "" }], [{ op: "text", path: "/text", at: 17 * 50 - 2, del: 0, ins: "!" }, { op: "text", path: "/text", at: 0, del: 1, ins: "A" }]]);
		expect(most).toBe(1);
		expect(core.text).toBe(w.page.value);
	});
});
