// The agent sidecar: it drives the Claude Agent SDK for the Zimmo Core (spec §6.7, §11.5).
//
// The Core is Rust and the SDK is TypeScript, so this small program stands between them. It speaks
// the protocol of docs/SIDECAR.md on its stdin and stdout: one JSON object a line. The Core opens
// sessions, pushes messages and changes settings; this program starts one SDK session for each,
// passes on what the session says, and sends the three questions the SDK asks its host (may this
// tool run, may this file be reached, a file was written) to the Core, which answers them.
//
// It decides nothing and keeps nothing: a conversation, its turns and every permission are the
// Core's. What is held here is only the SDK's live objects, under the names the Core chose.
//
// Run by Node as it is (`node main.ts`): the TypeScript here is types only, which Node strips.
//
//   ZIMMO_SIDECAR_SDK   another module to load in place of the SDK (the suite's stand-in)

import readline from "node:readline";

type Json = any;

/** ZimmoOS's four modes, in Claude Code's words. */
const SDK_MODE: Record<string, string> = { ask: "default", edit: "acceptEdits", plan: "plan", auto: "auto" };
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** The tools an agent has of its own. What is not here (worktrees, scheduling, other machines' agents) has no meaning on this desktop. */
const TOOLS = ["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "Bash", "BashOutput", "KillShell", "WebFetch", "WebSearch", "AskUserQuestion", "TodoWrite", "Task", "TaskStop", "ToolSearch", "EnterPlanMode", "ExitPlanMode", "Skill"];

/** One opened session: the SDK's query, and the messages waiting for it to read them. */
type Session = {
	name: string;
	query: Json;
	feed: Json[];
	wake: (() => void) | null;
	closed: boolean;
};

const sessions = new Map<string, Session>();
/** Questions sent to the Core and not yet answered: the question's id → what goes on with the answer. */
const asked = new Map<string, (answer: Json) => void>();
let questions = 0;

const send = (line: Json) => process.stdout.write(JSON.stringify(line) + "\n");

// ── the SDK ───────────────────────────────────────────────────────────────────

let sdk: Json | null | undefined;

/** The SDK, or null when it is not installed. */
async function load(): Promise<Json | null> {
	if (sdk !== undefined) return sdk;
	try {
		sdk = await import(process.env.ZIMMO_SIDECAR_SDK ?? "@anthropic-ai/claude-agent-sdk");
	} catch {
		sdk = null;
	}
	return sdk;
}

// ── questions for the Core ────────────────────────────────────────────────────

/** Sends the Core a question and waits for its answer, however long the person takes. */
function ask(question: Json): { id: string; answer: Promise<Json> } {
	const id = `s${++questions}`;
	const answer = new Promise<Json>((resolve) => asked.set(id, resolve));
	send({ id, ...question });
	return { id, answer };
}

/** `canUseTool`: the Core decides, asking the person where it must. */
async function mayUse(session: Session, name: string, input: Json, extra: Json): Promise<Json> {
	const { id, answer } = ask({ ask: "tool", session: session.name, name, input, use: extra?.toolUseID ?? null, canAlways: !!extra?.suggestions?.length, ...(extra?.decisionReason ? { reason: String(extra.decisionReason) } : {}) });
	// the SDK withdrew the question (the turn was stopped): the Core is told, and still answers
	extra?.signal?.addEventListener("abort", () => send({ ev: "gone", ask: id }), { once: true });
	const said = await answer;
	if (!said?.allow) return { behavior: "deny", message: String(said?.message ?? "The question was closed without an answer.") };
	const permissions = said.always ? extra?.suggestions : said.setMode ? [{ type: "setMode", mode: SDK_MODE[said.setMode] ?? "acceptEdits", destination: "session" }] : undefined;
	return { behavior: "allow", updatedInput: said.input ?? input, ...(permissions ? { updatedPermissions: permissions } : {}) };
}

/** The PreToolUse hook: the Core's permission table says whether the tool may reach what it names. */
async function before(session: Session, input: Json): Promise<Json> {
	const said = await ask({ ask: "reach", session: session.name, name: input.tool_name, input: input.tool_input ?? {}, use: input.tool_use_id ?? null }).answer;
	if (typeof said?.deny === "string") return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: said.deny } };
	return {};
}

