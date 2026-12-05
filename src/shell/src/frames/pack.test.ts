// Bringing an app's modules to a frame: each import written as the address it has there.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asset, modules, safe } from "./pack.ts";

const FILES: Record<string, string> = {
	"assets/index.js": 'import{a}from"./vendor.js";import "../@lib/icons.js";const w=new URL("engine.wasm",import.meta.url);const later=()=>import(`./late.js`);const never=(x)=>import(x);const text="from \\"./not-code.js\\"";export{a,w,later,never,text};',
	"assets/vendor.js": 'export const a = 1; export const here = import.meta.url; const also = import("./late.js");',
	"assets/late.js": "export default 2;",
	"@lib/icons.js": 'import { core } from "./page-core.js"; export const icons = core;',
	"@lib/page-core.js": 'export const core = "core"; import "bare-name";',
	"editor.js": 'import "./icons.js"; export const editor = 1;',
};
let asked: string[] = [];
const real = globalThis.fetch;
beforeAll(() => {
	globalThis.fetch = (async (url: string) => {
		const q = new URL(url, "http://h").searchParams;
		asked.push(`${q.get("app")} ${q.get("path")}`);
		const text = FILES[q.get("path") ?? ""];
		return text === undefined ? new Response("", { status: 404 }) : new Response(text);
	}) as typeof fetch;
});
afterAll(() => void (globalThis.fetch = real));

describe("an app's modules for one frame", () => {
	const base = "http://h/frame/win_1.abc/";

	it("every module the entry reaches comes along, each import written as its address in the frame", async () => {
		const out = await modules("zimmo.doc@1", base, [{ src: "assets/index.js" }]);
		const by = Object.fromEntries(out.map((m) => [m.url.slice(base.length), m.text]));
		expect(Object.keys(by).sort()).toEqual(["@lib/icons.js", "@lib/page-core.js", "assets/index.js", "assets/late.js", "assets/vendor.js"]);
		const entry = by["assets/index.js"]!;
		expect(entry).toContain(`import{a}from"${base}assets/vendor.js";`);
		expect(entry).toContain(`import "${base}@lib/icons.js";`);
		// the module's own address stands where import.meta.url stood: a file beside it is still found
		expect(entry).toContain(`new URL("engine.wasm","${base}assets/index.js")`);
		// import() of a plain name, quoted or in backticks; one of anything else is left as written
		expect(entry).toContain(`import("${base}assets/late.js")`);
		expect(entry).toContain("import(x)");
		// words in a string that only look like an import are not touched
		expect(entry).toContain('const text="from \\"./not-code.js\\""');
		expect(by["assets/vendor.js"]).toContain(`export const here = "${base}assets/vendor.js"`);
		expect(by["@lib/icons.js"]).toContain(`from "${base}@lib/page-core.js"`);
		expect(by["@lib/page-core.js"]).toContain('import "bare-name"');
	});

	it("a second frame gets the same modules under its own address, with nothing fetched again", async () => {
		asked = [];
		const other = "http://h/frame/win_2.def/";
		const out = await modules("zimmo.doc@1", other, [{ src: "assets/index.js" }]);
		expect(asked).toEqual([]);
		expect(out.find((m) => m.url === `${other}assets/vendor.js`)?.text).toContain(`"${other}assets/vendor.js"`);
	});

	it("a module written in the page brings what it imports; one that cannot be had is left to the frame", async () => {
		const out = await modules("zimmo.html@1", base, [{ text: 'import { createEditor } from "./editor.js"; import "./gone.js";' }, { text: "not ( a module" }]);
		expect(out.map((m) => m.url.slice(base.length)).sort()).toEqual(["editor.js"]);
		// (editor.js names ./icons.js, which this app does not have: it stays an address for the frame to try)
		expect(out[0]!.text).toContain(`import "${base}icons.js"`);
	});

	it("a file is fetched once, and a path never leads out of the app", async () => {
		asked = [];
		await Promise.all([asset("a@1", "assets/late.js"), asset("a@1", "assets/late.js")]);
		expect(asked).toEqual(["a@1 assets/late.js"]);
		await expect(asset("a@1", "nothing.js")).rejects.toThrow();
		expect(safe("assets/a.js") && safe("@lib/x.woff2")).toBe(true);
		expect([safe("../x"), safe("/etc/passwd"), safe("a/../../b"), safe(""), safe(3), safe("a\\\\b")]).toEqual([false, false, false, false, false, false]);
	});
});
