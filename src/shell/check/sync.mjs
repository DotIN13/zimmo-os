// Sync in a real browser (spec §8.5): two desktops of one person, each a ZimmoOS of its own
// registered with the same Zimmo Cloud, left to keep each other in step by themselves. What is
// on one shows on the other without anyone pressing anything; Settings says how sync stands.
//
//   ZIMMO_CORE_CMD=<project>/target/debug/zimmod node check/sync.mjs
//   starts a cloud on 4682 and two Cores on 4683 and 4684, and stops them

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { check, done, install, shot, sleep, until, withBrowser } from "./lib.mjs";

const command = process.env.ZIMMO_CORE_CMD ?? path.resolve(install(), "target/debug/zimmod");
// a Core with ZIMMO_RELAY is Zimmo Cloud, its own program (spec §11.7)
const cloudCommand = process.env.ZIMMO_CLOUD_CMD ?? path.resolve(install(), "target/debug/zimmo-cloud");
const running = [];
async function core(port, env) {
	const root = `/tmp/zshell/sync-${port}`;
	fs.rmSync(root, { recursive: true, force: true });
	fs.mkdirSync(root, { recursive: true });
	const child = spawn(env?.ZIMMO_RELAY === "1" ? cloudCommand : command, [], { env: { ...process.env, ZIMMO_INSTALL: install(), ZIMMO_ROOT: root, ZIMMO_PORT: String(port), ZIMMO_NO_WORKERS: "1", ...env }, stdio: "ignore" });
	running.push(child);
	const url = `http://127.0.0.1:${port}`;
	for (const end = Date.now() + 20_000; Date.now() < end; await sleep(100)) if (await fetch(`${url}/api/boot`).then((r) => r.ok, () => false)) return { url, root };
	throw new Error(`The Core on ${port} did not answer`);
}

