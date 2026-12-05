// Zimmo Cloud, as a browser and as a ZimmoOS meet it: the doors under /cloud/api (spec §8.5).
//
// A `Browser` keeps its cookies as a browser would and says which address it comes from (the
// cloud believes a proxy on its own machine about that, which is how the suite is many callers).
// The password never goes to the cloud: `derive` makes what goes in its place, as the cloud's own
// page does. Mails are read from the cloud's log (`.zimmo/mail.jsonl`), where a cloud with no
// mail sender writes them.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** What is sent in place of a password: PBKDF2-HMAC-SHA256, salted with the email, 600,000 rounds. */
export function derive(password, email) {
	return crypto.pbkdf2Sync(password, `zimmo-cloud:${email.trim().toLowerCase()}`, 600_000, 32, "sha256").toString("hex");
}

let nth = 10;

export class Browser {
	/** @param {import("./core.mjs").Core} cloud */
	constructor(cloud, { from } = {}) {
		this.cloud = cloud;
		this.from = from ?? `203.0.113.${nth++}`;
		this.cookies = new Map();
		this.set = []; // every Set-Cookie it was sent, as written
	}

	async ask(method, door, body, { headers = {} } = {}) {
		const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
		const res = await fetch(`${this.cloud.url}/cloud/api/${door}`, {
			method,
			headers: { "x-forwarded-for": this.from, ...(cookie ? { cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		for (const line of res.headers.getSetCookie()) {
			this.set.push(line);
			const [pair] = line.split(";");
			const at = pair.indexOf("=");
			const [name, value] = [pair.slice(0, at), pair.slice(at + 1)];
			if (value === "" || /Max-Age=0/.test(line)) this.cookies.delete(name);
			else this.cookies.set(name, value);
		}
		const text = await res.text();
		let out;
		try {
			out = JSON.parse(text);
		} catch {
			out = { text };
		}
		return { status: res.status, body: out, headers: res.headers };
	}
	get = (door) => this.ask("GET", door);
	post = (door, body = {}, more) => this.ask("POST", door, body, more);
	patch = (door, body) => this.ask("PATCH", door, body);
	del = (door, body = {}) => this.ask("DELETE", door, body);

	register(email, password, more = {}) {
		return this.post("auth/register", { email, auth: derive(password, email), ...more });
	}
	login(email, password, more = {}) {
		return this.post("auth/login", { email, auth: derive(password, email), ...more });
	}
	async me() {
		return (await this.get("me")).body.user;
	}
}

/** Every mail the cloud wrote to its log, oldest first: `{ at, to, subject, text }`. */
export function mails(cloud, to) {
	const file = path.join(cloud.root, ".zimmo/mail.jsonl");
	if (!fs.existsSync(file)) return [];
	const all = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
	return to ? all.filter((m) => m.to === to) : all;
}

/** The token in the newest mail to an address whose link is of a kind: "verify" or "reset". */
export function tokenFor(cloud, to, page) {
	const mail = mails(cloud, to).findLast((m) => m.text.includes(`/cloud/${page}?token=`));
	return mail ? decodeURIComponent(new RegExp(`/cloud/${page}\\?token=(\\S+)`).exec(mail.text)[1]) : null;
}
