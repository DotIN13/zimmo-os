// What every check uses: a real Chrome driven by Playwright (taken from the Decks app's folder,
// as docs/BUILD.md says), a Core to talk to, and small helpers to log in, call tools as the
// person, and keep screenshots.
//
//   DECKS_APP_DIR   where playwright is installed
//   ZIMMO_URL       the Core serving this build (default http://127.0.0.1:4650)
//   ZSHELL_OUT      where screenshots go (default /tmp/zshell/shots)

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const decks = process.env.DECKS_APP_DIR ?? "/Users/dotin13/Documents/DotGit/dotty-programs/decks";
const { chromium } = createRequire(path.join(decks, "package.json"))("playwright");

export const URL_NEW = process.env.ZIMMO_URL ?? "http://127.0.0.1:4650";
export const OUT = process.env.ZSHELL_OUT ?? "/tmp/zshell/shots";
fs.mkdirSync(OUT, { recursive: true });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── a Core for a check ──────────────────────────────────────────────────────

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRATCH = process.env.ZSHELL_SCRATCH ?? "/tmp/zshell";

/** The install tree the checks' Cores serve: this project's own (its shell, apps and art), or ZIMMO_INSTALL. */
export function install() {
	return process.env.ZIMMO_INSTALL ?? path.resolve(here, "../../..");
}

/**
 * Starts a Core (ZIMMO_CORE_CMD, or this project's target/debug/zimmod) on one of the shell
 * builder's ports, on a new root with the example desktop (Ana, password zimmo), and stops it when
 * `run` is over.
 *   fake: true        its agents follow a script (the suite's stand-in for Claude) instead of a model
 *   workers: true     its agents are real (ZIMMO_NO_WORKERS unset): only for the one Haiku check
 *   demo: false       no account yet: the shell shows first run
 */
export async function withCore({ port, fake = false, workers = false, demo = true }, run) {
	const root = path.join(SCRATCH, `root-${port}`);
	fs.rmSync(root, { recursive: true, force: true });
	fs.mkdirSync(root, { recursive: true });
	const env = { ...process.env, ZIMMO_ROOT: root, ZIMMO_PORT: String(port) };
	env.ZIMMO_INSTALL = install();
	if (!workers) env.ZIMMO_NO_WORKERS = "1";
	else delete env.ZIMMO_NO_WORKERS;
	const own = process.env.ZIMMO_CORE_CMD ?? path.resolve(here, "../../../target/debug/zimmod");
	if (fake) Object.assign(env, standIns(root));
	for (const key of Object.keys(env)) if (env[key] === "") delete env[key];
	// (the example desktop is the Core's fixture flag; `--demo` there is a new, nearly empty desktop)
	const child = spawn(own, demo ? ["--example"] : [], { env, stdio: ["ignore", "pipe", "pipe"] });
	let log = "";
	child.stdout.on("data", (d) => (log += d));
	child.stderr.on("data", (d) => (log += d));
	const url = `http://127.0.0.1:${port}`;
	try {
		for (const end = Date.now() + 15_000; ; await sleep(150)) {
			if (child.exitCode !== null) throw new Error(`The Core on ${port} did not start:\n${log}`);
			const up = await fetch(`${url}/api/boot`).then((r) => r.ok, () => false);
			if (up) break;
			if (Date.now() > end) throw new Error(`The Core on ${port} did not answer:\n${log}`);
		}
		return await run(url, { root, log: () => log });
	} finally {
		child.kill("SIGTERM");
		await new Promise((resolve) => (child.exitCode !== null ? resolve() : (child.once("exit", resolve), setTimeout(() => (child.kill("SIGKILL"), resolve()), 3000))));
	}
}

/**
 * What makes the Rust Core's agents follow a script instead of a model: the stand-in sidecar and
 * the stand-in `claude` of the suite (docs/SIDECAR.md), with a behaviour chosen by a message's
 * first word.
 */
function standIns(root) {
	const project = path.resolve(here, "../../..");
	const script = path.join(root, "..", `script-${path.basename(root)}.json`);
	const answer = "Here is **what I found**, in three parts.\n\n## The plan\n\n1. Book the *morning* flight\n2. Keep the hotel in Alfama\n3. Compare dinner places\n\n- a bullet with `code` in it\n- and a link: https://example.com/trams\n\n| Place | Price |\n|---|---:|\n| Taberna | 24 |\n| Cervejaria | 31 |\n\n```js\nconst tram = 28;\n```\n\n> A quote, to end with.";
	const question = (multiSelect) => ({ questions: [{ question: "Which colour should the sticker be?", header: "Colour", multiSelect, options: [{ label: "Yellow", description: "The classic" }, { label: "Mint", description: "Cool and calm" }, { label: "Pink", description: "Loud" }] }] });
	const long = [];
	for (let i = 0; i < 60; i++) long.push({ sleep: 250 }, { step: true });
	const rules = [
		{ match: "^\\s*stream\\b", do: [{ think: "The person wants a formed answer. I will write it in parts." }, { say: answer, slow: 45 }] },
		{ match: "^\\s*tool\\b", do: [{ tool: "Bash", input: { command: "seq 1 6000", description: "Count to six thousand" }, run: { lines: 6000, each: "line " } }, { say: "Counted." }] },
		{ match: "^\\s*ask\\b", do: [{ tool: "AskUserQuestion", input: question(false), run: { output: "{answers}" }, as: "asked" }, { say: "Noted: an answer" }] },
		{ match: "^\\s*pick\\b", do: [{ tool: "AskUserQuestion", input: question(true), run: { output: "{answers}" }, as: "asked" }, { say: "Noted: an answer" }] },
		{ match: "^\\s*plan\\b", do: [{ tool: "ExitPlanMode", input: { plan: "## The plan\n\n1. Make a sticker\n2. Put it on the desktop" }, as: "plan" }, { if: { error: "plan" }, then: [{ say: "I will keep planning." }], else: [{ say: "Going ahead with the plan." }] }] },
		{ match: "^\\s*write\\b", do: [{ tool: "Write", input: { file_path: "{cwd}/note.txt", content: "A note." }, run: { write: { file: "{cwd}/note.txt", content: "A note." }, output: "written" }, as: "wrote" }, { if: { error: "wrote" }, then: [{ say: "I was not allowed to write it." }], else: [{ say: "Written." }] }] },
		{ match: "^\\s*long\\b", do: [...long, { say: "Done after a long while. I read: {read}" }] },
	];
	fs.writeFileSync(script, JSON.stringify({ rules }));
	const env = { ZIMMO_SIDECAR_CMD: `node ${JSON.stringify(path.join(project, "suite/fake/sidecar.mjs"))}`, ZIMMO_FAKE_SCRIPT: script, ZIMMO_CLAUDE_PATH: path.join(project, "suite/fake/claude.mjs"), ZIMMO_CALLS_PER_SECOND: "10000", ZIMMO_NO_WORKERS: "", CLAUDE_CONFIG_DIR: "", CLAUDE_SECURESTORAGE_CONFIG_DIR: "", ANTHROPIC_API_KEY: "" };
	return env;
}

