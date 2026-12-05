// The part of the stateful page that needs no browser: values and pointers, the small expression
// language of a .jui spec, how numbers and dates are written, rich lines, which links and pictures
// are safe, paths inside a spec, and the order of a sorted table. page.js draws with these; the
// tests run them in Node. Nothing here evaluates code: an expression is parsed into a small tree
// and walked, and only a value's own fields can be reached.
//
// The language (documented for agents in page-catalog.json):
//
//   in text    "{/items/0/label}"  "{/total | number(2)}"  "{= price * qty}"  "{count(/items, done)}"
//              and the older "{count:/items}", "{done:/items}", "{days:/date}".
//              Braces holding anything else stay as they are.
//   as a value { "$bind": "/pointer" } (two-way) or { "$expr": "sum(/rows, price * qty)" }
//   a condition  "when": "count(/items) > 0"   on any part
//
//   /a/b/0           a JSON pointer into the data ("./x" and "." inside a Repeat: the item)
//   name             a field of the current item (inside count, sum, filter, map and a Repeat's
//                    item), else a field at the top of the data; item, index
//   12  1.5  'text'  true  false  null
//   + - * / %   == != < <= > >=   and or not   a ? b : c   ( )   value.field   list[0]
//   x | fn(args)     the same as fn(x, args)

const DAY = 86_400_000;

// ── values ───────────────────────────────────────────────────────────────────

const own = (v, key) => v !== null && typeof v === "object" && Object.hasOwn(v, key);

/** One step into a value: only what the value itself holds, never what it inherits. */
export function field(v, key) {
	if (Array.isArray(v)) return /^\d+$/.test(String(key)) ? v[Number(key)] : key === "length" ? v.length : undefined;
	if (typeof v === "string") return key === "length" ? v.length : undefined;
	return own(v, key) ? v[key] : undefined;
}

