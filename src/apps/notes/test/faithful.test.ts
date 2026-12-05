// The other half of the bridge: what the editor holds, written as Markdown and read back, is
// what the editor holds. A person can type any letters into any block, so documents are made at
// random from the schema, with the letters Markdown reads as markup among their words, and each
// must survive write-then-read with its meaning unchanged. Then it must be exact from there on:
// what was read back writes the same file again.

import type { Mark, Node as PMNode } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import { bridge, docMeaning, schema } from "./helpers";

let seed = 1;
// mulberry32: small, and its low bits are as good as its high ones
function rnd(n: number): number {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return (((t ^ (t >>> 14)) >>> 0) % 1000003) % n;
}
const pick = <T>(list: readonly T[]): T => list[rnd(list.length)];
const chance = (p: number) => rnd(1000) < p * 1000;

// (Not among them: a web or mail address typed bare. GitHub's Markdown reads those as links whatever
// is done to them, so the editor makes them links as they are typed; see the test below.)
const WORDS = ["plain", "words", "here", "Lisbon", "tram", "28", "é", "東京", "😀", "a_b", "snake_case", "2*3", "*", "**", "_", "__", "x*y*z", "[x]", "[ ]", "]", "[", "(a)", "<div>", "<b", "a<b", ">", "&amp;", "&", "&#35;", "#", "##", "#tag", "1.", "1)", "-", "+", "--", "---", "===", "=", "==", "a==b", "`", "``", "~", "~~", "~x~", "|", "\\", "\\*", "!", "![", "!", "$x$", "^", "{}", "100%", "a:b", "::", "\"q\"", "'q'", "…", "—", "x.", "(1)", "1.5", "*a", "a*", "_a", "a_", "<!--", "-->", "<a href=x>", "</a>", "[a](b)", "[a]: b", "[^1]", "![a](b)", "    "];

const m = (name: string, attrs?: Record<string, unknown>): Mark => schema.marks[name].create(attrs);

function someText(): string {
	let out = "";
	for (let i = 1 + rnd(5); i > 0; i--) out += (out && chance(0.85) ? " " : "") + pick(WORDS);
	return out;
}

function inline(opts: { breaks: boolean; pictures: boolean }): PMNode[] {
	const out: PMNode[] = [];
	const n = 1 + rnd(4);
	for (let i = 0; i < n; i++) {
		const marks: Mark[] = [];
		if (chance(0.2)) marks.push(m("bold"));
		if (chance(0.2)) marks.push(m("italic"));
		if (chance(0.08)) marks.push(m("strike"));
		if (chance(0.06)) marks.push(m("underline"));
		if (chance(0.06)) marks.push(m("highlight"));
		if (chance(0.1)) marks.push(m("code"));
		if (chance(0.12)) marks.push(m("link", { href: pick(["https://example.com", "https://example.com/a b", "notes.md", "#top", "https://x.y/(z)"]), title: chance(0.2) ? 'T "q"' : null }));
		if (opts.pictures && chance(0.05)) out.push(schema.nodes.image.create({ src: pick(["a.png", "pics/b c.png", "https://x.y/z.png"]), alt: pick(["", "alt", "a [b]"]), title: chance(0.2) ? "t" : null, width: chance(0.2) ? 200 : null }, null, marks.filter((x) => x.type.name === "link")));
		else out.push(schema.text(someText() + (i < n - 1 && chance(0.7) ? " " : ""), marks.length ? marks.sort((a, b) => schema.marks[a.type.name] && 0) && marks : undefined));
		// (a line end after spaces is Markdown's own way to write a hard one, so a soft one does not follow spaces)
		const last = out[out.length - 1];
		if (opts.breaks && i < n - 1 && chance(0.12) && !(last.isText && /\s$/.test(last.text ?? ""))) out.push(chance(0.5) ? schema.nodes.hardBreak.create() : schema.nodes.softBreak.create());
	}
	// (a sized picture is an <img> tag, and a line that is only a tag starts an HTML block that takes the lines under it:
	// a picture with a size and a line end in one paragraph is the one thing here Markdown cannot say)
	if (out.some((x) => x.type.name === "image" && x.attrs.width)) return out.filter((x) => x.type.name !== "hardBreak" && x.type.name !== "softBreak");
	return out;
}

