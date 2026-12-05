// The pages themselves: turned, taken out, put in another order, added to from another PDF or a
// picture, and taken out as a PDF of their own.
//
// A turn is one small entry in the file's state (the Core turns the page when it writes the
// file). Everything else makes a new PDF: the one that came is read, changed by pdf-lib, kept
// by the Core, and the state names it. Pages keep their numbers inside the PDF through this, so
// the marks on a page that moved are still on it. The PDF before the change is still kept: Undo
// names it again.

import type { PDFDocument } from "@cantoo/pdf-lib";
import { say } from "./dom.ts";
import { commit } from "./marks.ts";
import { put, take, type State } from "./model.ts";
import { V } from "./view.ts";
import type { Op } from "./zimmo.d.ts";

const state = () => zimmo.state as State;
/** The library that rewrites PDFs is large, and only wanted when pages are changed: fetched then. */
const lib = () => import("@cantoo/pdf-lib");
let working = false;
export const busy = () => working;

/** The PDF as it came: the bytes the state names. */
async function original(): Promise<Uint8Array> {
	const res = await fetch(`@base?blob=${state().blob}`);
	if (!res.ok) throw new Error("The PDF could not be read again");
	return new Uint8Array(await res.arrayBuffer());
}

/**
 * Changes the PDF's pages: `edit` works on it, and what it answers are further operations for the
 * same change. Gives the operations that make the change (for an agent's action, which the Core
 * applies in the agent's name), or null when it could not be done.
 */
export async function rewritten(what: string, edit: (doc: PDFDocument) => Promise<Op[] | void> | Op[] | void): Promise<Op[] | null> {
	if (working) throw new Error("The pages are being changed: try again in a moment");
	working = true;
	say(what, 0);
	try {
		const { PDFDocument } = await lib();
		const doc = await PDFDocument.load(await original(), { updateMetadata: false });
		const more = (await edit(doc)) ?? [];
		const bytes = await doc.save();
		const kept = await zimmo.host<{ blob: string; size: number; type: string }>("keep", { blob: new Blob([bytes as BlobPart], { type: "application/pdf" }) });
		say("");
		return [{ op: "replace", path: "/blob", value: kept.blob }, { op: "replace", path: "/size", value: kept.size }, ...more];
	} catch (err) {
		const why = (err as Error).message ?? String(err);
		say(/encrypt/i.test(why) ? "This PDF is locked: its pages cannot be changed here. Marks still work." : `Not done: ${why}`, 8000);
		throw err;
	} finally {
		working = false;
	}
}

/** The same, made at once as the person's own change (which Undo takes back). */
async function rewrite(what: string, edit: (doc: PDFDocument) => Promise<Op[] | void> | Op[] | void): Promise<boolean> {
	if (working) return false;
	try {
		commit((await rewritten(what, edit)) ?? []);
		return true;
	} catch {
		return false;
	}
}

/** The operations that drop what was on pages that are going: their marks and their turns. */
function without(ns: number[]): Op[] {
	const refs = new Set(ns.map((n) => V.slots[n - 1]?.ref));
	const marks = Object.entries(state().marks ?? {}).filter(([, m]) => refs.has(m.p)).map(([id]) => id);
	return [...take(state(), "marks", marks), ...take(state(), "turns", [...refs].map(String))];
}

/** The operations that turn pages a quarter (or more): +90 is clockwise. */
export function turnOps(ns: number[], by: number): Op[] {
	const ops: Op[] = [];
	let now = state();
	for (const n of ns) {
		const slot = V.slots[n - 1];
		if (!slot?.page) continue;
		const next = ((((now.turns?.[String(slot.ref)] ?? 0) + by) % 360) + 360) % 360;
		const made = next ? put(now, "turns", String(slot.ref), next) : take(now, "turns", [String(slot.ref)]);
		ops.push(...made);
		now = zimmo.applyOps(structuredClone(now), made);
	}
	return ops;
}
export const turn = (ns: number[], by: number) => commit(turnOps(ns, by));

