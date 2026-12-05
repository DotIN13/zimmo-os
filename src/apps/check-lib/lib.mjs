// What every app's browser check uses: a Core started for the check (the Rust Core by default, on
// a new root with the example desktop), a real Chrome driven by Playwright (taken from the Decks
// app's folder, as docs/BUILD.md says), and small helpers to log in, call tools as the person,
// open a file in a window and reach into its frame.
//
//   ZIMMO_CORE_CMD   the Core's program (default: <project>/target/debug/zimmod)
//   ZIMMO_CLOUD_CMD  Zimmo Cloud's, for a Core given ZIMMO_RELAY=1 (default: <project>/target/debug/zimmo-cloud)
//   ZIMMO_INSTALL    the install tree it serves (default: the project's root)
//   DECKS_APP_DIR    where playwright is installed
//   HEADED=1         show the browser

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const decks = process.env.DECKS_APP_DIR ?? "/Users/dotin13/Documents/DotGit/dotty-programs/decks";
const { chromium } = createRequire(path.join(decks, "package.json"))("playwright");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Starts a Core on a port with the example desktop (Ana, password zimmo; `--example`, the checks'
 * fixture: a trip plan, two more agents, two small apps); stops it when `run` is over.
 */
export async function withCore({ port, scratch, env = {} }, run) {
	const root = path.join(scratch, `root-${port}`);
	fs.rmSync(root, { recursive: true, force: true });
	fs.mkdirSync(root, { recursive: true });
	// a Core with ZIMMO_RELAY is Zimmo Cloud, its own program (spec §11.7)
	const command = env.ZIMMO_RELAY === "1" ? (process.env.ZIMMO_CLOUD_CMD ?? path.join(PROJECT, "target/debug/zimmo-cloud")) : (process.env.ZIMMO_CORE_CMD ?? path.join(PROJECT, "target/debug/zimmod"));
	const child = spawn(command, ["--example"], { env: { ...process.env, ZIMMO_INSTALL: process.env.ZIMMO_INSTALL ?? PROJECT, ZIMMO_ROOT: root, ZIMMO_PORT: String(port), ZIMMO_NO_WORKERS: "1", ZIMMO_CALLS_PER_SECOND: "10000", ...env }, stdio: ["ignore", "pipe", "pipe"] });
	let log = "";
	child.stdout.on("data", (d) => (log += d));
	child.stderr.on("data", (d) => (log += d));
	const url = `http://127.0.0.1:${port}`;
	try {
		for (const end = Date.now() + 20_000; ; await sleep(120)) {
			if (child.exitCode !== null) throw new Error(`The Core on ${port} did not start:\n${log}`);
			if (await fetch(`${url}/api/boot`).then((r) => r.ok, () => false)) break;
			if (Date.now() > end) throw new Error(`The Core on ${port} did not answer:\n${log}`);
		}
		return await run({ url, root, log: () => log });
	} finally {
		child.kill("SIGTERM");
		await new Promise((resolve) => (child.exitCode !== null ? resolve() : (child.once("exit", resolve), setTimeout(() => (child.kill("SIGKILL"), resolve()), 3000))));
	}
}

export async function withBrowser(run) {
	const browser = await chromium.launch({ channel: "chrome", headless: !process.env.HEADED });
	try {
		return await run(browser);
	} finally {
		await browser.close();
	}
}

/** One screen: a page logged in as the example person, with what goes wrong in its console kept. */
export async function screen(browser, url, { width = 1400, height = 900, dark = false } = {}) {
	const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: dark ? "dark" : "light", permissions: ["clipboard-read", "clipboard-write"] });
	const page = await context.newPage();
	const problems = [];
	page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text().slice(0, 300)}`));
	page.on("pageerror", (e) => problems.push(`pageerror: ${e.message.slice(0, 300)}`));
	await page.request.post(`${url}/api/login`, { data: { password: "zimmo" }, headers: { origin: url } });
	const call = async (tool, input = {}) => {
		const out = await (await page.request.post(`${url}/api/call`, { data: { tool, input }, headers: { origin: url } })).json();
		if (!out.ok) throw Object.assign(new Error(`${tool}: ${out.error?.message}`), out.error);
		return out.result;
	};
	const mirror = async () => (await page.request.get(`${url}/api/mirror`)).json();
	return { page, context, problems, call, mirror, url };
}

/** Closes every window, so a check starts on a bare desktop. */
export async function bare(s) {
	for (const w of (await s.mirror()).desktop.windows) await s.call("window_close", { id: w.id });
}

/** The frame of a window, once its app has loaded. */
export async function frameOf(page, windowId, ready = "body") {
	for (const end = Date.now() + 15_000; Date.now() < end; await sleep(80)) {
		const frame = page.frames().find((f) => f.url().includes(`/frame/${windowId}.`));
		if (frame && (await frame.locator(ready).count().catch(() => 0))) return frame;
	}
	throw new Error(`The window ${windowId} did not load its app`);
}

/** Waits until `read` (run in the page or frame) is truthy. */
export async function until(target, read, arg, ms = 8000) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await target.evaluate(read, arg).catch(() => false)) return true;
	return false;
}

/** Waits until a function of this script's own is truthy. A read that throws (a frame that was
 *  reloaded while it was read) counts as not yet, as in until(). */
export async function soon(read, ms = 8000) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
		const got = await Promise.resolve().then(read).catch(() => false);
		if (got) return got;
	}
	return false;
}

let failed = 0;
let held = 0;
/** One thing checked: said, and counted when it does not hold. */
export function check(name, ok, detail = "") {
	if (ok) held++;
	else failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  (${String(detail).slice(0, 300)})` : ""}`);
	return ok;
}

export function done() {
	console.log(failed ? `\n${failed} failed, ${held} held` : `\nall ${held} held`);
	process.exitCode = failed ? 1 : 0;
}
