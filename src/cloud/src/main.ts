// Zimmo Cloud's own pages: signing in, making an account, the links its mails carry, the files
// of the account and those shared with it, and the account page. One small app for every address
// under /cloud/; which page is shown follows the address and whether anyone is signed in.
//
// A file is opened at /f/<file>: that page is ZimmoOS's own shell, showing the one file in its
// app (the Core's guest.rs). Here the files are only listed, and handed out to keep.
//
// The password never leaves the page: what the cloud is sent is made from it here (api.ts).

import "./cloud.css";
import { ask, derive, Refused, type CloudFile, type Info, type Install, type Usage, type User } from "./api.ts";
import { ago, field, h, say } from "./dom.ts";

const app = document.getElementById("app")!;
let info: Info = { name: "Zimmo Cloud", signup: "open", mail: false };
let me: User | null = null;

const fail = (err: unknown) => say(err instanceof Error ? err.message : "That did not work. Try again");
const go = (path: string) => {
	history.pushState(null, "", path);
	void draw();
};

/** Runs what a button asks, with the button resting while it runs: a slow answer is not asked twice. */
async function busy(button: HTMLButtonElement, work: () => Promise<void>) {
	if (button.disabled) return;
	button.disabled = true;
	try {
		await work();
	} catch (err) {
		fail(err);
	} finally {
		button.disabled = false;
	}
}

/** A form: its button is the one Enter presses, from any of its fields. */
function form(fields: HTMLElement[], button: HTMLButtonElement, more: (Node | null)[] = []): HTMLFormElement {
	const run = button.onclick;
	button.onclick = null;
	button.type = "submit";
	const f = h("form", { class: "card", novalidate: true }, ...fields, button, ...more);
	f.addEventListener("submit", (e) => {
		e.preventDefault();
		run?.call(button, new PointerEvent("click"));
	});
	return f;
}

function frame(title: string, ...body: (Node | null)[]) {
	document.title = `${title}, ${info.name}`;
	app.replaceChildren(
		h(
			"header",
			{ class: "bar" },
			h("a", { class: "name", href: "/cloud/", onclick: (e: Event) => (e.preventDefault(), go("/cloud/")) }, info.name),
			me ? h("nav", { "aria-label": "Your cloud" }, ...PAGES.map(([page, words]) => h("a", { href: `/cloud/${page}`, id: `to-${page}`, "aria-current": pageNow().split("/")[0] === page ? "page" : null, onclick: (e: Event) => (e.preventDefault(), go(`/cloud/${page}`)) }, words))) : null,
			me ? h("span", { class: "who" }, h("span", { class: "face", "aria-hidden": "true" }, (me.name[0] ?? "?").toUpperCase()), h("span", { id: "who-name" }, me.name), h("button", { type: "button", class: "plain", id: "sign-out", onclick: signOut }, "Sign out")) : null,
		),
		h("main", {}, ...body),
	);
}

/** The pages of someone signed in, as the bar names them. */
const PAGES: [string, string][] = [
	["files", "Files"],
	["shared", "Shared with me"],
	["account", "Account"],
];
const pageNow = () => decodeURIComponent(location.pathname.replace(/^\/cloud\/?/, "").replace(/\/$/, ""));

/** Where signing in leads: a file that was asked for before anyone was signed in, else the files. */
function arrive() {
	const next = new URLSearchParams(location.search).get("next") ?? "";
	if (/^\/f\/f_[0-9a-f]{16}$/.test(next)) return void location.assign(next);
	go("/cloud/files");
}

async function signOut() {
	await ask("POST", "auth/logout", {}).catch(() => {});
	me = null;
	go("/cloud/");
}

// ── signing in, and making an account ────────────────────────────────────────