/** How pages are taken out: the editor of the PDF, and what goes with them. */
function removing(ns: number[]) {
	const sorted = [...new Set(ns)].filter((n) => n >= 1 && n <= V.slots.length).sort((a, b) => b - a);
	if (!sorted.length) throw new Error("No such page");
	if (sorted.length >= V.slots.length) throw new Error("A PDF keeps at least one page");
	const drop = without(sorted);
	return {
		what: sorted.length === 1 ? "Removing the page" : `Removing ${sorted.length} pages`,
		edit: (doc: PDFDocument) => {
			for (const n of sorted) doc.removePage(n - 1);
			return drop;
		},
	};
}
/** How pages are moved so they stand before page `before` (one past the last page puts them at the end). */
function moving(ns: number[], before: number) {
	const going = [...new Set(ns)].filter((n) => n >= 1 && n <= V.slots.length).sort((a, b) => a - b);
	if (!going.length) throw new Error("No such page");
	return {
		what: going.length === 1 ? "Moving the page" : `Moving ${going.length} pages`,
		edit: (doc: PDFDocument) => {
			const pages = doc.getPages();
			const taken = going.map((n) => pages[n - 1]!);
			// where they land once they are out: before the same page as asked, counted without them
			const at = Math.max(0, Math.min(pages.length - going.length, before - 1 - going.filter((n) => n < before).length));
			for (const n of [...going].reverse()) doc.removePage(n - 1);
			// taking a page out also drops its object from the PDF: it is put back before the page is, so
			// the page that returns is the same page (same number, same marks), not a copy
			for (const page of taken) doc.context.assign(page.ref, page.node);
			taken.forEach((page, i) => doc.insertPage(at + i, page));
		},
	};
}
/** How a blank page is added after page `after` (0: at the front), the size of the page beside it. */
function blank(after: number) {
	return {
		what: "Adding a page",
		edit: (doc: PDFDocument) => {
			const at = Math.max(0, Math.min(doc.getPageCount(), after));
			const beside = doc.getPages()[Math.max(0, at - 1)];
			const size = beside ? beside.getSize() : { width: 612, height: 792 };
			doc.insertPage(at, [size.width, size.height]);
		},
	};
}

/** Takes pages out of the PDF. */
export async function removePages(ns: number[]) {
	try {
		const job = removing(ns);
		await rewrite(job.what, job.edit);
	} catch (err) {
		say((err as Error).message);
	}
}
/** Moves pages so they stand before page `before`. */
export async function movePages(ns: number[], before: number) {
	const sorted = [...new Set(ns)].sort((a, b) => a - b);
	// already there: nothing to do
	if (!sorted.length || sorted.every((n, i) => n === sorted[0]! + i) && before >= sorted[0]! && before <= sorted.at(-1)! + 1) return;
	const job = moving(sorted, before);
	await rewrite(job.what, job.edit);
}
export async function addBlank(after: number) {
	const job = blank(after);
	await rewrite(job.what, job.edit);
}
/** The same three for an agent: the operations, for the Core to apply in its name. */
export const pageOps = {
	remove: (ns: number[]) => ((job) => rewritten(job.what, job.edit))(removing(ns)),
	move: (ns: number[], before: number) => ((job) => rewritten(job.what, job.edit))(moving(ns, before)),
	blank: (after: number) => ((job) => rewritten(job.what, job.edit))(blank(after)),
};

/** Puts another PDF's pages, or a picture as a page, after page `after`. */
export async function insertFile(after: number, file: File): Promise<boolean> {
	const bytes = new Uint8Array(await file.arrayBuffer());
	const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name) || String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-";
	const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
	const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
	if (!isPdf && !isPng && !isJpg) {
		say("Only a PDF, a PNG or a JPEG can be put between the pages");
		return false;
	}
	return rewrite(`Adding ${file.name}`, async (doc) => {
		const { PDFDocument } = await lib();
		if (isPdf) {
			const other = await PDFDocument.load(bytes, { updateMetadata: false });
			const copied = await doc.copyPages(other, other.getPageIndices());
			copied.forEach((page, i) => doc.insertPage(after + i, page));
			return;
		}
		const picture = isPng ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
		// a picture's page is the picture's shape, no longer than a sheet of paper is
		const k = Math.min(1, 842 / Math.max(picture.width, picture.height));
		const page = doc.insertPage(after, [picture.width * k, picture.height * k]);
		page.drawImage(picture, { x: 0, y: 0, width: picture.width * k, height: picture.height * k });
	});
}

/** Chosen pages as a PDF of their own, with their marks: saved beside this file. */
export async function extract(ns: number[]) {
	if (working) return;
	working = true;
	say("Making a PDF of those pages", 0);
	try {
		// the file itself, not the PDF as it came: its marks are in it as annotations
		const res = await fetch(`@file?rev=${zimmo.rev}&t=${Date.now()}`);
		const { PDFDocument } = await lib();
		const from = await PDFDocument.load(new Uint8Array(await res.arrayBuffer()), { updateMetadata: false });
		const made = await PDFDocument.create();
		const pages = await made.copyPages(from, [...new Set(ns)].sort((a, b) => a - b).map((n) => n - 1));
		pages.forEach((page) => made.addPage(page));
		const bytes = await made.save();
		const stem = (zimmo.init?.title ?? "Pages").replace(/\.pdf$/i, "");
		const label = ns.length === 1 ? `page ${ns[0]}` : `${ns.length} pages`;
		const done = await zimmo.host<{ path?: string }>("saveBeside", { name: `${stem}, ${label}.pdf`, base64: toBase64(bytes) });
		say(`Saved as ${String(done?.path ?? "").split("/").pop() || "a new PDF"}, beside this one`, 6000);
	} catch (err) {
		say(`Not done: ${(err as Error).message}`, 8000);
	} finally {
		working = false;
	}
}

export function toBase64(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(out);
}
