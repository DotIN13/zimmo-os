// The starter app and the kit, in real Chrome: what an agent gets from app_guide, installed as it
// is and opened in a window; then the same app with three lines of its own CSS, to see that a
// page's own rules win over the kit's and that a token restyles every piece at once.
//
//   ZIMMO_CORE_CMD=<project>/target/debug/zimmod node check/starter.mjs
import fs from "node:fs";
import path from "node:path";
import { PROJECT, bare, check, done, frameOf, screen, sleep, soon, until, withBrowser, withCore } from "../../check-lib/lib.mjs";

const SHOTS = process.env.ZSTARTER_OUT ?? "/tmp/zstarter/shots";
fs.mkdirSync(SHOTS, { recursive: true });
const STARTER = path.join(PROJECT, "system/lib/starter.app");

await withCore({ port: 4674, scratch: "/tmp/zstarter" }, ({ url, root }) =>
	withBrowser(async (browser) => {
		const one = await screen(browser, url, { width: 1280, height: 860 });
		await bare(one);
		const page = one.page;
		const home = path.join(root, "ana");

		// as an agent would: ask for the guide, write the starter's files, install it
		const guide = await one.call("app_guide", {});
		check("app_guide hands over the guide and the starter's four files", /^# Making an app/.test(guide.guide) && Object.keys(guide.starter).length === 4, Object.keys(guide.starter ?? {}).join(", "));
		check("the starter it hands over is the one this system ships", guide.starter["index.html"] === fs.readFileSync(path.join(STARTER, "index.html"), "utf8"));
		const install = async (folder, files) => {
			fs.mkdirSync(path.join(home, folder), { recursive: true });
			for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(home, folder, name), text);
			return one.call("app_write", { folder: `~/${folder}` });
		};
		const made = await install("Apps/starter.app", guide.starter);
		check("installed as it is, it is an app", made.app === "you.starter", JSON.stringify(made).slice(0, 200));

		const open = async (app, title, place) => {
			const w = await one.call("window_create", { app, title, place });
			if (!page.url().startsWith(url)) await page.goto(url);
			const frame = await frameOf(page, w.id, "#add");
			await one.call("window_focus", { id: w.id });
			await until(page, (id) => document.querySelector(`.window.focused[data-id="${id}"]`)?.getAnimations().length === 0, w.id);
			await sleep(300);
			return { w, frame };
		};
		const a = await open("you.starter", "Things", { x: 80, y: 40, w: 420, h: 480 });
		const css = (frame, sel, prop) => frame.evaluate(([sel, prop]) => getComputedStyle(document.querySelector(sel))[prop], [sel, prop]);
		const px = (v) => Math.round(parseFloat(v));

		// the kit's pieces, as the built-in apps wear them
		const accent = await a.frame.evaluate(() => { const probe = document.createElement("i"); probe.style.color = "var(--z-accent)"; document.body.append(probe); const c = getComputedStyle(probe).color; probe.remove(); return c; });
		const bar = await a.frame.evaluate(() => { const probe = document.createElement("i"); probe.style.cssText = "position:absolute;height:var(--z-bar)"; document.body.append(probe); const want = probe.getBoundingClientRect().height; probe.remove(); const r = document.querySelector(".z-bar").getBoundingClientRect(); return { top: r.top, height: r.height, want }; });
		check("its bar is the window's top row, as tall as the system's bars", bar.top === 0 && Math.abs(bar.height - bar.want) < 0.6 && bar.height > 40, JSON.stringify(bar));
		check("the button to press wears the accent", (await css(a.frame, "#add", "backgroundColor")) === accent && px(await css(a.frame, "#add", "height")) === 28, `${await css(a.frame, "#add", "backgroundColor")} vs ${accent}`);
		check("the field is the kit's field", px(await css(a.frame, "#text", "height")) === 28 && (await css(a.frame, "#text", "borderTopWidth")) === "0px");
		check("the tool in the bar sits in a group on glass", (await css(a.frame, ".z-group", "backdropFilter")).includes("blur") && px(await css(a.frame, "#more", "height")) === 26);

		// it works: a line added by hand, ticked, one added by an agent's action
		await a.frame.locator("#text").click();
		await page.keyboard.type("Book the tram");
		await page.keyboard.press("Enter");
		check("a line typed and entered is in the list, and in the file", (await until(a.frame, () => document.querySelectorAll("#list .z-line").length === 1)) && (await soon(async () => (await one.call("window_get", { id: a.w.id })).state.items[0]?.text === "Book the tram")));
		// (a new file is a draft until it is first changed, and then has a place of its own: its window says where)
		const file = (await one.mirror()).desktop.windows.find((x) => x.id === a.w.id).file;
		await one.call("app_call", { app: "you.starter", file, action: "add", input: { text: "Pack the adapter" } });
		check("an agent's action shows on the page at once", await until(a.frame, () => document.querySelectorAll("#list .z-line").length === 2 && /1 of 2|2 of 2/.test(document.getElementById("count").textContent)), await a.frame.locator("#count").textContent());
		await a.frame.locator("#list .z-switch").first().click();
		check("a switch flips a line to done", (await until(a.frame, () => document.querySelector("#list .z-switch").getAttribute("aria-checked") === "true" && document.querySelector("#list .z-line").classList.contains("done"))) && (await css(a.frame, "#list .z-switch", "backgroundColor")) !== (await css(a.frame, "#list .z-line:last-child .z-switch", "backgroundColor")));
		await a.frame.locator("#more").click();
		check("the menu is the kit's menu, with the system's icon in its item", (await until(a.frame, () => !!document.querySelector(".z-menu .z-item svg"))) && px(await css(a.frame, ".z-menu", "paddingTop")) === 5);
		await sleep(300);
		await page.screenshot({ path: `${SHOTS}/starter.png`, clip: { x: 70, y: 60, width: 440, height: 500 } });
		await a.frame.locator(".z-menu .z-item").click();
		check("its item acts: what is done is cleared", await until(a.frame, () => document.querySelectorAll("#list .z-line").length === 1));
		// the bar drags the window, its button is still pressed
		const at = () => page.evaluate((id) => { const r = document.querySelector(`.window[data-id="${id}"]`).getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y) }; }, a.w.id);
		const from = await at();
		await page.mouse.move(from.x + 220, from.y + 24);
		await page.mouse.down();
		for (let i = 1; i <= 6; i++) (await page.mouse.move(from.x + 220 + i * 5, from.y + 24 + i * 5)), await sleep(18);
		await page.mouse.up();
		await sleep(350);
		const moved = await at();
		check("the window is dragged by the starter's bar", moved.x - from.x === 30 && moved.y - from.y === 30, JSON.stringify([from, moved]));
		check("the summary an agent reads is the starter's own line", await soon(async () => /Things|A list/.test((await one.call("window_get", { id: a.w.id })).summary ?? "") || /left/.test((await one.call("window_get", { id: a.w.id })).summary ?? "")), JSON.stringify((await one.call("window_get", { id: a.w.id })).summary));

		// the same app with rules of its own: they win over the kit, whatever their specificity
		const own = guide.starter["index.html"].replace("</style>", `	/* this app's own look */
	body { --z-accent: #0a8f6a; }
	button { letter-spacing: 0.02em; }
	.z-button { height: 36px; border-radius: 3px; }
	#plain { margin-top: 10px; }
</style>`).replace('<p id="none" hidden>', '<button id="plain" type="button">A button with no kit class</button><p id="none" hidden>');
		const manifest = JSON.parse(guide.starter["manifest.json"]);
		Object.assign(manifest, { id: "you.own", name: "Own look", opens: [{ ext: ".own", role: "edit" }], creates: { ...manifest.creates, ext: ".own" } });
		const second = await install("Apps/own.app", { ...guide.starter, "manifest.json": JSON.stringify(manifest), "index.html": own });
		check("the changed copy installs too", second.app === "you.own", JSON.stringify(second).slice(0, 200));
		const b = await open("you.own", "Mine", { x: 540, y: 40, w: 420, h: 480 });
		check("a rule of the page's own, no more specific than the kit's, replaces the kit's", px(await css(b.frame, "#add", "height")) === 36 && (await css(b.frame, "#add", "borderTopLeftRadius")) === "3px");
		check("a bare element rule of the page wins over a kit class too: that is the layer", (await css(b.frame, "#add", "letterSpacing")) !== "normal");
		check("one token recolours every piece that uses it", (await css(b.frame, "#add", "backgroundColor")) === "rgb(10, 143, 106)");
		check("an element with no kit class has none of the kit's look", (await css(b.frame, "#plain", "backgroundColor")) === "rgba(0, 0, 0, 0)" && px(await css(b.frame, "#plain", "height")) < 28);
		await page.screenshot({ path: `${SHOTS}/own.png`, clip: { x: 530, y: 60, width: 440, height: 500 } });
		await page.screenshot({ path: `${SHOTS}/both.png`, clip: { x: 70, y: 60, width: 900, height: 500 } });

		check("nothing went wrong in the console", one.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, one.problems.join(" | ").slice(0, 300));
	}),
);
done();
