// The part of the page library that needs no browser and no Core: the expression language, how
// numbers and dates are written, "data is never markup", paths in a spec, and the catalog every
// part is documented in. (The page's actions through a Core are the door suite's: suite/test.)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as page from "../../../../system/lib/page-core.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const system = path.join(here, "../../../../system");
const lib = (name) => fs.readFileSync(path.join(system, "lib", name), "utf8");
const CATALOG = JSON.parse(lib("page-catalog.json"));
const ACTIONS = JSON.parse(fs.readFileSync(path.join(system, "apps", "page.app", "actions.json"), "utf8"));

// ── the expression language ──────────────────────────────────────────────────

const DATA = {
	name: "Ana",
	total: 1234.5,
	date: "2026-12-12",
	empty: "",
	items: [
		{ label: "Flights", done: true, price: 180, qty: 2 },
		{ label: "Hotel", done: false, price: 120.5, qty: 3 },
		{ label: "Tram", done: true, price: 6.6, qty: 4 },
	],
	nums: [3, 1, 2],
};
const NOW = new Date(2026, 11, 3, 12, 0, 0).getTime();
const S = page.scopeOf(DATA, { now: NOW });
const t = (text) => page.template(text, S);
const e = (src) => page.evaluate(src, S);

test("expressions: pointers, counts, sums and filters", () => {
	assert.equal(t("{/name} has {/items/1/label}"), "Ana has Hotel");
	assert.equal(t("{count(/items)} items, {count(/items, done)} done, {count(/items, not done and price > 100)} dear and open"), "3 items, 2 done, 1 dear and open");
	assert.equal(e("sum(/items, price * qty)"), 180 * 2 + 120.5 * 3 + 6.6 * 4);
	assert.equal(e("sum(/nums)"), 6);
	assert.equal(e("avg(/nums)"), 2);
	assert.equal(e("min(/items, price)"), 6.6);
	assert.equal(e("max(/nums)"), 3);
	assert.equal(e("max(2, 7, 5)"), 7);
	assert.deepEqual(e("map(filter(/items, done), label)"), ["Flights", "Tram"]);
	assert.equal(t("{join(map(filter(/items, price < 150), label), ' and ')}"), "Hotel and Tram");
	assert.equal(e("first(/items).label"), "Flights");
	assert.equal(e("last(/nums)"), 2);
	assert.equal(e("len(/items)"), 3);
	assert.equal(e("/items[1].qty"), 3, "a pointer, then a place in the list, then a field");
	assert.equal(e("/items/1/qty"), 3);
	assert.equal(e("contains(map(/items, label), 'Tram')"), true);
});

test("expressions: arithmetic, comparisons and conditions", () => {
	assert.equal(e("1 + 2 * 3"), 7);
	assert.equal(e("(1 + 2) * 3"), 9);
	assert.equal(e("/total / 2"), 617.25);
	assert.equal(e("10 % 4"), 2);
	assert.equal(e("1 / 0"), null);
	assert.equal(e("-/nums/0 + 5"), 2);
	assert.equal(e("'a' + 1"), "a1");
	assert.equal(e("total > 1000 and name == 'Ana'"), true);
	assert.equal(e("total < 1000 or not (name != 'Ana')"), true);
	assert.equal(e("count(/items) > 2 ? 'many' : 'few'"), "many");
	assert.equal(e("if(/empty, 'full', 'empty')"), "empty");
	assert.equal(e("default(/empty, 'nothing')"), "nothing");
	assert.equal(e("default(/missing/deeper, 7)"), 7);
	assert.equal(e("/date >= '2026-12-01'"), true);
	// a part's `when`
	assert.equal(page.shown("count(/items, done) == 2", S), true);
	assert.equal(page.shown("done(/items) == count(/items)", S), false);
	assert.equal(page.shown(undefined, S), true);
	assert.equal(page.shown({ $bind: "/empty" }, S), false);
	assert.equal(page.shown("this is not an expression (", S), false, "a broken condition hides the part instead of throwing");
});

