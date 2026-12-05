// What the shell knows of sharing (spec §8): the shared files, with whom and in what role, the
// notes on them, who is there now, and whether the line to the web Core is up. It is asked of the
// Core (`share_list`) when the desktop starts and again whenever the Core says a share changed.

import { createSignal } from "solid-js";
import { call } from "../core/client.ts";
import type { Actor } from "../core/types.ts";

export interface Member {
	account: string;
	name: string;
	role: string;
	agents?: Record<string, string>;
}
export interface Note {
	id: string;
	path: string;
	text: string;
	by: { account: string; name: string };
	at: number;
	resolved?: { by: string; at: number };
}
export interface Share {
	id: string;
	path: string;
	name: string;
	role: "viewer" | "commenter" | "editor" | "owner";
	owner: { account: string; name: string };
	with: Member[];
	invites: Record<string, { role: string }>;
	link: { code: string; role: string } | null;
	notes: Note[];
	here: { who: { account: string; name: string; actor?: { id: string; name: string } | null }; state: unknown }[];
	relay: string;
	synced: boolean;
	ended: boolean;
	/** Private (spec §8.2): the web Core passes it on and cannot read it. */
	private?: boolean;
	/** A private share this ZimmoOS is not let into yet: there is no file here. */
	waiting?: boolean;
	/** An Owner's: members the web Core lists that were never invited, and so were handed no keys. */
	unproven?: { account: string; name: string }[];
}
/** Someone a file is shared with through Zimmo Cloud: the email or handle that was given, and the role. */
export interface Person {
	who: string;
	role: "viewer" | "editor";
}
export interface Sharing {
	shares: Share[];
	relay: { url: string; account: string; name: string } | null;
	connected: boolean;
	/** By account (spec §8.5): the person's own files, with who each is shared with. */
	byAccount: { path: string; people: Person[] }[];
	/** By account: the files other people shared with the person, where each is kept here. */
	withMe: { path: string; owner: { handle?: string | null; name?: string | null }; role: "viewer" | "editor" }[];
	/** The person's account on Zimmo Cloud, once this ZimmoOS is registered there. */
	account: { handle: string; name: string; email: string } | null;
	/** This ZimmoOS's standing with the cloud: none, waiting, registered, mismatch, refused, signedout. */
	cloud: string;
	/** The folders that sync: a file in one can be shared by account. */
	syncs: string[];
}

const NONE: Sharing = { shares: [], relay: null, connected: false, byAccount: [], withMe: [], account: null, cloud: "none", syncs: [] };
const [sharing, setSharing] = createSignal<Sharing>(NONE);
export { sharing };

let asking = 0;
/** Asks the Core again; the newest answer stands. */
export async function loadShares(): Promise<void> {
	const mine = ++asking;
	try {
		const got = (await call("share_list")) as unknown as Sharing;
		if (mine === asking && Array.isArray(got?.shares)) setSharing({ ...NONE, ...got });
	} catch {
		// a Core without sharing (the reference build): nothing is shared
	}
}

/** The share a file belongs to, while it lasts. */
export const shareOf = (file: string | undefined): Share | undefined => sharing().shares.find((s) => s.path === file && !s.ended);

/** Who a file of the person's own is shared with by account. */
export const peopleOf = (file: string | undefined): Person[] => sharing().byAccount.find((s) => s.path === file)?.people ?? [];
/** A file someone shared with the person by account. */
export const theirsOf = (file: string | undefined) => sharing().withMe.find((s) => s.path === file);
/** Can this file be shared by account from here? Only from a folder that syncs. */
export const syncsHere = (file: string | undefined): boolean => !!file && sharing().syncs.some((folder) => file.startsWith(`${folder}/`));

const COLOURS: [string, string][] = [["#7fd4ff", "#2a9df4"], ["#ffb36b", "#ff7a3d"], ["#7be0a4", "#2fb872"], ["#ff9ec4", "#f0508c"], ["#c9a7ff", "#8b5cf6"]];
/** A face for someone met through a share: their initial, on a colour that is always theirs. */
export function faceOf(account: string, name: string): Actor {
	let n = 0;
	for (const c of account) n = (n * 31 + c.charCodeAt(0)) >>> 0;
	return { id: `share.${account}`, kind: "person", name, avatar: { letter: (name[0] ?? "?").toUpperCase(), colors: COLOURS[n % COLOURS.length] as [string, string] } };
}

/** Someone met through a share, by the id their changes are credited to here (`share.<account>`). */
export function metActor(id: string): Actor | null {
	if (!id.startsWith("share.")) return null;
	const account = id.slice(6);
	for (const s of sharing().shares) {
		const member = s.with.find((m) => m.account === account) ?? (s.owner.account === account ? { account, name: s.owner.name } : null);
		if (member) return faceOf(account, member.name);
	}
	return null;
}
