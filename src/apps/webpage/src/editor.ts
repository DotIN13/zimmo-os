// The source editor of the Web page app, on CodeMirror 6 (spec §11.5: source editing on
// CodeMirror). It has the interface the page's keeper already speaks:
//
//   createEditor(root, { onEdit({ at, del, ins }), onView({ wrap }) })
//     → { setText, applyRemote, text, focus, gotoLine, setWrap, openFind, undo, redo, refresh, hasFocus }
//
// The editor keeps nothing: every edit the person makes is told as text splices, one after
// another, each a change in the Core; what others change comes back through applyRemote(), which
// lays the difference into the text so the caret and the person's own undo steps keep their place.
// Undo and redo are the person's own: a step taken back is itself an edit that goes to the Core.

import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, redoDepth, undo, undoDepth } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { bracketMatching, HighlightStyle, indentOnInput, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { closeSearchPanel, highlightSelectionMatches, openSearchPanel, search, searchKeymap, searchPanelOpen } from "@codemirror/search";
import { Annotation, Compartment, EditorState, Transaction } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
// the app's own icons, a plain file beside this one in the app's folder
// @ts-expect-error served by the Core next to editor.js
import { icon } from "./icons.js";
import { rangeDiff, splicesOf, textOf } from "./sync/splices";

interface Options {
	onEdit?: (splice: { at: number; del: number; ins: string }) => void;
	onView?: (view: { wrap: boolean }) => void;
}

/** A change made by code (a file opened, someone else's edit): not the person's, so it is not told back. */
const byCode = Annotation.define<boolean>();

// Colours come from the app's own sheet (style.css): the same classes the first editor used.
const colours = HighlightStyle.define([
	{ tag: [t.tagName, t.angleBracket], class: "t-tag" },
	{ tag: [t.attributeName], class: "t-attr" },
	{ tag: [t.string, t.attributeValue, t.special(t.string)], class: "t-str" },
	{ tag: [t.regexp], class: "t-re" },
	{ tag: [t.comment, t.blockComment, t.lineComment], class: "t-com" },
	{ tag: [t.documentMeta, t.processingInstruction], class: "t-doctype" },
	{ tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier], class: "t-kw" },
	{ tag: [t.atom, t.bool, t.null, t.self], class: "t-atom" },
	{ tag: [t.number, t.unit, t.color], class: "t-num" },
	{ tag: [t.character, t.escape], class: "t-ent" },
	{ tag: [t.function(t.variableName), t.function(t.propertyName)], class: "t-fn" },
	{ tag: [t.propertyName], class: "t-prop" },
	{ tag: [t.className, t.labelName, t.namespace, t.typeName], class: "t-sel" },
]);

