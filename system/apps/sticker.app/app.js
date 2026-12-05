// src/lines.ts
var TODO = /^(?:[-*] )?\[( |x|X|)\] ?/;
var BULLET = /^[-*] /;
function readLine(raw) {
	const todo = TODO.exec(raw);
	if (todo) return {
		kind: "todo",
		text: raw.slice(todo[0].length),
		done: todo[1].toLowerCase() === "x"
	};
	if (BULLET.test(raw)) return {
		kind: "bullet",
		text: raw.slice(2)
	};
	return {
		kind: "plain",
		text: raw
	};
}
var readLines = (text) => text.split("\n").map(readLine);
/** Where each line starts in the text. */
function starts(text) {
	const out = [0];
	for (let i = 0; i < text.length; i++) if (text[i] === "\n") out.push(i + 1);
	return out;
}
/** Ticks or unticks the tick box of line `n`: one character changes. Null when that line has none, or already stands so. */
function tick(text, n, done) {
	const raw = text.split("\n")[n];
	if (raw === void 0) return null;
	const todo = TODO.exec(raw);
	if (!todo || todo[1].toLowerCase() === "x" === done) return null;
	const open = raw.indexOf("[");
	const close = raw.indexOf("]", open);
	return {
		at: starts(text)[n] + open + 1,
		del: close - open - 1,
		ins: done ? "x" : " "
	};
}
/**
* Makes a check list of the lines from `from` to `to` (every line with words when none are
* given), or plain lines again when they all are tick boxes already. One splice over those lines.
*/
function toggleList(text, from = 0, to = Number.MAX_SAFE_INTEGER) {
	const lines = text.split("\n");
	const last = Math.min(to, lines.length - 1);
	const first = Math.max(0, Math.min(from, last));
	const chosen = lines.slice(first, last + 1);
	const withWords = chosen.filter((l) => l.trim() !== "");
	if (!withWords.length) return {
		at: starts(text)[first],
		del: chosen.join("\n").length,
		ins: "[] "
	};
	const allTodo = withWords.every((l) => TODO.test(l));
	const next = chosen.map((l) => {
		if (l.trim() === "") return l;
		if (allTodo) return l.replace(TODO, "");
		return TODO.test(l) ? l : `[] ${l.replace(BULLET, "")}`;
	});
	const before = chosen.join("\n");
	const after = next.join("\n");
	return before === after ? null : {
		at: starts(text)[first],
		del: before.length,
		ins: after
	};
}
/** The smallest splice that turns one text into another. */
function diff(before, after) {
	if (before === after) return null;
	let head = 0;
	const most = Math.min(before.length, after.length);
	while (head < most && before[head] === after[head]) head++;
	let tail = 0;
	while (tail < most - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
	return {
		at: head,
		del: before.length - head - tail,
		ins: after.slice(head, after.length - tail)
	};
}
var apply = (text, s) => text.slice(0, s.at) + s.ins + text.slice(s.at + s.del);
/** Where a caret at `caret` stands after someone else's splice: before it stays, after it moves along. */
function carried(caret, s) {
	if (caret <= s.at) return caret;
	if (caret >= s.at + s.del) return caret + s.ins.length - s.del;
	return s.at + s.ins.length;
}
/** The line a place in the text is in. */
var lineOf = (text, at) => text.slice(0, at).split("\n").length - 1;
// src/main.ts
var PAPER = {
	yellow: ["#4a4320", "#6b6230"],
	mint: ["#2f4a38", "#4f6b58"],
	pink: ["#5a2f3c", "#7d4a5a"]
};
var MOST = 400;
var $ = (id) => document.getElementById(id);
var note = $("note");
var lines = $("lines");
var edit = $("edit");
var by = $("by");
var bar = $("bar");
var corner = $("corner");
var CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;
var S = () => zimmo.state ?? { text: "" };
var change = (ops) => zimmo.change(ops).catch(() => draw(true));
/** The words as the person has them now: the field's, while they are ahead of the Core's. */
var words = () => edit.value !== agreed || flying ? edit.value : S().text ?? "";
/** A change of the words made by a press (a tick, the check list button): shown at once, and sent as typing is. */
function reword(s) {
	if (!s) return;
	edit.value = apply(words(), s).slice(0, MOST);
	drawLines();
	drawBar();
	fit();
	save();
}
var set = (field, value) => change([{
	op: "add",
	path: `/${field}`,
	value
}]);
/** Words too long for the paper at their size shrink until they fit, down to the smallest size. */
function fit() {
	const shown = edit.hidden ? lines : edit;
	let size = S().size ?? 24;
	for (const el of [lines, edit]) el.style.fontSize = `${size}px`;
	while (size > 12 && shown.scrollHeight > shown.clientHeight) for (const el of [lines, edit]) el.style.fontSize = `${--size}px`;
}
/** The words as they read: one element a line. A file's words are only ever set as text. */
function drawLines() {
	const text = words();
	lines.classList.toggle("blank", !text);
	lines.replaceChildren(...(text ? readLines(text) : []).map((line, n) => {
		const row = document.createElement("div");
		row.className = `line ${line.kind}${line.kind === "todo" && line.done ? " done" : ""}`;
		row.setAttribute("role", "listitem");
		row.dataset.line = String(n);
		if (line.kind === "todo") {
			const box = document.createElement("span");
			box.className = "box";
			box.setAttribute("role", "checkbox");
			box.setAttribute("aria-checked", String(line.done));
			box.setAttribute("aria-label", line.text || "Item");
			box.tabIndex = 0;
			box.innerHTML = CHECK;
			row.append(box);
		}
		const said = document.createElement("span");
		said.textContent = line.text;
		row.append(said);
		return row;
	}));
}
function drawBar() {
	const s = S();
	const press = (id, on) => bar.querySelector(`[data-do="${id}"]`)?.setAttribute("aria-pressed", String(on));
	for (const color of Object.keys(PAPER)) press(color, (s.color ?? "yellow") === color);
	press("font", s.font === "plain");
	press("bold", s.bold === true);
	press("list", readLines(words()).some((l) => l.kind === "todo"));
}
/** Draws the sticker from its state. While the person types, their words are not replaced under them unless `force`. */
function draw(force = false) {
	const s = S();
	const color = PAPER[s.color ?? ""] ? s.color : "yellow";
	note.dataset.color = color;
	note.style.backgroundImage = `url("@art/sticker-${color}.png")`;
	note.style.color = PAPER[color][0];
	note.style.setProperty("--by", PAPER[color][1]);
	note.classList.toggle("plain", s.font === "plain");
	note.classList.toggle("bold", s.bold === true);
	if (edit.hidden || force) drawLines();
	drawBar();
	fit();
}
var asked = "";
/** Tells the shell how large the sticker is and how far it is tilted: both are in its state. */
function size() {
	const s = S();
	const now = JSON.stringify([
		s.w,
		s.h,
		s.tilt
	]);
	if (now === asked) return;
	asked = now;
	if (s.w && s.h) zimmo.resize({
		w: s.w,
		h: s.h,
		tilt: s.tilt ?? null
	});
	else if (s.tilt !== void 0) zimmo.resize({ tilt: s.tilt });
}
corner.addEventListener("pointerdown", (e) => {
	if (e.button !== 0) return;
	e.preventDefault();
	corner.setPointerCapture(e.pointerId);
	const start = {
		x: e.screenX,
		y: e.screenY,
		w: innerWidth,
		h: innerHeight
	};
	let now = {
		w: start.w,
		h: start.h
	};
	const move = (ev) => {
		if (ev.buttons === 0) return up();
		now = {
			w: Math.round(Math.max(120, Math.min(640, start.w + ev.screenX - start.x))),
			h: Math.round(Math.max(100, Math.min(640, start.h + ev.screenY - start.y)))
		};
		zimmo.resize({
			...now,
			tilt: S().tilt ?? null
		});
	};
	const up = () => {
		corner.removeEventListener("pointermove", move);
		corner.removeEventListener("pointerup", up);
		corner.removeEventListener("pointercancel", up);
		if (now.w !== start.w || now.h !== start.h) {
			asked = JSON.stringify([
				now.w,
				now.h,
				S().tilt
			]);
			change([{
				op: "add",
				path: "/w",
				value: now.w
			}, {
				op: "add",
				path: "/h",
				value: now.h
			}]);
		}
	};
	corner.addEventListener("pointermove", move);
	corner.addEventListener("pointerup", up);
	corner.addEventListener("pointercancel", up);
});
addEventListener("resize", fit);
var timer = 0;
/**
* The text the field's words are measured against: the Core's text as this page last knew it for
* sure. What the field holds beyond it has not reached the Core yet.
*/
var agreed = "";
/** A change of the text is on its way. One at a time: the next is worked out from what the Core then holds. */
var flying = false;
/**
* The Core's text moved to `now` (someone else typed, or our own change came back merged with
* theirs). Their words go into the field where they belong; what the person typed and has not
* sent yet stays, carried past them; the caret keeps its place.
*/
function absorb(now) {
	if (now === agreed) return;
	const theirs = diff(agreed, now);
	const mine = diff(agreed, edit.value);
	const inField = mine && theirs.at >= mine.at + mine.del ? {
		...theirs,
		at: theirs.at + mine.ins.length - mine.del
	} : theirs;
	const [a, b] = [carried(edit.selectionStart, inField), carried(edit.selectionEnd, inField)];
	edit.value = (mine ? apply(now, {
		...mine,
		at: Math.min(carried(mine.at, theirs), now.length)
	}) : now).slice(0, MOST);
	edit.setSelectionRange(Math.min(a, edit.value.length), Math.min(b, edit.value.length));
	agreed = now;
}
/** What is in the field goes to the Core, as the smallest splice; and again, until the Core holds what the field does. */
async function save() {
	clearTimeout(timer);
	timer = 0;
	if (flying) return;
	while (!edit.hidden || edit.value !== agreed) {
		const s = diff(agreed, edit.value);
		if (!s) break;
		const before = agreed;
		agreed = edit.value;
		flying = true;
		try {
			await zimmo.change([{
				op: "text",
				path: "/text",
				at: s.at,
				del: s.del,
				ins: s.ins
			}]);
		} catch {
			agreed = before;
			flying = false;
			absorb(S().text ?? "");
			return;
		}
		flying = false;
		absorb(S().text ?? "");
		if (edit.hidden) break;
	}
	if (edit.hidden) draw(true);
}
/** Opens the words to type in, the caret at the end of line `n` (the end of the text when none is given). */
function open(n) {
	if (!edit.hidden) return;
	const text = edit.value = words();
	edit.hidden = false;
	lines.hidden = true;
	const at = n === void 0 ? text.length : (starts(text)[n + 1] ?? text.length + 1) - 1;
	edit.focus({ preventScroll: true });
	edit.setSelectionRange(at, at);
	fit();
}
function close() {
	if (edit.hidden) return;
	edit.hidden = true;
	lines.hidden = false;
	drawLines();
	fit();
	save();
}
lines.addEventListener("click", (e) => {
	const target = e.target;
	const row = target.closest(".line");
	if (target.closest(".box") && row) return reword(tick(words(), Number(row.dataset.line), !row.classList.contains("done")));
	open(row ? Number(row.dataset.line) : void 0);
});
lines.addEventListener("keydown", (e) => {
	const box = e.target.closest?.(".box");
	if (box && (e.key === " " || e.key === "Enter")) {
		e.preventDefault();
		box.click();
	}
});
edit.addEventListener("input", () => {
	fit();
	clearTimeout(timer);
	timer = window.setTimeout(() => void save(), 300);
});
edit.addEventListener("keydown", (e) => {
	if (e.key === "Escape") edit.blur();
	if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
	const [text, at] = [edit.value, edit.selectionStart];
	const begin = text.lastIndexOf("\n", at - 1) + 1;
	const line = text.slice(begin, at);
	const mark = /^(?:[-*] )?\[[ xX]?\] ?|^[-*] /.exec(line)?.[0];
	if (!mark) return;
	e.preventDefault();
	if (line === mark) edit.setRangeText("", begin, at, "end");
	else edit.setRangeText(`\n${mark.replace(/\[[xX]\]/, "[]")}`, at, edit.selectionEnd, "end");
	edit.dispatchEvent(new Event("input"));
});
edit.addEventListener("blur", () => setTimeout(() => document.activeElement !== edit && !bar.contains(document.activeElement) && close(), 0));
function button(id, label, words, run, cls = "") {
	const b = document.createElement("button");
	b.type = "button";
	b.dataset.do = id;
	b.className = cls;
	b.title = label;
	b.setAttribute("aria-label", label);
	b.textContent = words;
	b.addEventListener("mousedown", (e) => e.preventDefault());
	b.addEventListener("click", run);
	return b;
}
var gap = () => document.createElement("i");
function buildBar() {
	bar.append(...Object.keys(PAPER).map((color) => button(color, `${color[0].toUpperCase()}${color.slice(1)} paper`, "", () => void set("color", color), `paper ${color}`)), gap(), button("font", "Handwriting or plain", "Aa", () => void set("font", S().font === "plain" ? "hand" : "plain"), "hand"), button("smaller", "Smaller text", "−", () => void set("size", Math.max(12, (S().size ?? 24) - 2))), button("larger", "Larger text", "+", () => void set("size", Math.min(48, (S().size ?? 24) + 2))), button("bold", "Bold", "B", () => void set("bold", !S().bold)), gap(), button("list", "Check list", "☑", () => {
		if (edit.hidden) return reword(toggleList(words()));
		const text = edit.value;
		const s = toggleList(text, lineOf(text, edit.selectionStart), lineOf(text, edit.selectionEnd));
		if (!s) return;
		const caret = edit.selectionEnd;
		edit.value = apply(text, s).slice(0, MOST);
		const at = Math.min(edit.value.length, s.at + s.ins.length + Math.max(0, caret - (s.at + s.del)));
		edit.setSelectionRange(at, at);
		save();
		fit();
	}));
}
zimmo.ready.then((init) => {
	zimmo.expose({
		schema: true,
		describe: (s) => `Sticker: ${(s.text ?? "").replace(/\s+/g, " ").slice(0, 60) || "empty"}`
	});
	buildBar();
	edit.value = agreed = S().text ?? "";
	draw(true);
	size();
	if (init.madeBy?.kind === "agent") {
		by.hidden = false;
		by.append(zimmo.avatar(init.madeBy, 14), `from ${init.madeBy.name}`);
	}
	zimmo.onChange((_ops, info) => {
		const now = info.state.text ?? "";
		if (!flying) {
			if (edit.hidden && edit.value === agreed) edit.value = agreed = now;
			else absorb(now);
		}
		draw(!info.own && edit.hidden === true);
		size();
	});
	zimmo.onAction("tick", (input) => {
		const s = tick(S().text ?? "", Number(input.line), input.done !== false);
		return s ? { ops: [{
			op: "text",
			path: "/text",
			at: s.at,
			del: s.del,
			ins: s.ins
		}] } : { value: { changed: false } };
	});
	document.fonts?.ready.then(fit);
});