/** A browser, closed when `run` is over. */
export async function withBrowser(run) {
	const browser = await chromium.launch({ channel: "chrome", headless: process.env.HEADED ? false : true });
	try {
		return await run(browser);
	} finally {
		await browser.close();
	}
}

/** A page on a Core, with what it says to the console kept. `problems` are errors and Solid's diagnostics. */
export async function openPage(browser, url, { width = 1600, height = 1000, dark = false, mobile = false } = {}) {
	const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: dark ? "dark" : "light", hasTouch: mobile, isMobile: mobile });
	const page = await context.newPage();
	const said = [];
	const problems = [];
	page.on("console", (m) => {
		const text = m.text();
		said.push(`${m.type()}: ${text}`);
		if (text.startsWith("FOCUSTRACE")) console.log("     " + text);
		// (an error is kept with the page that said it: a window's page is not the desktop's)
		const from = (m.location()?.url ?? "").replace(/^https?:\/\/[^/]+/, "").replace(/[?#].*$/, "");
		if (m.type() === "error" || /^\[[A-Z_]{6,}\]/.test(text)) problems.push(`${m.type()}: ${text}${from && from !== "/" ? ` [${from}]` : ""}`);
	});
	page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
	if (process.env.FOCUS_TRACE)
		await context.addInitScript(() => {
			const f = HTMLElement.prototype.focus;
			HTMLElement.prototype.focus = function (...a) {
				if (self !== top && !document.hasFocus() && !navigator.userActivation?.isActive) console.log(`FOCUSTRACE ${document.title} ${this.id || this.className} ${new Error().stack.split("\n").slice(2, 5).join(" < ")}`);
				return f.apply(this, a);
			};
		});
	await page.goto(url, { waitUntil: "load" });
	return { page, context, said, problems, url };
}

/** Logs in as the example person and waits for the desktop (or the phone's column). */
export async function login(page, password = "zimmo") {
	const field = page.locator(".login-field input");
	await field.waitFor({ timeout: 10_000 });
	await field.fill(password);
	await field.press("Enter");
	await page.locator(".desk, .phone").first().waitFor({ timeout: 10_000 });
	await sleep(1600); // the entrance has played
}

/** One tool call as the person, through the page's own session. */
export const call = (page, tool, input = {}) =>
	page.evaluate(
		async ([tool, input]) => {
			const res = await fetch("/api/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool, input }) });
			return res.json();
		},
		[tool, input],
	);

export const mirror = (page) => page.evaluate(async () => (await fetch("/api/mirror")).json());

export async function shot(page, name) {
	const file = path.join(OUT, `${name}.png`);
	await page.screenshot({ path: file });
	return file;
}

/** Waits until `read` (run in the page) answers something true. */
export const until = async (page, read, arg, ms = 8000) => {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) if (await page.evaluate(read, arg)) return true;
	return false;
};

/** Drags with the mouse from one point to another, in steps, as a hand does. */
export async function drag(page, from, to, steps = 8) {
	// Small steps at a hand's pace. What is dragged follows the pointer between two steps, so the
	// pointer stays on it: a move made by this script that lands on a window's frame goes to that
	// frame, where a real hand's move would still go to what it holds.
	const far = Math.hypot(to.x - from.x, to.y - from.y);
	const n = Math.max(steps, Math.ceil(far / 10));
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await sleep(30);
	for (let i = 1; i <= n; i++) {
		await page.mouse.move(from.x + ((to.x - from.x) * i) / n, from.y + ((to.y - from.y) * i) / n);
		await sleep(18);
	}
	await page.mouse.up();
}

/** The middle of an element on screen. */
export const middle = async (locator) => {
	const box = await locator.boundingBox();
	return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

let failed = 0;
/** One thing checked: said, and counted when it does not hold. */
export function check(name, ok, detail = "") {
	if (!ok) failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);
	return ok;
}
export const done = () => {
	console.log(failed ? `\n${failed} failed` : "\nall held");
	process.exitCode = failed ? 1 : 0;
};