test("expressions: numbers and dates are written one way", () => {
	assert.equal(t("{/total | number(2)}"), "1,234.50");
	assert.equal(t("{/total | number(0)}"), "1,235");
	assert.equal(t("{number(1234567.891)}"), "1,234,567.89");
	assert.equal(t("{percent(done(/items) / count(/items))}"), "67%");
	assert.equal(t("{percent(0.1234, 1)}"), "12.3%");
	assert.equal(t("{money(/total)}"), "€1,234.50");
	assert.equal(t("{sum(/items, price * qty) | money('USD')}"), "$747.90");
	assert.equal(t("{round(3.14159, 2)}"), "3.14");
	assert.equal(t("{date(/date, 'short')}"), "12 Dec");
	assert.equal(t("{date(/date)}"), "12 Dec 2026");
	assert.equal(t("{/date | date('long')}"), "Saturday, 12 December 2026");
	assert.equal(t("{date(/date, 'weekday')}"), "Saturday");
	assert.equal(t("{date(/date, 'iso')}"), "2026-12-12");
	assert.equal(t("{date(/date, 'relative')}"), "in 9 days");
	assert.equal(t("{date('2026-12-03', 'relative')} and {date('2026-12-02', 'relative')}"), "today and yesterday");
	assert.equal(t("{date('2026-12-12T14:05', 'time')}"), "14:05");
	assert.equal(t("{today()}"), "2026-12-03");
	assert.equal(t("{plural(count(/items), 'item')} and {plural(1, 'day')}"), "3 items and 1 day");
	assert.equal(t("{upper(/name)} {lower(/name)}"), "ANA ana");
	assert.equal(t("{date(/nothing)}{number('x')}"), "", "what cannot be written is left out, not NaN");
	assert.equal(page.formatAs(0.5, "percent"), "50%");
	assert.equal(page.formatAs(12, "money", { currency: "GBP" }), "£12.00");
	assert.equal(page.formatAs("2026-12-12", "short"), "12 Dec");
});

test("expressions: the first pages' forms still work, and braces that are not expressions are left alone", () => {
	assert.equal(t("Trip plan: {done:/items} of {count:/items} done"), "Trip plan: 2 of 3 done");
	const soon = new Date(NOW + 9 * 86_400_000).toISOString().slice(0, 10);
	assert.equal(page.template("{days:/date} days", page.scopeOf({ date: soon }, { now: NOW })), "9 days");
	assert.equal(t("{days:/nothing}"), "0");
	assert.equal(t("{days(/date)}"), "9");
	assert.equal(t("Use {curly} braces, {name}, { x: 1 }, {} and {1 + 1}"), "Use {curly} braces, {name}, { x: 1 }, {} and {1 + 1}");
	assert.equal(t("{= 1 + 1} and {= name}"), "2 and Ana");
	assert.equal(t("{hello(/name)} {count(/items} {sum(/nums) +}"), "{hello(/name)} {count(/items} {sum(/nums) +}", "an unknown function or a broken expression stays as it was written");
	assert.equal(page.problem("count(/items"), '")" was expected');
	assert.equal(page.problem("count(/items)"), null);
});

test("expressions: a value's own fields only, and never code", () => {
	assert.equal(t("{/__proto__}{/constructor}{/items/constructor}{/name/constructor}"), "");
	assert.equal(e("name.constructor"), undefined);
	assert.equal(e("item.constructor"), undefined);
	assert.equal(e("/items.length"), undefined);
	assert.equal(e("first(/items).__proto__"), undefined);
	assert.equal(e("first(/items)['constructor']"), undefined);
	assert.equal(e("toString"), undefined);
	assert.equal(page.problem("constructor('return 1')()"), 'There is no function "constructor"');
	assert.equal(page.problem("eval('1')"), 'There is no function "eval"');
	assert.equal(e("process"), undefined);
	assert.equal(page.getPointer({ a: { b: 1 } }, "/a/b"), 1);
	assert.equal(page.getPointer([1, 2], "/length"), 2);
	assert.equal(page.getPointer("abc", "/0"), undefined);
});