function signIn(making: boolean) {
	const email = field("Email", { type: "email", id: "email", autocomplete: "username", required: true });
	const password = field("Password", { type: "password", id: "password", autocomplete: making ? "new-password" : "current-password", required: true });
	const name = field("Your name", { type: "text", id: "name", autocomplete: "name", maxLength: 60 });
	const invite = field("Invitation code", { type: "text", id: "invite", autocomplete: "off" });
	const button = h("button", { type: "button", class: "go", id: "submit" }, making ? "Create account" : "Sign in");
	button.onclick = () =>
		busy(button, async () => {
			const address = email.input.value.trim();
			if (!address.includes("@")) return say("Type your email");
			if (making && password.input.value.length < 8) return say("The password needs at least 8 characters");
			if (!password.input.value) return say("Type your password");
			const auth = await derive(password.input.value, address);
			const out = making ? await ask<{ user: User }>("POST", "auth/register", { email: address, name: name.input.value, auth, invite: invite.input.value || undefined }) : await ask<{ user: User }>("POST", "auth/login", { email: address, auth });
			me = out.user;
			if (!making) return arrive();
			go("/cloud/account");
			say(info.mail ? "A mail is on its way to confirm your address" : "Your account is made");
		});
	const closed = making && info.signup === "closed";
	frame(
		making ? "Create an account" : "Sign in",
		h("h1", {}, making ? "Create your account" : `Sign in to ${info.name}`),
		closed
			? h("p", { class: "card note", id: "closed" }, `Sign-up is closed on this ${info.name}.`)
			: form([...(making ? [name.row] : []), email.row, password.row, ...(making && info.signup === "invite" ? [invite.row] : [])], button, [making ? h("p", { class: "hint" }, "Your password is not sent. What the cloud keeps cannot be turned back into it.") : null]),
		h(
			"p",
			{ class: "links" },
			making ? h("a", { href: "/cloud/", id: "to-sign-in", onclick: (e: Event) => (e.preventDefault(), go("/cloud/")) }, "I have an account") : h("a", { href: "/cloud/new", id: "to-new", onclick: (e: Event) => (e.preventDefault(), go("/cloud/new")) }, "Create an account"),
			making ? null : h("a", { href: "/cloud/forgot", id: "to-forgot", onclick: (e: Event) => (e.preventDefault(), go("/cloud/forgot")) }, "Forgot your password?"),
		),
	);
	(making ? name.input : email.input).focus();
}

function forgot() {
	const email = field("Email", { type: "email", id: "email", autocomplete: "username" });
	const button = h("button", { type: "button", class: "go", id: "submit" }, "Send the link");
	button.onclick = () =>
		busy(button, async () => {
			if (!email.input.value.includes("@")) return say("Type your email");
			await ask("POST", "auth/forgot", { email: email.input.value.trim() });
			frame("Reset your password", h("h1", {}, "Look in your mailbox"), h("p", { class: "card note", id: "sent" }, "If that address has an account, a link to choose a new password is on its way. It is good for an hour."));
		});
	frame("Reset your password", h("h1", {}, "Reset your password"), form([email.row], button, [h("p", { class: "hint" }, "A link is sent to the address. Using it signs every browser and every ZimmoOS out of the account.")]), h("p", { class: "links" }, h("a", { href: "/cloud/", onclick: (e: Event) => (e.preventDefault(), go("/cloud/")) }, "Back to sign in")));
	email.input.focus();
}

/** A link from a mail is read once and taken out of the address, so it is not left in the history. */
function tokenFromAddress(): string {
	const token = new URLSearchParams(location.search).get("token") ?? "";
	if (token) history.replaceState(null, "", location.pathname);
	return token;
}

async function reset() {
	const token = tokenFromAddress();
	let email: string;
	try {
		email = (await ask<{ email: string }>("GET", `auth/reset?token=${encodeURIComponent(token)}`)).email;
	} catch (err) {
		return frame("Reset your password", h("h1", {}, "This link is no longer good"), h("p", { class: "card note", id: "gone" }, err instanceof Refused ? err.message : "Ask for a new one."), h("p", { class: "links" }, h("a", { href: "/cloud/forgot", onclick: (e: Event) => (e.preventDefault(), go("/cloud/forgot")) }, "Ask for a new link")));
	}
	const password = field("New password", { type: "password", id: "password", autocomplete: "new-password" });
	const again = field("New password again", { type: "password", id: "again", autocomplete: "new-password" });
	const button = h("button", { type: "button", class: "go", id: "submit" }, "Set the password");
	button.onclick = () =>
		busy(button, async () => {
			if (password.input.value.length < 8) return say("The password needs at least 8 characters");
			if (password.input.value !== again.input.value) return say("The two passwords are not the same");
			me = (await ask<{ user: User }>("POST", "auth/reset", { token, auth: await derive(password.input.value, email) })).user;
			go("/cloud/account");
			say("Your password is changed. Everything else was signed out");
		});
	frame("Reset your password", h("h1", {}, "Choose a new password"), form([h("p", { class: "hint", id: "for" }, `For ${email}`), password.row, again.row], button));
	password.input.focus();
}