/** The PostToolUse hook: the Core takes what the tool wrote into its own log. */
async function after(session: Session, input: Json): Promise<Json> {
	await ask({ ask: "wrote", session: session.name, name: input.tool_name, input: input.tool_input ?? {}, use: input.tool_use_id ?? null }).answer;
	return {};
}

// ── a session ─────────────────────────────────────────────────────────────────

/** Starts one SDK session on what the Core decided for it. */
async function open(name: string, o: Json) {
	const loaded = await load();
	if (!loaded) throw new Error("The Claude Agent SDK is not installed. Run npm install in src/sidecar of the ZimmoOS folder.");
	if (sessions.has(name)) throw new Error(`The session ${name} is already open`);
	const session: Session = { name, query: null, feed: [], wake: null, closed: false };
	async function* input() {
		while (!session.closed) {
			while (session.feed.length) yield session.feed.shift();
			await new Promise<void>((resolve) => (session.wake = resolve));
		}
	}
	const options = {
		cwd: o.cwd,
		additionalDirectories: o.dirs ?? [],
		env: o.env,
		...(o.executable ? { pathToClaudeCodeExecutable: o.executable } : {}),
		// "default" is Claude's own: no model is named, and Claude Code chooses as it would in a terminal
		...(o.model && o.model !== "default" ? { model: o.model } : {}),
		...(EFFORTS.includes(o.effort) ? { effort: o.effort } : {}),
		...(o.resume ? { resume: o.resume } : {}),
		permissionMode: SDK_MODE[o.mode ?? "edit"] ?? "acceptEdits",
		systemPrompt: { type: "preset", preset: "claude_code", append: o.append ?? "" },
		// nothing of the person's own Claude Code set-up comes along: no settings, no skills, no hooks, no other MCP servers
		settingSources: [],
		// ZimmoOS's own skills, and only those: how to work on this desktop (system/plugin)
		...(o.plugin ? { plugins: [{ type: "local", path: o.plugin, skipMcpDiscovery: true }], skills: Array.isArray(o.skills) ? o.skills : "all" } : {}),
		strictMcpConfig: true,
		// always in the agent's hands, not behind a search: these tools are the desktop
		mcpServers: { zimmo: { command: o.relay.command, args: o.relay.args ?? [], env: o.relay.env ?? {}, alwaysLoad: true } },
		tools: TOOLS,
		includePartialMessages: true,
		// the process says when it has read each message, which is how a turn knows whose task it is doing
		extraArgs: { "replay-user-messages": null },
		canUseTool: (tool: string, toolInput: Json, extra: Json) => mayUse(session, tool, toolInput, extra),
		hooks: {
			PreToolUse: [{ hooks: [(hookInput: Json) => before(session, hookInput)], onFailure: "block" }],
			PostToolUse: [{ hooks: [(hookInput: Json) => after(session, hookInput)] }],
		},
		// a shell command can write only in the agent's folders, so outside ask first it runs without a question
		// the person chooses (Settings, Agents): off by default, commands run as in a terminal
		sandbox: {
			enabled: o.sandbox?.enabled === true,
			allowUnsandboxedCommands: false,
			autoAllowBashIfSandboxed: o.sandbox?.autoAllowBash !== false,
			filesystem: { allowWrite: o.sandbox?.allowWrite ?? [], denyRead: o.sandbox?.denyRead ?? [] },
		},
		stderr: (data: unknown) => send({ ev: "stderr", session: name, text: String(data) }),
	};
	session.query = loaded.query({ prompt: input(), options });
	sessions.set(name, session);
	hear(session);
}