test("expressions: bound and worked-out values, and the item of a Repeat", () => {
	assert.equal(page.resolve({ $bind: "/items/0/label" }, S), "Flights");
	assert.equal(page.resolve({ $expr: "count(/items) * 2" }, S), 6);
	assert.equal(page.resolve("as it is", S), "as it is");
	assert.equal(page.boundTo({ $bind: "/items" }, S), "/items");
	assert.equal(page.boundTo("/items", S), null);
	const inItem = { ...S, item: DATA.items[1], index: 1, base: "/items/1" };
	assert.equal(page.template("{= label}: {= price * qty | money('EUR')}, number {= index + 1}", inItem), "Hotel: €361.50, number 2");
	assert.equal(page.resolve({ $bind: "./done" }, inItem), false);
	assert.equal(page.boundTo({ $bind: "./done" }, inItem), "/items/1/done");
	assert.equal(page.template("{./label} of {/name}", inItem), "Hotel of Ana");
	assert.equal(page.shown("price > 100", inItem), true);
});

// ── data is never markup ─────────────────────────────────────────────────────

test("rich lines are read into tokens: markup in them is only ever text", () => {
	const [line] = page.rich('Hi <script>alert(1)</script> and <img src=x onerror="alert(2)"> **bold <b>x</b>**');
	assert.deepEqual(line.tokens, [
		{ t: "text", text: 'Hi <script>alert(1)</script> and <img src=x onerror="alert(2)"> ' },
		{ t: "bold", text: "bold <b>x</b>" },
	]);
	assert.ok(page.rich("a\n- b\n\nc").every((l) => ["line", "bullet"].includes(l.kind)));
	assert.deepEqual(page.rich("- one **two**")[0], { kind: "bullet", tokens: [{ t: "text", text: "one " }, { t: "bold", text: "two" }] });
	assert.deepEqual(page.marks("*it* and `co<de>` and 2 * 3 * 4"), [{ t: "italic", text: "it" }, { t: "text", text: " and " }, { t: "code", text: "co<de>" }, { t: "text", text: " and 2 * 3 * 4" }]);
	// every token is one of five kinds, and carries nothing but text and, for a link, a checked address
	for (const token of page.marks('[a](https://x.y) <a href="javascript:alert(1)">b</a> **c**')) assert.deepEqual(Object.keys(token).filter((k) => !["t", "text", "href"].includes(k)), []);
});

test("a link goes only to http, https or mailto; anything else stays the characters it was written with", () => {
	assert.deepEqual(page.marks("[site](https://example.com/a?b=1)"), [{ t: "link", text: "site", href: "https://example.com/a?b=1" }]);
	assert.deepEqual(page.marks("[mail](mailto:ana@example.com)"), [{ t: "link", text: "mail", href: "mailto:ana@example.com" }]);
	for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:x", "file:///etc/passwd", "//example.com", "/relative", "blob:x", " javascript:alert(1)"]) {
		assert.equal(page.safeLink(bad), null, bad);
		const tokens = page.marks(`[x](${bad})`);
		assert.ok(tokens.every((tk) => tk.t !== "link"), bad);
	}
	assert.equal(page.safeLink("https://example.com"), "https://example.com/");
	assert.equal(page.safeLink("java\nscript:alert(1)"), null);
});

test("a picture's address is a data:image, an https address or a ZimmoOS path, and nothing else", () => {
	assert.equal(page.safePicture("data:image/png;base64,AAAA").kind, "data");
	assert.equal(page.safePicture("https://example.com/a.png").kind, "web");
	assert.equal(page.safePicture("~/Pictures/sunset.png").kind, "file");
	assert.equal(page.safePicture("/Users/ana/Pictures/sunset.png").kind, "file");
	for (const bad of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "data:application/javascript,alert(1)", "file:///etc/passwd", "blob:x", "", "sunset.png"]) assert.equal(page.safePicture(bad), null, bad);
});

