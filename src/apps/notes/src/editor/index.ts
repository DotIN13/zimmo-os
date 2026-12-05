// The note itself: a Tiptap editor over the Markdown bridge, and every edit to it.
//
// This file is the one place that knows Tiptap. What is around the note (the toolbar, the menus,
// find and replace, the foot) asks for things by name here: toggle a mark, set the line's style,
// put in a table, find words. So the page around it does not change when the editor underneath
// does.
//
// The note is a Markdown file. `Session` keeps the editor's document and its Markdown the same
// thing; `NoteSync` sends the person's changes to the Core as the smallest splices and lays other
// writers' changes into the page where they belong (src/bridge).

import { Editor, Extension, type JSONContent } from "@tiptap/core";
import { CodeBlockLowlight } from "@tiptap/extension-code-block-lowlight";
import { Dropcursor, Gapcursor, Placeholder, UndoRedo } from "@tiptap/extensions";
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { EditorState, NodeSelection, Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import { TableMap, selectionCell } from "@tiptap/pm/tables";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { common, createLowlight } from "lowlight";
import { Session } from "../bridge/session";
import { NoteSync } from "../bridge/sync";
import * as pictures from "./pictures";
import { codeBlockKeeps, schemaExtensions } from "./schema";

export { pictures };

// ── what the page around the note hears ──────────────────────────────────────

type Heard = "say" | "select" | "change" | "who" | "slash";
const listeners: Record<Heard, Array<(...args: any[]) => void>> = { say: [], select: [], change: [], who: [], slash: [] };
export const on = (what: Heard, fn: (...args: any[]) => void) => listeners[what].push(fn);
const emit = (what: Heard, ...args: unknown[]) => listeners[what].forEach((fn) => fn(...args));
/** A few words to the person, shown by the page. */
export const say = (words: string) => emit("say", words);

// the marks, as bits: what `state().marks` is made of
export const B = 1;
export const I = 2;
export const U = 4;
export const S = 8;
export const C = 16;
export const H = 32;
const MARKS: Array<[number, string]> = [[B, "bold"], [I, "italic"], [U, "underline"], [S, "strike"], [C, "code"], [H, "highlight"]];

let editor: Editor;
let session: Session;
let sync: NoteSync;
/** The element the note is typed in. */
export let doc: HTMLElement;

// ── find: the matches are drawn over the text, never put into it ─────────────

interface Found {
	from: number;
	to: number;
}
const findKey = new PluginKey<{ hits: Found[]; at: number }>("find");
let finding = { words: "", matchCase: false };

/** Every place the words stand, in the order of the note. A match never runs from one block into the next. */
function matches(doc: PMNode, words: string, matchCase: boolean): Found[] {
	const out: Found[] = [];
	if (!words) return out;
	const needle = matchCase ? words : words.toLowerCase();
	doc.descendants((node, pos) => {
		if (!node.isTextblock) return true;
		// the block's text, with what is not text standing as one character, so places stay true
		let text = "";
		node.forEach((child) => (text += child.isText ? child.text : "￼"));
		const hay = matchCase ? text : text.toLowerCase();
		for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + Math.max(1, needle.length))) out.push({ from: pos + 1 + i, to: pos + 1 + i + needle.length });
		return false;
	});
	return out;
}

const FindMarks = Extension.create({
	name: "findMarks",
	addProseMirrorPlugins() {
		return [
			new Plugin({
				key: findKey,
				state: {
					init: () => ({ hits: [] as Found[], at: -1 }),
					apply(tr, was) {
						const told = tr.getMeta(findKey);
						if (told) return told;
						if (!tr.docChanged || !finding.words) return was;
						// the note changed under the search: look again, and stay on the match the eye is on
						const hits = matches(tr.doc, finding.words, finding.matchCase);
						const here = was.hits[was.at] ? tr.mapping.map(was.hits[was.at].from) : -1;
						const at = hits.findIndex((h) => h.from >= here);
						return { hits, at: hits.length ? (at < 0 ? 0 : at) : -1 };
					},
				},
				props: {
					decorations(state) {
						const found = findKey.getState(state);
						if (!found?.hits.length) return DecorationSet.empty;
						return DecorationSet.create(state.doc, found.hits.map((h, i) => Decoration.inline(h.from, h.to, { class: i === found.at ? "hit at" : "hit" })));
					},
				},
			}),
		];
	},
});