async function verify() {
	const token = tokenFromAddress();
	try {
		const out = await ask<{ user: User }>("POST", "auth/verify", { token });
		if (me) me = (await ask<{ user: User | null }>("GET", "me")).user;
		frame("Confirmed", h("h1", {}, "Your address is confirmed"), h("p", { class: "card note", id: "confirmed" }, `${out.user.email} is the address of your account.`), h("p", { class: "links" }, h("a", { href: me ? "/cloud/account" : "/cloud/", onclick: (e: Event) => (e.preventDefault(), go(me ? "/cloud/account" : "/cloud/")) }, me ? "To your account" : "Sign in")));
	} catch (err) {
		frame("Confirm your address", h("h1", {}, "This link is no longer good"), h("p", { class: "card note", id: "gone" }, err instanceof Refused ? err.message : "Ask for a new one from your account page."), h("p", { class: "links" }, h("a", { href: "/cloud/account", onclick: (e: Event) => (e.preventDefault(), go("/cloud/account")) }, "To your account")));
	}
}

// ── the account page ─────────────────────────────────────────────────────────

/** Which of the page's small forms is open: one at a time. */
let open: "password" | "email" | "delete" | null = null;
let removing: string | null = null;

function row(label: string, hint: string | null, ...controls: (Node | null)[]) {
	return h("div", { class: "row" }, h("span", { class: "what" }, h("span", {}, label), hint ? h("small", {}, hint) : null), h("span", { class: "controls" }, ...controls));
}
const plain = (id: string, words: string, run: (button: HTMLButtonElement) => void, more: Record<string, unknown> = {}) => {
	const b = h("button", { type: "button", class: "plain", id, ...more }, words);
	b.onclick = () => run(b);
	return b;
};

/** The installs as last read: opening one of the page's small forms does not ask for them again. */
let installs: Install[] = [];