test("page.js puts words on the page as text: it has no door for markup from a spec", () => {
	const source = lib("page.js");
	// the one place innerHTML is set from outside written parts is the icon, from a fixed table
	const sets = source.split("\n").filter((l) => /\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=|document\.write|\beval\(|new Function/.test(l));
	assert.equal(sets.length, 2, sets.join("\n"));
	assert.ok(sets.some((l) => l.includes("el.innerHTML = html")), "the helper kept for parts someone wrote, which are code already");
	assert.ok(sets.some((l) => l.includes("span.innerHTML = `<svg")), "an icon, by name, from the tables");
	assert.match(source, /Object\.hasOwn\(MORE, key\) \? MORE\[key\] : Object\.hasOwn\(ICONS, key\) \? ICONS\[key\] : ICONS\.file/);
	// the page's own element helper takes no markup
	const helper = source.slice(source.indexOf("const h = (tag"), source.indexOf("const hWritten"));
	assert.ok(!/innerHTML|html/.test(helper), "h() sets text and attributes only");
	const core = lib("page-core.js");
	assert.ok(!/\beval\(|new Function|\bimport\(/.test(core), "an expression is walked, never run");
});

// ── the catalog ──────────────────────────────────────────────────────────────

test("every part page.js draws is in the catalog, and every part of the catalog is drawn", () => {
	const source = lib("page.js");
	const body = source.slice(source.indexOf("function drawPart("), source.indexOf("// ── parts someone wrote"));
	const drawn = [...body.matchAll(/case "([A-Z][A-Za-z]+)":/g)].map((m) => m[1]).sort();
	assert.deepEqual(drawn, Object.keys(CATALOG.parts).sort());
	assert.equal(CATALOG.catalog, "zimmo/basic@1");
});

test("the catalog documents each part: what it is, its options, an example that is the part itself", () => {
	const kinds = ["text", "long", "number", "toggle", "select", "bind", "pointer", "value", "json"];
	for (const [name, p] of Object.entries(CATALOG.parts)) {
		assert.ok(p.about?.length > 10, `${name} says what it is`);
		assert.ok(CATALOG.groups.includes(p.group), `${name} is in a known group`);
		assert.equal(p.example?.type, name, `${name} has an example`);
		assert.ok(Array.isArray(p.options), `${name} lists its options`);
		for (const o of p.options) {
			assert.ok(kinds.includes(o.kind), `${name}.${o.name} has a known kind`);
			if (o.kind === "select") assert.ok(Array.isArray(o.values) && o.values.length, `${name}.${o.name} lists its values`);
			if (o.follows) assert.ok(p.options.some((x) => x.name === o.follows), `${name}.${o.name} follows an option that is there`);
		}
		if (p.inside) assert.ok(CATALOG.parts[p.inside]?.children === name, `${name} goes inside ${p.inside}`);
		if (p.children) assert.ok(CATALOG.parts[p.children], `${name} takes ${p.children}`);
		// every part an example holds is itself in the catalog
		for (const inner of page.partsOf(p.example)) assert.ok(CATALOG.parts[inner.node.type], `${name}'s example uses ${inner.node.type}`);
	}
	// the language is documented where the parts are, and names only functions that exist
	for (const sig of Object.keys(CATALOG.language.functions)) assert.ok(Object.hasOwn(page.FUNCTIONS, sig.slice(0, sig.indexOf("("))), sig);
	for (const fn of Object.keys(page.FUNCTIONS)) assert.ok(JSON.stringify(CATALOG.language).includes(`${fn}(`), `${fn} is documented`);
	// and agents are pointed at it from the action that takes a spec
	assert.match(ACTIONS.set_spec.description, /\/System\/Lib\/page-catalog\.json/);
	for (const name of Object.keys(CATALOG.parts)) assert.ok(ACTIONS.set_spec.description.includes(name), `set_spec names ${name}`);
});

test("the parts of a spec, by path: children, a Split's panes, a Repeat's item", () => {
	const spec = {
		type: "Split",
		panes: { plan: { type: "Stack", children: [{ type: "Heading", text: "Plan" }, { type: "Repeat", items: { $bind: "/people" }, item: { type: "Card", children: [{ type: "Text", text: "{= name}" }] } }] }, "a/b": { type: "Text", text: "odd name" } },
	};
	assert.deepEqual(page.partsOf(spec).map((p) => `${p.path || "(top)"} ${p.node.type}`), ["(top) Split", "/panes/plan Stack", "/panes/plan/children/0 Heading", "/panes/plan/children/1 Repeat", "/panes/plan/children/1/item Card", "/panes/plan/children/1/item/children/0 Text", "/panes/a~1b Text"]);
	assert.equal(page.partAt(spec, "/panes/a~1b").text, "odd name");
	assert.deepEqual(page.placeOf("/panes/plan/children/1"), { list: "/panes/plan/children", index: 1 });
	assert.equal(page.placeOf("/panes/plan"), null);
});

test("a move is a remove and an add, counted as the list will read afterwards", () => {
	const list = ["a", "b", "c", "d"];
	const apply = (ops) => ops.reduce((l, op) => (op.op === "remove" ? l.toSpliced(Number(op.path.split("/").pop()), 1) : l.toSpliced(Number(op.path.split("/").pop()), 0, op.value)), list);
	assert.deepEqual(apply(page.moveOps("/l", list, 0, 2)), ["b", "c", "a", "d"]);
	assert.deepEqual(apply(page.moveOps("/l", list, 3, 0)), ["d", "a", "b", "c"]);
	assert.deepEqual(apply(page.moveOps("/l", list, 1, 99)), ["a", "c", "d", "b"]);
	assert.deepEqual(page.moveOps("/l", list, 2, 2), []);
	assert.deepEqual(page.moveOps("/l", list, 9, 0), []);
	const spec = { type: "Stack", children: [{ type: "A" }, { type: "B" }, { type: "Stack", children: [{ type: "C" }] }] };
	assert.deepEqual(page.movePartOps(spec, "/children/0", "/children/2/children/-"), [{ op: "remove", path: "/spec/children/0" }, { op: "add", path: "/spec/children/1/children/-", value: { type: "A" } }], "the list it goes into moved up when it left");
	assert.deepEqual(page.movePartOps(spec, "/children/2/children/0", "/children/0"), [{ op: "remove", path: "/spec/children/2/children/0" }, { op: "add", path: "/spec/children/0", value: { type: "C" } }]);
	assert.deepEqual(page.movePartOps(spec, "/children/2", "/children/2/children/-"), [], "a part does not go inside itself");
	assert.deepEqual(page.movePartOps(spec, "", "/children/0"), [], "the top part stays");
});

test("a table's sort gives an order and leaves the rows where they are", () => {
	const rows = [{ what: "b10", cost: 30, when: "2026-12-12" }, { what: "B2", cost: 4 }, { what: "a", cost: 100, when: "2026-01-03" }, {}];
	assert.deepEqual(page.sortRows(rows, "cost", "asc", "number"), [1, 0, 2, 3]);
	assert.deepEqual(page.sortRows(rows, "cost", "desc", "number"), [2, 0, 1, 3], "rows with nothing in the column come last either way");
	assert.deepEqual(page.sortRows(rows, "what", "asc", "text"), [2, 1, 0, 3], "words sort without regard to case, numbers in them as numbers");
	assert.deepEqual(page.sortRows(rows, "when", "asc", "date"), [2, 0, 1, 3]);
	assert.deepEqual(page.sortRows(rows, null), [0, 1, 2, 3]);
	assert.equal(page.matchesText({ what: "Tram 28", cost: 13 }, "tram"), true);
	assert.equal(page.matchesText({ what: "Tram 28" }, "hotel"), false);
});

test("timers and countdowns are sums over what the data keeps", () => {
	assert.equal(page.timerElapsed({ running: false, elapsed: 65_000 }, NOW), 65_000);
	assert.equal(page.timerElapsed({ running: true, since: NOW - 5000, elapsed: 60_000 }, NOW), 65_000);
	assert.equal(page.timerElapsed(null, NOW), 0);
	assert.equal(page.clockText(65_000), "1:05");
	assert.equal(page.clockText(3_725_000), "1:02:05");
	assert.equal(page.countdownText("2026-12-12", NOW), "8 days 12 h");
	assert.equal(page.countdownText(new Date(NOW + 90_000).toISOString(), NOW), "1 min 30 s");
	assert.equal(page.countdownText("2026-12-01", NOW), null, "the moment has passed");
	assert.deepEqual(page.chartPoints([3, { label: "Tue", value: 5 }]), [{ label: "1", value: 3 }, { label: "Tue", value: 5 }]);
	assert.equal(page.niceMax([3, 9.5]), 10);
	assert.equal(page.niceMax([]), 1);
});