const hitsNow = () => findKey.getState(editor.state) ?? { hits: [], at: -1 };
const told = () => ({ count: hitsNow().hits.length, at: hitsNow().at });

function showHit(at: number, select: boolean) {
	const { hits } = hitsNow();
	const tr = editor.state.tr.setMeta(findKey, { hits, at }).setMeta("addToHistory", false);
	const hit = hits[at];
	if (hit && select) tr.setSelection(TextSelection.create(editor.state.doc, hit.from, hit.to));
	editor.view.dispatch(tr);
	if (hit) editor.view.domAtPos(hit.from).node.parentElement?.scrollIntoView({ block: "nearest" });
}

export const find = {
	/** Looks for the words. `keep`: the note changed under an open search, stay where the eye is. */
	search(words: string, { matchCase = false, keep = false } = {}) {
		finding = { words, matchCase };
		const hits = matches(editor.state.doc, words, matchCase);
		const was = hitsNow();
		const from = keep && was.hits[was.at] ? was.hits[was.at].from : editor.state.selection.from;
		const next = hits.findIndex((h) => h.from >= from);
		editor.view.dispatch(editor.state.tr.setMeta(findKey, { hits, at: hits.length ? (next < 0 ? 0 : next) : -1 }).setMeta("addToHistory", false));
		if (!keep && hits.length) showHit(hitsNow().at, false);
		return told();
	},
	go(by: number) {
		const { hits, at } = hitsNow();
		if (hits.length) showHit((at + by + hits.length) % hits.length, false);
		return told();
	},
	/** Puts other words in place of the match the eye is on, or of all of them. */
	replace(put: string, all: boolean) {
		const { hits, at } = hitsNow();
		const which = all ? hits : hits[at] ? [hits[at]] : [];
		if (!which.length) return { ...told(), replaced: 0 };
		const tr = editor.state.tr;
		// last first, so the places before stay true
		for (const hit of [...which].reverse()) {
			if (put) tr.replaceWith(hit.from, hit.to, editor.schema.text(put, tr.doc.resolve(hit.from).marks()));
			else tr.delete(hit.from, hit.to);
		}
		editor.view.dispatch(tr);
		return { ...told(), replaced: which.length };
	},
	clear(select: boolean) {
		const { hits, at } = hitsNow();
		finding = { words: "", matchCase: false };
		const tr = editor.state.tr.setMeta(findKey, { hits: [], at: -1 }).setMeta("addToHistory", false);
		if (select && hits[at]) tr.setSelection(TextSelection.create(editor.state.doc, hits[at].from, hits[at].to));
		editor.view.dispatch(tr);
	},
};

// ── what the note listens to besides typing ──────────────────────────────────

/** A picture shows itself: the place in the Markdown is not an address a page can load. */
const PictureView = Extension.create({
	name: "pictureView",
	addProseMirrorPlugins() {
		const drawn = new WeakMap<HTMLImageElement, string>();
		const showAll = (view: EditorView) => {
			for (const img of view.dom.querySelectorAll<HTMLImageElement>("img[data-src]")) {
				const src = img.getAttribute("data-src") ?? "";
				if (drawn.get(img) === src) continue;
				drawn.set(img, src);
				pictures.show(img, src);
			}
		};
		return [new Plugin({ view: (view) => (queueMicrotask(() => showAll(view)), { update: showAll }) })];
	},
});

