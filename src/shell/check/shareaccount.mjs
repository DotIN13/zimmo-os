// Share by account in a real browser (spec §8.5): two people, each on a ZimmoOS of their own
// registered with the same Zimmo Cloud, left to sync by themselves. Ana shares a note with Ben's
// email from the share sheet; it arrives on Ben's desktop with a word that it did; what each
// writes reaches the other's open window; Ana changes what Ben may do, and takes him out; Ben
// leaves a file from his own sheet.
//
//   ZIMMO_CORE_CMD=<project>/target/debug/zimmod node check/shareaccount.mjs
//   starts a cloud on 4685 and two Cores on 4686 and 4687, and stops them

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { check, done, install, shot, sleep, until, withBrowser } from "./lib.mjs";

const command = process.env.ZIMMO_CORE_CMD ?? path.resolve(install(), "target/debug/zimmod");
// a Core with ZIMMO_RELAY is Zimmo Cloud, its own program (spec §11.7)
const cloudCommand = process.env.ZIMMO_CLOUD_CMD ?? path.resolve(install(), "target/debug/zimmo-cloud");
const running = [];
async function core(port, env) {
	const root = `/tmp/zshell/shareaccount-${port}`;
	fs.rmSync(root, { recursive: true, force: true });
	fs.mkdirSync(root, { recursive: true });
	const child = spawn(env?.ZIMMO_RELAY === "1" ? cloudCommand : command, [], { env: { ...process.env, ZIMMO_INSTALL: install(), ZIMMO_ROOT: root, ZIMMO_PORT: String(port), ZIMMO_NO_WORKERS: "1", ...env }, stdio: "ignore" });
	running.push(child);
	const url = `http://127.0.0.1:${port}`;
	for (const end = Date.now() + 20_000; Date.now() < end; await sleep(100)) if (await fetch(`${url}/api/boot`).then((r) => r.ok, () => false)) return { url, root };
	throw new Error(`The Core on ${port} did not answer`);
}

/** Opens a menu of the menu bar and presses one of its items, once the menu has arrived. */
async function menu(page, name, item) {
	await page.locator(".menubar .menu", { hasText: name }).first().click();
	const it = page.locator(".popover:not(.leaving) .item", { hasText: item });
	await until(page, () => document.querySelector(".popover:not(.leaving)")?.getAnimations().length === 0);
	await it.click();
}
const settled = (page, sel) => until(page, (s) => !!document.querySelector(s) && document.querySelector(s).getAnimations().length === 0, sel);
const sheetText = (page) => page.locator(".sheet").innerText().catch(() => "");

