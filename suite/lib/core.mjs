// A Core under test: started as a program of its own, reached only through its doors and through
// the files under its root (spec §11.4). Nothing here, or in any test, loads a Core's code.
//
//   ZIMMO_CORE_CMD    the command line that starts the Core (default: the reference build,
//                     `node <reference>/core/server.mjs`)
//   ZIMMO_CLOUD_CMD   the command line that starts Zimmo Cloud, for a Core started with
//                     ZIMMO_RELAY=1 (default: target/debug/zimmo-cloud; spec §11.7). `small: true`
//                     starts the desktop program's own small relay instead.
//   ZIMMO_CORE_CWD    where to run it (default: this project's root)
//   ZIMMO_SUITE_INSTALL  the install tree a Core serves (default: this project's root)
//   ZIMMO_SUITE_TMP   where the roots are made (default /tmp/zsuite)
//   ZIMMO_SUITE_VERBOSE  print the Core's own output when it is stopped
//
// What the Core is given, and what it must do with it, is in suite/README.md ("What a Core must
// provide for the suite"). In short: ZIMMO_ROOT (a fresh folder), ZIMMO_PORT=0 (it picks a port and
// writes it to <root>/.zimmo/core.json), ZIMMO_INSTALL (the tree whose shell/ and system/ it
// serves), ZIMMO_NO_WORKERS=1 (never start a model), and the few hooks a test asks for.
//
// The install tree a Core is given is a copy, private to the run. The suite asks Cores to do what
// they must refuse (write under /System, say), and a Core that wrongly did it would otherwise write
// into the tree every builder shares.
//
// Every Core started here is stopped and its root removed when its file's tests end, also when they
// fail, and once more when the process exits, so no process and no folder is left behind.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const SCRATCH = path.resolve(process.env.ZIMMO_SUITE_TMP ?? "/tmp/zsuite");
const INSTALL = path.resolve(process.env.ZIMMO_SUITE_INSTALL ?? PROJECT);
const COMMAND = process.env.ZIMMO_CORE_CMD ?? JSON.stringify(path.join(PROJECT, "target/debug/zimmod"));
const CLOUD_COMMAND = process.env.ZIMMO_CLOUD_CMD ?? JSON.stringify(path.join(PROJECT, "target/debug/zimmo-cloud"));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A command line as its words: spaces part them, quotes keep them together. */
export function words(line) {
	const out = [];
	for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? m[3]));
	return out;
}

const alive = new Set(); // every Core this process started and has not destroyed
const folders = new Set(); // every scratch folder this process made and has not removed

/** A fresh folder under the scratch place; removed with the Core it is given to, or at exit. */
export function scratch(prefix) {
	fs.mkdirSync(SCRATCH, { recursive: true });
	const dir = fs.mkdtempSync(path.join(SCRATCH, `${prefix}-`));
	folders.add(dir);
	return dir;
}

function remove(dir) {
	fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	folders.delete(dir);
}

let installCopy = null;

/**
 * This process's own copy of the install tree: its system/ (what a Core serves as /System, /lib and
 * /art) and its shell/ when one is built. Made at the first Core's start, removed at exit.
 */