/** A check list's box is pressed, a picture is dropped or pasted in, a link is opened. */
const Hands = Extension.create({
	name: "hands",
	addProseMirrorPlugins() {
		const filesOf = (data: DataTransfer | null) => [...(data?.files ?? [])].filter((f) => f.type.startsWith("image/"));
		return [
			new Plugin({
				props: {
					handleClickOn(view, _pos, node, nodePos, event) {
						const box = (event.target as HTMLElement).closest?.('input[type="checkbox"]');
						if (!box || node.type.name !== "listItem") return false;
						view.dispatch(view.state.tr.setNodeMarkup(nodePos, undefined, { ...node.attrs, checked: !node.attrs.checked }));
						return true;
					},
					handlePaste(_view, event) {
						const files = filesOf(event.clipboardData);
						// a picture copied from a page comes with its HTML too: the words win, the picture alone is a file
						if (!files.length || event.clipboardData?.getData("text/html") || event.clipboardData?.getData("text/plain")) return false;
						void addPictures(files);
						return true;
					},
					handleDrop(view, event) {
						const files = filesOf(event.dataTransfer);
						if (!files.length) return false;
						const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
						void addPictures(files, at);
						event.preventDefault();
						return true;
					},
				},
			}),
		];
	},
});

/** The keys of a note beyond Tiptap's own. */
const Keys = Extension.create({
	name: "noteKeys",
	addKeyboardShortcuts() {
		const style = (name: string) => () => (setStyle(name), true);
		return {
			"Mod-Alt-0": style("text"),
			"Mod-Alt-1": style("heading1"),
			"Mod-Alt-2": style("heading2"),
			"Mod-Alt-3": style("heading3"),
			"Mod-Shift-7": style("numbered"),
			"Mod-Shift-8": style("bullet"),
			"Mod-Shift-9": style("checklist"),
			"Mod-Shift-x": () => (toggleMark(S), true),
			"Mod-e": () => (toggleMark(C), true),
			"Mod-Shift-h": () => (toggleMark(H), true),
			"Mod-Enter": () => (state().style === "checklist" ? (toggleDone(), true) : false),
		};
	},
});

// ── reading the note's state ─────────────────────────────────────────────────

/** The list item the caret is in, with where it starts. */
function itemAt(): { node: PMNode; pos: number } | null {
	const { $from } = editor.state.selection;
	for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === "listItem") return { node: $from.node(d), pos: $from.before(d) };
	return null;
}

/** The node of a kind the caret is in. */
function inside(kind: string): { node: PMNode; pos: number } | null {
	const { $from } = editor.state.selection;
	for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === kind) return { node: $from.node(d), pos: $from.before(d) };
	return null;
}

function styleNow(): string {
	const { $from } = editor.state.selection;
	const names: string[] = [];
	for (let d = $from.depth; d > 0; d--) names.push($from.node(d).type.name);
	if (names.includes("codeBlock")) return "code";
	if (names.includes("table")) return "table";
	const item = itemAt();
	if (item) {
		if (item.node.attrs.checked !== null) return "checklist";
		const list = editor.state.doc.resolve(item.pos).parent;
		return list.type.name === "orderedList" ? "numbered" : "bullet";
	}
	if (names.includes("blockquote")) return "quote";
	if (names.includes("rawBlock")) return "raw";
	if ($from.parent.type.name === "heading") return `heading${$from.parent.attrs.level}`;
	return "text";
}

export interface PictureAt {
	pos: number;
	src: string;
	alt: string;
}

export function pictureAt(): PictureAt | null {
	const sel = editor.state.selection;
	if (sel instanceof NodeSelection && sel.node.type.name === "image") return { pos: sel.from, src: sel.node.attrs.src ?? "", alt: sel.node.attrs.alt ?? "" };
	return null;
}

export const linkAt = (): { href: string } | null => (editor.isActive("link") ? { href: String(editor.getAttributes("link").href ?? "") } : null);
export const cellAt = (): { pos: number } | null => inside("tableCell") ?? inside("tableHeader");

