// A person's files in a real browser (spec §8.5): a cloud and one ZimmoOS registered with it,
// left to sync by itself. In Chrome the person signs in to the cloud, walks their folders, opens
// a note there, types in it and sees it on their machine, sees what the machine writes arrive in
// the open page, takes a file out, and finds a file's address asking them to sign in first.
//
//   node check/files.mjs        starts a cloud on 4688 and a ZimmoOS on 4689, and stops them
//   HEADED=1                    shows the browser

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const decks = process.env.DECKS_APP_DIR ?? "/Users/dotin13/Documents/DotGit/dotty-programs/decks";
const { chromium } = createRequire(path.join(decks, "package.json"))("playwright");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SHOTS = process.env.ZCLOUD_OUT ?? "/tmp/zcloud/shots";
fs.mkdirSync(SHOTS, { recursive: true });
const command = process.env.ZIMMO_CORE_CMD ?? path.join(PROJECT, "target/debug/zimmod");
// a Core with ZIMMO_RELAY is Zimmo Cloud, its own program (spec §11.7)
const cloudCommand = process.env.ZIMMO_CLOUD_CMD ?? path.join(PROJECT, "target/debug/zimmo-cloud");

let failed = 0;
let held = 0;
function check(name, ok, detail = "") {
	if (ok) held++;
	else failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  (${String(detail).slice(0, 300)})` : ""}`);
	return ok;
}
const until = async (target, read, arg, ms = 8000) => {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await target.evaluate(read, arg).catch(() => false)) return true;
	return false;
};

const running = [];
async function core(port, env) {
	const root = `/tmp/zcloud/files-${port}`;
	fs.rmSync(root, { recursive: true, force: true });
	fs.mkdirSync(root, { recursive: true });
	const child = spawn(env?.ZIMMO_RELAY === "1" ? cloudCommand : command, [], { env: { ...process.env, ZIMMO_INSTALL: process.env.ZIMMO_INSTALL ?? PROJECT, ZIMMO_ROOT: root, ZIMMO_PORT: String(port), ZIMMO_NO_WORKERS: "1", ...env }, stdio: "ignore" });
	running.push(child);
	const url = `http://127.0.0.1:${port}`;
	for (const end = Date.now() + 20_000; Date.now() < end; await sleep(100)) if (await fetch(`${url}/api/boot`).then((r) => r.ok, () => false)) return { url, root };
	throw new Error(`The Core on ${port} did not answer`);
}

