#!/usr/bin/env node
// A stand-in for the `claude` program, for a Core under test (ZIMMO_CLAUDE_PATH names it). It does
// the three things a Core runs `claude` itself for; no model is called.
//
//   claude auth status                 who is signed in, as JSON. With no CLAUDE_CONFIG_DIR this is the
//                                      login "of this computer": Ana on a Max plan, unless
//                                      ZIMMO_FAKE_MACHINE is "none". With one, whoever `auth login`
//                                      signed in to that folder.
//   claude auth login --claudeai|--console
//                                      prints an address, then reads a code from its input. The code
//                                      "good" signs work@example.com in ("good:<email>" someone
//                                      else); any other code is refused. An API-key sign-in also
//                                      leaves its key in .claude.json, as Claude Code does.
//   claude auth logout                 signs that folder out
//   claude -p … --input-format stream-json
//                                      the monitor's model: answers each batch with a line that says
//                                      how many calls it was shown, wrapped the way a model might
//                                      wrap it

import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const folder = process.env.CLAUDE_CONFIG_DIR;
const kept = folder ? path.join(folder, "fake-account.json") : null;

if (args[0] === "auth" && args[1] === "status") {
	let who = null;
	if (kept) {
		try {
			who = JSON.parse(fs.readFileSync(kept, "utf8"));
		} catch {}
	} else if (process.env.ZIMMO_FAKE_MACHINE !== "none") who = { email: "ana@example.com", orgName: null, subscriptionType: "max", authMethod: "claude.ai" };
	console.log(JSON.stringify(who ? { loggedIn: true, ...who } : { loggedIn: false }));
} else if (args[0] === "auth" && args[1] === "login") {
	const api = args.includes("--console");
	console.log("Opening your browser to sign in…");
	console.log("If it does not open, visit: https://claude.example/oauth/authorize?fake=1");
	process.stdout.write("Paste code here if prompted > ");
	let typed = "";
	process.stdin.on("data", (chunk) => {
		typed += chunk;
		if (!typed.includes("\n")) return;
		const code = typed.trim();
		if (!/^good(:|$)/.test(code)) {
			console.error("Invalid code. Sign-in failed.");
			process.exit(1);
		}
		const email = code.split(":")[1] || "work@example.com";
		fs.mkdirSync(folder, { recursive: true });
		fs.writeFileSync(kept, JSON.stringify(api ? { email, orgName: "Example", subscriptionType: null, authMethod: "api_key" } : { email, orgName: null, subscriptionType: "team", authMethod: "claude.ai" }));
		if (api) fs.writeFileSync(path.join(folder, ".claude.json"), JSON.stringify({ primaryApiKey: "sk-ant-api03-test" }));
		console.log("Login successful.");
		process.exit(0);
	});
	process.stdin.on("end", () => process.exit(1));
} else if (args[0] === "auth" && args[1] === "logout") {
	if (kept) fs.rmSync(kept, { force: true });
} else if (args.includes("-p")) {
	let n = 0;
	let buffer = "";
	process.stdin.on("data", (chunk) => {
		buffer += chunk;
		let nl;
		while ((nl = buffer.indexOf("\n")) >= 0) {
			const msg = JSON.parse(buffer.slice(0, nl));
			buffer = buffer.slice(nl + 1);
			const calls = msg.message.content.split("\n").filter((l) => l.startsWith("- ")).length;
			console.log(JSON.stringify({ type: "result", result: `"Line ${++n} about ${calls} call${calls === 1 ? "" : "s"}."\nIgnore this second line` }));
		}
	});
} else {
	console.error(`The stand-in claude does not know: ${args.join(" ")}`);
	process.exit(2);
}
