// Requirement 1 of the bridge on real files: notes as the reference app writes them, GitHub's
// own examples, and READMEs taken from published packages. Each must come out of read-then-write
// byte for byte; and an edit to one word must change that word in the file and nothing else.

import fs from "node:fs";
import path from "node:path";
import { Transform } from "@tiptap/pm/transform";
import { describe, expect, it } from "vitest";
import { diffOne } from "../src/bridge/splice";
import { bridge, rawness, roundTrip, schema } from "./helpers";

const here = path.dirname(new URL(import.meta.url).pathname);
const filesIn = (dir: string) =>
	fs
		.readdirSync(path.join(here, "corpus", dir))
		.filter((f) => f.endsWith(".md"))
		.sort()
		.map((f) => ({ name: `${dir}/${f}`, text: fs.readFileSync(path.join(here, "corpus", dir, f), "utf8") }));

const notes = filesIn("notes");
const real = filesIn("real");

/** The examples of GitHub's spec: each stands between a line of backticks ending "example" and a line of one dot. */
function gfmExamples(): string[] {
	const spec = fs.readFileSync(path.join(here, "corpus", "gfm-spec.txt"), "utf8").replace(/\r\n/g, "\n");
	const out: string[] = [];
	const re = /^`{32} example[^\n]*\n([\s\S]*?)^\.$/gm;
	for (let m = re.exec(spec); m; m = re.exec(spec)) out.push(m[1].replace(/→/g, "\t"));
	return out;
}

function firstDiff(a: string, b: string): string {
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i++;
	return `at ${i}: ${JSON.stringify(a.slice(Math.max(0, i - 30), i + 40))} became ${JSON.stringify(b.slice(Math.max(0, i - 30), i + 40))}`;
}

describe("read then write, byte for byte", () => {
	it(`notes (${notes.length} files, and each again with Windows line ends)`, () => {
		for (const f of notes) {
			expect(roundTrip(f.text).out, f.name).toBe(f.text);
			const crlf = f.text.replace(/\n/g, "\r\n");
			expect(roundTrip(crlf).out, f.name + " crlf").toBe(crlf);
			const noEnd = f.text.replace(/\n+$/, "");
			expect(roundTrip(noEnd).out, f.name + " without its last line end").toBe(noEnd);
			expect(roundTrip("﻿" + f.text).out, f.name + " with a byte order mark").toBe("﻿" + f.text);
		}
	});

	it("GitHub's spec examples", () => {
		const examples = gfmExamples();
		expect(examples.length).toBeGreaterThan(600);
		const failed: string[] = [];
		for (const md of examples) {
			const { out } = roundTrip(md);
			if (out !== md) failed.push(`${JSON.stringify(md)}: ${firstDiff(md, out)}`);
		}
		console.log(`gfm spec: ${examples.length - failed.length}/${examples.length} exact`);
		expect(failed).toEqual([]);
	});

	it(`real READMEs (${real.length} files)`, () => {
		const failed: string[] = [];
		const sum = { rawBlocks: 0, rawInline: 0, blocks: 0, written: 0, bytes: 0 };
		const worst: Array<[number, string]> = [];
		const t0 = performance.now();
		for (const f of real) {
			const { out, doc } = roundTrip(f.text);
			if (out !== f.text) failed.push(`${f.name}: ${firstDiff(f.text, out)}`);
			const r = rawness(doc);
			sum.rawBlocks += r.rawBlocks;
			sum.rawInline += r.rawInline;
			sum.blocks += r.blocks;
			sum.written += r.written;
			sum.bytes += f.text.length;
			worst.push([r.rawBlocks, f.name]);
		}
		const ms = performance.now() - t0;
		worst.sort((a, b) => b[0] - a[0]);
		console.log(`real: ${real.length - failed.length}/${real.length} exact, ${sum.bytes} bytes in ${Math.round(ms)} ms`);
		console.log(`  kept as source because the editor could not write them back: ${sum.rawBlocks} blocks of ${sum.blocks} (${((100 * sum.rawBlocks) / sum.blocks).toFixed(2)}%), ${sum.rawInline} stretches among words; ${sum.written} runs of letters kept as written`);
		console.log(`  most kept: ${worst.slice(0, 6).map(([n, name]) => `${name} ${n}`).join(", ")}`);
		expect(failed).toEqual([]);
		// rich text is the point: only a small part of real files may fall back to source
		expect(sum.rawBlocks / sum.blocks).toBeLessThan(0.03);
	});
});

describe("an edit changes only what was edited", () => {
	const all = [...notes, ...real];

	it("a letter typed inside a word adds that letter to the file and nothing else", () => {
		let edits = 0;
		const failed: string[] = [];
		for (const f of all) {
			const { doc, env } = bridge.read(f.text);
			// places inside words, spread over the note
			const places: number[] = [];
			doc.descendants((node, pos) => {
				// a link shown as its own address is written another way once its words change: not a place to test
				if (!node.isText || node.marks.some((m) => m.type.name === "code" || m.type.name === "written" || (m.type.name === "link" && m.attrs.tail !== null && !String(m.attrs.tail).startsWith("(")) || (m.type.name === "link" && (m.attrs.href === node.text || m.attrs.href === "mailto:" + node.text)))) return;
				const parent = doc.resolve(pos).parent;
				if (parent.type.spec.code) return;
				const m = /[A-Za-z]{2}/.exec(node.text ?? "");
				if (m) places.push(pos + m.index + 1);
			});
			const step = Math.max(1, Math.floor(places.length / 25));
			for (let i = 0; i < places.length; i += step) {
				const at = places[i];
				const marks = doc.resolve(at).marks();
				const next = new Transform(doc).insert(at, schema.text("q", marks)).doc;
				const out = bridge.write(next, env).text;
				const d = diffOne(f.text, out);
				edits++;
				if (!(d.del === 0 && d.ins === "q")) failed.push(`${f.name} at ${at}: ${JSON.stringify(d).slice(0, 200)}`);
				// and taking it out again gives the file back
				const back = new Transform(next).delete(at, at + 1).doc;
				if (bridge.write(back, env).text !== f.text) failed.push(`${f.name} at ${at}: not the file again after the letter is taken out`);
			}
		}
		console.log(`edits: ${edits} letters typed and taken out again, ${failed.length} not confined`);
		expect(failed.slice(0, 20)).toEqual([]);
	}, 120_000);
});