const paragraph = (mayBeEmpty = false) => schema.nodes.paragraph.createChecked(null, mayBeEmpty && chance(0.08) ? [] : inline({ breaks: true, pictures: true }));

function block(depth: number): PMNode {
	const r = rnd(100);
	if (r < 45 || depth > 2) return paragraph();
	if (r < 55) return schema.nodes.heading.createChecked({ level: 1 + rnd(6) }, chance(0.05) ? [] : inline({ breaks: false, pictures: false }));
	if (r < 62) return schema.nodes.blockquote.createChecked(null, blocks(1 + rnd(2), depth + 1));
	if (r < 80) {
		const ordered = chance(0.4);
		const items: PMNode[] = [];
		// (an empty paragraph is a thing of the note's top level and of an item by itself: Markdown has no way to say one inside a quote or before an item's other blocks)
		for (let i = 1 + rnd(3); i > 0; i--) items.push(schema.nodes.listItem.createChecked({ checked: chance(0.3) ? chance(0.5) : null }, chance(0.3) ? [paragraph(), ...blocks(1, depth + 1)] : [paragraph(true)]));
		return ordered ? schema.nodes.orderedList.createChecked({ start: chance(0.2) ? 3 : 1 }, items) : schema.nodes.bulletList.createChecked(null, items);
	}
	if (r < 88) {
		const code = Array.from({ length: rnd(4) }, () => pick(["const a = 1;", "```", "~~~", "", "  indented", "# not a heading", "- x", "````"])).join("\n");
		return schema.nodes.codeBlock.createChecked({ language: pick([null, "js", "c++", "text"]) }, code ? schema.text(code) : undefined);
	}
	if (r < 92) return schema.nodes.horizontalRule.createChecked();
	const cols = 1 + rnd(3);
	const aligns = Array.from({ length: cols }, () => pick([null, null, "left", "center", "right"]));
	const row = (type: string) => schema.nodes.tableRow.createChecked(null, aligns.map((align) => schema.nodes[type].createChecked({ align }, chance(0.15) ? [] : inline({ breaks: false, pictures: false }))));
	return schema.nodes.table.createChecked(null, [row("tableHeader"), ...Array.from({ length: rnd(3) }, () => row("tableCell"))]);
}

function blocks(n: number, depth: number): PMNode[] {
	const out: PMNode[] = [];
	for (let i = 0; i < n; i++) {
		if (depth === 0 && chance(0.06)) out.push(paragraph(true));
		out.push(block(depth));
	}
	return out;
}

describe("what the editor holds survives being written and read", () => {
	it("documents made at random", () => {
		const failed: string[] = [];
		const N = 2500;
		for (let i = 0; i < N; i++) {
			seed = 1000 + i;
			const doc = schema.nodes.doc.createChecked(null, blocks(1 + rnd(4), 0));
			const env = { head: "", tail: "\n", eol: "\n" };
			const md = bridge.write(doc, env).text;
			const back = bridge.read(md);
			const want = docMeaning(doc);
			const got = docMeaning(back.doc);
			if (want !== got) {
				let d = 0;
				while (d < want.length && want[d] === got[d]) d++;
				failed.push(`doc ${i}:\n  md   ${JSON.stringify(md)}\n  want …${want.slice(Math.max(0, d - 50), d + 70)}\n  got  …${got.slice(Math.max(0, d - 50), d + 70)}`);
			}
			else if (bridge.write(back.doc, back.env).text !== md) failed.push(`seed ${seed}: read back, it writes another file`);
		}
		console.log(`faithful: ${N - failed.length}/${N}`);
		if (failed.length) console.log(failed.slice(0, 12).join("\n"));
		expect(failed.length).toBe(0);
	}, 120_000);
});