/** What the toolbar lights up from. */
export function state() {
	let marks = 0;
	for (const [bit, name] of MARKS) if (editor.isActive(name)) marks |= bit;
	const code = inside("codeBlock");
	return {
		style: styleNow(),
		marks,
		link: linkAt(),
		picture: pictureAt(),
		cell: cellAt(),
		list: !!itemAt(),
		language: code ? String(code.node.attrs.language ?? "") : null,
		canUndo: editor.can().undo(),
		canRedo: editor.can().redo(),
		focused: editor.isFocused,
		collapsed: editor.state.selection.empty,
	};
}

const wordsIn = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

/** How long the note is, and how much of it is selected. */
export function counts() {
	const whole = editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n", " ");
	const { from, to, empty } = editor.state.selection;
	const picked = empty ? null : editor.state.doc.textBetween(from, to, "\n", " ");
	return { words: wordsIn(whole), chars: [...whole.replace(/\n/g, "")].length, picked: picked === null ? null : ([wordsIn(picked), [...picked.replace(/\n/g, "")].length] as [number, number]) };
}

/** The headings, in order, for the outline. */
export function outline(): Array<{ level: number; text: string; pos: number }> {
	const out: Array<{ level: number; text: string; pos: number }> = [];
	editor.state.doc.descendants((node, pos) => {
		if (node.type.name === "heading") out.push({ level: node.attrs.level, text: node.textContent, pos });
		return !node.isTextblock;
	});
	return out;
}

export function goTo(pos: number) {
	go().setTextSelection(pos + 1).run();
	editor.view.domAtPos(pos + 1).node.parentElement?.scrollIntoView({ block: "start", behavior: "smooth" });
}

/** Where the selection is on screen, for what opens beside it. */
export function selectionRect(): DOMRect | null {
	if (!editor.isFocused && editor.state.selection.empty) return null;
	const { from, to } = editor.state.selection;
	try {
		const a = editor.view.coordsAtPos(from);
		const b = editor.view.coordsAtPos(to, -1);
		const [left, right] = [Math.min(a.left, b.left), Math.max(a.right, b.right)];
		return new DOMRect(left, a.top, Math.max(1, right - left), Math.max(a.bottom, b.bottom) - a.top);
	} catch {
		return null;
	}
}

// ── edits ────────────────────────────────────────────────────────────────────

/** A chain of edits on the note, which takes the keyboard at once: what is typed next goes to it. */
const go = () => {
	if (!editor.view.hasFocus()) editor.view.focus();
	return editor.chain();
};

export const undo = () => go().undo().run();
export const redo = () => go().redo().run();
export const focus = () => editor.commands.focus();
export const focusEnd = () => editor.commands.focus("end");

export function toggleMark(bit: number) {
	const name = MARKS.find(([b]) => b === bit)?.[1];
	if (name) go().toggleMark(name).run();
}

/** Makes the lines of the selection check list items (or plain ones again). */
function setChecked(to: boolean | null) {
	const { from, to: end } = editor.state.selection;
	const tr = editor.state.tr;
	editor.state.doc.nodesBetween(from, end, (node, pos) => {
		if (node.type.name === "listItem" && node.attrs.checked !== to && !(to === false && node.attrs.checked === true)) tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: to });
		return true;
	});
	if (tr.docChanged) editor.view.dispatch(tr);
}

/** The style of the line the caret is in: text, heading1 to heading6, bullet, numbered, checklist, quote, code. */
export function setStyle(style: string) {
	const now = styleNow();
	const chain = () => go();
	const heading = /^heading([1-6])$/.exec(style);
	if (style === "text") chain().clearNodes().run();
	else if (heading) chain().clearNodes().setHeading({ level: Number(heading[1]) as 1 }).run();
	else if (style === "bullet") {
		if (now === "checklist") setChecked(null);
		else chain().toggleBulletList().run();
	} else if (style === "numbered") {
		if (now === "checklist") setChecked(null);
		chain().toggleOrderedList().run();
	} else if (style === "checklist") {
		if (now === "checklist") return void setChecked(null);
		if (now !== "bullet" && now !== "numbered") chain().toggleBulletList().run();
		setChecked(false);
	} else if (style === "quote") chain().toggleBlockquote().run();
	else if (style === "code") chain().toggleCodeBlock().run();
}