async function account(fresh = true) {
	const user = me!;
	if (fresh) {
		try {
			installs = (await ask<{ installs: Install[] }>("GET", "installs")).installs;
		} catch (err) {
			fail(err);
		}
	}
	const again = () => void account(false);
	const patch = async (body: Record<string, string>, words: string) => {
		me = (await ask<{ user: User }>("PATCH", "me", body)).user;
		say(words);
		again();
	};

	const name = h("input", { type: "text", id: "name", value: user.name, maxLength: 60, "aria-label": "Your name", autocomplete: "name" });
	name.onchange = () => name.value.trim() && name.value.trim() !== user.name && void patch({ name: name.value.trim() }, "Your name is changed").catch((e) => (fail(e), again()));
	const handle = h("input", { type: "text", id: "handle", value: user.handle, maxLength: 30, "aria-label": "Your handle", autocomplete: "off", spellcheck: false });
	handle.onchange = () => handle.value.trim() !== user.handle && void patch({ handle: handle.value.trim().toLowerCase() }, "Your handle is changed").catch((e) => (fail(e), again()));

	// the password again, for what must not be done by whoever finds this browser signed in
	const current = field("Your password", { type: "password", id: "current", autocomplete: "current-password" });
	const next = field("New password", { type: "password", id: "next", autocomplete: "new-password" });
	const email = field("New email", { type: "email", id: "new-email", autocomplete: "email" });
	const sure = h("button", { type: "button", class: open === "delete" ? "go red" : "go", id: "confirm" }, open === "password" ? "Change password" : open === "email" ? "Send the confirming mail" : "Delete my account");
	sure.onclick = () =>
		busy(sure, async () => {
			if (!current.input.value) return say("Type your password");
			const auth = await derive(current.input.value, user.email);
			if (open === "password") {
				if (next.input.value.length < 8) return say("The new password needs at least 8 characters");
				await ask("POST", "me/password", { current: auth, next: await derive(next.input.value, user.email) });
				say("Your password is changed. Other browsers and every ZimmoOS sign in again");
			} else if (open === "email") {
				const address = email.input.value.trim().toLowerCase();
				if (!address.includes("@")) return say("Type the new email");
				await ask("POST", "me/email", { auth, email: address, next: await derive(current.input.value, address) });
				me = (await ask<{ user: User }>("GET", "me")).user;
				say(`A mail is on its way to ${address}. The change is made when its link is opened`);
			} else {
				await ask("DELETE", "me", { auth });
				me = null;
				open = null;
				go("/cloud/");
				return say("Your account is deleted");
			}
			open = null;
			again();
		});
	const sheet = open
		? form(
				[
					h("p", { class: "hint", id: "sheet-says" }, open === "password" ? "Other browsers, and every ZimmoOS, sign in again afterwards." : open === "email" ? "The address changes when the link sent to the new one is opened. Until then the old one stands." : "The account, its sessions and its installs' keys go. Each ZimmoOS keeps its own copy of your files."),
					current.row,
					...(open === "password" ? [next.row] : open === "email" ? [email.row] : []),
				],
				sure,
				[plain("cancel", "Cancel", () => ((open = null), again()))],
			)
		: null;
	const opens = (which: "password" | "email" | "delete") => () => ((open = open === which ? null : which), again());

	frame(
		"Your account",
		h("h1", {}, "Your account"),
		h(
			"section",
			{ class: "card", id: "you" },
			h("h2", {}, "You"),
			row("Name", null, name),
			row("Handle", "What people share with, and how your changes are signed", handle),
			row(
				"Email",
				user.pendingEmail ? `Waiting for ${user.pendingEmail} to be confirmed` : user.verified ? "Confirmed" : "Not confirmed yet",
				h("span", { id: "email-now" }, user.email),
				user.verified || user.pendingEmail ? null : plain("resend", "Send the mail again", (b) => busy(b, async () => (await ask("POST", "auth/verify/resend", {}), say("A mail is on its way")))),
				plain("change-email", "Change", opens("email"), { "aria-expanded": String(open === "email") }),
			),
			row("Password", null, plain("change-password", "Change", opens("password"), { "aria-expanded": String(open === "password") })),
			open === "password" || open === "email" ? sheet : null,
		),
		h(
			"section",
			{ class: "card", id: "installs" },
			h("h2", {}, "Your installs"),
			installs.length
				? null
				: h("p", { class: "note" }, "No ZimmoOS is registered with this account yet. One registers itself at its first run."),
			...installs.map((i) =>
				row(
					i.name,
					`Seen ${ago(i.seen ?? i.created)}`,
					plain(
						`remove-${i.id}`,
						removing === i.id ? "Remove for good" : "Remove",
						(b) =>
							busy(b, async () => {
								if (removing !== i.id) return void ((removing = i.id), again());
								removing = null;
								installs = (await ask<{ installs: Install[] }>("DELETE", `installs/${i.id}`, {})).installs;
								say(`${i.name} is removed. Its key is good for nothing now`);
								again();
							}),
						removing === i.id ? { class: "plain red" } : {},
					),
				),
			),
		),
		h(
			"section",
			{ class: "card", id: "leaving" },
			h("h2", {}, "Leaving"),
			row("Sign out everywhere", "Every browser and every ZimmoOS signed in to the account", plain("everywhere", "Sign out", (b) => busy(b, async () => (await ask("POST", "auth/logout-everywhere", {}), (me = null), go("/cloud/"), say("Signed out everywhere"))))),
			row("Take your account out", "What the cloud keeps about you, as one file", h("a", { class: "plain", id: "export", href: "/cloud/api/me/export", download: "zimmo-cloud-account.json" }, "Download")),
			row("Delete the account", "Each ZimmoOS keeps its own copy of your files", plain("delete", "Delete", opens("delete"), { class: "plain red", "aria-expanded": String(open === "delete") })),
			open === "delete" ? sheet : null,
		),
	);
	if (open) current.input.focus();
}

// ── the files ────────────────────────────────────────────────────────────────

let listed: { files: CloudFile[]; usage: Usage } = { files: [], usage: { files: 0, bytes: 0, quota: 0 } };
let watching = 0;

