// A stand-in for the Claude Agent SDK: sessions that follow a script instead of a model.
//
// It exports what the SDK exports (`query`, `getSessionMessages`, `forkSession`), so whatever
// drives the SDK can be handed this in its place: the rewrite's sidecar (suite/fake/sidecar.mjs)
// and the reference build (its hook on ZIMMO_FAKE_SCRIPT). Each `query()` reads the messages it is
// fed as the real one does: it says it has read a message, runs the script's steps for it, and
// ends the turn with a result. A message that arrives while a turn runs is read at the turn's next
// step, as a real session reads one at its next tool call. Tool calls go through the host's hooks
// and its permission callback as the real process does.
//
//   ZIMMO_FAKE_SCRIPT   the script: a JSON file, read again at the start of every turn
//   ZIMMO_FAKE_LOG      what the stand-in was given, a JSON object a line (default: <script>.log)
//
// The script:
//
//   {
//     "models":   [ … ],      what supportedModels() answers (default: Default, Sonnet and Haiku)
//     "commands": [ … ],      what supportedCommands() answers
//     "rules": [ { "on": "the message, exactly", "match": "or a pattern", "agent": "only this agent",
//                  "times": 1, "do": [ steps ] } ],
//     "do": [ steps ]         for a message no rule fits (default: say "You said: {text}")
//   }
//
// The first rule that fits is followed; `times` lets it fit only that often (counted until the
// script file changes). A step is one of:
//
//   { "say": "words", "slow": 45 }           the agent's words, streamed and then whole; `slow` waits that
//                                            many milliseconds between pieces
//   { "think": "words" }                     its thinking
//   { "tool": "Write", "input": { … }, "run": { … }, "as": "name" }
//                                            a tool call. `run` does the tool's work:
//                                              "write": { "file", "content" }   "append": { "file", "content" }
//                                              "wait": "<file>"   goes on once that file exists
//                                              "lines": 2000      its output is the numbers 1 to n, a line each
//                                              "each": "line "    with these words before each number
//                                              "output": "words"  its output (default "ok"; "{answers}" is the
//                                                                 answers a question was given, as JSON)
//   { "zimmo": "file_read", "input": { … }, "as": "name" }
//                                            a call through the Core's own door, signed with the key made
//                                            for this session, as the zimmo tools make it
//   { "step": true }                         a pause where a waiting message is read and a Stop takes hold
//   { "loop": true }                         pauses for ever: a turn that only a Stop ends
//   { "sleep": 50 }                          milliseconds
//   { "emit": { … } }                        a message of the SDK's, as it is (a rate limit, say)
//   { "fail": "error_max_turns", "text": "…" }   the turn ends with an error
//   { "die": "last words" }                  the process ends
//   { "if": { "error": "name" }, "then": [ steps ], "else": [ steps ] }
//                                            by how the tool call logged `as` that name came out
//
// In any string of a step: {name.field} is a field of what the zimmo call named `as: "name"`
// answered earlier in the turn; {text} is the message, {read} every message this turn has read (joined
// with " + "), {agent} the agent's id (its folder's name), {cwd} its folder.
//
// The log: { "event": "open", "query", "sessionId", "options" } when a session starts (its options
// without the functions; of its environment only what names the account), "read" for each message
// read, "call" for each control call (setModel, interrupt, …), "tool" and "zimmo" for how a step
// `as` came out, "close", and "forked".

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SCRIPT = process.env.ZIMMO_FAKE_SCRIPT;
const LOG = process.env.ZIMMO_FAKE_LOG ?? `${SCRIPT}.log`;
const STORED = `${SCRIPT}.sessions`;

// (as Claude Code lists them: its own default first, the row a session with no model named runs on)
const MODELS = [{ value: "default", displayName: "Default (recommended)", description: "Sonnet", supportsEffort: true }, { value: "sonnet", displayName: "Sonnet", supportsEffort: true }, { value: "haiku", displayName: "Haiku" }];
const COMMANDS = [{ name: "compact", description: "Summarise", argumentHint: "" }, { name: "review", description: "Review code", argumentHint: "<path>" }];
const DEFAULT = [{ say: "You said: {text}" }];

