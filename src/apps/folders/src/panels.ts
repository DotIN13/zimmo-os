// Two ways of looking at one file without opening it: the quick look (Space), which shows what
// is in it, and Get info, which says what is known about it and lets its app and its version be
// changed. Both read through the shell; what they show of a file is set as text.

import { A, go, itemAt, load, order, select, where } from "./app.ts";
import { $, fail, h, icon, picture, say, some } from "./dom.ts";
import { host, type Meta, type Version } from "./host.ts";
import { ago, count, fullDate, isPicture, kindOf, sizeWords, type Item } from "./model/kinds.ts";
import { blocks, safeHref, type Inline } from "./model/markdown.ts";
import { dirOf, extOf, inTrash } from "./model/paths.ts";
import { leadIndex, move } from "./model/selection.ts";
import { summarize } from "./model/summary.ts";

// ── the quick look ───────────────────────────────────────────────────────────

let looking: string | null = null;
export const lookOpen = () => looking !== null;

function inlines(parts: Inline[]): Node[] {
	return parts.map((p) => {
		if (p.t === "text") return document.createTextNode(p.text);
		if (p.t === "bold") return h("strong", {}, p.text);
		if (p.t === "italic") return h("em", {}, p.text);
		if (p.t === "code") return h("code", {}, p.text);
		if (p.t === "link") return h("span", { class: "link", title: safeHref(p.href) ?? undefined }, p.text); // shown as a link, and goes nowhere from here
		return h("s", {}, p.text);
	});
}

function note(text: string): HTMLElement {
	const page = h("div", { class: "note" });
	for (const b of blocks(text)) {
		if (b.t === "heading") page.append(h(b.level === 1 ? "h1" : b.level === 2 ? "h2" : "h3", {}, ...inlines(b.inline)));
		else if (b.t === "paragraph") page.append(h("p", {}, ...inlines(b.inline)));
		else if (b.t === "quote") page.append(h("blockquote", {}, ...inlines(b.inline)));
		else if (b.t === "code") page.append(h("pre", {}, b.text));
		else if (b.t === "rule") page.append(h("hr"));
		else page.append(h(b.ordered ? "ol" : "ul", {}, ...b.items.map((it) => h("li", { class: it.done === undefined ? undefined : `todo${it.done ? " done" : ""}` }, ...inlines(it.inline)))));
	}
	return page;
}

/** What the quick look shows of one file, and the words that say what it is (also what an agent is answered). */
async function contentOf(item: Pick<Item, "name" | "path" | "kind" | "type" | "size" | "app">): Promise<{ body: HTMLElement; says: string }> {
	const kind = kindOf(item, A.kinds);
	const plain = (words: string) => ({ body: h("div", { class: "plain" }, picture(item, 72), h("p", {}, words)), says: `${kind}: ${words}` });
	if (item.kind !== "file") {
		const inside = await host.list(item.path).then((l) => l.items, () => null);
		return plain(inside ? `${kind} with ${count(inside.length)}` : kind);
	}
	if (isPicture(item)) {
		const got = await host.picture(item.path, 1400);
		return { body: h("div", { class: "picture" }, h("img", { src: got.url, alt: item.name, draggable: false })), says: `${kind}, ${sizeWords(item.size)}` };
	}
	const peek = await host.peek(item.path);
	if (peek.tooLarge) return plain(`${sizeWords(item.size)}, too large to show here`);
	if (peek.text === null) return plain(`${sizeWords(item.size)}. Open it to see it.`);
	const ext = extOf(item.name);
	const first = peek.text.trim().slice(0, 300);
	if (ext === ".md") return { body: note(peek.text), says: `${kind}: ${first}` };
	const summary = ext === ".txt" || ext === ".html" || ext === ".csv" ? null : summarize(item.name, peek.text);
	if (summary) {
		const page = h("div", { class: `summary${summary.paper ? ` paper ${summary.paper}` : ""}` }, h("h2", {}, summary.title), ...summary.lines.map((line) => h("p", {}, line)), summary.more ? h("p", { class: "more" }, `and ${summary.more} more`) : null);
		return { body: page, says: `${summary.title}: ${summary.lines.join(" / ").slice(0, 300)}` };
	}
	return { body: h("pre", { class: "text" }, peek.text + (peek.truncated ? "\n…" : "")), says: `${kind}: ${first}` };
}

/** Shows the quick look of a file (the one the keyboard is on). Answers what it shows, in words. */
export async function showLook(path = A.sel.lead): Promise<string> {
	const item = path ? (itemAt(path) ?? (await host.meta(path).catch(() => null))) : null;
	if (!item) return "Nothing is selected";
	looking = item.path;
	const layer = $("look");
	const body = h("div", { class: "body" }, h("p", { class: "wait" }, "Reading…"));
	const close = h("button", { type: "button", class: "tb z-tool", "aria-label": "Close", title: "Close", onclick: closeLook }, icon("x", 15, 2.2));
	const opener = h("button", { type: "button", class: "btn small z-button z-small", onclick: () => (closeLook(), item.kind === "file" ? void host.open(item.path).catch(fail) : go(item.path)) }, "Open");
	opener.hidden = inTrash(A.home, item.path);
	layer.replaceChildren(h("div", { class: "card", role: "dialog", "aria-label": `Quick look: ${item.name}` }, h("header", {}, close, h("h2", {}, item.name), h("span", { class: "facts" }, [kindOf(item, A.kinds), item.kind === "file" ? sizeWords(item.size) : ""].filter(Boolean).join(", ")), opener), body));
	layer.hidden = false;
	try {
		const made = await contentOf(item);
		if (looking === item.path) body.replaceChildren(made.body);
		return made.says;
	} catch (err) {
		if (looking === item.path) body.replaceChildren(h("p", { class: "wait" }, (err as Error).message ?? "This cannot be shown"));
		return (err as Error).message ?? "This cannot be shown";
	}
}