const sizeOf = (bytes: number) => (bytes < 1000 ? `${bytes} bytes` : bytes < 1_000_000 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB`);
const nameOf = (path: string) => path.split("/").pop() ?? path;
/** The apps a cloud has are the ones ZimmoOS comes with: a file of an app of the person's own opens on their ZimmoOS. */
const opensHere = (f: CloudFile) => !f.app || f.app.startsWith("zimmo.");

function fileRow(f: CloudFile, hint: string) {
	const open = opensHere(f);
	return h(
		"div",
		{ class: "row file", "data-file": f.path },
		h("span", { class: "what" }, open ? h("a", { class: "open", href: `/f/${f.id}` }, nameOf(f.path)) : h("span", {}, nameOf(f.path)), h("small", {}, open ? hint : `${hint}. Opens in an app of your own, on your ZimmoOS`)),
		h("span", { class: "controls" }, open ? h("a", { class: "plain", href: `/f/${f.id}` }, "Open") : null, h("a", { class: "plain", href: `/cloud/api/files/raw?id=${f.id}`, download: nameOf(f.path) }, "Download")),
	);
}

/** The account's own files, a folder at a time; or, `shared`, the files other people shared with it. */
async function files(shared: boolean, fresh = true) {
	if (fresh) {
		try {
			listed = await ask<{ files: CloudFile[]; usage: Usage }>("GET", "files");
		} catch (err) {
			fail(err);
		}
	}
	// the list follows what the machines do, while the page is looked at
	clearInterval(watching);
	watching = window.setInterval(() => {
		const page = pageNow().split("/")[0];
		if (!me || (page !== "files" && page !== "shared")) return clearInterval(watching);
		if (document.visibilityState === "visible") void files(page === "shared");
	}, 8000);

	if (shared) {
		const theirs = listed.files.filter((f) => f.role !== "owner");
		return frame(
			"Shared with me",
			h("h1", {}, "Shared with me"),
			h(
				"section",
				{ class: "card", id: "shared" },
				theirs.length ? null : h("p", { class: "note" }, "Nothing is shared with you yet. What someone shares with your email or your handle shows here, and on every ZimmoOS of yours."),
				...theirs.map((f) => fileRow(f, `From ${f.owner?.name || f.owner?.handle || "someone"}, to ${f.role === "editor" ? "change" : "look at"}. Changed ${ago(f.changed)}`)),
			),
		);
	}
	const mine = listed.files.filter((f) => f.role === "owner");
	const at = pageNow().replace(/^files\/?/, "");
	const inside = at ? `${at}/` : "";
	const here = mine.filter((f) => f.path.startsWith(inside));
	// the folders straight inside this one, each with how many files it holds
	const folders = new Map<string, number>();
	for (const f of here) {
		const rest = f.path.slice(inside.length).split("/");
		const first = rest[0] ?? "";
		if (rest.length > 1) folders.set(first, (folders.get(first) ?? 0) + 1);
	}
	const loose = here.filter((f) => !f.path.slice(inside.length).includes("/"));
	const to = (path: string) => `/cloud/files${path ? `/${path.split("/").map(encodeURIComponent).join("/")}` : ""}`;
	const link = (path: string, words: string, more: Record<string, unknown> = {}) => h("a", { href: to(path), onclick: (e: Event) => (e.preventDefault(), go(to(path))), ...more }, words);
	const parts = at ? at.split("/") : [];
	frame(
		at ? nameOf(at) : "Your files",
		h("h1", {}, "Your files"),
		h("p", { class: "crumbs", id: "crumbs" }, link("", "Files"), ...parts.flatMap((part, i) => [" / ", i === parts.length - 1 ? h("span", { "aria-current": "page" }, part) : link(parts.slice(0, i + 1).join("/"), part)])),
		h(
			"section",
			{ class: "card", id: "files" },
			mine.length ? null : h("p", { class: "note" }, "No files yet. What is in the folders that sync on your ZimmoOS (Desktop, Documents, Pictures) is kept here too."),
			mine.length && !here.length ? h("p", { class: "note" }, "This folder is empty, or is no longer there.") : null,
			...[...folders].sort((a, b) => a[0].localeCompare(b[0])).map(([name, count]) => h("div", { class: "row folder", "data-folder": name }, h("span", { class: "what" }, link(`${inside}${name}`, name, { class: "open" }), h("small", {}, count === 1 ? "One file" : `${count} files`)))),
			...loose.sort((a, b) => nameOf(a.path).localeCompare(nameOf(b.path))).map((f) => fileRow(f, `${sizeOf(f.size)}. Changed ${ago(f.changed)}${f.by ? `, on ${f.by}` : ""}${f.people?.length ? `. Shared with ${f.people.map((p) => p.who).join(", ")}` : ""}`)),
		),
		h("p", { class: "hint", id: "usage" }, `${listed.usage.files === 1 ? "One file" : `${listed.usage.files} files`}, ${sizeOf(listed.usage.bytes)} of the ${sizeOf(listed.usage.quota)} your cloud keeps for you.`),
	);
}

// ── which page ───────────────────────────────────────────────────────────────

async function draw() {
	const page = pageNow();
	if (page === "verify") return verify();
	if (page === "reset") return reset();
	if (page === "forgot") return forgot();
	if (me) {
		if (page === "account") return account();
		if (page === "shared") return files(true);
		if (page !== "files" && !page.startsWith("files/")) history.replaceState(null, "", "/cloud/files");
		return files(false);
	}
	if (page && page !== "new") history.replaceState(null, "", `/cloud/${location.search}`);
	signIn(page === "new");
}

addEventListener("popstate", () => void draw());
try {
	[info, me] = await Promise.all([ask<Info>("GET", "info"), ask<{ user: User | null }>("GET", "me").then((r) => r.user)]);
} catch (err) {
	fail(err);
}
await draw();
