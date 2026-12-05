// The cloud's doors, as its own pages use them: `/cloud/api/…`, JSON both ways, the session in a
// cookie the page's scripts cannot read.

export interface User {
	id: string;
	email: string;
	handle: string;
	name: string;
	created: number;
	verified: boolean;
	pendingEmail: string | null;
}
export interface Install {
	id: string;
	name: string;
	created: number;
	seen: number | null;
}
/** A file of the account's home, or one shared with the account, as the files page lists it. */
export interface CloudFile {
	id: string;
	/** Where it is in its owner's home: "Documents/Trip.md". */
	path: string;
	size: number;
	changed: number;
	/** The install that last changed it, by its name; "browser" changes have none. */
	by: string | null;
	mime: string | null;
	app: string | null;
	role: "owner" | "editor" | "viewer";
	owner?: { handle: string | null; name: string | null };
	people?: { who: string; role: string }[];
}
export interface Usage {
	files: number;
	bytes: number;
	quota: number;
}
export interface Info {
	name: string;
	signup: "open" | "invite" | "closed";
	mail: boolean;
}

/** A refusal, in the cloud's own words. */
export class Refused extends Error {
	constructor(
		message: string,
		public status: number,
		public code: string,
	) {
		super(message);
	}
}

export async function ask<T>(method: string, door: string, body?: unknown): Promise<T> {
	const res = await fetch(`/cloud/api/${door}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
	const out = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
	if (!res.ok) throw new Refused(out.error?.message ?? "That did not work. Try again", res.status, out.error?.code ?? "internal");
	return out as T;
}

/**
 * What is sent in place of a password: PBKDF2-HMAC-SHA256 of it, salted with the email, 600,000
 * rounds, as hex. The password itself never leaves this page, and the cloud cannot turn the value
 * back into it. A ZimmoOS makes the same value when it registers.
 */
export async function derive(password: string, email: string): Promise<string> {
	if (!crypto.subtle) throw new Refused("This page needs a sealed line (https) to sign you in safely", 0, "invalid_state");
	const words = new TextEncoder();
	const key = await crypto.subtle.importKey("raw", words.encode(password), "PBKDF2", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: words.encode(`zimmo-cloud:${email.trim().toLowerCase()}`), iterations: 600_000 }, key, 256);
	return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