/** "/items/2/done" → ["items", "2", "done"]. */
export const segments = (pointer) => (pointer === "" || pointer === "/" ? [] : String(pointer).split("/").slice(1).map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~")));
export const escapeSegment = (s) => String(s).replace(/~/g, "~0").replace(/\//g, "~1");
export const joinPointer = (segs) => segs.map((s) => "/" + escapeSegment(s)).join("");

/** The value at a JSON pointer, or undefined. */
export function getPointer(data, pointer) {
	let v = data;
	for (const seg of segments(pointer)) v = field(v, seg);
	return v;
}

/** A pointer as a spec wrote it, made whole: "./done" and "." are inside the item a Repeat is at. */
export function fullPointer(pointer, scope) {
	const p = String(pointer ?? "");
	if (p === ".") return scope?.base ?? "";
	if (p.startsWith("./")) return (scope?.base ?? "") + p.slice(1);
	return p;
}

/** A scope: the data, and inside a Repeat or a list function the item in hand. */
export const scopeOf = (data, extra = {}) => ({ data: data ?? {}, ...extra });

// ── the expression language: tokens, a tree, a walk ──────────────────────────

const WORDS = { true: true, false: false, null: null };
const PUNCT = ["==", "!=", "<=", ">=", "&&", "||", "+", "-", "*", "/", "%", "<", ">", "!", "?", ":", "(", ")", "[", "]", ",", ".", "|"];

function tokens(src) {
	const out = [];
	let i = 0;
	// a "/" starts a pointer where a value is expected, and divides where one has just ended
	const afterValue = () => {
		const last = out.at(-1);
		return !!last && (last.t === "num" || last.t === "str" || last.t === "name" || last.t === "ptr" || last.v === ")" || last.v === "]");
	};
	while (i < src.length) {
		const c = src[i];
		if (/\s/.test(c)) {
			i++;
			continue;
		}
		if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
			const m = /^\d*\.?\d+(?:[eE][+-]?\d+)?/.exec(src.slice(i));
			out.push({ t: "num", v: Number(m[0]) });
			i += m[0].length;
			continue;
		}
		if (c === "'" || c === '"') {
			let j = i + 1;
			let text = "";
			while (j < src.length && src[j] !== c) {
				if (src[j] === "\\" && j + 1 < src.length) j++;
				text += src[j++];
			}
			if (j >= src.length) throw new Error("A text is not closed");
			out.push({ t: "str", v: text });
			i = j + 1;
			continue;
		}
		if ((c === "/" && !afterValue()) || (c === "." && src[i + 1] === "/" && !afterValue())) {
			const m = /^\.?(?:\/[^\s,()|?:=<>!+*%&\[\]]*)+/.exec(src.slice(i));
			out.push({ t: "ptr", v: m[0] });
			i += m[0].length;
			continue;
		}
		if (/[A-Za-z_$]/.test(c)) {
			const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
			out.push({ t: "name", v: m[0] });
			i += m[0].length;
			continue;
		}
		const p = PUNCT.find((x) => src.startsWith(x, i));
		if (!p) throw new Error(`"${c}" is not part of an expression`);
		out.push({ t: "op", v: p });
		i += p.length;
	}
	return out;
}

/** Text → tree. Throws with a plain message when the text is not an expression. */
export function parse(src) {
	const toks = tokens(String(src));
	let at = 0;
	const peek = (v) => toks[at]?.t === "op" && toks[at].v === v;
	const word = (v) => toks[at]?.t === "name" && toks[at].v === v;
	const take = (v) => (peek(v) ? (at++, true) : false);
	const need = (v) => {
		if (!take(v)) throw new Error(`"${v}" was expected`);
	};
	const known = (name) => {
		if (!Object.hasOwn(FUNCTIONS, name)) throw new Error(`There is no function "${name}"`);
		return name;
	};
	const args = () => {
		const list = [];
		if (!peek(")")) do list.push(ternary()); while (take(","));
		need(")");
		return list;
	};
	function pipe() {
		let node = ternary();
		while (take("|")) {
			const name = toks[at]?.t === "name" ? toks[at++].v : null;
			if (!name) throw new Error("A function's name comes after |");
			node = { k: "call", name: known(name), args: [node, ...(take("(") ? args() : [])] };
		}
		return node;
	}
	function ternary() {
		const test = or();
		if (!take("?")) return test;
		const yes = ternary();
		need(":");
		return { k: "if", test, yes, no: ternary() };
	}
	function or() {
		let node = and();
		while (take("||") || (word("or") && ++at)) node = { k: "or", a: node, b: and() };
		return node;
	}
	function and() {
		let node = not();
		while (take("&&") || (word("and") && ++at)) node = { k: "and", a: node, b: not() };
		return node;
	}
	function not() {
		if (take("!") || (word("not") && ++at)) return { k: "not", a: not() };
		return compare();
	}
	function compare() {
		const a = add();
		const op = ["==", "!=", "<=", ">=", "<", ">"].find((v) => peek(v));
		if (!op) return a;
		at++;
		return { k: "cmp", op, a, b: add() };
	}
	function add() {
		let node = mul();
		for (;;) {
			const op = ["+", "-"].find((v) => peek(v));
			if (!op) return node;
			at++;
			node = { k: "math", op, a: node, b: mul() };
		}
	}
	function mul() {
		let node = unary();
		for (;;) {
			const op = ["*", "/", "%"].find((v) => peek(v));
			if (!op) return node;
			at++;
			node = { k: "math", op, a: node, b: unary() };
		}
	}
	function unary() {
		if (take("-")) return { k: "neg", a: unary() };
		return postfix();
	}
	function postfix() {
		let node = primary();
		for (;;) {
			if (take(".")) {
				const t = toks[at++];
				if (t?.t !== "name" && t?.t !== "num") throw new Error("A field's name comes after .");
				node = { k: "get", a: node, key: { k: "lit", v: String(t.v) } };
			} else if (take("[")) {
				node = { k: "get", a: node, key: ternary() };
				need("]");
			} else return node;
		}
	}
	function primary() {
		const t = toks[at++];
		if (!t) throw new Error("The expression ends too soon");
		if (t.t === "num" || t.t === "str") return { k: "lit", v: t.v };
		if (t.t === "ptr") return { k: "ptr", v: t.v };
		if (t.t === "name") {
			if (take("(")) return { k: "call", name: known(t.v), args: args() };
			if (Object.hasOwn(WORDS, t.v)) return { k: "lit", v: WORDS[t.v] };
			return { k: "name", v: t.v };
		}
		if (t.v === "(") {
			const node = pipe();
			need(")");
			return node;
		}
		throw new Error(`"${t.v}" is out of place`);
	}
	const tree = pipe();
	if (at < toks.length) throw new Error(`"${toks[at].v}" is out of place`);
	return tree;
}

const parsed = new Map();
function treeOf(src) {
	if (parsed.has(src)) return parsed.get(src);
	let tree;
	try {
		tree = parse(src);
	} catch (err) {
		tree = { error: err.message };
	}
	if (parsed.size > 2000) parsed.clear();
	parsed.set(src, tree);
	return tree;
}

const num = (v) => (typeof v === "number" ? v : v === null || v === undefined || v === "" ? 0 : typeof v === "boolean" ? Number(v) : Number(v));
const listOf = (v) => (Array.isArray(v) ? v : v === null || v === undefined ? [] : [v]);
const nowOf = (scope) => scope?.now ?? Date.now();
const same = (a, b) => a === b || (a == null && b == null) || (a !== null && b !== null && typeof a !== "object" && typeof b !== "object" && a !== undefined && b !== undefined && String(a) === String(b));

/** Walks a tree in a scope. */
function walk(n, scope) {
	switch (n.k) {
		case "lit":
			return n.v;
		case "ptr":
			return getPointer(scope.data, fullPointer(n.v, scope));
		case "name":
			if (n.v === "item") return scope.item;
			if (n.v === "index") return scope.index;
			if (own(scope.item, n.v)) return scope.item[n.v];
			return own(scope.data, n.v) ? scope.data[n.v] : undefined;
		case "get":
			return field(walk(n.a, scope), String(walk(n.key, scope)));
		case "neg":
			return -num(walk(n.a, scope));
		case "not":
			return !walk(n.a, scope);
		case "and": {
			const a = walk(n.a, scope);
			return a ? walk(n.b, scope) : a;
		}
		case "or": {
			const a = walk(n.a, scope);
			return a ? a : walk(n.b, scope);
		}
		case "if":
			return walk(n.test, scope) ? walk(n.yes, scope) : walk(n.no, scope);
		case "cmp": {
			const a = walk(n.a, scope);
			const b = walk(n.b, scope);
			if (n.op === "==") return same(a, b);
			if (n.op === "!=") return !same(a, b);
			// two texts compare as texts (dates written 2026-12-03 sort that way), anything else as numbers
			const [x, y] = typeof a === "string" && typeof b === "string" && (Number.isNaN(Number(a)) || Number.isNaN(Number(b))) ? [a, b] : [num(a), num(b)];
			return n.op === "<" ? x < y : n.op === "<=" ? x <= y : n.op === ">" ? x > y : x >= y;
		}
		case "math": {
			const a = walk(n.a, scope);
			const b = walk(n.b, scope);
			if (n.op === "+" && (typeof a === "string" || typeof b === "string")) return show(a) + show(b);
			const [x, y] = [num(a), num(b)];
			return n.op === "+" ? x + y : n.op === "-" ? x - y : n.op === "*" ? x * y : n.op === "/" ? (y === 0 ? null : x / y) : y === 0 ? null : x % y;
		}
		case "call": {
			if (!Object.hasOwn(FUNCTIONS, n.name)) throw new Error(`There is no function "${n.name}"`);
			return FUNCTIONS[n.name](n.args, scope);
		}
	}
	return undefined;
}

// a function gets its arguments as trees: some are walked once, some once for every item of a list
const val = (arg, scope) => (arg === undefined ? undefined : walk(arg, scope));
const within = (scope, item, index) => ({ ...scope, item, index });
const each = (args, scope, fn) => listOf(val(args[0], scope)).map((item, index) => fn(args[1] === undefined ? item : walk(args[1], within(scope, item, index)), item, index));
const numbers = (args, scope) => {
	const first = val(args[0], scope);
	if (Array.isArray(first)) return each(args, scope, (v) => num(v)).filter((v) => !Number.isNaN(v));
	return args.map((a) => num(walk(a, scope))).filter((v) => !Number.isNaN(v));
};

export const FUNCTIONS = {
	count: (a, s) => (a[1] === undefined ? listOf(val(a[0], s)).length : each(a, s, (v) => !!v).filter(Boolean).length),
	done: (a, s) => listOf(val(a[0], s)).filter((i) => field(i, "done")).length,
	sum: (a, s) => each(a, s, (v) => num(v)).reduce((t, v) => t + (Number.isNaN(v) ? 0 : v), 0),
	avg: (a, s) => {
		const list = each(a, s, (v) => num(v)).filter((v) => !Number.isNaN(v));
		return list.length ? list.reduce((t, v) => t + v, 0) / list.length : 0;
	},
	min: (a, s) => {
		const list = numbers(a, s);
		return list.length ? Math.min(...list) : null;
	},
	max: (a, s) => {
		const list = numbers(a, s);
		return list.length ? Math.max(...list) : null;
	},
	filter: (a, s) => listOf(val(a[0], s)).filter((item, index) => (a[1] === undefined ? !!item : !!walk(a[1], within(s, item, index)))),
	map: (a, s) => each(a, s, (v) => v),
	first: (a, s) => listOf(val(a[0], s))[0],
	last: (a, s) => listOf(val(a[0], s)).at(-1),
	len: (a, s) => {
		const v = val(a[0], s);
		return Array.isArray(v) || typeof v === "string" ? v.length : v && typeof v === "object" ? Object.keys(v).length : 0;
	},
	join: (a, s) => listOf(val(a[0], s)).map(show).join(a[1] === undefined ? ", " : show(val(a[1], s))),
	contains: (a, s) => {
		const [v, x] = [val(a[0], s), val(a[1], s)];
		return Array.isArray(v) ? v.some((i) => same(i, x)) : show(v).toLowerCase().includes(show(x).toLowerCase());
	},
	at: (a, s) => getPointer(s.data, fullPointer(show(val(a[0], s)), s)),
	// as the first pages wrote it: whole days from now until the date, never below zero
	days: (a, s) => {
		const t = toDate(val(a[0], s), true);
		return t ? Math.max(0, Math.ceil((t.getTime() - nowOf(s)) / DAY)) : 0;
	},
	today: (_a, s) => isoDay(new Date(nowOf(s))),
	now: (_a, s) => nowOf(s),
	round: (a, s) => {
		const p = 10 ** Math.max(0, Math.min(10, num(val(a[1], s))));
		return Math.round(num(val(a[0], s)) * p) / p;
	},
	abs: (a, s) => Math.abs(num(val(a[0], s))),
	floor: (a, s) => Math.floor(num(val(a[0], s))),
	ceil: (a, s) => Math.ceil(num(val(a[0], s))),
	number: (a, s) => formatNumber(val(a[0], s), a[1] === undefined ? undefined : num(val(a[1], s))),
	percent: (a, s) => formatPercent(val(a[0], s), a[1] === undefined ? 0 : num(val(a[1], s))),
	money: (a, s) => formatMoney(val(a[0], s), a[1] === undefined ? "EUR" : show(val(a[1], s))),
	date: (a, s) => formatDate(val(a[0], s), a[1] === undefined ? "medium" : show(val(a[1], s)), nowOf(s)),
	upper: (a, s) => show(val(a[0], s)).toUpperCase(),
	lower: (a, s) => show(val(a[0], s)).toLowerCase(),
	trim: (a, s) => show(val(a[0], s)).trim(),
	if: (a, s) => (val(a[0], s) ? val(a[1], s) : val(a[2], s)),
	default: (a, s) => {
		const v = val(a[0], s);
		return v === undefined || v === null || v === "" ? val(a[1], s) : v;
	},
	plural: (a, s) => {
		const n = num(val(a[0], s));
		const one = show(val(a[1], s));
		return `${formatNumber(n)} ${n === 1 ? one : a[2] === undefined ? one + "s" : show(val(a[2], s))}`;
	},
};

/** The value of an expression; undefined (and no throw) when it cannot be worked out. */
export function evaluate(src, scope) {
	const tree = treeOf(String(src));
	if (tree.error) return undefined;
	try {
		return walk(tree, scope ?? scopeOf({}));
	} catch {
		return undefined;
	}
}

/** Why a text is not an expression, in plain words; null when it is one. */
export function problem(src) {
	return treeOf(String(src)).error ?? null;
}

/** A value as words on the page. */
export function show(v) {
	if (v === null || v === undefined) return "";
	if (typeof v === "number") return Number.isFinite(v) ? String(+v.toPrecision(12)) : "";
	if (typeof v === "boolean") return v ? "yes" : "no";
	if (Array.isArray(v)) return v.map(show).join(", ");
	if (typeof v === "object") return show(field(v, "label") ?? field(v, "title") ?? field(v, "name") ?? "");
	return String(v);
}

const LEGACY = /^(count|done|days):(\/.*)$/s;
const CALL = /^[A-Za-z_$][\w$]*\s*\(/;

/** Is what stands between two braces an expression? Anything else in braces is ordinary text. */
function inBraces(inner, scope) {
	const text = inner.trim();
	const old = LEGACY.exec(text);
	if (old) {
		// the pointer is taken whole, as the first pages wrote it
		const v = getPointer(scope.data, fullPointer(old[2], scope));
		if (old[1] === "count") return String(Array.isArray(v) ? v.length : 0);
		if (old[1] === "done") return String(Array.isArray(v) ? v.filter((i) => field(i, "done")).length : 0);
		return String(Math.max(0, Math.ceil((new Date(v) - nowOf(scope)) / DAY)) || 0);
	}
	const src = text.startsWith("=") ? text.slice(1) : text.startsWith("/") || text.startsWith("./") || CALL.test(text) ? text : null;
	if (src === null || problem(src)) return null;
	return show(evaluate(src, scope));
}

/** Text with its {expressions} worked out. */
export function template(text, scope) {
	return String(text ?? "").replace(/\{([^{}]*)\}/g, (whole, inner) => inBraces(inner, scope ?? scopeOf({})) ?? whole);
}

/** A value from a spec: as written, or what its $bind points at, or what its $expr comes to. */
export function resolve(v, scope) {
	if (v && typeof v === "object" && !Array.isArray(v)) {
		if (own(v, "$bind")) return getPointer(scope.data, fullPointer(v.$bind, scope));
		if (own(v, "$expr")) return evaluate(v.$expr, scope);
	}
	return v;
}

/** Where a value is kept, when it is bound: the full pointer into the data, else null. */
export const boundTo = (v, scope) => (v && typeof v === "object" && own(v, "$bind") ? fullPointer(v.$bind, scope) : null);

/** A part's "when": drawn unless it is there and comes to nothing. */
export function shown(when, scope) {
	if (when === undefined || when === null) return true;
	if (typeof when === "string") return !!evaluate(when, scope);
	return !!resolve(when, scope);
}

// ── numbers and dates, written one way everywhere ────────────────────────────

export function formatNumber(v, digits) {
	const n = num(v);
	if (!Number.isFinite(n)) return "";
	const d = digits === undefined ? undefined : Math.max(0, Math.min(10, Math.round(digits)));
	return new Intl.NumberFormat("en", d === undefined ? { maximumFractionDigits: 2 } : { minimumFractionDigits: d, maximumFractionDigits: d }).format(n);
}

export function formatPercent(v, digits = 0) {
	const n = num(v);
	if (!Number.isFinite(n)) return "";
	return `${formatNumber(n * 100, digits)}%`;
}

export function formatMoney(v, currency = "EUR") {
	const n = num(v);
	if (!Number.isFinite(n)) return "";
	try {
		return new Intl.NumberFormat("en", { style: "currency", currency: String(currency).toUpperCase() }).format(n);
	} catch {
		return `${formatNumber(n, 2)} ${currency}`;
	}
}

/** A date from what the data holds: "2026-12-03" is that day here, not midnight in Greenwich. */
export function toDate(v, asWritten = false) {
	if (v === null || v === undefined || v === "") return null;
	if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
	if (typeof v === "number") return new Date(v);
	const text = String(v).trim();
	const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
	const d = day && !asWritten ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(/^\d{4}-\d{2}-\d{2} \d/.test(text) ? text.replace(" ", "T") : text);
	return Number.isNaN(d.getTime()) ? null : d;
}

const pad = (n) => String(n).padStart(2, "0");
export const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const part = (d, options) => d.toLocaleDateString("en-GB", options);

/** short "3 Dec", medium "3 Dec 2026", long "Thursday, 3 December 2026", weekday, time "14:05", iso, relative "in 3 days". */
export function formatDate(v, style = "medium", now = Date.now()) {
	const d = toDate(v);
	if (!d) return "";
	switch (style) {
		case "short":
			return `${d.getDate()} ${part(d, { month: "short" })}`;
		case "long":
			return `${part(d, { weekday: "long" })}, ${d.getDate()} ${part(d, { month: "long" })} ${d.getFullYear()}`;
		case "weekday":
			return part(d, { weekday: "long" });
		case "time":
			return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
		case "iso":
			return isoDay(d);
		case "relative": {
			const today = new Date(now);
			const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / DAY);
			if (days === 0) return "today";
			if (days === 1) return "tomorrow";
			if (days === -1) return "yesterday";
			return days > 0 ? `in ${days} days` : `${-days} days ago`;
		}
		default:
			return `${d.getDate()} ${part(d, { month: "short" })} ${d.getFullYear()}`;
	}
}

/** A cell or a tile written by a column's or a part's `format`: number, money, percent, a date style, or as it is. */
export function formatAs(v, format, options = {}) {
	if (v === null || v === undefined || v === "") return "";
	switch (format) {
		case "number":
			return formatNumber(v, options.digits);
		case "money":
			return formatMoney(v, options.currency ?? "EUR");
		case "percent":
			return formatPercent(v, options.digits ?? 0);
		case "date":
			return formatDate(v, options.style ?? "medium", options.now);
		case "short":
		case "medium":
		case "long":
		case "weekday":
		case "time":
		case "relative":
		case "iso":
			return formatDate(v, format, options.now);
		default:
			return show(v);
	}
}

// ── timers and countdowns ────────────────────────────────────────────────────

/** How long a timer has run, in ms: what it had when it was last paused, plus the run in hand. */
export function timerElapsed(timer, now = Date.now()) {
	const kept = Math.max(0, num(field(timer, "elapsed")) || 0);
	const since = num(field(timer, "since"));
	return field(timer, "running") && since > 0 ? kept + Math.max(0, now - since) : kept;
}

/** 65 000 → "1:05"; an hour or more → "1:01:05". */
export function clockText(ms) {
	const s = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** What is left until a moment, as its two largest units: "9 days 4 h", "3 h 12 min", "45 s"; null once it has passed. */
export function countdownText(to, now = Date.now()) {
	const d = toDate(to);
	if (!d) return "";
	const left = d.getTime() - now;
	if (left <= 0) return null;
	const s = Math.floor(left / 1000);
	const days = Math.floor(s / 86400);
	const h = Math.floor((s % 86400) / 3600);
	const m = Math.floor((s % 3600) / 60);
	if (days) return `${days} ${days === 1 ? "day" : "days"}${h ? ` ${h} h` : ""}`;
	if (h) return `${h} h${m ? ` ${m} min` : ""}`;
	if (m) return `${m} min ${s % 60} s`;
	return `${s} s`;
}

// ── rich lines: a few marks, read into tokens, never into markup ─────────────

/** An address a link may go to (http, https or mailto), made whole; null for anything else. */
export function safeLink(url) {
	const text = String(url ?? "").trim();
	if (!/^(https?:\/\/|mailto:)/i.test(text)) return null;
	try {
		const u = new URL(text);
		return ["http:", "https:", "mailto:"].includes(u.protocol) ? u.href : null;
	} catch {
		return null;
	}
}

/** What a Picture may show: { kind: "data" | "web" | "file", src }, or null. */
export function safePicture(src) {
	const text = String(src ?? "").trim();
	if (!text) return null;
	if (/^data:/i.test(text)) return /^data:image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)[;,]/i.test(text) ? { kind: "data", src: text } : null;
	if (/^https?:\/\//i.test(text)) return safeLink(text) ? { kind: "web", src: safeLink(text) } : null;
	if (/^(~\/|\/Users\/|\/System\/)/.test(text) && !/[\u0000-\u001f]/.test(text)) return { kind: "file", src: text };
	return null;
}

/**
 * One line's marks: **bold**, *italic*, `code` and [words](https://address). The answer is a list
 * of tokens, { t: "text" | "bold" | "italic" | "code" | "link", text, href }, whose text is always
 * put on the page as text. A link whose address is not safe stays as the characters it was written with.
 */
export function marks(line) {
	const out = [];
	const text = String(line ?? "");
	let plain = "";
	const flush = () => {
		if (plain) out.push({ t: "text", text: plain });
		plain = "";
	};
	let i = 0;
	while (i < text.length) {
		const rest = text.slice(i);
		let m;
		if ((m = /^\*\*([^*\n]+?)\*\*/.exec(rest))) {
			flush();
			out.push({ t: "bold", text: m[1] });
		} else if ((m = /^\*([^*\s][^*\n]*?)\*/.exec(rest)) && !/\s$/.test(m[1])) {
			flush();
			out.push({ t: "italic", text: m[1] });
		} else if ((m = /^`([^`\n]+?)`/.exec(rest))) {
			flush();
			out.push({ t: "code", text: m[1] });
		} else if ((m = /^\[([^\]\n]+?)\]\(([^)\s]+)\)/.exec(rest))) {
			const href = safeLink(m[2]);
			if (href) {
				flush();
				out.push({ t: "link", text: m[1], href });
			} else {
				plain += m[0];
			}
		} else {
			plain += text[i];
			i++;
			continue;
		}
		i += m[0].length;
	}
	flush();
	return out;
}

/** Rich text as lines: { kind: "line" | "bullet", tokens }. A line that starts with "- " is a bullet. */
export function rich(text) {
	return String(text ?? "")
		.split("\n")
		.map((line) => (/^\s*[-•]\s+/.test(line) ? { kind: "bullet", tokens: marks(line.replace(/^\s*[-•]\s+/, "")) } : { kind: "line", tokens: marks(line) }));
}

// ── a spec as a tree of parts ────────────────────────────────────────────────

const isPart = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && typeof v.type === "string";

/** The parts directly inside a part, each with its path from that part: children, a Split's panes, a Repeat's item. */
export function childParts(node) {
	const out = [];
	if (!node || typeof node !== "object") return out;
	if (Array.isArray(node.children)) node.children.forEach((child, i) => isPart(child) && out.push({ path: `/children/${i}`, node: child, list: "/children", index: i }));
	if (node.panes && typeof node.panes === "object" && !Array.isArray(node.panes)) for (const [id, child] of Object.entries(node.panes)) if (isPart(child)) out.push({ path: `/panes/${escapeSegment(id)}`, node: child, slot: id });
	for (const key of ["item", "empty"]) if (isPart(node[key])) out.push({ path: `/${key}`, node: node[key], slot: key });
	return out;
}

/** Every part of a spec, top first: { path, node, depth, parent }. `path` is a JSON pointer inside the spec ("" is the top). */
export function partsOf(spec, path = "", depth = 0, parent = null, out = []) {
	if (!isPart(spec)) return out;
	out.push({ path, node: spec, depth, parent });
	for (const child of childParts(spec)) partsOf(child.node, path + child.path, depth + 1, path, out);
	return out;
}

/** The part at a path inside a spec. */
export const partAt = (spec, path) => getPointer(spec, path);

/** A path's list and place when the part sits in a list of children: "/children/2" → { list: "/children", index: 2 }; else null. */
export function placeOf(path) {
	const m = /^(.*\/children)\/(\d+)$/.exec(path);
	return m ? { list: m[1], index: Number(m[2]) } : null;
}

/**
 * The operations that move item `from` of a list to place `to` (as the list will then read). The
 * Core has no move of its own: it is a remove and an add, made as one change.
 */
export function moveOps(listPath, list, from, to) {
	if (!Array.isArray(list) || !Number.isInteger(from) || !Number.isInteger(to)) return [];
	const last = list.length - 1;
	if (from < 0 || from > last) return [];
	const target = Math.max(0, Math.min(last, to));
	if (target === from) return [];
	return [
		{ op: "remove", path: `${listPath}/${from}` },
		{ op: "add", path: `${listPath}/${target}`, value: list[from] },
	];
}

/** Moves a part: `from` and `to` are paths inside the spec; `to` may end in "/-". Paths are those before the move. */
export function movePartOps(spec, from, to) {
	const value = partAt(spec, from);
	const a = placeOf(from);
	if (!isPart(value) || !a) return [];
	const m = /^(.*)\/(\d+|-)$/.exec(to);
	if (!m || !Array.isArray(getPointer(spec, m[1]))) return [];
	if (m[1] === from || m[1].startsWith(from + "/")) return []; // a part cannot go inside itself
	const target = getPointer(spec, m[1]);
	if (m[1] === a.list) return moveOps(`/spec${a.list}`, target, a.index, m[2] === "-" ? target.length - 1 : Number(m[2]));
	// removing first may shift the list the part goes into, when that list comes after it under the same parent
	let listPath = m[1];
	const prefix = a.list + "/";
	if (listPath.startsWith(prefix)) {
		const rest = listPath.slice(prefix.length).split("/");
		if (Number(rest[0]) > a.index) listPath = prefix + [Number(rest[0]) - 1, ...rest.slice(1)].join("/");
	}
	const index = m[2] === "-" ? "-" : Math.max(0, Math.min(target.length, Number(m[2])));
	return [
		{ op: "remove", path: `/spec${from}` },
		{ op: "add", path: `/spec${listPath}/${index}`, value },
	];
}

// ── tables ───────────────────────────────────────────────────────────────────

/** The places of a table's rows in the order a sort gives; the rows themselves stay where they are in the data. */
export function sortRows(rows, key, dir = "asc", kind = "text") {
	const order = listOf(rows).map((_, i) => i);
	if (!key) return order;
	const of = (i) => field(rows[i], key);
	const empty = (v) => v === null || v === undefined || v === "";
	const rank = (v) => {
		if (kind === "number") return num(v);
		if (kind === "date") return toDate(v)?.getTime() ?? 0;
		if (kind === "check") return v ? 1 : 0;
		return null;
	};
	const sign = dir === "desc" ? -1 : 1;
	return order.sort((x, y) => {
		const [a, b] = [of(x), of(y)];
		// rows with nothing in the column come last, whichever way the sort runs
		if (empty(a) || empty(b)) return empty(a) && empty(b) ? x - y : empty(a) ? 1 : -1;
		const [ra, rb] = [rank(a), rank(b)];
		const diff = ra === null ? show(a).localeCompare(show(b), "en", { numeric: true, sensitivity: "base" }) : ra - rb;
		return diff ? diff * sign : x - y;
	});
}

/** Does a row or an item hold the words searched for? */
export function matchesText(item, words) {
	const q = String(words ?? "").trim().toLowerCase();
	if (!q) return true;
	const text = item !== null && typeof item === "object" ? Object.values(item).map((v) => (typeof v === "object" ? "" : String(v ?? ""))).join(" ") : String(item ?? "");
	return text.toLowerCase().includes(q);
}

// ── charts: the numbers behind a drawing ─────────────────────────────────────

/** A chart's points from a list of numbers or of items: [{ label, value }]. */
export function chartPoints(list, valueKey = "value", labelKey = "label") {
	return listOf(list).map((item, i) => (item !== null && typeof item === "object" ? { label: show(field(item, labelKey) ?? ""), value: num(field(item, valueKey)) || 0 } : { label: String(i + 1), value: num(item) || 0 }));
}

/** A round number at or above the largest value, for the top of a chart. */
export function niceMax(values) {
	const top = Math.max(0, ...values);
	if (top <= 0) return 1;
	const unit = 10 ** Math.floor(Math.log10(top));
	return [1, 2, 2.5, 5, 10].map((k) => k * unit).find((v) => v >= top) ?? top;
}