/** Passes on what the session says, in order, until it ends. */
async function hear(session: Session) {
	const ended = (error?: string) => {
		if (session.closed) return;
		sessions.delete(session.name);
		session.closed = true;
		session.wake?.();
		send({ ev: "ended", session: session.name, ...(error ? { error } : {}) });
	};
	try {
		for await (const message of session.query) {
			if (session.closed) return;
			try {
				await heard(session, message);
			} catch (err) {
				console.error(`[sidecar ${session.name}]`, err);
			}
		}
		ended();
	} catch (err: Json) {
		ended(String(err?.message ?? err));
	}
}

/** One message of the SDK's, as an event of the protocol. A helper's messages stay inside its tool. */
async function heard(session: Session, m: Json) {
	const say = (ev: string, fields: Json = {}) => send({ ev, session: session.name, ...fields });
	switch (m.type) {
		case "system":
			if (m.subtype === "init") say("init", { sessionId: m.session_id });
			else if (m.subtype === "status") say("status", { ...(m.status ? { status: m.status } : {}), ...(m.compact_result ? { compact: m.compact_result } : {}) });
			else if (m.subtype === "compact_boundary") say("compacted");
			else if (m.subtype === "local_command_output" && m.content) say("note", { text: String(m.content) });
			else if (m.subtype === "commands_changed") say("commands_changed");
			return;
		case "stream_event": {
			if (m.parent_tool_use_id) return;
			const e = m.event;
			if (e?.type === "message_start") say("speaking");
			else if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") say("delta", { field: "text", text: e.delta.text });
			else if (e?.type === "content_block_delta" && e.delta?.type === "thinking_delta") say("delta", { field: "thinking", text: e.delta.thinking });
			return;
		}
		case "assistant": {
			if (m.parent_tool_use_id) return;
			const blocks = (m.message?.content ?? []).map((b: Json) => (b.type === "text" ? { type: "text", text: b.text } : b.type === "thinking" ? { type: "thinking", thinking: b.thinking } : b.type === "tool_use" ? { type: "tool_use", id: b.id, name: b.name, input: b.input ?? {} } : null)).filter(Boolean);
			say("said", { blocks, ...(m.error ? { error: m.error } : {}) });
			return;
		}
		case "user": {
			if (m.isReplay && m.uuid) return say("read", { uuid: m.uuid });
			if (m.parent_tool_use_id || !Array.isArray(m.message?.content)) return;
			for (const block of m.message.content) {
				if (block.type !== "tool_result") continue;
				const content = typeof block.content === "string" ? block.content : (block.content ?? []).map((c: Json) => (c.type === "text" ? c.text : c.type === "image" ? "[a picture]" : "")).join("\n");
				say("tool_result", { use: block.tool_use_id, content, error: !!block.is_error });
			}
			return;
		}
		case "result":
			return say("result", { subtype: m.subtype, is_error: !!m.is_error, result: typeof m.result === "string" ? m.result : null, cost: typeof m.total_cost_usd === "number" ? m.total_cost_usd : null, usage: await reading(session) });
		case "rate_limit_event":
			return say("limit", { info: m.rate_limit_info ?? {} });
		case "auth_status":
			if (m.error) say("auth", { error: String(m.error) });
			return;
	}
}

/** How full the conversation's window is. */
async function reading(session: Session): Promise<Json> {
	try {
		const usage = await session.query.getContextUsage();
		return { used: usage.totalTokens ?? null, max: usage.maxTokens ?? null };
	} catch {
		return null;
	}
}

function close(session: Session) {
	if (session.closed) return;
	session.closed = true;
	sessions.delete(session.name);
	session.wake?.();
	try {
		session.query?.close();
	} catch {}
}

// ── stored sessions: reading one, forking one ─────────────────────────────────

let stored: Promise<unknown> = Promise.resolve();

/** The SDK reads an account's folder from this process's own environment: set for one call at a time. */
function within<T>(env: Json, run: () => Promise<T>): Promise<T> {
	const next = stored.then(async () => {
		const before = process.env.CLAUDE_CONFIG_DIR;
		if (env?.CLAUDE_CONFIG_DIR) process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
		try {
			return await run();
		} finally {
			if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = before;
		}
	});
	stored = next.catch(() => {});
	return next;
}

