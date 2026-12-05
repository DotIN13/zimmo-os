// The contracts, held against what really crosses a Core's doors (spec §11.4).
//
// contracts/tools.json, events.json and errors.json are data. The clients in this folder pass every
// tool call they send, every event they see and every error code they get through here, so a
// contract is proved against the Core under test instead of only written down: a call the contract
// does not allow fails the test that made it, and a wrong event is kept for the test that ends each
// file ("every event seen fits events.json").
//
// The schema checker is small and our own: type, properties, required, items, enum, const, anyOf,
// additionalProperties and $ref into the same file. It is all the contracts use.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../contracts");
const read = (name) => JSON.parse(fs.readFileSync(path.join(DIR, name), "utf8"));

export const tools = read("tools.json");
export const events = read("events.json");
export const errors = read("errors.json");
export const canCases = read("can-cases.json");
export const rules = read("rules.json");

const TOOL = new Map(tools.tools.map((t) => [t.name, t]));
const OPEN_EVENT = new RegExp(events.open);

// ── the schema checker ───────────────────────────────────────────────────────

const isType = (type, value) =>
	({
		string: typeof value === "string",
		number: typeof value === "number" && Number.isFinite(value),
		integer: Number.isInteger(value),
		boolean: typeof value === "boolean",
		null: value === null,
		array: Array.isArray(value),
		object: value !== null && typeof value === "object" && !Array.isArray(value),
	})[type] ?? true;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The problems of a value against a schema, in plain words; empty when it fits.
 * @param {object} defs  where "#/$defs/Name" is looked up
 */
export function problems(schema, value, at = "", defs = {}) {
	if (!schema || schema === true) return [];
	const where = at || "the value";
	if (schema.$ref) {
		const name = schema.$ref.replace("#/$defs/", "");
		if (!defs[name]) return [`${where}: the schema points at ${schema.$ref}, which is not there`];
		return problems(defs[name], value, at, defs);
	}
	if (schema.anyOf) {
		const tries = schema.anyOf.map((s) => problems(s, value, at, defs));
		return tries.some((t) => !t.length) ? [] : [`${where} fits none of its ${schema.anyOf.length} forms (${tries.map((t) => t[0]).join("; ")})`];
	}
	const types = schema.type ? [].concat(schema.type) : null;
	if (types && !types.some((t) => isType(t, value))) return [`${where} should be ${types.join(" or ")}, and is ${value === null ? "null" : Array.isArray(value) ? "an array" : typeof value}`];
	const out = [];
	if (schema.enum && !schema.enum.some((e) => same(e, value))) out.push(`${where} should be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}, and is ${JSON.stringify(value)}`);
	if ("const" in schema && !same(schema.const, value)) out.push(`${where} should be ${JSON.stringify(schema.const)}`);
	if (Array.isArray(value)) {
		if (schema.items) value.forEach((item, i) => out.push(...problems(schema.items, item, `${at}/${i}`, defs)));
	} else if (value && typeof value === "object") {
		for (const key of schema.required ?? []) if (!(key in value)) out.push(`${where} is missing "${key}"`);
		for (const [key, child] of Object.entries(value)) {
			const sub = schema.properties?.[key];
			if (sub) out.push(...problems(sub, child, `${at}/${key}`, defs));
			else if (schema.additionalProperties === false) out.push(`${where} has "${key}", which the contract does not list`);
			else if (schema.additionalProperties && typeof schema.additionalProperties === "object") out.push(...problems(schema.additionalProperties, child, `${at}/${key}`, defs));
		}
	}
	return out;
}

// ── what was seen: for the test that ends each file, and for the coverage report ──

export const seen = { tools: new Map(), events: new Map(), errors: new Map(), eventProblems: [] };
const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);

/**
 * A tool call about to be sent: the tool must be in tools.json, and its input must fit the tool's
 * schema and name only fields the schema lists. Returns the problems; the clients throw on any.
 */
export function inputProblems(tool, input) {
	const t = TOOL.get(tool);
	if (!t) return [`there is no tool "${tool}" in contracts/tools.json`];
	count(seen.tools, tool);
	const out = problems(t.input, input ?? {});
	for (const key of Object.keys(input ?? {})) if (!(key in (t.input.properties ?? {}))) out.push(`"${key}" is not an input of ${tool} in contracts/tools.json`);
	return out.map((p) => `${tool}: ${p}`);
}

/** An error a Core gave: its code must be one of errors.json. */
export function errorProblems(error) {
	if (!error || typeof error.code !== "string") return [`an error came back without a code: ${JSON.stringify(error)}`];
	count(seen.errors, error.code);
	return errors.codes[error.code] ? [] : [`the error code "${error.code}" is not in contracts/errors.json`];
}

/** An event as it arrived: its envelope, a type the contract lists, and that type's payload. */
export function eventProblems(event) {
	const type = event?.type;
	if (typeof type !== "string") return [`an event came without a type: ${JSON.stringify(event).slice(0, 200)}`];
	count(seen.events, type);
	const out = problems(events.envelope, event);
	const def = events.events[type];
	if (!def) return OPEN_EVENT.test(type) ? out : [...out, `the event type "${type}" is not in contracts/events.json`];
	if ((def.kept === false) !== (event.passing === true)) out.push(`${def.kept === false ? "a passing event must carry passing: true" : "a kept event must not carry passing"}`);
	const { cursor: _c, type: _t, at: _a, actor: _ac, task: _ta, passing: _p, ...payload } = event;
	// the payload's own fields are closed: a field the contract does not list is a drift
	out.push(...problems({ ...def.payload, additionalProperties: false }, payload, "", events.$defs));
	return out.map((p) => `${type} (cursor ${event.cursor}): ${p}`);
}

/** Checks an event and keeps what is wrong with it. */
export function sawEvent(event) {
	const found = eventProblems(event);
	seen.eventProblems.push(...found);
	return found;
}

export const toolNamed = (name) => TOOL.get(name) ?? null;

// ZIMMO_SUITE_COVERAGE=<folder>: each test file leaves what it called and saw there, so a run can
// say which tools, events and error codes the suite never touched (tools/coverage.mjs reads it)
if (process.env.ZIMMO_SUITE_COVERAGE) {
	process.on("exit", () => {
		try {
			fs.mkdirSync(process.env.ZIMMO_SUITE_COVERAGE, { recursive: true });
			const name = path.basename(process.argv[1] ?? "run").replace(/\W+/g, "-");
			fs.writeFileSync(path.join(process.env.ZIMMO_SUITE_COVERAGE, `${name}-${process.pid}.json`), JSON.stringify({ tools: Object.fromEntries(seen.tools), events: Object.fromEntries(seen.events), errors: Object.fromEntries(seen.errors) }));
		} catch {}
	});
}