try {
	const cloud = await core(4685, { ZIMMO_RELAY: "1" });
	const hers = await core(4686, { ZIMMO_CLOUD: cloud.url });
	const his = await core(4687, { ZIMMO_CLOUD: cloud.url });
	await withBrowser(async (browser) => {
		/** A desktop: first run done through the door, then the shell opened on it. */
		const desktop = async (machine, name, email) => {
			const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
			const page = await context.newPage();
			const problems = [];
			page.on("console", (m) => m.type() === "error" && problems.push(m.text().slice(0, 200)));
			page.on("pageerror", (e) => problems.push(`pageerror: ${e.message.slice(0, 200)}`));
			const made = await page.request.post(`${machine.url}/api/setup`, { data: { name, email, password: "a long pass phrase", welcome: false, device: "desktop" }, headers: { origin: machine.url } });
			if (!made.ok()) throw new Error(`setup: ${await made.text()}`);
			await page.goto(machine.url);
			await until(page, () => !!document.querySelector(".dock"), null, 20_000);
			const raw = async (tool, input = {}) => (await page.request.post(`${machine.url}/api/call`, { data: { tool, input }, headers: { origin: machine.url } })).json();
			const call = async (tool, input = {}) => {
				const out = await raw(tool, input);
				if (!out.ok) throw Object.assign(new Error(`${tool}: ${out.error?.message}`), out.error);
				return out.result;
			};
			const standing = async () => (await page.request.get(`${machine.url}/api/cloud`)).json();
			/** Opens a file in a window, in front, and waits for its page. */
			const open = async (file) => {
				const w = await call("window_create", { file, place: { x: 120, y: 70, w: 620, h: 460 } });
				await settled(page, `.window[data-id="${w.id}"]`);
				await call("window_focus", { id: w.id });
				await sleep(300);
				return w;
			};
			/** Does any window's page show this text? */
			const shows = async (text, ms = 20_000) => {
				for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
					for (const frame of page.frames()) if (await frame.evaluate((text) => document.body?.textContent.includes(text), text).catch(() => false)) return true;
				}
				return false;
			};
			return { page, call, raw, standing, open, shows, problems, url: machine.url, root: machine.root };
		};
		const ana = await desktop(hers, "Ana Reis", "ana@example.com");
		const ben = await desktop(his, "Ben Okoro", "ben@example.com");
		check("both are registered with the cloud, as two accounts", (await ana.standing()).state === "registered" && (await ben.standing()).state === "registered" && (await ana.standing()).user.id !== (await ben.standing()).user.id);

		// ── Ana shares a note with Ben's email ──────────────────────────────
		await ana.call("file_write", { path: "~/Documents/Trip.md", content: "# Trip\n\nFriday: arrive.\n" });
		const w = await ana.open("~/Documents/Trip.md");
		await menu(ana.page, "File", "Share…");
		await settled(ana.page, ".sheet");
		check("Share… opens the sheet with a line to add someone by email or handle", (await sheetText(ana.page)).includes("Share Trip") && (await ana.page.locator('.sheet .share-account input[placeholder="Email or handle"]').count()) === 1, await sheetText(ana.page));
		check("registered with the cloud, the sheet does not ask for a web Core's address", (await ana.page.locator('.sheet input[type="url"]').count()) === 0);
		await ana.page.locator(".sheet .share-account .add input").fill("ben@example.com");
		await ana.page.locator(".sheet .share-account .add select").selectOption("editor");
		await ana.page.locator(".sheet .share-account .add input").press("Enter");
		check("Enter shares it: Ben's address is in the list as an editor, and the line is empty again", (await until(ana.page, () => document.querySelector(".sheet .share-account .member .who")?.textContent === "ben@example.com" && document.querySelector(".sheet .share-account .member select")?.value === "editor" && document.querySelector(".sheet .share-account .add input")?.value === "", null, 15_000)) && (await sheetText(ana.page)).includes("Trip is shared"), await sheetText(ana.page));
		await shot(ana.page, "shareaccount-sheet");

		// ── it arrives on Ben's desktop, and he is told ─────────────────────
		check("Ben is told that Ana shared it with him", await until(ben.page, () => [...document.querySelectorAll(".banner")].some((b) => /Ana Reis shared Trip\.md with you/.test(b.textContent)), null, 20_000), await ben.page.locator(".banner").allTextContents().then((t) => t.join(" | ")));
		await shot(ben.page, "shareaccount-told");
		const theirs = "~/Shared with me/Ana Reis/Trip.md";
		check("and the file is in his Shared with me, under her name", (await ben.call("file_read", { path: theirs })).content === "# Trip\n\nFriday: arrive.\n");
		const bw = await ben.open(theirs);
		check("opened, it reads as Ana wrote it", await ben.shows("Friday: arrive."));

		// ── what each writes reaches the other's open window ────────────────
		await ben.call("file_write", { path: theirs, content: "# Trip\n\nFriday: arrive.\nSunday: Ben cooks.\n" });
		check("what Ben writes shows in Ana's open window", await ana.shows("Sunday: Ben cooks."));
		await ana.call("file_write", { path: "~/Documents/Trip.md", content: "# Trip\n\nFriday: arrive.\nSunday: Ben cooks.\nMonday: home.\n" });
		check("and what Ana writes shows in Ben's", await ben.shows("Monday: home."));

		// ── Ben's own sheet: whose it is, and nothing to hand on ────────────
		await menu(ben.page, "File", "Share…");
		await settled(ben.page, ".sheet");
		const benSheet = await sheetText(ben.page);
		check("Ben's sheet says whose file it is and what he may do, and offers to leave", benSheet.includes("Trip is shared with you") && /Ana Reis shared it with you through Zimmo Cloud\. What you change reaches them/.test(benSheet) && (await ben.page.locator(".sheet .buttons .danger").textContent()).trim() === "Leave", benSheet);
		check("only the owner shares it on: Ben has no line to add people, and no invitations", (await ben.page.locator(".sheet .share-account").count()) === 0 && (await ben.page.locator(".sheet .share-invites").count()) === 0);
		await shot(ben.page, "shareaccount-theirs");
		await ben.page.locator(".sheet .buttons .primary").click();
		await until(ben.page, () => !document.querySelector(".sheet"));

		// ── Ana changes what Ben may do ─────────────────────────────────────
		await ana.page.locator(".sheet .share-account .member select").selectOption("viewer");
		const role = async () => (await ben.call("share_list")).withMe[0]?.role;
		let viewer = false;
		for (const end = Date.now() + 20_000; Date.now() < end && !viewer; await sleep(200)) viewer = (await role()) === "viewer";
		check("made a viewer in Ana's sheet, Ben is one on his machine", viewer, await role());
		const refused = await ben.raw("file_write", { path: theirs, content: "# Trip\n\nBen was here.\n" });
		check("and his ZimmoOS no longer lets him change it", refused.ok === false && /shared with you to look at/.test(refused.error?.message ?? ""), JSON.stringify(refused));

		// ── Ana takes Ben out ───────────────────────────────────────────────
		await ana.page.locator('.sheet .share-account .member button[title="Stop sharing with ben@example.com"]').click();
		check("taken out, the list is empty and the sheet offers to share again", (await until(ana.page, () => !document.querySelector(".sheet .share-account .member"), null, 15_000)) && (await sheetText(ana.page)).includes("Share Trip"), await sheetText(ana.page));
		check("on Ben's desktop the window closes and the file is in his Trash", (await until(ben.page, (id) => !document.querySelector(`.window[data-id="${id}"]`), bw.id, 20_000)) && (await ben.call("file_list", { path: "~/Trash" })).items.some((i) => i.name.startsWith("Trip")));
		await ana.page.locator(".sheet .buttons .primary").click();
		await until(ana.page, () => !document.querySelector(".sheet"));

		// ── shared again by handle; Ben leaves it from his own sheet ────────
		const handle = (await ben.standing()).user.handle;
		await menu(ana.page, "File", "Share…");
		await settled(ana.page, ".sheet");
		await ana.page.locator(".sheet .share-account .add input").fill(`@${handle}`);
		await ana.page.locator(".sheet .share-account .add .chip").click();
		check("shared by handle with the Share button: the handle is in the list, as a viewer", await until(ana.page, (h) => document.querySelector(".sheet .share-account .member .who")?.textContent === `@${h}` && document.querySelector(".sheet .share-account .member select")?.value === "viewer", handle, 15_000), await sheetText(ana.page));
		let back = false;
		for (const end = Date.now() + 20_000; Date.now() < end && !back; await sleep(200)) back = (await ben.raw("file_read", { path: theirs })).ok;
		check("it is on Ben's machine again", back);
		await ben.open(theirs);
		await menu(ben.page, "File", "Share…");
		await settled(ben.page, ".sheet");
		check("as a viewer his sheet says he can look", /You can look at it/.test(await sheetText(ben.page)), await sheetText(ben.page));
		await ben.page.locator(".sheet .buttons .danger").click();
		check("Leave: the sheet closes, his copy goes, and Ana's sheet shows nobody", (await until(ben.page, () => !document.querySelector(".sheet"), null, 10_000)) && !(await ben.raw("file_read", { path: theirs })).ok && (await until(ana.page, () => !document.querySelector(".sheet .share-account .member"), null, 20_000)), await sheetText(ana.page));
		check("and Ana still has her file, whole", (await ana.call("file_read", { path: "~/Documents/Trip.md" })).content === "# Trip\n\nFriday: arrive.\nSunday: Ben cooks.\nMonday: home.\n");

		// ── someone the cloud does not know, and a file that does not sync ──
		await ana.page.locator(".sheet .share-account .add input").fill("@nobody-here");
		await ana.page.locator(".sheet .share-account .add input").press("Enter");
		check("a handle nobody has is said, and nothing is added", (await until(ana.page, () => [...document.querySelectorAll(".banner")].some((b) => /Nobody on this cloud has that handle/.test(b.textContent)), null, 10_000)) && (await ana.page.locator(".sheet .share-account .member").count()) === 0, await ana.page.locator(".banner").allTextContents().then((t) => t.join(" | ")));
		await ana.page.locator(".sheet .buttons .primary").click();
		await until(ana.page, () => !document.querySelector(".sheet"));
		await ana.call("window_close", { id: w.id });
		await ana.call("file_write", { path: "~/Drafts/Loose.md", content: "a draft\n" });
		await ana.open("~/Drafts/Loose.md");
		await menu(ana.page, "File", "Share…");
		await settled(ana.page, ".sheet");
		check("a file outside the folders that sync says where to keep it, and has no line to add people", /keep the file in a folder that syncs: Desktop, Documents or Pictures/.test(await sheetText(ana.page)) && (await ana.page.locator(".sheet .share-account").count()) === 0, await sheetText(ana.page));
		await shot(ana.page, "shareaccount-not-synced");
		for (const d of [ana, ben]) check(`nothing went wrong on the desktop at ${d.url}`, d.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, d.problems.join(" | "));
	});
} finally {
	for (const child of running) child.kill("SIGTERM");
}
done();
