// Zimmo Cloud's pages in a real browser, on a cloud started for this check: an account made,
// confirmed from its mail, signed out of and in to, its password changed and reset, its installs
// listed and removed, the account deleted. The mails are read from the cloud's own log.
//
//   node check/cloud.mjs        starts a cloud on 4676, and stops it
//   HEADED=1                    shows the browser

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const decks = process.env.DECKS_APP_DIR ?? "/Users/dotin13/Documents/DotGit/dotty-programs/decks";
const { chromium } = createRequire(path.join(decks, "package.json"))("playwright");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 4676;
const SHOTS = process.env.ZCLOUD_OUT ?? "/tmp/zcloud/shots";
const root = "/tmp/zcloud/root";
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(SHOTS, { recursive: true });
const url = `http://127.0.0.1:${PORT}`;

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
const derive = (password, email) => crypto.pbkdf2Sync(password, `zimmo-cloud:${email}`, 600_000, 32, "sha256").toString("hex");
const mails = (to) => (fs.existsSync(path.join(root, ".zimmo/mail.jsonl")) ? fs.readFileSync(path.join(root, ".zimmo/mail.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.to === to) : []);
const linkFor = (to, page) => new RegExp(`(/cloud/${page}\\?token=\\S+)`).exec(mails(to).findLast((m) => m.text.includes(`/cloud/${page}?token=`))?.text ?? "")?.[1];

const child = spawn(process.env.ZIMMO_CLOUD_CMD ?? path.join(PROJECT, "target/debug/zimmo-cloud"), [], { env: { ...process.env, ZIMMO_INSTALL: process.env.ZIMMO_INSTALL ?? PROJECT, ZIMMO_ROOT: root, ZIMMO_PORT: String(PORT), ZIMMO_RELAY: "1", ZIMMO_NO_WORKERS: "1" }, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
child.stdout.on("data", (d) => (log += d));
child.stderr.on("data", (d) => (log += d));
const browser = await chromium.launch({ channel: "chrome", headless: !process.env.HEADED });
try {
	for (const end = Date.now() + 20_000; ; await sleep(120)) {
		if (child.exitCode !== null) throw new Error(`The cloud did not start:\n${log}`);
		if (await fetch(`${url}/cloud/api/info`).then((r) => r.ok, () => false)) break;
		if (Date.now() > end) throw new Error(`The cloud did not answer:\n${log}`);
	}
	const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 1 });
	const page = await context.newPage();
	const problems = [];
	const sent = []; // what the page posted to the cloud
	const elsewhere = []; // anything it asked of another site
	page.on("console", (m) => m.type() === "error" && problems.push(m.text().slice(0, 200)));
	page.on("pageerror", (e) => problems.push(`pageerror: ${e.message.slice(0, 200)}`));
	page.on("request", (r) => {
		if (!r.url().startsWith(url)) elsewhere.push(r.url());
		if (r.method() !== "GET") sent.push(`${r.url()} ${r.postData() ?? ""}`);
	});
	const said = (words) => until(page, (words) => document.querySelector("#say.on")?.textContent.includes(words), words);
	const shot = async (name) => (await sleep(350), page.screenshot({ path: `${SHOTS}/${name}.png` }));
	const EMAIL = "ana@example.com";
	const PASS = "correct horse battery";

	// ── the front door ──────────────────────────────────────────────────────
	await page.goto(url);
	check("the cloud's address leads to its sign-in page", (await until(page, () => document.querySelector("h1")?.textContent === "Sign in to Zimmo Cloud")) && page.url() === `${url}/cloud/`);
	await shot("sign-in");
	await page.click("#to-new");
	check("Create an account: its own page, with the name asked first", (await until(page, () => document.querySelector("h1")?.textContent === "Create your account")) && page.url().endsWith("/cloud/new") && (await page.evaluate(() => document.activeElement?.id)) === "name");
	await page.fill("#name", "Ana Reis");
	await page.fill("#email", EMAIL);
	await page.fill("#password", "short");
	await page.click("#submit");
	check("a password under 8 characters is turned back in words, and nothing is sent", (await said("at least 8 characters")) && sent.length === 0);
	await page.fill("#password", PASS);
	await page.press("#password", "Enter");
	check("the account is made, and the page is the account's", (await until(page, () => document.querySelector("h1")?.textContent === "Your account")) && page.url().endsWith("/cloud/account") && (await page.textContent("#who-name")) === "Ana Reis");
	check("what was sent holds no password: a value made from it instead", sent.length === 1 && !sent[0].includes(PASS) && sent[0].includes(`"auth":"${derive(PASS, EMAIL)}"`), sent[0]?.slice(0, 160));
	check("the account has a handle, and its address waits to be confirmed", (await page.inputValue("#handle")) === "ana-reis" && (await page.textContent("#you")).includes("Not confirmed yet") && (await page.textContent("#email-now")) === EMAIL);
	check("no ZimmoOS is registered yet, and the page says how one comes to be", (await page.textContent("#installs")).includes("registers itself at its first run"));
	await shot("account-new");

	// ── the confirming mail ─────────────────────────────────────────────────
	const confirm = linkFor(EMAIL, "verify");
	await page.goto(url + confirm);
	check("the link in the mail confirms the address", await until(page, () => document.querySelector("#confirmed")?.textContent === "ana@example.com is the address of your account."));
	check("and is taken out of the address, so it is not left in the history", page.url() === `${url}/cloud/verify`);
	await page.click(".links a");
	check("the account page says Confirmed, and offers no second mail", (await until(page, () => document.querySelector("#you")?.textContent.includes("Confirmed"))) && (await page.locator("#resend").count()) === 0);
	await page.goto(url + confirm.replace(/.$/, "x"));
	check("a link changed by a letter is said to be no good", await until(page, () => document.querySelector("h1")?.textContent === "This link is no longer good"));
	await page.goto(`${url}/cloud/account`);
	await until(page, () => !!document.querySelector("#name"));

	// ── the account, changed ────────────────────────────────────────────────
	await page.fill("#name", "Ana R.");
	await page.press("#name", "Tab");
	check("Name: changed, and the bar follows", (await said("Your name is changed")) && (await until(page, () => document.querySelector("#who-name")?.textContent === "Ana R.")));
	await page.fill("#handle", "admin");
	await page.press("#handle", "Tab");
	check("Handle: a word the cloud keeps is refused in words, and the old one stands", (await said("not a word the cloud keeps")) && (await until(page, () => document.querySelector("#handle")?.value === "ana-reis")));
	await page.fill("#handle", "ana");
	await page.press("#handle", "Tab");
	check("Handle: changed", (await said("Your handle is changed")) && (await page.inputValue("#handle")) === "ana");

	// a second browser signed in to the same account
	const other = await browser.newContext();
	const second = await other.newPage();
	await second.goto(`${url}/cloud/`);
	await second.fill("#email", EMAIL);
	await second.fill("#password", PASS);
	await second.click("#submit");
	check("a second browser signs in, and is shown the account's files", await until(second, () => document.querySelector("h1")?.textContent === "Your files"));
	check("and the account's address is told of the new browser", mails(EMAIL).some((m) => m.subject === "New sign-in to your Zimmo Cloud account" && /Chrome on/.test(m.text)));

	await page.click("#change-password");
	check("Change password opens a small form in place, with the keyboard in it", (await until(page, () => document.activeElement?.id === "current")) && (await page.textContent("#sheet-says")).includes("sign in again"));
	await page.fill("#current", "not the password");
	await page.fill("#next", "third phrase here");
	await page.click("#confirm");
	check("a wrong current password is refused", await said("That password is not right"));
	await page.fill("#current", PASS);
	await page.fill("#next", "third phrase here");
	await page.click("#confirm");
	check("the password is changed, and this browser stays signed in", (await said("Your password is changed")) && (await until(page, () => !document.querySelector("#current") && document.querySelector("h1")?.textContent === "Your account")));
	await second.reload();
	check("the other browser is signed out by it", await until(second, () => document.querySelector("h1")?.textContent === "Sign in to Zimmo Cloud"));
	await other.close();
	await shot("account");

	// ── out, in, forgotten ──────────────────────────────────────────────────
	await page.click("#sign-out");
	check("Sign out leads back to the sign-in page", (await until(page, () => document.querySelector("h1")?.textContent === "Sign in to Zimmo Cloud")) && page.url() === `${url}/cloud/`);
	await page.goto(`${url}/cloud/account`);
	check("the account page is nobody's when signed out", (await until(page, () => document.querySelector("h1")?.textContent === "Sign in to Zimmo Cloud")) && page.url() === `${url}/cloud/`);
	await page.fill("#email", EMAIL);
	await page.fill("#password", PASS);
	await page.click("#submit");
	check("the old password no longer signs in, told as any wrong sign-in is", await said("That email and password do not match"));
	await page.click("#to-forgot");
	await page.fill("#email", EMAIL);
	await page.click("#submit");
	check("Forgot: the same words whoever asks", await until(page, () => document.querySelector("#sent")?.textContent.startsWith("If that address has an account")));
	const reset = linkFor(EMAIL, "reset");
	await page.goto(url + reset);
	check("the reset link asks for a new password, and says whose", (await until(page, () => document.querySelector("#for")?.textContent === "For ana@example.com")) && page.url() === `${url}/cloud/reset`);
	await page.fill("#password", "a fourth pass phrase");
	await page.fill("#again", "a fourth pass phrasd");
	await page.click("#submit");
	check("two passwords that differ are turned back", await said("not the same"));
	await page.fill("#again", "a fourth pass phrase");
	await page.click("#submit");
	check("the new password is set and the browser is signed in", (await until(page, () => document.querySelector("h1")?.textContent === "Your account")) && (await said("Your password is changed")));
	await page.goto(url + reset);
	check("the link was good once", await until(page, () => document.querySelector("#gone")?.textContent.includes("run out or was used already")));
	await page.goto(`${url}/cloud/account`);
	await until(page, () => !!document.querySelector("#installs"));

	// ── installs ────────────────────────────────────────────────────────────
	const install = await (await fetch(`${url}/cloud/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.77" }, body: JSON.stringify({ email: EMAIL, auth: derive("a fourth pass phrase", EMAIL), install: "Studio Mac" }) })).json();
	const works = async () => (await fetch(`${url}/relay/shares`, { headers: { authorization: `Bearer ${install.install.token}` } })).status;
	await page.reload();
	check("a ZimmoOS that registered is listed with its name and when it was seen", (await until(page, () => document.querySelector("#installs .row .what")?.textContent === "Studio MacSeen just now")) && (await works()) === 200, await page.textContent("#installs"));
	await shot("installs");
	await page.click("#installs .row button");
	check("Remove asks once more on the same button", (await until(page, () => document.querySelector("#installs .row button")?.textContent === "Remove for good")) && (await works()) === 200);
	await page.click("#installs .row button");
	check("then the install is gone and its key opens nothing", (await said("Its key is good for nothing now")) && (await until(page, () => !document.querySelector("#installs .row"))) && (await works()) === 401);

	// ── taking it out, and away ─────────────────────────────────────────────
	const [download] = await Promise.all([page.waitForEvent("download"), page.click("#export")]);
	const exported = JSON.parse(fs.readFileSync(await download.path(), "utf8"));
	check("Take your account out downloads what the cloud keeps, without the hash", download.suggestedFilename() === "zimmo-cloud-account.json" && exported.account.email === EMAIL && !JSON.stringify(exported).includes("scrypt"));
	await page.setViewportSize({ width: 360, height: 720 });
	await sleep(250);
	check("on a narrow screen nothing runs off the side", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
	await shot("narrow");
	await page.setViewportSize({ width: 1100, height: 800 });
	await page.click("#delete");
	await page.fill("#current", "not it");
	await page.click("#confirm");
	check("Delete asks for the password, and a wrong one deletes nothing", (await said("That password is not right")) && (await page.textContent("#who-name")) === "Ana R.");
	await page.fill("#current", "a fourth pass phrase");
	await page.click("#confirm");
	check("the account is deleted, and the page is the sign-in page", (await said("Your account is deleted")) && (await until(page, () => document.querySelector("h1")?.textContent === "Sign in to Zimmo Cloud")));
	await page.fill("#email", EMAIL);
	await page.fill("#password", "a fourth pass phrase");
	await page.click("#submit");
	check("and there is no such account to sign in to", await said("That email and password do not match"));

	// ── the whole of it ─────────────────────────────────────────────────────
	const dark = await browser.newContext({ colorScheme: "dark", viewport: { width: 1100, height: 800 } });
	const night = await dark.newPage();
	await night.goto(`${url}/cloud/`);
	await until(night, () => !!document.querySelector("h1"));
	check("in the dark the page is dark", (await night.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)) === "rgb(22, 22, 24)");
	await night.screenshot({ path: `${SHOTS}/dark.png` });
	await dark.close();
	check("the pages asked nothing of any other site", elsewhere.length === 0, elsewhere.join(", "));
	check("no password was ever in what the pages sent", !sent.some((s) => s.includes(PASS) || s.includes("third phrase here") || s.includes("a fourth pass phrase")));
	const refusals = problems.filter((p) => !/status of (400|401|403|409|429)/.test(p));
	check("the console saw only the refusals that were asked for", refusals.length === 0, refusals.join(" | "));
} finally {
	await browser.close();
	child.kill("SIGTERM");
}
console.log(failed ? `\n${failed} failed, ${held} held` : `\nall ${held} held`);
process.exitCode = failed ? 1 : 0;