const EMAIL = "ana@example.com";
const PASS = "a long pass phrase";
const browser = await chromium.launch({ channel: "chrome", headless: !process.env.HEADED });
try {
	const cloud = await core(4688, { ZIMMO_RELAY: "1" });
	const mac = await core(4689, { ZIMMO_CLOUD: cloud.url });
	// the person's machine: first run through its door, then a few files
	const cookies = [];
	const door = async (route, body) => {
		const res = await fetch(`${mac.url}${route}`, { method: "POST", headers: { "content-type": "application/json", origin: mac.url, cookie: cookies.join("; ") }, body: JSON.stringify(body) });
		for (const line of res.headers.getSetCookie()) cookies.push(line.split(";")[0]);
		return res.json();
	};
	const call = async (tool, input = {}) => {
		const out = await door("/api/call", { tool, input });
		if (!out.ok) throw new Error(`${tool}: ${out.error?.message}`);
		return out.result;
	};
	await door("/api/setup", { name: "Ana Reis", email: EMAIL, password: PASS, welcome: false, device: "desktop" });
	await call("file_write", { path: "~/Documents/Trip.md", content: "# Trip\n\nFriday: arrive.\n" });
	await call("file_write", { path: "~/Documents/Plans/Week.md", content: "Monday.\n" });
	await call("file_write", { path: "~/Desktop/page.html", content: "<h1>A page of mine</h1>" });

	const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 1, acceptDownloads: true });
	const page = await context.newPage();
	const problems = [];
	const elsewhere = [];
	page.on("console", (m) => m.type() === "error" && problems.push(m.text().slice(0, 200)));
	page.on("pageerror", (e) => problems.push(`pageerror: ${e.message.slice(0, 200)}`));
	page.on("request", (r) => !r.url().startsWith(cloud.url) && !r.url().startsWith("data:") && !r.url().startsWith("blob:") && elsewhere.push(r.url()));
	const shot = async (name) => (await sleep(350), page.screenshot({ path: `${SHOTS}/${name}.png` }));
	const signIn = async (p) => {
		await p.fill("#email", EMAIL);
		await p.fill("#password", PASS);
		await p.press("#password", "Enter");
	};

	// ── signing in leads to the files ───────────────────────────────────────
	await page.goto(`${cloud.url}/cloud/`);
	await until(page, () => document.querySelector("h1")?.textContent === "Sign in to Zimmo Cloud");
	await signIn(page);
	check("signing in leads to Your files, with Files marked in the bar", (await until(page, () => document.querySelector("h1")?.textContent === "Your files", null, 15_000)) && page.url() === `${cloud.url}/cloud/files` && (await page.getAttribute("#to-files", "aria-current")) === "page");
	check("the folders the machine syncs are there once it has sent them, each with its count", await until(page, () => [...document.querySelectorAll("#files .row.folder")].map((r) => r.textContent).join("|") === "DesktopOne file|Documents2 files", null, 25_000), await page.textContent("#files"));
	check("and what the cloud keeps is said", /^3 files, \d+ bytes of the 5000 MB your cloud keeps for you\.$/.test(await page.textContent("#usage")), await page.textContent("#usage"));
	await shot("files-top");

	// ── walking the folders ─────────────────────────────────────────────────
	await page.click('#files [data-folder="Documents"] a');
	check("a folder opens: its own address, the way back above, a folder and a file inside", (await until(page, () => document.querySelector("#crumbs")?.textContent === "Files / Documents")) && page.url() === `${cloud.url}/cloud/files/Documents` && (await page.locator("#files .row").count()) === 2 && (await page.textContent('#files [data-file="Documents/Trip.md"] small')).startsWith("24 bytes. Changed just now, on ZimmoOS on "), await page.textContent("#files"));
	await shot("files-folder");
	await page.click('#files [data-folder="Plans"] a');
	check("and a folder inside it", (await until(page, () => document.querySelector("#crumbs")?.textContent === "Files / Documents / Plans")) && (await page.locator('#files [data-file="Documents/Plans/Week.md"]').count()) === 1);
	await page.goBack();
	check("Back goes back a folder", await until(page, () => document.querySelector("#crumbs")?.textContent === "Files / Documents"));
	await page.reload();
	check("a folder's address opens that folder", await until(page, () => document.querySelector("#crumbs")?.textContent === "Files / Documents" && !!document.querySelector('#files [data-file="Documents/Trip.md"]')));

	// ── a note opened in the browser ────────────────────────────────────────
	await page.click('#files [data-file="Documents/Trip.md"] a.open');
	const noteFrame = async (p) => {
		for (const end = Date.now() + 20_000; Date.now() < end; await sleep(100)) {
			const f = p.frames().find((x) => x.url().includes("/frame/"));
			if (f && (await f.locator("#note").count().catch(() => 0))) return f;
		}
		return null;
	};
	const frame = await noteFrame(page);
	check("the file opens at its own address, in Notes, with what the machine wrote", /\/f\/f_[0-9a-f]{16}$/.test(page.url()) && !!frame && (await until(frame, () => document.querySelector("#note").innerText.includes("Friday: arrive."))));
	check("the bar says where it is kept, and leads back to the files", (await page.textContent(".guest-what")).includes("On your Zimmo Cloud. What you change here reaches your machines.") && (await page.getAttribute(".guest-bar a.chip", "href")) === "/cloud/files" && (await page.title()) === "Trip, on Zimmo Cloud", await page.textContent(".guest-bar"));
	// (typed once the note takes typing: a page still starting drops what is typed at it)
	await until(frame, () => document.querySelector("#note")?.getAttribute("contenteditable") === "true");
	await sleep(400);
	await frame.locator("#note").click();
	await page.keyboard.press("Meta+ArrowDown");
	await page.keyboard.type("Saturday: typed in a browser.", { delay: 6 });
	let arrived = false;
	for (const end = Date.now() + 25_000; Date.now() < end && !arrived; await sleep(250)) arrived = (await call("file_read", { path: "~/Documents/Trip.md" })).content.includes("Saturday: typed in a browser.");
	check("what is typed in the browser is in the file on the machine, by itself", arrived);
	await shot("files-open");
	const typed = (await call("file_read", { path: "~/Documents/Trip.md" })).content;
	await call("file_write", { path: "~/Documents/Trip.md", content: `${typed}\nSunday: written at home.\n` });
	check("and what the machine writes shows in the open page", await until(frame, () => document.querySelector("#note").innerText.includes("Sunday: written at home."), null, 25_000));
	await page.click(".guest-bar a.chip");
	check("Files in the bar leads back to the files", await until(page, () => document.querySelector("h1")?.textContent === "Your files", null, 10_000));

	// ── a file taken out ────────────────────────────────────────────────────
	await page.click('#files [data-folder="Desktop"] a');
	await until(page, () => !!document.querySelector('#files [data-file="Desktop/page.html"]'));
	const [download] = await Promise.all([page.waitForEvent("download"), page.click('#files [data-file="Desktop/page.html"] a[download]')]);
	const saved = fs.readFileSync(await download.path(), "utf8");
	check("Download hands the file out as it is, to keep", download.suggestedFilename() === "page.html" && saved === "<h1>A page of mine</h1>", saved);
	const raw = await page.evaluate(async () => {
		const id = document.querySelector('#files [data-file="Desktop/page.html"] a[download]').getAttribute("href");
		const res = await fetch(id);
		return [res.headers.get("content-disposition"), res.headers.get("content-security-policy")];
	});
	check("a page of the person's own is never run at the cloud's address", /^attachment/.test(raw[0]) && /sandbox/.test(raw[1]), raw.join(" | "));

	// ── shared with me, and the account ─────────────────────────────────────
	await page.click("#to-shared");
	check("Shared with me says what will show there", (await until(page, () => document.querySelector("h1")?.textContent === "Shared with me")) && (await page.textContent("#shared")).startsWith("Nothing is shared with you yet."));
	await page.click("#to-account");
	check("Account is the account page as before", (await until(page, () => document.querySelector("h1")?.textContent === "Your account")) && (await page.locator("#installs .row").count()) === 1);

	// ── a file's address, with nobody signed in ─────────────────────────────
	const fileUrl = `${cloud.url}/f/${(await (await context.request.get(`${cloud.url}/cloud/api/files`)).json()).files.find((f) => f.path === "Documents/Trip.md").id}`;
	const other = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2 });
	const phone = await other.newPage();
	phone.on("pageerror", (e) => problems.push(`pageerror (phone): ${e.message.slice(0, 200)}`));
	await phone.goto(fileUrl);
	check("a file's address asks whoever is not signed in to sign in", (await until(phone, () => document.querySelector("h1")?.textContent === "Sign in to Zimmo Cloud", null, 15_000)) && phone.url().includes("/cloud/?next="), phone.url());
	await signIn(phone);
	const phoneFrame = await noteFrame(phone);
	check("and then opens the file", phone.url() === fileUrl && !!phoneFrame && (await until(phoneFrame, () => document.querySelector("#note").innerText.includes("Sunday: written at home."))));
	await phone.screenshot({ path: `${SHOTS}/files-phone-open.png` });
	await phone.goto(`${cloud.url}/cloud/files/Documents`);
	await until(phone, () => !!document.querySelector('#files [data-file="Documents/Trip.md"]'));
	check("on a phone the files page fits its width", await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(await phone.evaluate(() => document.documentElement.scrollWidth)));
	await phone.screenshot({ path: `${SHOTS}/files-phone.png` });
	// signing out in one browser ends its open pages; the other browser goes on
	await phone.goto(fileUrl);
	await noteFrame(phone);
	await page.click("#sign-out");
	await until(page, () => document.querySelector("h1")?.textContent === "Sign in to Zimmo Cloud");
	await page.goto(fileUrl);
	check("signed out, the first browser's address of the file asks to sign in again", await until(page, () => document.querySelector("h1")?.textContent === "Sign in to Zimmo Cloud", null, 15_000));
	check("and the phone, still signed in, still has its page", !!(await noteFrame(phone)));
	await other.close();

	check("the pages asked nothing of any other site", elsewhere.length === 0, elsewhere.join(", "));
	const refusals = problems.filter((p) => !/status of (400|401|403|404)/.test(p) && !p.includes("focus-without-user-activation"));
	check("the console saw only the refusals that were asked for", refusals.length === 0, refusals.join(" | "));
} finally {
	await browser.close();
	for (const child of running) child.kill("SIGTERM");
}
console.log(failed ? `\n${failed} failed, ${held} held` : `\nall ${held} held`);
process.exitCode = failed ? 1 : 0;
