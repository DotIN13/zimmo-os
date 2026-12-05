// The person, as a screen is to a Core: the /api doors behind the login cookie (docs/BUILD.md, "The
// doors"). What a test used to read out of a Core's memory it reads here instead, mostly from the
// mirror: the one answer that holds everything a shell needs to draw the desktop.
//
// Every tool call is checked against contracts/tools.json before it is sent, and every error that
// comes back against contracts/errors.json; `{ offContract: "why" }` lets a test send what the
// contract forbids, when the refusal is the thing being tested.

import assert from "node:assert/strict";
import { inputProblems, errorProblems } from "./contracts.mjs";
import { EventStream } from "./events.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Person {
	/** @param {import("./core.mjs").Core} core */
	constructor(core, { device } = {}) {
		this.core = core;
		this.device = device;
		this.cookie = null;
		this.token = null;
	}

	async #send(route, { method = "GET", body, headers = {}, raw = false } = {}) {
		const res = await fetch(this.core.url + route, {
			method,
			headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...(body !== undefined && !raw ? { "content-type": "application/json" } : {}), ...headers },
			body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
		});
		return res;
	}

	#keep(res) {
		const set = res.headers.get("set-cookie");
		const token = /zimmo_session=([^;]*)/.exec(set ?? "")?.[1];
		if (token) {
			this.token = token;
			this.cookie = `zimmo_session=${token}`;
		}
		return token ?? null;
	}

	// ── the account ────────────────────────────────────────────────────────────

	async boot() {
		return (await this.#send("/api/boot")).json();
	}

	/** First run: makes the account and logs this screen in. Returns `{ status, body }`. */
	async setup({ name, password, securityImage, ...more }) {
		const res = await this.#send("/api/setup", { method: "POST", body: { name, password, securityImage, device: this.device, ...more } });
		const body = await res.json();
		this.#keep(res);
		if (res.ok) this.core.home = (await this.mirror()).home;
		return { status: res.status, body };
	}

	/** Logs in. Returns `{ status, body, token }`; the token is null when the password was refused. */
	async login(password) {
		const res = await this.#send("/api/login", { method: "POST", body: { password, device: this.device } });
		const body = await res.json();
		if (body.error) assert.deepEqual(errorProblems(body.error), []);
		const token = res.ok ? this.#keep(res) : null;
		if (res.ok && !this.core.home) this.core.home = (await this.mirror()).home;
		return { status: res.status, body, token };
	}

	async logout() {
		const res = await this.#send("/api/logout", { method: "POST", body: {} });
		this.cookie = this.token = null;
		return res.status;
	}

	/** The person's own account: a new name, picture or password. Returns `{ status, body }`. */
	async account(patch) {
		const res = await this.#send("/api/person", { method: "POST", body: patch });
		return { status: res.status, body: await res.json() };
	}

	/**
	 * The keys door: with a body, one thing done to the key store (`{ do: "set", name, value, … }`);
	 * without, the store as Settings is shown it. Returns `{ status, body }`.
	 */
	async keys(body) {
		const res = await this.#send("/api/keys", body ? { method: "POST", body } : {});
		const out = await res.json();
		if (out.error) assert.deepEqual(errorProblems(out.error), []);
		return { status: res.status, body: out };
	}

	/**
	 * This ZimmoOS's account with Zimmo Cloud: with a body, one thing done (`{ do: "signin" | "signout"
	 * | "set" | "check" | "rename" }`); without, its standing. Returns `{ status, body }`.
	 */
	async cloud(body) {
		const res = await this.#send("/api/cloud", body ? { method: "POST", body } : {});
		const out = await res.json();
		if (out.error) assert.deepEqual(errorProblems(out.error), []);
		return { status: res.status, body: out };
	}

	// ── calls ──────────────────────────────────────────────────────────────────

	/** One tool call as the Core answers it: `{ ok: true, result }` or `{ ok: false, error }`. */
	async raw(tool, input = {}, { offContract } = {}) {
		if (!offContract) assert.deepEqual(inputProblems(tool, input), [], "the call does not fit contracts/tools.json");
		const res = await this.#send("/api/call", { method: "POST", body: { tool, input } });
		const out = await res.json();
		if (out.error && out.ok === undefined) return { ok: false, error: out.error, status: res.status };
		if (!out.ok) assert.deepEqual(errorProblems(out.error), []);
		return out;
	}

	/** A tool call's result, or `{ error }` as the Core gave it. */
	async call(tool, input = {}, options) {
		const out = await this.raw(tool, input, options);
		return out.ok ? out.result : { error: out.error };
	}

	// ── what the screen reads ──────────────────────────────────────────────────

	async mirror() {
		const res = await this.#send("/api/mirror");
		assert.equal(res.status, 200, "the mirror needs a login");
		return res.json();
	}

	/** A window's file state, as its frame is handed it. */
	async state(windowId) {
		return (await this.#send(`/api/state?window=${encodeURIComponent(windowId)}`)).json();
	}

	/** A file's bytes: the Response, so a test can read its status, headers and body. */
	file(zpath) {
		return this.#send(`/api/file?path=${encodeURIComponent(zpath)}`);
	}

	/** Uploads bytes into a folder. Returns `{ status, body }`; the body names the path it got. */
	async upload(dir, name, bytes) {
		const res = await this.#send(`/api/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`, { method: "POST", body: bytes, raw: true, headers: { "content-type": "application/octet-stream" } });
		return { status: res.status, body: await res.json() };
	}

	/** The event stream from `cursor` on (0: everything kept): see events.mjs. */
	events(options) {
		return new EventStream(this, options);
	}

	// ── read from the mirror ───────────────────────────────────────────────────

	async notices() {
		return (await this.mirror()).notifications;
	}

	/** The first notification that fits, waiting up to `ms` for it to appear. Undefined when none does. */
	async notice(fits, { ms = 0 } = {}) {
		const end = Date.now() + ms;
		for (;;) {
			const hit = (await this.notices()).find(fits);
			if (hit || Date.now() >= end) return hit;
			await sleep(20);
		}
	}

	/** A window or widget as the mirror shows it, with its frame's address. */
	async window(id) {
		const { desktop } = await this.mirror();
		return [...desktop.windows, ...desktop.widgets].find((w) => w.id === id);
	}

	/** The address of a window's frame: "/frame/<window>.<token>/". */
	async frame(id) {
		const w = await this.window(id);
		assert.ok(w, `the mirror shows no window ${id}`);
		return w.frame;
	}

	/** Fetches something under a window's frame: an app file, "@file", "@part/…", "backend/…". */
	async inFrame(id, rel, init) {
		return fetch(`${this.core.url}${await this.frame(id)}${rel}`, init);
	}

	/** A request through a window's egress proxy: its frame's "@net/<url>". */
	async through(id, url, init) {
		return fetch(`${this.core.url}${await this.frame(id)}@net/${encodeURIComponent(url)}`, init);
	}

	/** A socket through a window's frame: its "@ws/<url>", with one of the person's keys by name. */
	async socket(id, url, { key } = {}) {
		return new WebSocket(`${this.core.url.replace(/^http/, "ws")}${await this.frame(id)}@ws/${key ? `key:${key}/` : ""}${encodeURIComponent(url)}`);
	}

	/** An installed app as the mirror lists it. */
	async app(id) {
		return (await this.mirror()).apps.find((a) => a.id === id);
	}
}
