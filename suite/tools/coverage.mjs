#!/usr/bin/env node
// What of the contracts the suite touches, and what it never does.
//
//   node tools/coverage.mjs
//
// Runs the suite once (against whichever Core ZIMMO_CORE_CMD names) with ZIMMO_SUITE_COVERAGE set,
// so every test file leaves the tools it called, the events it saw and the error codes it got; then
// lists each tool, event type and error code of contracts/ that no test touched. A contract nobody
// touches is written down but not proved: the list belongs in suite/README.md.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SUITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const contracts = (name) => JSON.parse(fs.readFileSync(path.join(SUITE, "../contracts", name), "utf8"));
const tmp = process.env.ZIMMO_SUITE_TMP ?? "/tmp/zsuite";
fs.mkdirSync(tmp, { recursive: true });
const dir = fs.mkdtempSync(path.join(tmp, "coverage-"));

const run = spawnSync(process.execPath, ["--test", "--test-timeout=120000", "--test-force-exit", "test/"], { cwd: SUITE, env: { ...process.env, ZIMMO_SUITE_COVERAGE: dir }, encoding: "utf8" });
const summary = run.stdout.split("\n").filter((l) => /^ℹ (tests|pass|fail|skipped)/.test(l)).join("  ");

const seen = { tools: {}, events: {}, errors: {} };
for (const file of fs.readdirSync(dir)) {
	const one = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
	for (const kind of Object.keys(seen)) for (const [name, n] of Object.entries(one[kind])) seen[kind][name] = (seen[kind][name] ?? 0) + n;
}
fs.rmSync(dir, { recursive: true, force: true });

const report = (title, all, touched) => {
	const never = all.filter((name) => !touched[name]);
	console.log(`\n${title}: ${all.length - never.length} of ${all.length} touched`);
	if (never.length) console.log(`  never: ${never.join(", ")}`);
};
console.log(summary);
report("Tools called", contracts("tools.json").tools.map((t) => t.name), seen.tools);
report("Event types seen", Object.keys(contracts("events.json").events), seen.events);
report("Error codes returned", Object.keys(contracts("errors.json").codes), seen.errors);
process.exit(run.status ?? 1);