const log = (entry) => fs.appendFileSync(LOG, JSON.stringify({ at: Date.now(), ...entry }) + "\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── the script ────────────────────────────────────────────────────────────────

let seen = { text: null, counts: new Map() };

function script() {
	let text = "{}";
	try {
		text = fs.readFileSync(SCRIPT, "utf8");
	} catch {}
	if (text !== seen.text) seen = { text, counts: new Map() };
	try {
		return JSON.parse(text);
	} catch {
		return {};
	}
}

/** The steps for a message: the first rule that fits, else the script's own, else an echo. */
function stepsFor(text, agent) {
	const s = script();
	for (const [at, rule] of (s.rules ?? []).entries()) {
		if (rule.on !== undefined && rule.on !== text) continue;
		if (rule.match !== undefined && !new RegExp(rule.match, "s").test(text)) continue;
		if (rule.agent !== undefined && rule.agent !== agent) continue;
		const count = seen.counts.get(at) ?? 0;
		if (rule.times !== undefined && count >= rule.times) continue;
		seen.counts.set(at, count + 1);
		return rule.do ?? [];
	}
	return s.do ?? DEFAULT;
}

/** A step with its {words} filled in. */
function filled(value, words) {
	// ({sent.task}: a field of what an earlier zimmo call of this turn, named `as: "sent"`, answered)
	if (typeof value === "string") return value.replace(/\{(text|read|agent|cwd)\}/g, (_, key) => words[key]).replace(/\{([a-z]\w*)\.(\w+)\}/g, (all, name, field) => (words.answers?.[name]?.[field] !== undefined ? String(words.answers[name][field]) : all));
	if (Array.isArray(value)) return value.map((v) => filled(v, words));
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === "then" || k === "else" ? v : filled(v, words)]));
	return value;
}

// ── stored sessions: what getSessionMessages and forkSession read ──────────────

function stored() {
	try {
		return JSON.parse(fs.readFileSync(STORED, "utf8"));
	} catch {
		return {};
	}
}

function remember(sessionId, message) {
	const all = stored();
	(all[sessionId] ??= []).push(message);
	fs.writeFileSync(STORED, JSON.stringify(all));
}

export async function getSessionMessages(sessionId) {
	return stored()[sessionId] ?? [];
}

export async function forkSession(sessionId, { upToMessageId } = {}) {
	const all = stored();
	const from = all[sessionId] ?? [];
	const id = crypto.randomUUID();
	all[id] = from.slice(0, from.findIndex((m) => m.uuid === upToMessageId) + 1);
	fs.writeFileSync(STORED, JSON.stringify(all));
	log({ event: "forked", from: sessionId, upTo: upToMessageId, to: id });
	return { sessionId: id };
}

// ── the Core's door, as the zimmo tools reach it ───────────────────────────────

let rpcs = 0;

async function throughDoor(options, name, args) {
	const file = options.mcpServers?.zimmo?.env?.ZIMMO_KEY_FILE;
	const key = JSON.parse(fs.readFileSync(file, "utf8"));
	const body = JSON.stringify({ jsonrpc: "2.0", id: ++rpcs, method: "tools/call", params: { name, arguments: args } });
	const time = String(Date.now());
	const digest = crypto.createHash("sha256").update(body).digest("hex");
	const signature = crypto.sign(null, Buffer.from(`${key.key}.${time}.${digest}`), crypto.createPrivateKey(key.privateKey)).toString("base64");
	const res = await fetch(key.url, { method: "POST", headers: { "content-type": "application/json", "x-zimmo-key": key.key, "x-zimmo-time": time, "x-zimmo-signature": signature }, body });
	const answer = await res.json();
	if (answer.error) return { error: { code: answer.error.data?.code, message: answer.error.message } };
	return answer.result.structuredContent;
}

// ── a session ─────────────────────────────────────────────────────────────────

let queries = 0;