/** Ticks or unticks the check list item the caret is in. */
export function toggleDone() {
	const item = itemAt();
	if (item && item.node.attrs.checked !== null) editor.view.dispatch(editor.state.tr.setNodeMarkup(item.pos, undefined, { ...item.node.attrs, checked: !item.node.attrs.checked }));
}

/** Nests a list item deeper (1) or less (-1). */
export const indent = (by: number) => (by > 0 ? go().sinkListItem("listItem").run() : go().liftListItem("listItem").run());

/** Sets, changes or (with no address) removes the link at the selection. `words`: what a new link says, when nothing is selected. */
export function setLink(href: string, words?: string) {
	const chain = go();
	if (!href) return void chain.extendMarkRange("link").unsetMark("link").run();
	if (editor.state.selection.empty && !editor.isActive("link")) return void chain.insertContent({ type: "text", text: words || href, marks: [{ type: "link", attrs: { href } }] }).run();
	chain.extendMarkRange("link").setMark("link", { href }).run();
}

export const insertRule = () => go().setHorizontalRule().run();
export const insertTable = () => go().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();

/** Moves the caret one cell along a table: into the row or column that was just added. */
function stepInTable(axis: "vert" | "horiz", dir: 1 | -1) {
	try {
		const $cell = selectionCell(editor.state);
		const start = $cell.start(-1);
		const next = TableMap.get($cell.node(-1)).nextCell($cell.pos - start, axis, dir);
		if (next !== null) editor.view.dispatch(editor.state.tr.setSelection(TextSelection.near(editor.state.doc.resolve(start + next + 1))));
	} catch {
		// the caret is not in a table
	}
}

export function tableDo(what: string) {
	const c = go();
	const done: Record<string, () => boolean> = {
		// the caret goes into what was added, where the person will type next
		rowAbove: () => (c.addRowBefore().run(), stepInTable("vert", -1), true),
		rowBelow: () => (c.addRowAfter().run(), stepInTable("vert", 1), true),
		columnLeft: () => (c.addColumnBefore().run(), stepInTable("horiz", -1), true),
		columnRight: () => (c.addColumnAfter().run(), stepInTable("horiz", 1), true),
		left: () => c.setCellAttribute("align", null).run(),
		center: () => c.setCellAttribute("align", "center").run(),
		right: () => c.setCellAttribute("align", "right").run(),
		deleteRow: () => c.deleteRow().run(),
		deleteColumn: () => c.deleteColumn().run(),
		deleteTable: () => c.deleteTable().run(),
	};
	done[what]?.();
}

/** The language a code block is coloured as. */
export function setLanguage(lang: string) {
	const code = inside("codeBlock");
	if (code) editor.view.dispatch(editor.state.tr.setNodeMarkup(code.pos, undefined, { ...code.node.attrs, language: lang.trim() || null, info: null }));
}

export function insertPicture(src: string, alt = "", at?: number) {
	const node: JSONContent = { type: "image", attrs: { src, alt } };
	if (at === undefined) go().insertContent(node).run();
	else go().insertContentAt(at, node).run();
}

/** Changes a picture's place and description; with no place, takes the picture out. */
export function changePicture(at: PictureAt, src: string, alt: string) {
	const node = editor.state.doc.nodeAt(at.pos);
	if (!node || node.type.name !== "image") return;
	const tr = editor.state.tr;
	if (src) tr.setNodeMarkup(at.pos, undefined, { ...node.attrs, src, alt });
	else tr.delete(at.pos, at.pos + node.nodeSize);
	editor.view.dispatch(tr);
}

/** Pictures pasted, dropped or chosen: each is saved beside the note and put in by its name. */
export async function addPictures(files: File[], at?: number) {
	for (const file of files) {
		try {
			const name = await pictures.save(file);
			// described by the name it was given; what the clipboard calls every picture says nothing
			const said = /^image\.\w+$/i.test(file.name) ? "" : file.name.replace(/\.[^.]+$/, "");
			insertPicture(name, said, at);
		} catch (err) {
			say((err as Error)?.message ?? "That picture could not be saved");
		}
	}
}