function install() {
	if (installCopy) return installCopy;
	const dir = scratch("install");
	for (const part of ["system", "shell", "cloud"]) {
		const from = path.join(INSTALL, part);
		// a clone where the disk can make one, so the copy costs nothing
		if (fs.existsSync(from)) fs.cpSync(from, path.join(dir, part), { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
	}
	if (!fs.existsSync(path.join(dir, "system"))) throw new Error(`${INSTALL} is not an install tree: it has no system/ folder`);
	return (installCopy = dir);
}

export class Core {
	/**
	 * Starts a Core on a fresh root and waits until it answers.
	 * @param {{ env?: Record<string, string|null>, root?: string, small?: boolean }} options  `env`: hooks for this Core (null takes one away);
	 *   a Core with ZIMMO_RELAY=1 is Zimmo Cloud (zimmo-cloud), or with `small` the desktop's own small relay
	 */
	static async start({ env = {}, root, small = false } = {}) {
		const core = new Core(root ?? scratch("root"), env);
		core.small = small;
		alive.add(core);
		try {
			await core.#up();
		} catch (err) {
			await core.destroy();
			throw err;
		}
		return core;
	}

	constructor(root, env) {
		this.root = root;
		this.env = env;
		this.child = null;
		this.url = null;
		this.port = null;
		this.home = null; // the person's ZimmoOS home, "/Users/ana", once someone has set the account up
		this.lines = []; // what the Core wrote to its output
		this.extra = []; // folders that go when this Core goes
		this.streams = new Set(); // event streams open on it, closed when it goes
		this.install = null; // the install tree it serves, once it has started
	}

	async #up() {
		const cloud = this.env.ZIMMO_RELAY === "1" && !this.small && !process.env.ZIMMO_CORE_CMD?.includes("server.mjs");
		const [command, ...args] = words(cloud ? CLOUD_COMMAND : COMMAND);
		// only what the suite gives: a ZIMMO_ setting of whoever runs the suite never reaches the Core
		const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ZIMMO_")));
		const given = { ZIMMO_ROOT: this.root, ZIMMO_PORT: "0", ZIMMO_INSTALL: install(), ZIMMO_NO_WORKERS: "1", ZIMMO_CALLS_PER_SECOND: "10000", ...this.env };
		const env = { ...inherited, ...given };
		// null takes a setting away, also one the suite's own surroundings carry
		for (const [key, value] of Object.entries(given)) if (value === null || value === undefined) delete env[key];
		this.install = given.ZIMMO_INSTALL;
		const announce = path.join(this.root, ".zimmo", "core.json");
		fs.rmSync(announce, { force: true });
		// its own process group, so its backends go with it when it is stopped
		const child = spawn(command, args, { env, cwd: process.env.ZIMMO_CORE_CWD ?? PROJECT, detached: true, stdio: ["ignore", "pipe", "pipe"] });
		this.child = child;
		this.exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
		let failed = null;
		child.once("error", (err) => (failed = err));
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => this.lines.push(String(chunk)));
		let ended = null;
		this.exited.then((how) => (ended = how));

		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			if (failed) throw new Error(`The Core could not be started (${COMMAND}): ${failed.message}`);
			if (ended) throw new Error(`The Core ended at once (${COMMAND}), code ${ended.code}:\n${this.output()}`);
			try {
				const { port } = JSON.parse(fs.readFileSync(announce, "utf8"));
				const res = await fetch(`http://127.0.0.1:${port}/api/boot`, { signal: AbortSignal.timeout(2000) });
				if (res.ok) {
					await res.arrayBuffer();
					this.port = port;
					this.url = `http://127.0.0.1:${port}`;
					return;
				}
			} catch {}
			await sleep(25);
		}
		throw new Error(`The Core did not answer /api/boot within 30 seconds (${COMMAND}). It must write its port to <root>/.zimmo/core.json.\n${this.output()}`);
	}

	/** Stops the Core's process, and whatever it started. The root stays. */
	async stop() {
		const child = this.child;
		if (!child) return;
		this.child = null;
		this.url = null;
		const group = (signal) => {
			try {
				process.kill(-child.pid, signal);
			} catch {}
		};
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGTERM");
			// five seconds to end by itself, then it is made to
			const patience = setTimeout(() => group("SIGKILL"), 5000);
			await this.exited;
			clearTimeout(patience);
		}
		// a backend it left running is in its group
		group("SIGKILL");
		child.stdout.destroy();
		child.stderr.destroy();
		if (process.env.ZIMMO_SUITE_VERBOSE) console.error(this.output());
	}

	/** Stops and starts again on the same root: what a Core keeps must still be there. */
	async restart({ env } = {}) {
		await this.stop();
		if (env) this.env = { ...this.env, ...env };
		await this.#up();
	}

	/** Stops the Core and removes its root and the folders that came with it. */
	async destroy() {
		for (const stream of this.streams) stream.close();
		await this.stop();
		for (const dir of [this.root, ...this.extra]) remove(dir);
		alive.delete(this);
	}

	/** A scratch folder that is removed when this Core is destroyed. */
	scratch(prefix) {
		const dir = scratch(prefix);
		this.extra.push(dir);
		return dir;
	}

	output() {
		return this.lines.join("").trim();
	}

	// ── the files under the root: the person's folders are real folders (spec §4.1) ──

	/** The real file behind a ZimmoOS path of the person's: "~/Documents/a.md", "/Users/ana/Documents/a.md". */
	host(zpath) {
		if (!this.home) throw new Error("No account yet: the person's home is not known");
		const p = zpath === "~" || zpath.startsWith("~/") ? this.home + zpath.slice(1) : zpath;
		if (!p.startsWith("/Users/")) throw new Error(`${zpath} is not one of the person's files`);
		return path.join(this.root, p.slice("/Users/".length));
	}

	/** Writes a file straight to disk, as an editor or an agent's own tools would. */
	write(zpath, content) {
		const file = this.host(zpath);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
		return file;
	}

	read(zpath) {
		return fs.readFileSync(this.host(zpath), "utf8");
	}

	exists(zpath) {
		return fs.existsSync(this.host(zpath));
	}

	remove(zpath) {
		fs.rmSync(this.host(zpath), { recursive: true, force: true });
	}
}

// whatever a failed or interrupted run left: no process, no folder
process.on("exit", () => {
	for (const core of alive) {
		try {
			if (core.child) process.kill(-core.child.pid, "SIGKILL");
		} catch {}
	}
	for (const dir of folders) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => process.exit(130));