// The editor's look, in the window's own tokens, so it follows light and dark by itself.
const look = EditorView.theme({
	"&": { height: "100%", color: "var(--z-ink)", backgroundColor: "transparent", fontSize: "12.5px" },
	"&.cm-focused": { outline: "none" },
	".cm-scroller": { fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace', lineHeight: "1.55", overflow: "auto" },
	".cm-content": { padding: "8px 0", caretColor: "var(--z-accent)" },
	".cm-line": { padding: "0 12px 0 6px" },
	".cm-gutters": { backgroundColor: "transparent", color: "var(--z-muted)", border: "0", userSelect: "none" },
	".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 12px", minWidth: "34px", fontVariantNumeric: "tabular-nums" },
	".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--z-ink) 4%, transparent)" },
	".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--z-ink)" },
	"&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: "color-mix(in srgb, var(--z-accent) 26%, transparent)" },
	".cm-cursor": { borderLeftColor: "var(--z-accent)", borderLeftWidth: "1.5px" },
	".cm-matchingBracket, &.cm-focused .cm-matchingBracket": { backgroundColor: "color-mix(in srgb, var(--z-accent) 18%, transparent)", outline: "none" },
	".cm-searchMatch": { backgroundColor: "color-mix(in srgb, #ffd60a 45%, transparent)", borderRadius: "2px" },
	".cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, #ff9500 60%, transparent)" },
	".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--z-ink) 9%, transparent)" },
	// find and replace: a quiet row under the tools
	".cm-panels": { backgroundColor: "var(--z-window)", color: "var(--z-ink)", borderBottom: "1px solid var(--z-hair)" },
	".cm-panels-top": { borderBottom: "1px solid var(--z-hair)" },
	".cm-search": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 6px", padding: "6px 30px 6px 10px", fontSize: "12px", position: "relative" },
	".cm-search br": { display: "none" },
	".cm-search label": { display: "inline-flex", alignItems: "center", gap: "4px", color: "var(--z-soft)", fontSize: "11.5px" },
	".cm-textfield": { height: "24px", padding: "0 8px", border: "0", borderRadius: "6px", backgroundColor: "color-mix(in srgb, var(--z-ink) 7%, transparent)", color: "var(--z-ink)", fontSize: "12px", outline: "none", margin: "0" },
	".cm-textfield:focus": { boxShadow: "0 0 0 2px color-mix(in srgb, var(--z-accent) 55%, transparent)" },
	".cm-button": { height: "24px", padding: "0 9px", border: "0", borderRadius: "6px", backgroundImage: "none", backgroundColor: "color-mix(in srgb, var(--z-ink) 7%, transparent)", color: "var(--z-ink)", fontSize: "12px", margin: "0", textTransform: "none" },
	".cm-button:hover": { backgroundColor: "color-mix(in srgb, var(--z-ink) 12%, transparent)" },
	".cm-search button[name=close]": { position: "absolute", right: "6px", top: "6px", width: "22px", height: "22px", fontSize: "16px", color: "var(--z-muted)", background: "none", border: "0", cursor: "pointer" },
	".cm-tooltip": { backgroundColor: "var(--z-window)", color: "var(--z-ink)", border: "0", borderRadius: "8px", boxShadow: "0 0 0 0.5px #00000029, 0 8px 24px #0000002b", overflow: "hidden" },
	".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "var(--z-accent)", color: "#fff" },
});

/** One step of indentation, read off the text: a tab, or as many spaces as its lines start with. */
function unitOf(text: string): string {
	if (/^\t/m.test(text)) return "\t";
	const spaces = /^( {2,8})\S/m.exec(text);
	return spaces ? spaces[1]! : "\t";
}