// ── what the Core asks ────────────────────────────────────────────────────────

async function run(m: Json): Promise<Json> {
	const need = (): Session => {
		const session = sessions.get(m.session);
		if (!session) throw new Error(`No session ${m.session} is open`);
		return session;
	};
	switch (m.do) {
		case "open":
			await open(String(m.session), m.options ?? {});
			return {};
		case "push": {
			const session = need();
			session.feed.push({ type: "user", message: { role: "user", content: m.text }, parent_tool_use_id: null, session_id: m.sessionId ?? "", origin: { kind: "human" }, uuid: m.uuid });
			session.wake?.();
			return {};
		}
		case "interrupt": {
			const session = sessions.get(m.session);
			if (!session) return {};
			// what the process has not read yet is taken back, so it does not start a turn after the stop
			session.feed.length = 0;
			try {
				await session.query.interrupt();
			} catch {}
			return {};
		}
		case "set_model":
			// back to Claude's own default: the SDK takes that as no model named
			await need().query.setModel(m.model === "default" ? undefined : m.model);
			return {};
		case "set_mode":
			await need().query.setPermissionMode(SDK_MODE[m.mode] ?? "acceptEdits");
			return {};
		case "set_effort":
			if (EFFORTS.includes(m.effort)) await need().query.applyFlagSettings?.({ effortLevel: m.effort });
			return {};
		case "close": {
			const session = sessions.get(m.session);
			if (session) close(session);
			return {};
		}
		case "models":
			return { models: await need().query.supportedModels() };
		case "commands":
			return { commands: await need().query.supportedCommands() };
		case "usage":
			return (await reading(need())) ?? { used: null, max: null };
		case "messages": {
			const loaded = await load();
			if (!loaded?.getSessionMessages) throw new Error("This needs the Claude Agent SDK");
			const messages = await within<Json[]>(m.env, () => loaded.getSessionMessages(m.sessionId, { dir: m.dir }));
			return { uuids: messages.map((one: Json) => one.uuid) };
		}
		case "fork": {
			const loaded = await load();
			if (!loaded?.forkSession) throw new Error("This needs the Claude Agent SDK");
			const fork = await within<Json>(m.env, () => loaded.forkSession(m.sessionId, { dir: m.dir, upToMessageId: m.upTo }));
			return { sessionId: fork.sessionId };
		}
		default:
			throw new Error(`The sidecar does not know "${m.do}"`);
	}
}

/** Requests for one session are done in the order they came; different sessions do not wait for each other. */
const lines = new Map<string, Promise<unknown>>();

function take(line: string) {
	let m: Json;
	try {
		m = JSON.parse(line);
	} catch {
		return;
	}
	if (m?.re !== undefined && m.do === undefined) {
		const then = asked.get(m.re);
		asked.delete(m.re);
		return then?.(m);
	}
	if (typeof m?.do !== "string") return;
	const key = typeof m.session === "string" ? m.session : "";
	const done = (lines.get(key) ?? Promise.resolve()).then(() => run(m)).then(
		(result) => send({ re: m.id, ok: true, ...result }),
		(err) => send({ re: m.id, ok: false, error: String(err?.message ?? err) }),
	);
	lines.set(key, done);
	done.then(() => lines.get(key) === done && lines.delete(key));
}

// ── the line to the Core ──────────────────────────────────────────────────────

const stdin = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
stdin.on("line", take);
// the Core closed its end (it stopped, or died): every session goes, and so does this program
stdin.on("close", () => {
	for (const session of [...sessions.values()]) close(session);
	setTimeout(() => process.exit(0), 50);
});
process.stdout.on("error", () => process.exit(0));
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
	process.on(signal, () => {
		for (const session of [...sessions.values()]) close(session);
		process.exit(0);
	});

send({ ev: "ready", protocol: 1, sdk: !!(await load()) });
