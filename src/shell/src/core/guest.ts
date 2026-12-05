// A guest's line (spec §8.1, §8.2): someone who opens a share's link in a browser has no Core of
// their own. The page is this same shell, on the web Core, asked for the one shared file; behind
// it is this transport, on the web Core's guest doors, in place of the person's own Core.
//
// The guest is an account on that web Core, made the first time with the name they give and kept
// in this browser. The link puts the account in the share; opening it gives one window on the
// shared file and a session that reaches that window and nothing else.
//
// A file of one's own home on Zimmo Cloud opens the same way (`/f/<file>`, spec §8.5): the
// browser is signed in to the account on the cloud's own pages, and that sign-in opens the file.

import type { Transport } from "./transport.ts";
import type { Boot, CoreError, CoreEvent, Mirror, WindowState } from "./types.ts";

/** The link's code, when this page was opened by a link (`/s/<code>`). */
export const guestCode = (): string | null => /^\/s\/([A-Za-z0-9]+)\/?$/.exec(location.pathname)?.[1] ?? null;

/** The file's id, when this page was opened on a file of one's home on Zimmo Cloud (`/f/<file>`). */
export const homeFile = (): string | null => /^\/f\/(f_[0-9a-f]{16})\/?$/.exec(location.pathname)?.[1] ?? null;

export interface GuestAccount {
	account: string;
	token: string;
	name: string;
}
export interface Link {
	name: string;
	owner: string;
	role: string;
}
export interface Opened {
	session: string;
	window: string;
	share: string;
	role: string;
	name: string;
	/** A file of an account's home, opened by someone signed in to the cloud. */
	home?: boolean;
	/** Whose file it is, when it is not one's own. */
	owner?: string | null;
}

const KEY = "zimmo.guest";
export function keptAccount(): GuestAccount | null {
	try {
		const kept = JSON.parse(localStorage.getItem(KEY) ?? "null") as GuestAccount | null;
		return kept?.account && kept.token ? kept : null;
	} catch {
		return null;
	}
}
export const forgetAccount = () => localStorage.removeItem(KEY);

type Answer<T> = T & { error?: CoreError };
async function ask<T>(door: string, body?: unknown, token?: string): Promise<Answer<T>> {
	const headers: Record<string, string> = { accept: "application/json" };
	if (token) headers.authorization = `Bearer ${token}`;
	if (body !== undefined) headers["content-type"] = "application/json";
	const res = await fetch(`/relay/${door}`, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });
	return res.json() as Promise<Answer<T>>;
}
const refused = (error: CoreError) => Object.assign(new Error(error.message), error);

/** What the link leads to: the file's name and whose it is. Refused when the link is no more. */
export async function readLink(code: string): Promise<Link> {
	const link = await ask<Link>(`link?code=${encodeURIComponent(code)}`);
	if (link.error) throw refused(link.error);
	return link;
}

/** Makes this browser's account on the web Core, under the name the guest gives. */
export async function join(name: string): Promise<GuestAccount> {
	const made = await ask<GuestAccount>("join", { name });
	if (made.error) throw refused(made.error);
	localStorage.setItem(KEY, JSON.stringify({ account: made.account, token: made.token, name: made.name }));
	return made;
}

/** Takes the link up as this account, and opens the shared file: a window, and the session that reaches it. */
export async function open(code: string, me: GuestAccount): Promise<Opened> {
	const share = await ask<{ id: string }>("accept", { code }, me.token);
	if (share.error) throw refused(share.error);
	const opened = await ask<Opened>("guest/open", { share: share.id }, me.token);
	if (opened.error) throw refused(opened.error);
	return opened;
}

/** Opens a file of one's home, or one shared with one's account, as whoever is signed in to the cloud in this browser. */
export async function openHome(id: string): Promise<Opened> {
	const res = await fetch("/cloud/api/files/open", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, credentials: "same-origin", body: JSON.stringify({ id }) });
	const opened = (await res.json()) as Answer<Opened>;
	if (opened.error) throw refused(opened.error);
	return opened;
}

/** The line of one open page, by its session. */
export function guestTransport(session: string): Transport {
	const at = (door: string) => `guest/${door}${door.includes("?") ? "&" : "?"}session=${session}`;
	const boot = async (): Promise<Boot> => {
		// the session is this page's login: it is over when the share ended or the guest was taken out
		const m = await ask<Mirror>(at("mirror")).catch(() => null);
		return { setup: false, signedIn: !!m && !m.error, person: null, away: null, wallpaper: "" };
	};
	return {
		boot,
		setup: async () => ({ error: { code: "no_capability", message: "A link opens one shared file" } }),
		login: async () => ({ error: { code: "no_capability", message: "A link opens one shared file" } }),
		logout: async () => undefined,
		mirror: () => ask<Mirror>(at("mirror")),
		state: (windowId) => ask<WindowState>(at(`state?window=${encodeURIComponent(windowId)}`)) as Promise<WindowState>,
		call: (tool, input) => ask(at("call"), { tool, input }) as Promise<{ ok: true; result: unknown } | { ok: false; error?: CoreError }>,
		events(cursor, on, trouble) {
			const source = new EventSource(`/relay/${at(`events?cursor=${cursor}`)}`);
			source.onmessage = (msg) => on(JSON.parse(msg.data as string) as CoreEvent);
			source.onerror = () => trouble();
			return () => source.close();
		},
		upload: async () => {
			throw Object.assign(new Error("From a link, files are not brought in"), { code: "no_capability" });
		},
	};
}