export function closeLook() {
	looking = null;
	$("look").hidden = true;
	$("look").replaceChildren();
	$("files").focus();
}

/** While the quick look is open, the arrows walk the files and the look follows. */
export function lookStep(by: number) {
	const rows = order();
	const next = move(A.sel, rows, leadIndex(A.sel, rows) + by);
	select(next);
	if (next.lead) void showLook(next.lead);
}

// ── Get info ─────────────────────────────────────────────────────────────────

let informed: string | null = null;
export const infoOpen = () => informed !== null;

const who = (id: string | null | undefined) => (id ? h("span", { class: "who" }, zimmo.avatar(id, 16), zimmo.actor(id).name) : h("span", { class: "none" }, "Nobody named"));
const fact = (label: string, value: Node | string | null) => (value === null || value === "" ? null : h("div", { class: "fact" }, h("dt", {}, label), h("dd", {}, value)));

function versionRow(path: string, v: Version, newest: boolean): HTMLElement {
	const row = h("li", {}, h("div", {}, h("strong", {}, `Version ${v.version}`), h("span", {}, `${ago(v.at)} by ${zimmo.actor(v.actor).name}`), v.summary || v.note ? h("span", { class: "sub" }, v.summary ?? v.note ?? "") : null));
	if (!newest)
		row.append(
			h(
				"button",
				{
					type: "button",
					class: "btn small z-button z-small",
					onclick: async () => {
						try {
							await host.revert(path, v.version);
							say(`Back to version ${v.version}. That is a new version, so it can be undone.`);
							await load();
							void showInfo(path);
						} catch (err) {
							fail(err);
						}
					},
				},
				"Go back to this",
			),
		);
	return row;
}

/** Shows what is known about one file or folder. Answers the facts as plain data (what an agent is answered). */
export async function showInfo(path = A.sel.lead ?? A.view.path): Promise<Record<string, unknown>> {
	informed = path;
	const panel = $("info");
	panel.hidden = false;
	panel.replaceChildren(h("p", { class: "wait" }, "Reading…"));
	let meta: Meta;
	try {
		meta = await host.meta(path);
	} catch (err) {
		panel.replaceChildren(h("p", { class: "wait" }, (err as Error).message));
		return { error: (err as Error).message };
	}
	if (informed !== path) return {};
	const kind = kindOf(meta, A.kinds);
	const history = meta.kind === "file" ? await host.versions(path).then((v) => v.history, () => [] as Version[]) : [];
	const inside = meta.kind === "file" ? null : await host.list(path).then((l) => l.items.length, () => null);
	if (informed !== path) return {};

	// the app a file opens in: a list to choose from when more than one could
	let opensIn: Node | string | null = meta.appName ?? null;
	const openers = meta.openers ?? [];
	if (meta.kind === "file" && openers.length > 1 && !inTrash(A.home, path)) {
		const pick = h("select", { "aria-label": "Opens in" }, ...openers.map((a) => h("option", { value: a.id, selected: a.id === meta.app }, a.name)));
		pick.addEventListener("change", async () => {
			try {
				await host.bind(path, pick.value);
				say(`${meta.name} now opens in ${openers.find((a) => a.id === pick.value)?.name}`);
			} catch (err) {
				fail(err);
				void showInfo(path);
			}
		});
		opensIn = pick;
	}
	const versions = h("ol", { class: "versions" }, ...[...history].reverse().slice(0, 30).map((v, i) => versionRow(path, v, i === 0)));
	panel.replaceChildren(
		...some(
		h("header", {}, h("h2", {}, "Info"), h("button", { type: "button", class: "tb z-tool", "aria-label": "Close info", title: "Close", onclick: closeInfo }, icon("x", 15, 2.2))),
		h("div", { class: "top" }, picture(meta, 40), h("div", {}, h("strong", {}, meta.name), h("span", {}, [kind, meta.kind === "file" ? sizeWords(meta.size) : inside === null ? "" : count(inside)].filter(Boolean).join(", ")))),
		h(
			"dl",
			{},
			fact("Where", where(dirOf(path))),
			fact("Made by", who(meta.madeBy)),
			fact("Changed", `${fullDate(meta.changed)}`),
			fact("Changed by", meta.changedBy ? who(meta.changedBy) : null),
			fact("Opens in", opensIn),
			fact("Was in", meta.trashedFrom ? where(dirOf(meta.trashedFrom)) : null),
			fact("Draft", meta.draft ? "Yes: an agent made it and nobody has kept it yet" : null),
		),
		history.length ? h("h3", {}, count(history.length, "version")) : null,
		history.length ? versions : null,
		),
	);
	return { name: meta.name, path, kind, size: meta.size, madeBy: meta.madeBy, changedBy: meta.changedBy, changed: meta.changed, app: meta.app, appName: meta.appName ?? null, opensHere: meta.opens?.here ?? null, versions: history.length, items: inside };
}

export function closeInfo() {
	informed = null;
	$("info").hidden = true;
	$("info").replaceChildren();
}

/** Get info follows what is selected while it is open. */
export function infoFollows() {
	if (!informed) return;
	const next = A.sel.lead ?? A.view.path;
	if (next !== informed && (A.sel.paths.length <= 1)) void showInfo(next);
}