try {
	const cloud = await core(4682, { ZIMMO_RELAY: "1" });
	const mac = await core(4683, { ZIMMO_CLOUD: cloud.url });
	const linux = await core(4684, { ZIMMO_CLOUD: cloud.url });
	await withBrowser(async (browser) => {
		/** A desktop: first run done through the door, then the shell opened on it. */
		const desktop = async (machine, name, welcome) => {
			const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
			const page = await context.newPage();
			const problems = [];
			page.on("console", (m) => m.type() === "error" && problems.push(m.text().slice(0, 200)));
			page.on("pageerror", (e) => problems.push(`pageerror: ${e.message.slice(0, 200)}`));
			const made = await page.request.post(`${machine.url}/api/setup`, { data: { name, email: "ana@example.com", password: "a long pass phrase", welcome, device: "desktop" }, headers: { origin: machine.url } });
			if (!made.ok()) throw new Error(`setup: ${await made.text()}`);
			await page.goto(machine.url);
			await until(page, () => !!document.querySelector(".dock"), null, 20_000);
			const call = async (tool, input = {}) => {
				const out = await (await page.request.post(`${machine.url}/api/call`, { data: { tool, input }, headers: { origin: machine.url } })).json();
				if (!out.ok) throw Object.assign(new Error(`${tool}: ${out.error?.message}`), out.error);
				return out.result;
			};
			const standing = async () => (await page.request.get(`${machine.url}/api/cloud`)).json();
			return { page, call, standing, problems, url: machine.url, root: machine.root };
		};
		const icons = (d) => d.page.evaluate(() => [...document.querySelectorAll(".desk-icon")].map((i) => i.textContent.trim()).sort());
		const stickers = (d) => d.page.evaluate(() => document.querySelectorAll(".widget").length);
		const a = await desktop(mac, "Ana Reis", true);
		check("the first machine is registered, and has its two welcome notes", (await a.standing()).state === "registered" && (await until(a.page, () => document.querySelectorAll(".widget").length === 2)));
		const b = await desktop(linux, "Ana", false);
		check("the second machine is an install of the same account", (await b.standing()).user.id === (await a.standing()).user.id);

		// ── what is on one desktop comes to the other, by itself ────────────
		// (which notes are open on a desktop is that desktop's own: on the second machine they arrive as files)
		check("the first machine's sticky notes arrive on the second's desktop, as files to open", await until(b.page, () => [...document.querySelectorAll(".desk-icon")].filter((i) => /Keep thinking|Adapter/.test(i.textContent)).length === 2, null, 20_000), (await icons(b)).join(", "));
		await a.call("file_write", { path: "~/Desktop/Hello.md", content: "# Hello\n\nfrom the first machine\n" });
		check("a file made on one desktop shows as an icon on the other", await until(b.page, () => [...document.querySelectorAll(".desk-icon")].some((i) => i.textContent.includes("Hello")), null, 20_000), (await icons(b)).join(", "));
		await shot(b.page, "sync-second-desktop");

		// a note changed on one machine changes on the other, in its open window
		const note = (await a.call("file_list", { path: "~/Desktop" })).items.find((i) => i.name.endsWith(".sticker"));
		// opened on the second machine, the note is a sticky note there too
		await b.call("window_create", { file: `~/Desktop/${note.name}` });
		await until(b.page, () => document.querySelectorAll(".widget").length === 1, null, 10_000);
		const text = `Synced at ${Date.now()}`;
		const state = (await a.call("file_read", { path: note.path })).content;
		await a.call("file_write", { path: note.path, content: JSON.stringify({ ...JSON.parse(state), text }) });
		const shows = async (d) => {
			for (const frame of d.page.frames()) if (await frame.evaluate((text) => document.body?.textContent.includes(text), text).catch(() => false)) return true;
			return false;
		};
		let arrived = false;
		for (const end = Date.now() + 20_000; Date.now() < end && !arrived; await sleep(200)) arrived = await shows(b);
		check("a sticky note rewritten on one machine reads the same on the other, in its open note", arrived);

		// ── an app made on one machine is an app on the other ──────────────
		const appDir = path.join(a.root, "ana-reis/Drafts/pace.app");
		fs.mkdirSync(path.join(appDir, "node_modules/left-pad"), { recursive: true });
		fs.writeFileSync(path.join(appDir, "manifest.json"), JSON.stringify({ id: "you.pace", name: "Pace", entry: "index.html", creates: { ext: ".pace", state: {} }, opens: [{ ext: ".pace", role: "edit" }], capabilities: ["net:pace.example.com"] }));
		fs.writeFileSync(path.join(appDir, "index.html"), '<h1>Pace keeper</h1><button>Lap</button><script src="@lib/zimmo.js"></script><script>zimmo.expose({})</script>');
		fs.writeFileSync(path.join(appDir, "node_modules/left-pad/index.js"), "module.exports = 1");
		const wrote = await a.call("app_write", { folder: "~/Drafts/pace.app" });
		check("installing says what was left out of the app's version", wrote.warnings.some((w) => w.startsWith("node_modules was left out")), wrote.warnings.join(" | "));
		const paceOn = async (d) => (await d.call("app_list")).apps.find((x) => x.id === "you.pace");
		let came;
		for (const end = Date.now() + 25_000; Date.now() < end && !came; await sleep(250)) came = await paceOn(b);
		check("the app arrives on the second machine by itself, the same version, without its packages folder", came?.commit === wrote.commit && !fs.existsSync(path.join(b.root, "ana/Apps/pace.app/node_modules")) && fs.existsSync(path.join(b.root, "ana/Apps/pace.app/index.html")), JSON.stringify(came));
		check("it holds nothing there yet, and the person is asked on that machine", came?.capabilities.length === 0 && (await until(b.page, () => [...document.querySelectorAll(".banner")].some((x) => /ZimmoOS\s*Pace came from another of your machines/.test(x.textContent)), null, 15_000)), await b.page.locator(".banner").allTextContents().then((t) => t.join(" | ")));
		await shot(b.page, "sync-app-asks");
		// a press on the ask's banner opens the Notification Center, where its buttons are
		await b.page.locator(".banner", { hasText: "Pace came" }).click();
		await b.page.locator(".card", { hasText: "Pace came" }).locator("button.chip", { hasText: "Allow" }).click();
		let allowed = false;
		for (const end = Date.now() + 10_000; Date.now() < end && !allowed; await sleep(200)) allowed = (await paceOn(b))?.capabilities.join() === "net:pace.example.com";
		check("Allow on the banner: it holds there what it holds on the first machine, the same version still", allowed && (await paceOn(b)).commit === wrote.commit);
		const pw = await b.call("window_create", { app: "you.pace", title: "Laps", place: { x: 700, y: 420, w: 420, h: 300 } });
		const runs = async () => {
			for (const frame of b.page.frames()) if (await frame.evaluate(() => document.body?.textContent.includes("Pace keeper")).catch(() => false)) return true;
			return false;
		};
		let ran = false;
		for (const end = Date.now() + 15_000; Date.now() < end && !ran; await sleep(200)) ran = await runs();
		check("and it opens there, in a window, as the app it is", ran);
		await shot(b.page, "sync-app-open");
		await b.call("window_close", { id: pw.id });

		// ── Settings says how it stands ─────────────────────────────────────
		const w = await b.call("window_create", { file: "~/Settings/Shell.shell", place: { x: 80, y: 40, w: 820, h: 640 } });
		await b.call("window_focus", { id: w.id });
		let frame;
		for (const end = Date.now() + 15_000; Date.now() < end && !frame; await sleep(100)) frame = b.page.frames().find((f) => f.url().includes(`/frame/${w.id}.`));
		await frame.waitForSelector("#side .section");
		await sleep(600);
		await frame.locator("#side .section", { hasText: /^Zimmo Cloud$/ }).click();
		check("Settings, Zimmo Cloud: the folders that sync, and that the machines are in step", (await until(frame, () => document.querySelector("#cloud-sync .name")?.textContent === "In step", null, 15_000)) && (await frame.locator("#cloud-folders .lockline").allTextContents()).join("|") === "Desktop|Documents|Pictures|Apps" && /^\d+ files, 1 app\. Looked /.test(await frame.locator("#cloud-sync .hint").textContent()), await frame.locator("#pane").textContent());
		await shot(b.page, "sync-settings");
		await frame.locator('[data-keep="cloud/folder/Pictures"]').click();
		check("a folder switched off: the switch is off and the Core syncs two folders", (await until(frame, () => document.querySelector('[data-keep="cloud/folder/Pictures"]')?.getAttribute("aria-checked") === "false")) && (await b.standing()).sync.folders.join("|") === "Desktop|Documents|Apps");
		await frame.locator('[data-keep="cloud/folder/Pictures"]').click();
		await until(frame, () => document.querySelector('[data-keep="cloud/folder/Pictures"]')?.getAttribute("aria-checked") === "true");

		// a file removed behind ZimmoOS's back is left out, and said
		await a.call("file_write", { path: "~/Documents/Kept.md", content: "must not be lost\n" });
		await until(b.page, async () => (await (await fetch("/api/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool: "file_read", input: { path: "~/Documents/Kept.md" } }) })).json()).ok, null, 20_000);
		fs.rmSync(path.join(b.root, "ana/Documents/Kept.md"));
		await frame.locator('[data-keep="cloud/sync"]').click();
		check("Sync now: a file removed by another program is listed as left out, with why", (await until(frame, () => !!document.querySelector("#cloud-left"), null, 15_000)) && (await frame.locator("#cloud-left").textContent()).includes("Documents/Kept.md") && (await frame.locator("#cloud-left").textContent()).includes("Nothing was deleted for it"), await frame.locator("#pane").textContent());
		check("and the first machine still has it", (await a.call("file_read", { path: "~/Documents/Kept.md" })).content === "must not be lost\n");
		await shot(b.page, "sync-left-out");
		await b.call("window_close", { id: w.id });

		// ── a deletion follows too ──────────────────────────────────────────
		await b.call("file_delete", { path: "~/Desktop/Hello.md" });
		check("a file deleted on one desktop leaves the other", await until(a.page, () => ![...document.querySelectorAll(".desk-icon")].some((i) => i.textContent.includes("Hello")), null, 20_000), (await icons(a)).join(", "));
		check("and is in that machine's Trash, to be put back", (await a.call("file_list", { path: "~/Trash" })).items.some((i) => i.name.startsWith("Hello")));
		for (const d of [a, b]) check(`nothing went wrong on the desktop at ${d.url}`, d.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, d.problems.join(" | "));
	});
} finally {
	for (const child of running) child.kill("SIGTERM");
}
done();