/** A session's options as they can be written down: no functions, and of the environment only what names the account. */
function written(options) {
	const env = options.env ?? {};
	return {
		...JSON.parse(JSON.stringify({ ...options, env: undefined, hooks: undefined })),
		env: Object.fromEntries(["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "ANTHROPIC_API_KEY", "CLAUDECODE"].filter((k) => env[k] !== undefined).map((k) => [k, env[k]])),
		hooks: Object.keys(options.hooks ?? {}),
		canUseTool: typeof options.canUseTool === "function",
	};
}

export function query({ prompt, options }) {
	const out = [];
	let wake = null;
	const emit = (m) => (out.push(m), wake?.());
	const n = ++queries;
	const q = { closed: false, interrupted: false, dead: false, sessionId: options.resume ?? crypto.randomUUID(), read: [] };
	const agent = path.basename(options.cwd ?? "");
	const inbox = [];
	let busy = false;
	log({ event: "open", query: n, pid: process.pid, sessionId: q.sessionId, agent, options: written(options) });

	const readOne = (m) => {
		q.read.push(m.message.content);
		remember(q.sessionId, { uuid: m.uuid, type: "user", text: m.message.content });
		log({ event: "read", query: n, text: m.message.content });
		emit({ type: "user", isReplay: true, uuid: m.uuid, message: m.message, parent_tool_use_id: null });
	};

	const interrupted = () => Object.assign(new Error("interrupted"), { interrupted: true });

	const turnFor = () => {
		const turn = {
			read: [],
			outcomes: {},
			async step() {
				await new Promise((resolve) => setImmediate(resolve));
				if (q.interrupted) throw interrupted();
				while (inbox.length) {
					const m = inbox.shift();
					readOne(m);
					turn.read.push(m.message.content);
				}
			},
			async say(text, slow = 0) {
				emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } });
				for (const part of text.match(/.{1,12}/gs) ?? []) {
					emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: part } } });
					// said a few words at a time, so a screen can be watched as they arrive
					if (slow) {
						await sleep(slow);
						if (q.interrupted) throw interrupted();
					}
				}
				const uuid = crypto.randomUUID();
				remember(q.sessionId, { uuid, type: "assistant", text });
				emit({ type: "assistant", uuid, parent_tool_use_id: null, message: { content: [{ type: "text", text }] } });
				turn.last = text;
				await turn.step();
			},
			async think(text) {
				emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: text } } });
			},
			async tool(name, input, run = () => "ok") {
				const id = "toolu_" + crypto.randomBytes(5).toString("hex");
				emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name, input }] } });
				const result = (content, is_error = false) => (emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } }), { content, error: is_error });
				for (const matcher of options.hooks?.PreToolUse ?? [])
					for (const hook of matcher.hooks) {
						const said = await hook({ hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: id }, id, { signal: new AbortController().signal });
						if (said?.hookSpecificOutput?.permissionDecision === "deny") return result(said.hookSpecificOutput.permissionDecisionReason, true);
					}
				const needsAsk = name === "AskUserQuestion" || name === "ExitPlanMode" || (options.permissionMode === "default" && !["Read", "Glob", "Grep"].includes(name)) || (options.permissionMode === "acceptEdits" && name === "WebFetch");
				let given = input;
				if (needsAsk) {
					const control = new AbortController();
					q.abortAsk = () => control.abort();
					const answer = await options.canUseTool(name, input, { signal: control.signal, toolUseID: id, suggestions: name === "Bash" ? [{ type: "addRules" }] : undefined });
					q.abortAsk = null;
					if (q.interrupted) throw interrupted();
					if (answer.behavior !== "allow") return result(answer.message, true);
					given = answer.updatedInput ?? input;
					if (answer.updatedPermissions) log({ event: "permissions", query: n, name, permissions: answer.updatedPermissions });
				}
				const output = await run(given);
				for (const matcher of options.hooks?.PostToolUse ?? []) for (const hook of matcher.hooks) await hook({ hook_event_name: "PostToolUse", tool_name: name, tool_input: given, tool_response: output, tool_use_id: id }, id, {});
				const done = result(typeof output === "string" ? output : JSON.stringify(output));
				await turn.step();
				return { ...done, input: given };
			},
		};
		return turn;
	};

	/** What a tool step's `run` does on disk, and what the tool then says. */
	const work = (run = {}) => async (given) => {
		if (run.write) (fs.mkdirSync(path.dirname(run.write.file), { recursive: true }), fs.writeFileSync(run.write.file, run.write.content ?? ""));
		if (run.append) fs.appendFileSync(run.append.file, run.append.content ?? "");
		if (run.wait) while (!fs.existsSync(run.wait) && !q.closed && !q.interrupted) await sleep(15);
		if (run.lines) return Array.from({ length: run.lines }, (_, i) => `${run.each ?? ""}${i + 1}`).join("\n");
		if (run.output === "{answers}") return JSON.stringify(given?.answers ?? null);
		return run.output ?? "ok";
	};

	const follow = async (steps, turn, words) => {
		for (const raw of steps) {
			const step = filled(raw, { ...words, read: turn.read.join(" + "), answers: (turn.answers ??= {}) });
			if (step.say !== undefined) await turn.say(String(step.say), Number(step.slow) || 0);
			else if (step.think !== undefined) await turn.think(String(step.think));
			else if (step.tool !== undefined) {
				const done = await turn.tool(step.tool, step.input ?? {}, work(step.run));
				if (step.as) (turn.outcomes[step.as] = done), log({ event: "tool", query: n, as: step.as, name: step.tool, ...done });
			} else if (step.zimmo !== undefined) {
				let answer;
				const done = await turn.tool(`mcp__zimmo__${step.zimmo}`, step.input ?? {}, async () => (answer = await throughDoor(options, step.zimmo, step.input ?? {})));
				const failed = done.error || !!answer?.error;
				if (step.as) turn.answers[step.as] = answer?.result ?? answer;
				if (step.as) (turn.outcomes[step.as] = { ...done, error: failed }), log({ event: "zimmo", query: n, as: step.as, name: step.zimmo, refused: done.error ? done.content : undefined, result: answer });
			} else if (step.step) await turn.step();
			else if (step.loop) for (;;) await turn.step();
			else if (step.sleep !== undefined) await sleep(step.sleep);
			else if (step.emit !== undefined) emit(step.emit);
			else if (step.fail !== undefined) throw Object.assign(new Error(step.text ?? step.fail), { subtype: step.fail, text: step.text });
			else if (step.die !== undefined) {
				options.stderr?.(step.die ?? "");
				throw Object.assign(new Error(step.die || "died"), { died: true });
			} else if (step.if !== undefined) {
				const of = turn.outcomes[step.if.error ?? step.if.ok];
				const yes = step.if.error !== undefined ? !!of?.error : !!of && !of.error;
				await follow((yes ? step.then : step.else) ?? [], turn, words);
			}
		}
	};

	const runTurn = async (first) => {
		busy = true;
		q.interrupted = false;
		readOne(first);
		const turn = turnFor();
		turn.read.push(first.message.content);
		turn.last = "";
		const text = first.message.content;
		try {
			await follow(stepsFor(text, agent), turn, { text, agent, cwd: options.cwd ?? "" });
			emit({ type: "result", subtype: "success", is_error: false, result: turn.last, total_cost_usd: 0.01 * (q.read.length || 1), session_id: q.sessionId });
		} catch (err) {
			if (err.died) {
				q.dead = true;
				return emit({ end: true });
			}
			if (err.interrupted) emit({ type: "result", subtype: "error_during_execution", is_error: true, result: "", session_id: q.sessionId });
			else if (err.subtype) emit({ type: "result", subtype: err.subtype, is_error: true, result: err.text ?? "", session_id: q.sessionId });
			else throw err;
		} finally {
			busy = false;
		}
		if (inbox.length && !q.dead) runTurn(inbox.shift()).catch((err) => emit({ thrown: err }));
	};

	(async () => {
		emit({ type: "system", subtype: "init", session_id: q.sessionId, model: options.model, permissionMode: options.permissionMode });
		try {
			for await (const m of prompt) {
				if (q.closed || q.dead) break;
				if (busy) inbox.push(m);
				else runTurn(m).catch((err) => emit({ thrown: err }));
			}
		} catch {}
	})();

	const record = (name) => async (...args) => void log({ event: "call", query: n, call: [name, ...args] });
	return Object.assign(q, {
		async *[Symbol.asyncIterator]() {
			for (;;) {
				while (out.length) {
					const m = out.shift();
					if (m.end) return;
					if (m.thrown) throw m.thrown;
					yield m;
				}
				if (q.closed) return;
				await new Promise((resolve) => (wake = resolve));
				wake = null;
			}
		},
		async interrupt() {
			log({ event: "call", query: n, call: ["interrupt"] });
			q.interrupted = true;
			q.abortAsk?.();
		},
		setModel: record("setModel"),
		setPermissionMode: record("setPermissionMode"),
		applyFlagSettings: record("applyFlagSettings"),
		supportedModels: async () => script().models ?? MODELS,
		supportedCommands: async () => script().commands ?? COMMANDS,
		getContextUsage: async () => ({ totalTokens: 1000 * q.read.length, maxTokens: 200_000 }),
		close() {
			if (q.closed) return;
			q.closed = true;
			log({ event: "close", query: n });
			wake?.();
		},
	});
}