export function createEditor(root: HTMLElement, { onEdit = () => {}, onView = () => {} }: Options = {}) {
	const wrap = new Compartment();
	const unit = new Compartment();

	// ── what it is made of ──
	root.classList.add("ed");
	const tool = (name: string, label: string, run: () => void, more: Record<string, string> = {}) => {
		const b = document.createElement("button");
		b.className = "tool z-tool";
		b.type = "button";
		b.title = label;
		b.setAttribute("aria-label", label);
		for (const [k, v] of Object.entries(more)) b.setAttribute(k, v);
		b.innerHTML = icon(name, 15); // the icon set's own markup
		b.addEventListener("click", run);
		// a press on a tool leaves the keyboard in the text
		b.addEventListener("mousedown", (e) => e.preventDefault());
		return b;
	};
	const span = (cls: string, more: Record<string, string> = {}) => {
		const s = document.createElement("span");
		s.className = cls;
		for (const [k, v] of Object.entries(more)) s.setAttribute(k, v);
		return s;
	};
	const pos = span("ed-pos", { "aria-live": "off" });
	const undoBtn = tool("undo-2", "Undo", () => (undo(view), view.focus()));
	const redoBtn = tool("redo-2", "Redo", () => (redo(view), view.focus()));
	const findBtn = tool("search", "Find and replace", () => (searchPanelOpen(view.state) ? (closeSearchPanel(view), view.focus()) : openSearchPanel(view)), { "aria-pressed": "false" });
	const wrapBtn = tool("wrap-text", "Wrap long lines", () => (setWrap(!root.classList.contains("wrap")), onView({ wrap: root.classList.contains("wrap") })), { "aria-pressed": "false" });
	const tools = document.createElement("div");
	tools.className = "ed-tools";
	tools.setAttribute("role", "toolbar");
	tools.setAttribute("aria-label", "Source tools");
	tools.append(undoBtn, redoBtn, span("ed-sep"), findBtn, wrapBtn, span("ed-space"), pos);
	const body = document.createElement("div");
	body.className = "ed-cm";
	root.replaceChildren(tools, body);

	/** The tools say what can be done now, and the foot of the bar where the caret is. */
	function facts(state: EditorState) {
		const head = state.selection.main.head;
		const line = state.doc.lineAt(head);
		const chosen = state.selection.main.to - state.selection.main.from;
		pos.textContent = `Line ${line.number}, column ${head - line.from + 1}${chosen ? `, ${chosen} selected` : ""}`;
		undoBtn.disabled = undoDepth(state) === 0;
		redoBtn.disabled = redoDepth(state) === 0;
		findBtn.setAttribute("aria-pressed", String(searchPanelOpen(state)));
	}

	const view = new EditorView({
		parent: body,
		state: EditorState.create({
			doc: "",
			extensions: [
				lineNumbers(),
				highlightActiveLineGutter(),
				highlightActiveLine(),
				history(),
				drawSelection(),
				indentOnInput(),
				bracketMatching(),
				closeBrackets(),
				autocompletion(),
				html(),
				syntaxHighlighting(colours),
				highlightSelectionMatches(),
				search({ top: true }),
				EditorState.tabSize.of(4),
				unit.of(indentUnit.of("\t")),
				wrap.of([]),
				look,
				EditorView.contentAttributes.of({ "aria-label": "Source of the page", spellcheck: "false", autocapitalize: "off" }),
				// Tab indents; after Escape it leaves the editor, as the editor's own keys have it
				keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...completionKeymap, indentWithTab]),
				EditorView.updateListener.of((update) => {
					for (const tr of update.transactions) {
						if (!tr.docChanged || tr.annotation(byCode)) continue;
						// the person's edit, a step of undo taken back included: told as splices, in order
						for (const s of splicesOf(tr.changes, tr.startState.doc)) onEdit({ at: s.at, del: s.del, ins: s.ins });
					}
					if (update.docChanged || update.selectionSet || update.transactions.length) facts(update.state);
				}),
			],
		}),
	});

	/**
	 * The whole text is set: a file opened. It is a change that is not the person's, so it is not
	 * told back and is no step of their undo.
	 */
	function load(next: string) {
		view.dispatch({
			changes: { from: 0, to: view.state.doc.length, insert: textOf(next) },
			selection: { anchor: 0 },
			annotations: [byCode.of(true), Transaction.addToHistory.of(false)],
			effects: unit.reconfigure(indentUnit.of(unitOf(next))),
		});
		facts(view.state);
	}

	/** Someone else changed the text: the difference goes in, and the caret and the undo steps keep their place. */
	function applyRemote(next: string) {
		const now = view.state.doc.toString();
		const range = rangeDiff(now, next);
		if (!range) return;
		view.dispatch({ changes: { from: range.from, to: range.to, insert: range.ins }, annotations: [byCode.of(true), Transaction.remote.of(true), Transaction.addToHistory.of(false)] });
	}

	function setWrap(on: boolean) {
		root.classList.toggle("wrap", !!on);
		wrapBtn.setAttribute("aria-pressed", String(!!on));
		view.dispatch({ effects: wrap.reconfigure(on ? EditorView.lineWrapping : []) });
	}

	function gotoLine(line: number, col = 1) {
		const doc = view.state.doc;
		const at = doc.line(Math.max(1, Math.min(doc.lines, Math.round(line) || 1)));
		const head = at.from + Math.max(0, Math.min(at.length, col - 1));
		view.dispatch({ selection: { anchor: head }, effects: EditorView.scrollIntoView(head, { y: "center" }) });
		view.focus();
	}

	load("");
	return {
		setText: load,
		applyRemote,
		text: () => view.state.doc.toString(),
		focus: () => view.focus(),
		gotoLine,
		setWrap,
		openFind: () => openSearchPanel(view),
		undo: () => undo(view),
		redo: () => redo(view),
		refresh: () => view.requestMeasure(),
		hasFocus: () => root.contains(document.activeElement),
	};
}

/** The smallest splice that turns `a` into `b` (kept for whoever imported it from the first editor). */
export function diffAt(a: string, b: string): { at: number; del: number; ins: string } {
	const range = rangeDiff(a, b);
	return range ? { at: range.from, del: range.to - range.from, ins: range.ins } : { at: 0, del: 0, ins: "" };
}