// ── the note and the Core ────────────────────────────────────────────────────

export const noteText = () => session.text;
/** Resolves when nothing typed here is still on its way to the Core. */
export const settled = () => sync.settled();

/** The Markdown of what is selected, for the clipboard: pasted into plain text, a note is its Markdown. */
function markdownOf(slice: Slice): string {
	try {
		const inline = slice.content.firstChild?.isInline;
		const body = inline ? Fragment.from(editor.schema.nodes.paragraph.create(null, slice.content)) : slice.content;
		const whole = editor.schema.topNodeType.createAndFill(null, body);
		if (whole) return new Session(editor.schema).bridge.write(whole, { head: "", tail: "", eol: "\n" }).text.replace(/\n+$/, "");
	} catch {
		// a piece that is no whole document: its words alone
	}
	return slice.content.textBetween(0, slice.content.size, "\n\n", " ");
}

/** Starts the editor on the note the window was opened for. */
export function start() {
	const file = zimmo.init?.file ?? "";
	const plain = /\.txt$/i.test(file);
	const lowlight = createLowlight(common);
	const codeBlock = CodeBlockLowlight.extend({
		addAttributes() {
			return { ...this.parent?.(), ...codeBlockKeeps };
		},
	}).configure({ lowlight, defaultLanguage: null });
	doc = document.getElementById("doc") as HTMLElement;
	editor = new Editor({
		element: doc,
		extensions: [...schemaExtensions({ codeBlock }), UndoRedo.configure({ depth: 300, newGroupDelay: 600 }), Dropcursor, Gapcursor, Placeholder.configure({ placeholder: "Write here" }), FindMarks, PictureView, Hands, Keys],
		editorProps: {
			attributes: { role: "textbox", "aria-multiline": "true", "aria-label": "Note text", spellcheck: "true" },
			clipboardTextSerializer: (slice) => markdownOf(slice),
		},
		injectCSS: false,
	});
	// Tiptap makes its own element inside ours: that one is the note
	doc = editor.view.dom as HTMLElement;
	doc.id = "note";

	session = new Session(editor.schema, plain);
	const first = session.open(zimmo.state?.text ?? "");
	editor.view.updateState(EditorState.create({ doc: first, plugins: editor.state.plugins }));

	sync = new NoteSync(
		zimmo,
		{
			text: () => session.text,
			mayShow: () => !editor.view.composing,
			show(next) {
				const { tr, env } = session.toShow(editor.state, next);
				editor.view.dispatch(tr);
				if (!session.shown(editor.state.doc, env, next)) console.warn("[notes] the page does not write the Core's text back exactly");
			},
		},
		zimmo.state?.text ?? "",
		{
			onTheirs: (actor) => emit("who", actor, true),
			onRefused: (error) => say((error as Error)?.message ?? "That change was not taken"),
		},
	);

	editor.on("transaction", ({ transaction }: { transaction: Transaction }) => {
		if (transaction.getMeta("remote")) return emit("change");
		if (!transaction.docChanged) return;
		session.wrote(editor.state.doc);
		sync.changed();
		emit("change");
		emit("who", null, false);
		slash();
	});
	editor.on("selectionUpdate", () => emit("select"));
	editor.on("focus", () => emit("select"));
	editor.on("blur", () => emit("select"));
	// a change that waited for a character to be composed can come in now
	doc.addEventListener("compositionend", () => queueMicrotask(() => sync.resume()));
}

/** A "/" typed alone on an empty line asks what the line should be. */
function slash() {
	const { $from, empty } = editor.state.selection;
	if (empty && $from.parent.type.name === "paragraph" && $from.parent.textContent === "/" && $from.depth === 1) emit("slash", selectionRect());
}

/** Takes the "/" away again, before the style it asked for is set. */
export function takeSlash() {
	const { $from } = editor.state.selection;
	if ($from.parent.textContent === "/") editor.view.dispatch(editor.state.tr.delete($from.start(), $from.end()));
}
