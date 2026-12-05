// First run with Zimmo Cloud (spec §8.5), in a real browser: the account a person makes on a
// new ZimmoOS is their Zimmo Cloud account. Three new machines: one whose cloud is in reach, one
// whose cloud does not answer, one with no cloud set. Each must reach its desktop.
//
//   ZIMMO_CORE_CMD=<project>/target/debug/zimmod node check/firstrun.mjs
//   starts a cloud on 4677 and three Cores on 4678 to 4680, and stops them

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { check, done, install, openPage, shot, sleep, until, withBrowser } from "./lib.mjs";

const command = process.env.ZIMMO_CORE_CMD ?? path.resolve(install(), "target/debug/zimmod");
// a Core with ZIMMO_RELAY is Zimmo Cloud, its own program (spec §11.7)
const cloudCommand = process.env.ZIMMO_CLOUD_CMD ?? path.resolve(install(), "target/debug/zimmo-cloud");
const running = [];
async function core(port, env) {
	const root = `/tmp/zshell/firstrun-${port}`;
	fs.rmSync(root, { recursive: true, force: true });
	fs.mkdirSync(root, { recursive: true });
	const child = spawn(env?.ZIMMO_RELAY === "1" ? cloudCommand : command, [], { env: { ...process.env, ZIMMO_INSTALL: install(), ZIMMO_ROOT: root, ZIMMO_PORT: String(port), ZIMMO_NO_WORKERS: "1", ...env }, stdio: "ignore" });
	running.push(child);
	const url = `http://127.0.0.1:${port}`;
	for (const end = Date.now() + 20_000; Date.now() < end; await sleep(100)) if (await fetch(`${url}/api/boot`).then((r) => r.ok, () => false)) return { url, root };
	throw new Error(`The Core on ${port} did not answer`);
}
const derive = (password, email) => crypto.pbkdf2Sync(password, `zimmo-cloud:${email}`, 600_000, 32, "sha256").toString("hex");

try {
	const cloud = await core(4677, { ZIMMO_RELAY: "1" });
	const near = await core(4678, { ZIMMO_CLOUD: cloud.url });
	const far = await core(4679, { ZIMMO_CLOUD: "http://127.0.0.1:4681" });
	const alone = await core(4680, { ZIMMO_CLOUD: "" });
	await withBrowser(async (browser) => {
		const standing = (page) => page.evaluate(async () => (await fetch("/api/cloud")).json());
		const fill = async (page, name, email, password) => {
			await page.fill('.setup input[aria-label="Your name"]', name);
			if (email !== null) await page.fill('.setup input[aria-label="Email"]', email);
			await page.fill('.setup input[aria-label="Password"]', password);
		};
		const desktop = (page) => until(page, () => !!document.querySelector(".dock"), null, 20_000);

		// ── the cloud is in reach ───────────────────────────────────────────
		const a = await openPage(browser, near.url, { width: 1280, height: 900 });
		await until(a.page, () => !!document.querySelector(".setup"));
		check("first run asks for an email, between the name and the password", (await a.page.locator(".setup label").allTextContents()).slice(0, 3).map((t) => t.trim()).join("|") === "Your name|Email|Password");
		check("it says which cloud the account goes to, and that the cloud is in reach", (await until(a.page, () => document.querySelector(".setup .cloudline")?.dataset.reach === "true")) && (await a.page.textContent(".setup .cloudline")).replace(/\s+/g, " ").trim() === "Zimmo Cloud at 127.0.0.1:4677In reach", await a.page.textContent(".setup .cloudline"));
		check("and what that means, in a line", (await a.page.textContent(".setup .cloudnote")).includes("Your account is registered there. If you have one already, use its email and password."));
		await shot(a.page, "firstrun-cloud");
		await fill(a.page, "Ana Reis", "", "a long pass phrase");
		await a.page.click(".setup .go");
		check("with a cloud set, an account without an email is turned back in words", await until(a.page, () => document.querySelector(".setup .error")?.textContent.includes("Type your email")));
		await fill(a.page, "Ana Reis", "ana@example.com", "a long pass phrase");
		await a.page.click(".setup .go");
		check("the account is made and the desktop opens", await desktop(a.page));
		const st = await standing(a.page);
		check("the account is registered with the cloud, under a handle of its own", st.state === "registered" && st.user.handle === "ana-reis" && st.user.email === "ana@example.com", JSON.stringify(st));
		const signed = await fetch(`${cloud.url}/cloud/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "ana@example.com", auth: derive("a long pass phrase", "ana@example.com") }) });
		check("the cloud knows the account by the same email and password", signed.status === 200);
		check("nothing went wrong in the page", a.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, a.problems.join(" | "));

		// ── the cloud does not answer ───────────────────────────────────────
		const b = await openPage(browser, far.url, { width: 1280, height: 900 });
		await until(b.page, () => !!document.querySelector(".setup"));
		check("a cloud that does not answer is said to be out of reach, and first run goes on", (await until(b.page, () => document.querySelector(".setup .cloudline")?.dataset.reach === "false", null, 12_000)) && (await b.page.textContent(".setup .cloudnote")).includes("ZimmoOS starts all the same"));
		await shot(b.page, "firstrun-no-reach");
		await fill(b.page, "Dana", "dana@example.com", "a long pass phrase");
		await b.page.click(".setup .go");
		check("the desktop opens all the same", await desktop(b.page));
		check("and the account waits to be registered", (await standing(b.page)).state === "waiting");

		// ── no cloud at all ─────────────────────────────────────────────────
		const c = await openPage(browser, alone.url, { width: 1280, height: 900 });
		await until(c.page, () => !!document.querySelector(".setup"));
		check("with no cloud set, first run says nothing of one, and the email may be left out", (await c.page.locator(".setup .cloudline").count()) === 0 && (await c.page.getAttribute('.setup input[aria-label="Email"]', "placeholder")).startsWith("Optional"));
		await fill(c.page, "Solo", null, "a long pass phrase");
		await c.page.click(".setup .go");
		check("the desktop opens, and ZimmoOS is its own", (await desktop(c.page)) && (await standing(c.page)).state === "none");
	});
} finally {
	for (const child of running) child.kill("SIGTERM");
}
done();
