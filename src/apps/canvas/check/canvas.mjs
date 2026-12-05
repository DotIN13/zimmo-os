// Canvas in a real browser, on a Core started for this check: every main function by hand (tools,
// keys, the layers list, the properties, menus), what each leaves in the .pen file, a change from
// outside arriving while the person works, and two screens on one canvas.
//
//   node check/canvas.mjs        starts a Core on 4663, and stops it

import fs from "node:fs";
import path from "node:path";
import { bare, check, done, frameOf, screen, sleep, soon, until, withBrowser, withCore } from "../../check-lib/lib.mjs";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const SHOTS = "/tmp/zcanvas/shots";
fs.mkdirSync(SHOTS, { recursive: true });
const only = process.env.ONLY?.split(",");
const part = (name) => !only || only.includes(name);

await withCore({ port: 4663, scratch: "/tmp/zcanvas" }, ({ url, root }) =>
	withBrowser(async (browser) => {
		const one = await screen(browser, url);
		await bare(one);
		const onDisk = (name) => JSON.parse(fs.readFileSync(path.join(root, "ana/Documents", name), "utf8"));
		const all = (node, out = []) => {
			for (const kid of node.children ?? []) out.push(kid), all(kid, out);
			return out;
		};
		const items = (name) => all(onDisk(name));
		const fileHas = (name, test) => soon(() => test(items(name), onDisk(name)), 5000);

		/** Opens a canvas in a window on a screen; answers its frame and helpers that act in it by hand. */
		// the window ends above the shell's composer, so every press on its stage is the stage's
		const open = async (s, file, place = { x: 60, y: 30, w: 1200, h: 640 }) => {
			const w = await s.call("window_create", { file, place });
			if (!s.page.url().startsWith(url)) await s.page.goto(url);
			const frame = await frameOf(s.page, w.id, "#bar button");
			await s.call("window_focus", { id: w.id });
			await until(s.page, (id) => document.querySelector(`.window.focused[data-id="${id}"]`) && !document.querySelector(".window.leaving"), w.id);
			await until(frame, () => globalThis.canvas);
			// the window springs open: a press lands where it is aimed once it has come to rest
			await until(s.page, (id) => document.querySelector(`.window[data-id="${id}"]`).getAnimations().length === 0, w.id);
			await sleep(200);
			const stage = frame.locator("#stage");
			const box = () => stage.boundingBox();
			const facts = () => frame.evaluate(() => canvas.facts());
			/** A point of the stage (the drawing's own coordinates) as a point of the page. */
			const onPage = async ([x, y]) => {
				const [b, v] = [await box(), await frame.evaluate(() => canvas.view())];
				return [b.x + x * v.zoom + v.x, b.y + y * v.zoom + v.y];
			};
			const drag = async (from, to, { steps = 6, keys = [] } = {}) => {
				const [a, b] = [await onPage(from), await onPage(to)];
				await s.page.mouse.move(...a);
				await s.page.mouse.down();
				for (const k of keys) await s.page.keyboard.down(k);
				await s.page.mouse.move(...b, { steps });
				await s.page.mouse.up();
				for (const k of keys) await s.page.keyboard.up(k);
				await sleep(60);
			};
			const click = async (at, { shift = false } = {}) => {
				const p = await onPage(at);
				if (shift) await s.page.keyboard.down("Shift");
				await s.page.mouse.click(...p);
				if (shift) await s.page.keyboard.up("Shift");
				await sleep(60);
			};
			/** Puts the drawing's own 0, 0 at 40, 40 of the stage at full size, so a point given here is a known place on the screen. */
			const home = async () => {
				const b0 = await box();
				await s.page.mouse.move(b0.x + b0.width / 2, b0.y + b0.height / 2);
				for (let i = 0; i < 3; i++) {
					const v = await frame.evaluate(() => canvas.view());
					if (Math.abs(v.x - 40) < 0.5 && Math.abs(v.y - 40) < 0.5) return;
					await s.page.mouse.wheel(v.x - 40, v.y - 40);
					await sleep(80);
				}
			};
			const tool = (label) => frame.locator(`#bar button[aria-label="${label}"]`);
			const row = (label) => frame.locator("#layers .row", { has: frame.locator(".name", { hasText: new RegExp(`^${label}$`) }) });
			const field = (label) => frame.locator(`#props [aria-label="${label}"]`);
			const setField = async (label, value) => {
				await field(label).fill(String(value));
				await field(label).press("Enter");
				await sleep(80);
			};
			const menu = (label) => frame.locator("#pops .item", { hasText: label }).first();
			return { w, frame, stage, facts, home, onPage, drag, click, tool, row, field, setField, menu };
		};
		const press = async (s, keys) => {
			await s.page.keyboard.press(keys);
			if (process.env.TRACE) console.log("   key", keys, JSON.stringify(await s.page.frames().at(-1).evaluate(() => [document.hasFocus(), document.activeElement?.tagName + "#" + document.activeElement?.id, globalThis.canvas?.facts().tool, globalThis.canvas?.facts().editing]).catch((e) => String(e))), await s.page.evaluate(() => document.activeElement?.tagName));
		};

		// ── the example board opens as it is ──
		const TRIP = "Trip/Lisbon board.pen";
		const before = JSON.stringify(onDisk(TRIP));
		const a = await open(one, `~/Documents/${TRIP}`);
		await a.tool("Layers").click();
		if ((await a.tool("Properties").getAttribute("aria-pressed")) !== "true") await a.tool("Properties").click();
		await until(a.frame, () => document.querySelectorAll("#layers .row").length === 5);
		await sleep(300);
		check("opening a canvas changes nothing in its file", JSON.stringify(onDisk(TRIP)) === before);
		check("the layers list names what is on it, the front-most first", (await a.frame.locator("#layers .row .name").allTextContents()).join("|") === "Frame|Sunday|Saturday|Friday|Lisbon, three days", (await a.frame.evaluate(() => [document.getElementById("layers").hidden, document.querySelectorAll("#layers .row").length, canvas.facts().count].join())) + " " + (await a.frame.locator("#layers .row .name").allTextContents()).join("|"));
		check("the picture is drawn", await a.frame.evaluate(() => {
			const c = document.getElementById("stage");
			const px = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
			let inked = 0;
			for (let i = 3; i < px.length; i += 4 * 97) if (px[i] > 0) inked++;
			return inked > 50;
		}));
		await one.page.screenshot({ path: `${SHOTS}/board.png` });

		// ── a new canvas: each tool draws its item ──
		await one.call("file_write", { path: "~/Documents/Draw.pen", content: JSON.stringify({ version: "2.14", children: [] }) });
		await one.call("window_close", { id: a.w.id });
		const b = await open(one, "~/Documents/Draw.pen");
		await b.tool("Layers").click();
		if ((await b.tool("Properties").getAttribute("aria-pressed")) !== "true") await b.tool("Properties").click();
		await sleep(200);
		await b.home();
		const D = "Draw.pen";
		const kinds = () => items(D).map((i) => i.type);

		if (part("tools")) {
			await b.tool("Rectangle").click();
			check("a tool pressed is lit", (await b.tool("Rectangle").getAttribute("aria-pressed")) === "true");
			await b.drag([100, 100], [300, 220]);
			check("the rectangle tool draws a rectangle of the size dragged", await fileHas(D, (i) => i.some((n) => n.type === "rectangle" && n.width === 200 && n.height === 120 && n.x === 100 && n.y === 100)), JSON.stringify(items(D)));
			check("and goes back to the pointer, the new item selected", (await b.tool("Select").getAttribute("aria-pressed")) === "true" && (await b.facts()).items.length === 1);
			check("the properties show its size", (await b.field("W").inputValue()) === "200" && (await b.field("H").inputValue()) === "120");

			await press(one, "o");
			await b.drag([400, 100], [520, 220]);
			if (!check("O then a drag draws an ellipse", await fileHas(D, (i) => i.some((n) => n.type === "ellipse" && n.width === 120)), kinds())) {
				const at = await b.onPage([400, 100]);
				console.log("   at", at, await one.page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return [e?.tagName, e?.className, e?.parentElement?.className, [...document.querySelectorAll(".window")].map((w) => w.className + " " + w.dataset.id)]; }, at), JSON.stringify((await one.mirror()).desktop.windows.map((w) => [w.id, w.file, w.focused])), await b.frame.evaluate(() => JSON.stringify(canvas.view())));
				await one.page.screenshot({ path: `${SHOTS}/lost.png` });
			}
			await press(one, "f");
			await b.drag([80, 300], [380, 500]);
			check("F then a drag draws a frame", await fileHas(D, (i) => i.some((n) => n.type === "frame" && n.width === 300 && n.height === 200)), JSON.stringify(items(D).filter((n) => n.type === "frame")) + " engine " + JSON.stringify((await b.facts()).items.map((i) => [i.kind, i.w, i.h])));
			await press(one, "l");
			await b.drag([600, 100], [760, 180]);
			check("L then a drag draws a line", await fileHas(D, (i) => i.filter((n) => n.type === "path" || n.type === "line").length === 1), kinds());
			await press(one, "a");
			await b.drag([600, 240], [760, 300]);
			check("A then a drag draws an arrow", await fileHas(D, (i) => i.filter((n) => n.type === "path" || n.type === "line").length === 2), JSON.stringify(items(D).at(-1)));
			await press(one, "y");
			await b.drag([540, 240], [640, 340]);
			check("Y then a drag draws a polygon", await fileHas(D, (i) => i.some((n) => n.type === "polygon")), kinds());

			await press(one, "t");
			await b.click([560, 400]);
			check("T then a click opens a text to type in", await until(b.frame, () => !document.getElementById("field").hidden && document.activeElement?.id === "field"));
			await one.page.keyboard.type("Hello Lisbon", { delay: 10 });
			await press(one, "Escape");
			check("what is typed is the text's words", await fileHas(D, (i) => i.some((n) => n.type === "text" && n.content === "Hello Lisbon")), JSON.stringify(items(D).filter((n) => n.type === "text")));
			check("and the field is put away", await until(b.frame, () => document.getElementById("field").hidden));

			await press(one, "n");
			await b.click([420, 400]);
			await sleep(150);
			if (await b.frame.evaluate(() => !document.getElementById("field").hidden)) {
				await one.page.keyboard.type("Buy a day pass", { delay: 10 });
				await press(one, "Escape");
			}
			check("N then a click puts a note down, with what is typed in it", await fileHas(D, (i) => i.some((n) => n.type === "note" && n.content === "Buy a day pass")), JSON.stringify(items(D).filter((n) => n.type === "note")));

			await press(one, "p");
			await b.click([420, 300]);
			await b.click([480, 260]);
			await b.click([540, 320]);
			await press(one, "Enter");
			check("P, three clicks and Enter draw a path through them", await fileHas(D, (i) => i.some((n) => n.type === "path" && (n.geometry.match(/M/g) ?? []).length === 1 && (n.geometry.match(/[LC]/g) ?? []).length === 2)), JSON.stringify(items(D).filter((n) => n.type === "path").map((n) => n.geometry)));
			await press(one, "Escape");
			await press(one, "v");
			await one.page.screenshot({ path: `${SHOTS}/tools.png` });
		}
		/** Makes the canvas hold exactly these items, as a change from outside the window. */
		const reset = async (children) => {
			await one.call("file_write", { path: "~/Documents/Draw.pen", content: JSON.stringify({ version: "2.14", children }) });
			await soon(async () => (await b.facts()).count === all({ children }).length);
			await press(one, "Escape");
			await press(one, "v");
			await press(one, `${mod}+1`);
			await b.home();
			await sleep(120);
		};
		const BASE = () => [
			{ type: "rectangle", id: "r1", x: 100, y: 100, width: 200, height: 120, fill: "#D9D9D9" },
			{ type: "ellipse", id: "e1", x: 400, y: 100, width: 120, height: 120, fill: "#D9D9D9" },
			{ type: "text", id: "t1", x: 100, y: 300, content: "Tram 28", fontFamily: "Inter", fontSize: 20 },
		];
		const item = (id) => items(D).find((n) => n.id === id);
		const selected = async () => (await b.facts()).items.map((i) => i.key);
		const itemIs = (id, test) => soon(() => { const n = item(id); return n && test(n); }, 4000);

		if (part("select")) {
			await reset(BASE());
			check("a change from outside the window is shown at once", (await b.frame.locator("#layers .row .name").allTextContents()).join("|") === "Tram 28|Ellipse|Rectangle", (await b.frame.locator("#layers .row .name").allTextContents()).join("|"));
			await b.click([200, 160]);
			check("a click selects what is under it", (await selected()).join() === "r1");
			check("and its row in the layers list is marked", await b.frame.locator('#layers .row.sel[data-key="r1"]').count() === 1);
			await b.drag([200, 160], [250, 190]);
			check("a drag moves it", await itemIs("r1", (n) => n.x === 150 && n.y === 130), JSON.stringify(item("r1")));
			await press(one, "ArrowRight");
			await press(one, "Shift+ArrowDown");
			check("the arrow keys nudge it by 1, with Shift by 10", await itemIs("r1", (n) => n.x === 151 && n.y === 140), JSON.stringify(item("r1")));
			await press(one, `${mod}+z`);
			await press(one, `${mod}+z`);
			check("Undo takes back one step at a time", await itemIs("r1", (n) => n.x === 150 && n.y === 130), JSON.stringify(item("r1")));
			await b.tool("Undo").click();
			check("and the Undo tool does the same", await itemIs("r1", (n) => n.x === 100 && n.y === 100), JSON.stringify(item("r1")));
			await b.tool("Redo").click();
			check("Redo puts it back", await itemIs("r1", (n) => n.x === 150 && n.y === 130), JSON.stringify(item("r1")));
			await press(one, `${mod}+z`);

			await press(one, "Escape");
			await b.click([200, 160]);
			await b.click([460, 160], { shift: true });
			check("Shift and a click adds to what is selected", (await selected()).sort().join() === "e1,r1", (await selected()).join());
			check("the properties say how many", (await b.frame.locator("#props h2").textContent()) === "2 items");
			await reset([{ ...BASE()[0], y: 140 }, BASE()[1], BASE()[2]]);
			await b.drag([60, 60], [560, 280]);
			check("a drag on the empty canvas selects what it crosses", (await selected()).sort().join() === "e1,r1", (await selected()).join());
			await b.frame.locator('#props button[aria-label="Align top"]').click();
			check("Align top puts their tops on one line", await itemIs("r1", (n) => n.y === 100) && item("e1").y === 100, JSON.stringify([item("r1"), item("e1")]));
			await press(one, `${mod}+a`);
			check("Select all", (await selected()).length === 3);
			await press(one, "Escape");
			check("Escape lets go of everything", (await selected()).length === 0);

			await b.click([200, 160]);
			await b.drag([300, 220], [340, 240]);
			check("a corner dragged makes it larger", await itemIs("r1", (n) => n.width === 240 && n.height === 140 && n.x === 100), JSON.stringify(item("r1")));
			await press(one, `${mod}+d`);
			check("Duplicate makes one more", await fileHas(D, (i) => i.filter((n) => n.type === "rectangle").length === 2));
			await press(one, "Backspace");
			check("Delete takes the selected one away", await fileHas(D, (i) => i.filter((n) => n.type === "rectangle").length === 1 && i.length === 3));

			await b.click([200, 160]);
			await b.click([460, 160], { shift: true });
			await press(one, `${mod}+g`);
			check("Group puts them in a group", await fileHas(D, (i, doc) => doc.children.some((n) => n.type === "group" && n.children?.length === 2)), JSON.stringify(onDisk(D).children.map((n) => n.type)));
			await press(one, `Shift+${mod}+g`);
			check("Ungroup takes them out again, where they were", await fileHas(D, (i, doc) => doc.children.every((n) => n.type !== "group") && doc.children.length === 3) && item("e1").x === 400 && item("r1").x === 100, JSON.stringify(onDisk(D).children));

			await press(one, "Escape");
			await b.click([200, 160]);
			await press(one, "]");
			check("] brings it to the front", await fileHas(D, (i, doc) => doc.children.at(-1).id === "r1"), onDisk(D).children.map((n) => n.id).join());
			await press(one, "[");
			check("[ sends it to the back", await fileHas(D, (i, doc) => doc.children[0].id === "r1"), onDisk(D).children.map((n) => n.id).join());

			await press(one, "Escape");
			const [tx, ty] = await b.onPage([130, 312]);
			await one.page.mouse.dblclick(tx, ty);
			check("two clicks on a text open it to type in, with its words", await until(b.frame, () => !document.getElementById("field").hidden && document.getElementById("field").value === "Tram 28"));
			await press(one, "End");
			await one.page.keyboard.type(" at ten", { delay: 10 });
			await press(one, "Escape");
			check("and what is typed changes its words", await itemIs("t1", (n) => n.content === "Tram 28 at ten"), JSON.stringify(item("t1")));
		}

		if (part("props")) {
			await reset(BASE());
			await b.row("Rectangle").click();
			check("a row of the layers list selects its item", (await selected()).join() === "r1");
			await b.setField("W", 250);
			await b.setField("X", 120);
			check("a size or a place typed is set", await itemIs("r1", (n) => n.width === 250 && n.x === 120), JSON.stringify(item("r1")));
			await b.setField("Fill as written", "#ff3b30");
			check("a fill typed is set", await itemIs("r1", (n) => n.fill === "#ff3b30"), JSON.stringify(item("r1")));
			await b.setField("Line as written", "#1d1d1f");
			await b.setField("Line width", 3);
			check("a line and its width", await itemIs("r1", (n) => n.stroke === "#1d1d1f" && n.strokeWidth === 3), JSON.stringify(item("r1")));
			await b.setField("Corner", 16);
			await b.setField("Opacity", 50);
			await b.setField("Turn", 15);
			check("corner, opacity and turn", await itemIs("r1", (n) => n.cornerRadius === 16 && n.opacity === 0.5 && n.rotation === 15), JSON.stringify(item("r1")));
			await b.field("Line style").selectOption("dashed");
			check("a dashed line", await itemIs("r1", (n) => n.strokeDash === "dashed"), JSON.stringify(item("r1")));
			await b.frame.locator('#props button[aria-label="No fill"]').click();
			check("the cross takes the fill away", await itemIs("r1", (n) => n.fill === undefined), JSON.stringify(item("r1")));
			await b.row("Tram 28").click();
			await b.setField("Size", 32);
			await b.field("Weight").selectOption("700");
			await b.field("Align").selectOption("center");
			check("a text's size, weight and alignment", await itemIs("t1", (n) => n.fontSize === 32 && n.fontWeight === "700" && n.textAlign === "center"), JSON.stringify(item("t1")));
			await one.page.screenshot({ path: `${SHOTS}/props.png` });
		}

		if (part("panel")) {
			// the full properties panel (spec CANVAS-CATCH-UP §1.1) and the commands that had no key (§1.5)
			await reset(BASE());
			await b.row("Rectangle").click();
			const add = (label) => b.frame.locator(`#props button[aria-label="${label}"]`).click();
			await add("Add a fill");
			check("a second fill goes on top of the first", await itemIs("r1", (n) => Array.isArray(n.fill) && n.fill.length === 2), JSON.stringify(item("r1")));
			await b.field("Kind").first().selectOption("gradient");
			check("a fill becomes a gradient with two stops", await itemIs("r1", (n) => n.fill[1].type === "gradient" && n.fill[1].colors.length === 2), JSON.stringify(item("r1")));
			await b.frame.locator('#props button[aria-label="Hide it"]').first().click();
			check("the eye hides one fill and keeps it", await itemIs("r1", (n) => n.fill[1].enabled === false), JSON.stringify(item("r1")));
			await add("Add an effect");
			await b.setField("Blur", 20);
			check("a drop shadow added and its blur set", await itemIs("r1", (n) => n.effect?.type === "shadow" && n.effect.blur === 20), JSON.stringify(item("r1")));
			await b.field("Effect").selectOption("background_blur");
			check("the shadow made a background blur", await itemIs("r1", (n) => n.effect?.type === "background_blur" && n.effect.radius > 0 && n.effect.offset === undefined), JSON.stringify(item("r1")));
			await b.frame.locator("#props label.check", { hasText: "Each corner its own" }).locator("input").check();
			await soon(async () => (await b.field("Top left").count()) === 1);
			await b.setField("Top left", 24);
			check("each corner its own", await itemIs("r1", (n) => Array.isArray(n.cornerRadius) && n.cornerRadius[0] === 24 && n.cornerRadius.length === 4), JSON.stringify(item("r1")));
			await b.setField("Line as written", "#1d1d1f");
			await soon(async () => (await b.field("Sits").count()) === 1);
			await b.field("Sits").selectOption("outer");
			check("a line sits outside the edge", await itemIs("r1", (n) => n.stroke === "#1d1d1f" && n.strokeAlignment === "outer"), JSON.stringify(item("r1")));
			await press(one, "Shift+H");
			check("Shift H flips it across", await itemIs("r1", (n) => n.flipX === true), JSON.stringify(item("r1")));
			await press(one, "Shift+V");
			check("Shift V flips it up and down", await itemIs("r1", (n) => n.flipY === true), JSON.stringify(item("r1")));
			await b.row("Tram 28").click();
			await b.setField("Font", "Georgia");
			await b.setField("Line height", 1.4);
			await b.setField("Letters apart", 1);
			await b.frame.locator('#props button[aria-label="Italic"]').click();
			check("a text's font, line height, letters apart and italic", await itemIs("t1", (n) => n.fontFamily === "Georgia" && n.lineHeight === 1.4 && n.letterSpacing === 1 && n.fontStyle === "italic"), JSON.stringify(item("t1")));
			await reset([...BASE(), { type: "frame", id: "fp", name: "Panel card", x: 100, y: 360, width: 300, height: 120, layout: "none", fill: "#FFFFFF", children: [{ type: "rectangle", id: "kp", x: 20, y: 20, width: 60, height: 60, fill: "#34c759" }] }]);
			await b.click([140, 400]);
			await press(one, "Enter");
			await soon(async () => (await selected()).join() === "kp");
			await press(one, "Shift+Enter");
			check("Shift Enter selects the frame it is in", await soon(async () => (await selected()).join() === "fp"), (await selected()).join());
			await one.page.screenshot({ path: `${SHOTS}/panel.png` });
		}

		if (part("components")) {
			// components by hand and the file's variables and themes (§1.2, §1.3)
			await reset([
				{ type: "frame", id: "card", name: "Card", reusable: true, x: 100, y: 100, width: 200, height: 100, layout: "vertical", padding: 12, fill: "$surface", children: [{ type: "text", id: "title", content: "Title", fontSize: 18 }] },
				{ type: "ref", id: "c1", ref: "card", x: 400, y: 100, fill: "#ffcc00" },
				{ type: "frame", id: "chip", name: "Chip", x: 100, y: 300, width: 80, height: 30, fill: "#dddddd" },
			]);
			await b.click([500, 180]);
			check("a click on a copy selects the copy", await soon(async () => (await selected()).join() === "c1"), (await selected()).join());
			await b.frame.locator("#props button", { hasText: "Reset all changes" }).click();
			check("Reset all changes takes the copy back to its component", await itemIs("c1", (n) => n.fill === undefined && n.x === 400), JSON.stringify(item("c1")));
			await b.frame.locator("#props button", { hasText: "Go to the component" }).click();
			check("Go to the component selects it", await soon(async () => (await selected()).join() === "card"), (await selected()).join());
			await b.row("Chip").click();
			await b.frame.locator("#props label.check", { hasText: "A slot each copy fills" }).locator("input").check();
			check("a frame made a slot", await itemIs("chip", (n) => Array.isArray(n.slot)), JSON.stringify(item("chip")));
			await press(one, "Escape");
			await soon(async () => (await b.frame.locator('#props button[aria-label="Add a variable"]').count()) === 1);
			await b.setField("Themes as written", "mode: light, dark");
			const doc = () => JSON.parse(fs.readFileSync(path.join(root, "ana/Documents/Draw.pen"), "utf8"));
			check("themes are written as axes and their values", await soon(() => JSON.stringify(doc().themes) === JSON.stringify({ mode: ["light", "dark"] }), 4000), JSON.stringify(doc().themes));
			await b.frame.locator('#props button[aria-label="Add a variable"]').click();
			await soon(async () => (await b.field("Variable name").count()) === 1);
			await b.field("Variable name").fill("surface");
			await b.field("Variable name").press("Enter");
			check("a variable added and named", await soon(() => doc().variables?.surface?.type === "color" && !doc().variables["colour-1"], 4000), JSON.stringify(doc().variables));
			await b.frame.locator("#props button", { hasText: "A value for each mode" }).click();
			await soon(async () => (await b.field("dark as written").count()) === 1);
			await b.setField("dark as written", "#222222");
			check("a variable has a value for each theme", await soon(() => JSON.stringify(doc().variables?.surface?.value?.find?.((v) => v.theme?.mode === "dark")) === JSON.stringify({ value: "#222222", theme: { mode: "dark" } }), 4000), JSON.stringify(doc().variables));
			const before = JSON.stringify(doc());
			await b.field("Look in (mode)").selectOption("dark");
			check("the canvas is looked at in the dark theme", await soon(async () => (await b.facts()).theme.mode === "dark"), JSON.stringify((await b.facts()).theme));
			check("and the file did not change for it", JSON.stringify(doc()) === before);
			await one.page.screenshot({ path: `${SHOTS}/components.png` });
			await b.field("Look in (mode)").selectOption("");
		}


		if (part("vectors")) {
			// a path's points by hand, and the boolean operations (§1.4)
			await reset([{ type: "path", id: "p", x: 100, y: 100, width: 200, height: 100, geometry: "M0 100L100 0L200 100", viewBox: [0, 0, 200, 100], stroke: "#ff2d55", strokeWidth: 3 }]);
			const [px, py] = await b.onPage([150, 150]);
			await one.page.mouse.dblclick(px, py);
			check("two clicks on a path show its points", await soon(async () => (await b.frame.evaluate(() => canvas.marks().points?.anchors?.length)) === 3, 3000), await b.frame.evaluate(() => JSON.stringify(canvas.marks().points)));
			await b.drag([200, 100], [200, 50]);
			check("a point dragged reshapes the path, the others staying put", await itemIs("p", (n) => /^M0 150(\.0\d*)?L100 0L200 150(\.0\d*)?$/.test(n.geometry) && Math.abs(n.y - 50) < 0.5), JSON.stringify(item("p")));
			await b.click([150, 125]);
			check("a click on the outline adds a point there", await itemIs("p", (n) => n.geometry.split("L").length === 4), JSON.stringify(item("p")));
			await press(one, "Delete");
			check("Delete takes the chosen point away and keeps the path", await itemIs("p", (n) => n.geometry.split("L").length === 3), JSON.stringify(item("p")));
			await press(one, "Escape");
			await reset([
				{ type: "rectangle", id: "a", x: 100, y: 100, width: 100, height: 100, fill: "#ff3b30" },
				{ type: "ellipse", id: "o", x: 150, y: 150, width: 100, height: 100, fill: "#007aff" },
			]);
			await press(one, `${mod}+a`);
			await b.frame.locator('#props button[aria-label="Subtract"]').click();
			const doc = () => items(D);
			check("Subtract makes one path, the bottom shape less the one above", await soon(() => doc().length === 1 && doc()[0].type === "path" && doc()[0].fill === "#ff3b30" && doc()[0].name === "Subtraction", 4000), JSON.stringify(doc()).slice(0, 200));
			await press(one, `${mod}+z`);
			check("and one Undo brings both back", await soon(() => doc().length === 2, 4000));
			await press(one, `${mod}+a`);
			await b.frame.locator('#props button[aria-label="Union"]').click();
			check("the Union button in the properties joins them", await soon(() => doc().length === 1 && doc()[0].name === "Union", 4000));
			await one.page.screenshot({ path: `${SHOTS}/vectors.png` });
		}

		if (part("agents")) {
			// what agents ask a drawing (§2.7): several changes in one call, a copy, variables, the boxes, room, a picture
			await reset(BASE());
			const act = (action, input) => one.call("window_act", { id: b.w.id, action, input });
			const did = await act("batch", { steps: [
				{ op: "insert", node: { type: "frame", id: "screen", name: "Screen", x: 600, y: 100, width: 300, height: 200, layout: "vertical", gap: 8, padding: 16, fill: "$surface", clip: true, children: [] } },
				{ op: "insert", parent: "screen", node: { type: "text", id: "hello", content: "Hello", fontSize: 24 } },
				{ op: "insert", parent: "screen", node: { type: "rectangle", id: "tall", width: "fill_container", height: 400, fill: "#007aff" } },
				{ op: "variable", name: "surface", value: { type: "color", value: "#f2f2f7" } },
				{ op: "update", id: "r1", set: { fill: "#34c759" } },
			] });
			const doc = () => JSON.parse(fs.readFileSync(path.join(root, "ana/Documents/Draw.pen"), "utf8"));
			check("a batch makes several changes in one call", await soon(() => { const d = doc(); const s = d.children.find((n) => n.id === "screen"); return s?.children?.length === 2 && d.variables?.surface && d.children.find((n) => n.id === "r1")?.fill === "#34c759"; }, 5000), JSON.stringify(did).slice(0, 300));
			check("and says what it made", JSON.stringify(did?.value?.made ?? did?.result?.value?.made ?? did).includes("screen"), JSON.stringify(did).slice(0, 200));
			await act("copy", { id: "screen", as: "screen-2", x: 1000, set: { name: "Screen 2" } });
			check("a copy with changes", await soon(() => { const c = doc().children.find((n) => n.id === "screen-2"); return c?.x === 1000 && c.name === "Screen 2" && c.children?.length === 2 && c.children.every((k) => k.id !== "hello"); }, 5000), JSON.stringify(doc().children.find((n) => n.id === "screen-2")).slice(0, 200));
			await act("variables", { set: { accent: { type: "color", value: "#ff2d55" } }, themes: { mode: ["light", "dark"] } });
			check("variables and themes set by name", await soon(() => doc().variables?.accent?.value === "#ff2d55" && doc().themes?.mode?.length === 2, 5000), JSON.stringify([doc().variables, doc().themes]));
			const boxes = await act("boxes", { id: "screen" });
			const list = boxes?.value?.items ?? [];
			check("the boxes show the tall box is cut off by the screen", list.some((x) => x.id === "tall" && x.cut === true && x.width === 268) && list.some((x) => x.id === "screen" && x.overflows), JSON.stringify(list).slice(0, 300));
			const room = await act("room", { width: 300, height: 200 });
			check("room is found clear of everything", room?.value?.x >= 1400, JSON.stringify(room));
			const look = await act("look", { id: "screen" });
			check("a look answers a picture of the screen", typeof look?.["$image"] === "string" && look["$image"].startsWith("data:image/png") && look.value?.width > 100, JSON.stringify(look).slice(0, 160));
			await one.page.screenshot({ path: `${SHOTS}/agents.png` });
		}

		if (part("precision")) {
			// for people who design every day (§2.1, §2.6)
			await reset(BASE());
			await b.click([200, 160]);
			await press(one, `${mod}+Alt+c`);
			await b.click([460, 160]);
			await b.setField("Fill as written", "#ff9500");
			await b.click([200, 160]);
			await b.setField("Fill as written", "#5856d6");
			await press(one, `${mod}+Alt+c`);
			await b.click([460, 160]);
			await press(one, `${mod}+Alt+v`);
			check("a look copied and put on another", await itemIs("e1", (n) => n.fill === "#5856d6"), JSON.stringify(item("e1")));
			await b.click([200, 160]);
			await press(one, "Alt");
			await one.page.keyboard.down("Alt");
			const [hx, hy] = await b.onPage([460, 160]);
			await one.page.mouse.move(hx, hy, { steps: 3 });
			check("holding Option measures from the selection to what is under the pointer", await soon(async () => (await b.frame.evaluate(() => canvas.marks().measure?.[0]?.label)) === "100", 3000), await b.frame.evaluate(() => JSON.stringify(canvas.marks().measure)));
			await one.page.keyboard.up("Alt");
			check("and letting it go hides the distances", await soon(async () => (await b.frame.evaluate(() => canvas.marks().measure?.length)) === 0, 3000));
			await b.click([460, 160]);
			await press(one, `${mod}+c`);
			await b.click([200, 160]);
			await press(one, `${mod}+k`);
			await b.frame.locator(".palette input").fill("paste to replace");
			await b.frame.locator(".palette input").press("Enter");
			check("paste to replace puts the copy where the box was, its size", await soon(() => { const all = items(D); return !all.some((n) => n.id === "r1") && all.filter((n) => n.type === "ellipse").length === 2 && all.some((n) => n.type === "ellipse" && n.width === 200 && n.height === 120); }, 4000), JSON.stringify(items(D)).slice(0, 300));
			await press(one, "Escape");
			await press(one, `${mod}+k`);
			check("Command K opens the palette", await soon(async () => (await b.frame.locator(".palette input").count()) === 1));
			await b.frame.locator(".palette input").fill("actual size");
			await b.frame.locator(".palette input").press("Enter");
			check("a command typed in the palette runs", await soon(async () => Math.abs((await b.facts()).zoom - 1) < 0.001));
			await press(one, "Shift+?");
			check("? shows the keyboard shortcuts", await soon(async () => (await b.frame.locator(".sheet-keys .key").count()) > 20), await b.frame.locator(".sheet-keys .key").count());
			await press(one, "Escape");
			await b.frame.locator('#zoom button[aria-label="Zoom"]').click();
			await b.menu("Zoom to").click();
			await b.frame.locator('input[aria-label="Zoom to, in percent"]').fill("250");
			await b.frame.locator('input[aria-label="Zoom to, in percent"]').press("Enter");
			check("a zoom typed in percent", await soon(async () => Math.abs((await b.facts()).zoom - 2.5) < 0.001));
		}

		if (part("exchange")) {
			// work out and in (§2.2, §2.3)
			await reset(BASE());
			const docs = path.join(root, "ana/Documents");
			for (const f of fs.readdirSync(docs)) if (/^Draw(@\dx)?\.(png|jpg|pdf|svg)$/.test(f)) fs.rmSync(path.join(docs, f));
			await press(one, `${mod}+Shift+e`);
			await soon(async () => (await b.frame.locator(".export").count()) === 1);
			for (const name of ["jpeg", "pdf", "s2"]) await b.frame.locator(`.export input[name="${name}"]`).check();
			await b.frame.locator(".export button", { hasText: "Export" }).click();
			const want = ["Draw.png", "Draw@2x.png", "Draw.jpg", "Draw@2x.jpg", "Draw.pdf", "Draw@2x.pdf"];
			check("export at 1x and 2x as PNG, JPEG and PDF", await soon(() => want.every((f) => fs.existsSync(path.join(docs, f))), 8000), fs.readdirSync(docs).join(", "));
			const pdf = fs.existsSync(path.join(docs, "Draw.pdf")) ? fs.readFileSync(path.join(docs, "Draw.pdf")) : Buffer.alloc(0);
			check("the PDF is a PDF holding the picture", pdf.subarray(0, 5).toString() === "%PDF-" && pdf.includes("/DCTDecode") && pdf.toString("latin1").trimEnd().endsWith("%%EOF"));
			const png2 = fs.existsSync(path.join(docs, "Draw@2x.png")) ? fs.readFileSync(path.join(docs, "Draw@2x.png")) : Buffer.alloc(24);
			check("the 2x picture is twice as wide", png2.readUInt32BE(16) >= 2 * 420 - 4, png2.readUInt32BE(16));
			await b.frame.evaluate(() => {
				const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><g id="logo" transform="translate(20 10)"><rect x="0" y="0" width="60" height="40" rx="6" fill="#ff3b30"/><circle cx="120" cy="40" r="30" fill="#007aff" stroke="#000" stroke-width="2"/></g><path d="M10 90 l50 0" stroke="#34c759" stroke-width="4"/></svg>`;
				const dt = new DataTransfer();
				dt.setData("text/plain", svg);
				document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true }));
			});
			const svgItems = () => items(D).filter((n) => n.type === "group" || n.type === "path");
			check("an SVG pasted comes in as shapes to edit, not a picture", await soon(() => { const all = JSON.stringify(items(D)); return all.includes('"geometry"') && all.includes("#ff3b30") && all.includes("#007aff") && all.includes('"group"'); }, 5000), JSON.stringify(svgItems()).slice(0, 300));
			await b.frame.locator("#stage").click({ button: "right", position: { x: 5, y: 5 } }).catch(() => {});
			await press(one, "Escape");
			await b.click([200, 160]);
			const [rx, ry] = await b.onPage([200, 160]);
			await one.page.mouse.click(rx, ry, { button: "right" });
			await b.menu("Copy as HTML and CSS").click();
			check("copy as HTML and CSS says so", await soon(async () => (await b.frame.locator("#say").textContent())?.includes("HTML and CSS"), 3000), await b.frame.locator("#say").textContent());
		}

		if (part("talk")) {
			// slides, presenting, comments (§2.4, §2.5)
			await reset([
				{ type: "frame", id: "s2", name: "Problem", x: 1100, y: 0, width: 960, height: 540, fill: "#ffffff", children: [{ type: "text", id: "t2", x: 60, y: 60, content: "Two", fontSize: 64 }] },
				{ type: "frame", id: "s1", name: "Title", x: 0, y: 0, width: 960, height: 540, fill: "#1d1d1f", children: [{ type: "text", id: "t1", x: 60, y: 60, content: "One", fontSize: 64, fill: "#ffffff" }] },
				{ type: "frame", id: "s3", name: "Ask", x: 0, y: 700, width: 960, height: 540, fill: "#ffcc00" },
			]);
			await press(one, "Escape");
			const rows = await b.frame.locator("#props .slide-row").allTextContents();
			check("the slides are the top-level frames in reading order", rows.join("|") === "1Title|2Problem|3Ask", rows.join("|"));
			await b.frame.locator("#props button", { hasText: "Present" }).click();
			check("Present shows the first slide over the whole window", await soon(async () => (await b.frame.locator(".presenting .count").textContent()) === "1 of 3", 5000));
			await press(one, "ArrowRight");
			check("the arrow goes to the next", await soon(async () => (await b.frame.locator(".presenting .count").textContent()) === "2 of 3", 5000));
			await press(one, "Escape");
			check("Escape stops presenting", await soon(async () => (await b.frame.locator(".presenting").count()) === 0));
			await press(one, `${mod}+0`);
			await press(one, "c");
			await b.click([1500, 1000]);
			check("C then a click drops a comment pin there", await soon(() => items(D).some((n) => n.type === "note" && n.metadata?.type === "zimmo.comment" && n.width === 28), 4000), JSON.stringify(items(D).filter((n) => n.type === "note")));
			const pin = () => items(D).find((n) => n.metadata?.type === "zimmo.comment");
			await soon(async () => (await b.frame.locator('#props textarea[aria-label="Comment"]').count()) === 1);
			await b.frame.locator('#props textarea[aria-label="Comment"]').fill("Make the ask bigger");
			await b.frame.locator('#props textarea[aria-label="Comment"]').blur();
			check("its words are written", await soon(() => pin()?.content === "Make the ask bigger", 4000), JSON.stringify(pin()));
			await b.frame.locator('#props textarea[aria-label="Reply"]').fill("Done, 96 px now");
			await b.frame.locator("#props button", { hasText: "Reply" }).click();
			check("a reply is kept with it", await soon(() => pin()?.metadata?.replies?.[0]?.text === "Done, 96 px now", 4000), JSON.stringify(pin()?.metadata));
			await b.frame.locator("#props button", { hasText: "Resolve" }).click();
			check("Resolve marks it resolved", await soon(() => pin()?.metadata?.resolved === true, 4000));
			await press(one, `${mod}+2`);
			const grey = () => b.frame.evaluate(([x, y]) => { const c = document.getElementById("stage"); const v = canvas.view(); const d = c.getContext("2d").getImageData((x * v.zoom + v.x) * v.dpr, (y * v.zoom + v.y) * v.dpr, 20 * v.zoom * v.dpr, 20 * v.zoom * v.dpr).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - 142) < 12 && Math.abs(d[i + 1] - 142) < 12 && Math.abs(d[i + 2] - 147) < 12) n++; return n; }, [pin().x + 4, pin().y + 4]);
			check("a resolved comment is drawn as a grey pin", await soon(async () => (await grey()) > 40, 4000), await grey());
			await one.page.screenshot({ path: `${SHOTS}/talk.png` });
		}

		if (part("picture")) {
			// what an agent sees of a Canvas window (window_get with its snapshot): the drawing, not a blank page
			await reset(BASE());
			await sleep(800);
			const got = await one.call("window_get", { id: b.w.id, include: ["snapshot"] });
			const image = got?.["$image"];
			const inked = image ? await one.page.evaluate(async (url) => {
				const img = new Image();
				img.src = url;
				await img.decode();
				const c = document.createElement("canvas");
				[c.width, c.height] = [img.naturalWidth, img.naturalHeight];
				const g = c.getContext("2d");
				g.drawImage(img, 0, 0);
				const d = g.getImageData(0, 0, c.width, c.height).data;
				let grey = 0;
				// the drawing's boxes are #D9D9D9: pixels of that grey are the drawing itself
				for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - 217) < 4 && Math.abs(d[i + 1] - 217) < 4 && Math.abs(d[i + 2] - 217) < 4) grey++;
				return grey;
			}, image) : -1;
			check("a Canvas window's picture shows its drawing", inked > 2000, inked);
		}

		if (part("race")) {
			// an agent reads right after it changes: the page has the change by then
			await reset([{ type: "frame", id: "diagram", x: 0, y: 0, width: 600, height: 300, layout: "none", children: [
				{ type: "frame", id: "a", x: 40, y: 100, width: 120, height: 60, fill: "#eee" },
				{ type: "frame", id: "z", x: 400, y: 100, width: 120, height: 60, fill: "#eee" },
				{ type: "connection", id: "old", x: 0, y: 0, source: { path: "a", anchor: "right" }, target: { path: "z", anchor: "left" } },
			] }]);
			const act = (action, input) => one.call("window_act", { id: b.w.id, action, input });
			await act("batch", { steps: [
				{ op: "delete", id: "old" },
				{ op: "insert", parent: "diagram", node: { type: "connection", id: "a-to-z", source: { path: "a", anchor: "right" }, target: { path: "z", anchor: "left" }, stroke: "#ff2d55", strokeWidth: 3 } },
			] });
			const boxes = await act("boxes", { id: "a-to-z" });
			check("right after a batch, boxes knows what it made", (boxes?.value?.items ?? []).some((i) => i.id === "a-to-z"), JSON.stringify(boxes).slice(0, 200));
			const look = await act("look", { id: "a-to-z" });
			check("and look can picture it", typeof look?.["$image"] === "string", JSON.stringify(look).slice(0, 200));
			const lookAll = await act("look", { id: "diagram" });
			const red = lookAll?.["$image"] ? await one.page.evaluate(async (url) => { const img = new Image(); img.src = url; await img.decode(); const c = document.createElement("canvas"); [c.width, c.height] = [img.naturalWidth, img.naturalHeight]; const g = c.getContext("2d"); g.drawImage(img, 0, 0); const d = g.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 90 && d[i + 2] < 120) n++; return n; }, lookAll["$image"]) : -1;
			check("a connection inside a frame is drawn between its boxes", red > 100, red);
		}

		if (part("kinds")) {
			// every item type of pen's draws (§1.6): a connection between two boxes, a mesh gradient, a background blur
			await reset([
				{ type: "rectangle", id: "a", x: 100, y: 100, width: 120, height: 80, fill: "#e5e5ea" },
				{ type: "rectangle", id: "z", x: 420, y: 100, width: 120, height: 80, fill: "#e5e5ea" },
				{ type: "connection", id: "c", x: 0, y: 0, source: { path: "a", anchor: "center" }, target: { path: "z", anchor: "left" }, stroke: "#ff2d55", strokeWidth: 3 },
				{ type: "rectangle", id: "m", x: 100, y: 260, width: 200, height: 120, fill: { type: "mesh_gradient", columns: 2, rows: 2, colors: ["#ff0000", "#ff0000", "#0000ff", "#0000ff"] } },
				{ type: "rectangle", id: "stripes", x: 360, y: 260, width: 200, height: 120, fill: { type: "gradient", gradientType: "linear", rotation: 90, colors: [{ color: "#000000", position: 0 }, { color: "#ffffff", position: 0.5 }, { color: "#000000", position: 1 }] } },
				{ type: "rectangle", id: "glass", x: 400, y: 280, width: 120, height: 80, fill: "#ffffff20", effect: { type: "background_blur", radius: 24 } },
			]);
			const px = (x, y, w, h, test) => b.frame.evaluate(([x, y, w, h, test]) => {
				const c = document.getElementById("stage");
				const v = canvas.view();
				const d = c.getContext("2d").getImageData((x * v.zoom + v.x) * v.dpr, (y * v.zoom + v.y) * v.dpr, Math.max(1, w * v.zoom * v.dpr), Math.max(1, h * v.zoom * v.dpr)).data;
				const pass = new Function("r", "g", "b", `return ${test}`);
				let n = 0;
				for (let i = 0; i < d.length; i += 4) if (pass(d[i], d[i + 1], d[i + 2])) n++;
				return n;
			}, [x, y, w, h, test]);
			check("a connection is drawn between the boxes it ties", await soon(async () => (await px(260, 120, 120, 40, "r > 200 && g < 120 && b < 140")) > 30, 6000), await px(260, 120, 120, 40, "r > 200 && g < 120 && b < 140"));
			await b.click([160, 140]);
			await b.drag([160, 140], [160, 240]);
			check("and follows a box that moves", await soon(async () => (await px(230, 160, 160, 120, "r > 200 && g < 120 && b < 140")) > 30, 6000), await px(230, 160, 160, 120, "r > 200 && g < 120 && b < 140"));
			check("a mesh gradient blends its colours: red above, blue below", await soon(async () => (await px(150, 268, 100, 10, "r > 180 && b < 90")) > 50 && (await px(150, 362, 100, 10, "b > 180 && r < 90")) > 50, 6000));
			check("a background blur softens what is under it", await soon(async () => (await px(440, 300, 40, 40, "r < 40 && g < 40 && b < 40")) < (await px(370, 300, 20, 40, "r < 40 && g < 40 && b < 40")) * 2 + 5, 6000), [await px(440, 300, 40, 40, "r < 40 && g < 40 && b < 40"), await px(370, 300, 20, 40, "r < 40 && g < 40 && b < 40")].join(" "));
			await one.page.screenshot({ path: `${SHOTS}/kinds.png` });
		}

		if (part("layers")) {
			await reset([...BASE(), { type: "frame", id: "f1", name: "Card", x: 100, y: 360, width: 300, height: 120, layout: "none", fill: "#FFFFFF", children: [{ type: "rectangle", id: "k1", x: 20, y: 20, width: 60, height: 60, fill: "#34c759" }, { type: "rectangle", id: "k2", x: 100, y: 20, width: 60, height: 60, fill: "#007aff" }] }]);
			await b.row("Rectangle").first().dblclick();
			await b.frame.locator('#layers input[aria-label="Name"]').fill("Hero");
			await b.frame.locator('#layers input[aria-label="Name"]').press("Enter");
			check("two clicks on a row rename the item", await itemIs("r1", (n) => n.name === "Hero"), JSON.stringify(item("r1")));
			await b.row("Hero").hover();
			await b.row("Hero").locator('button[aria-label="Hide"]').click();
			check("the eye hides it", await itemIs("r1", (n) => n.enabled === false), JSON.stringify(item("r1")));
			await b.row("Hero").locator('button[aria-label="Show"]').click();
			check("and shows it again", await itemIs("r1", (n) => n.enabled === undefined), JSON.stringify(item("r1")));
			await b.row("Hero").locator('button[aria-label="Lock"]').click();
			check("the lock locks it", await itemIs("r1", (n) => n.metadata?.locked === true), JSON.stringify(item("r1")));
			await press(one, "Escape");
			await b.click([200, 160]);
			check("a locked item is not picked up by a click on the canvas", (await selected()).length === 0, (await selected()).join());
			await b.row("Hero").hover();
			await b.row("Hero").locator('button[aria-label="Unlock"]').click();
			check("and unlocks", await itemIs("r1", (n) => n.metadata === undefined), JSON.stringify(item("r1")));

			check("a frame's children are folded away at first", (await b.frame.locator("#layers .row").count()) === 4);
			await b.row("Card").locator(".twist").click();
			check("its arrow opens them", (await b.frame.locator("#layers .row").count()) === 6 && (await b.frame.locator('#layers .row[data-key="k1"]').getAttribute("aria-level")) === "2");
			await b.click([150, 420]);
			await b.click([150, 420]);
			await sleep(450);
			// the back-most item goes to the front by its row, dragged above the first
			await b.frame.locator('#layers .row[data-key="r1"]').dragTo(b.frame.locator('#layers .row[data-key="f1"]'), { targetPosition: { x: 60, y: 4 } });
			check("a row dragged above another puts its item in front of it", await fileHas(D, (i, doc) => doc.children.at(-1).id === "r1"), onDisk(D).children.map((n) => n.id).join());
			await b.frame.locator('#layers .row[data-key="e1"]').dragTo(b.frame.locator('#layers .row[data-key="f1"]'), { targetPosition: { x: 60, y: 21 } });
			check("a row dragged onto a frame puts its item in the frame, where it was on the canvas", await fileHas(D, (i, doc) => doc.children.find((n) => n.id === "f1").children.some((n) => n.id === "e1" && n.x === 300 && n.y === -260)), JSON.stringify(onDisk(D).children.find((n) => n.id === "f1")));
			await one.page.screenshot({ path: `${SHOTS}/layers.png` });
		}

		if (part("frame")) {
			await reset([{ type: "frame", id: "f1", name: "Card", x: 100, y: 100, width: 300, height: 120, layout: "none", fill: "#FFFFFF", children: [{ type: "rectangle", id: "k1", x: 20, y: 20, width: 60, height: 60, fill: "#34c759" }, { type: "rectangle", id: "k2", x: 100, y: 20, width: 60, height: 60, fill: "#007aff" }] }]);
			await b.row("Card").click();
			await b.field("Children").selectOption("horizontal");
			check("a frame lays its children out in a row", await itemIs("f1", (n) => n.layout === "horizontal"), JSON.stringify(item("f1")));
			await b.setField("Gap", 24);
			await b.setField("Padding", 12);
			check("with a gap and padding", await itemIs("f1", (n) => n.gap === 24 && n.padding === 12), JSON.stringify(item("f1")));
			const laid = (await b.frame.evaluate(() => canvas.marks().selection[0].corners));
			check("the frame is drawn as laid out", laid.length === 4);
			await b.field("Children").selectOption("none");
			check("and placed freely again keeps each child where the row put it", await itemIs("f1", (n) => n.layout === "none" && n.children[0].x === 12 && n.children[1].x === 96), JSON.stringify(item("f1")));

			const [fx, fy] = await b.onPage([390, 210]);
			await one.page.mouse.click(fx, fy, { button: "right" });
			check("a right click opens the menu of what is under it", await until(b.frame, () => document.querySelectorAll("#pops .item").length > 8) && (await selected()).join() === "f1", (await selected()).join());
			await b.menu("Make a component").click();
			check("Make a component", await itemIs("f1", (n) => n.reusable === true), JSON.stringify(item("f1")));
			await press(one, "Escape");
			await b.frame.locator("#props button", { hasText: "Add Card" }).click();
			check("the canvas's properties add a copy of a component", await fileHas(D, (i) => i.some((n) => n.type === "ref" && n.ref === "f1")), kinds().join());
			check("the copy is selected, and said to follow its component", (await b.facts()).items[0]?.instance === true && (await b.frame.locator("#props").textContent()).includes("A copy of a component"));
			await b.frame.locator("#props button", { hasText: "Detach from its component" }).click();
			check("Detach makes the copy items of its own", await fileHas(D, (i, doc) => doc.children.length === 2 && doc.children[1].type === "frame" && doc.children[1].children?.length === 2 && !doc.children[1].reusable), JSON.stringify(onDisk(D).children[1]));
			await one.page.screenshot({ path: `${SHOTS}/frame.png` });
		}

		if (part("view")) {
			await reset(BASE());
			const zoomSays = () => b.frame.locator("#zoom .pill").textContent();
			check("the zoom says 100%", (await zoomSays()) === "100%", await zoomSays());
			await b.frame.locator('#zoom button[aria-label="Zoom in"]').click();
			check("Zoom in", (await zoomSays()) === "125%", await zoomSays());
			await press(one, `${mod}+1`);
			check("Cmd 1 is actual size", (await zoomSays()) === "100%", await zoomSays());
			await b.frame.locator("#zoom .pill").click();
			await b.menu("Fit everything").click();
			const fit = await b.frame.evaluate(() => canvas.view());
			check("Fit everything shows all of it, centred", fit.zoom > 1 && Math.abs(fit.x + 310 * fit.zoom - fit.width / 2) < 2, JSON.stringify(fit));
			const sb = await b.stage.boundingBox();
			await one.page.mouse.move(sb.x + 300, sb.y + 200);
			await one.page.mouse.wheel(40, 30);
			await sleep(80);
			const panned = await b.frame.evaluate(() => canvas.view());
			check("two fingers move the canvas", Math.abs(panned.x - (fit.x - 40)) < 1 && Math.abs(panned.y - (fit.y - 30)) < 1, JSON.stringify(panned));
			await one.page.keyboard.down("Control");
			await one.page.mouse.wheel(0, -50);
			await one.page.keyboard.up("Control");
			await sleep(80);
			const zoomed = await b.frame.evaluate(() => canvas.view());
			const under = (v) => [(300 - v.x) / v.zoom, (200 - v.y) / v.zoom];
			check("a pinch zooms about the pointer", zoomed.zoom > panned.zoom && Math.abs(under(zoomed)[0] - under(panned)[0]) < 0.5 && Math.abs(under(zoomed)[1] - under(panned)[1]) < 0.5, JSON.stringify([zoomed, panned]));
			await b.tool("Move the canvas").click();
			await b.drag([200, 200], [260, 240]);
			const dragged = await b.frame.evaluate(() => canvas.view());
			check("the hand drags the canvas, and moves nothing on it", Math.abs(dragged.x - zoomed.x - 60 * zoomed.zoom) < 1 && item("r1").x === 100, JSON.stringify([dragged, zoomed]));
			await press(one, "v");
		}

		if (part("clipboard")) {
			await reset(BASE());
			await b.click([200, 160]);
			await press(one, `${mod}+c`);
			await press(one, `${mod}+v`);
			check("Copy and Paste make one more, beside the first", await fileHas(D, (i) => i.filter((n) => n.type === "rectangle").length === 2 && i.length === 4), JSON.stringify(items(D)));
			await press(one, `${mod}+x`);
			check("Cut takes it away", await fileHas(D, (i) => i.length === 3));
			const [cx, cy] = await b.onPage([600, 400]);
			await one.page.mouse.click(cx, cy, { button: "right" });
			if (!(await until(b.frame, () => document.querySelector("#pops .item"), null, 2000))) console.log("   no menu", one.problems.slice(-3), await b.frame.evaluate(() => document.getElementById("pops").innerHTML.slice(0, 300)));
			await b.menu("Paste").click();
			check("and Paste in the menu puts it back", await fileHas(D, (i) => i.filter((n) => n.type === "rectangle").length === 2));
			await press(one, "Escape");
			await one.page.evaluate(() => navigator.clipboard.writeText("Day two: Belém"));
			await b.stage.focus();
			await press(one, `${mod}+v`);
			check("plain words pasted become a text", await fileHas(D, (i) => i.some((n) => n.type === "text" && n.content === "Day two: Belém")), JSON.stringify(items(D).filter((n) => n.type === "text")));
		}

		if (part("export")) {
			await reset(BASE());
			const beside = (name) => path.join(root, "ana/Documents", name);
			await press(one, `${mod}+k`);
			await b.frame.locator(".palette input").fill("save the canvas as a picture");
			await b.frame.locator(".palette input").press("Enter");
			check("the canvas is saved as a picture beside its file", await soon(() => fs.existsSync(beside("Draw.png")) && fs.readFileSync(beside("Draw.png")).subarray(1, 4).toString() === "PNG"));
			check("and the window says so", await until(b.frame, () => document.getElementById("say").textContent.includes("Saved Draw.png")));
			await b.click([200, 160]);
			await press(one, `${mod}+k`);
			await b.frame.locator(".palette input").fill("save the selection as svg");
			await b.frame.locator(".palette input").press("Enter");
			check("what is selected is saved as SVG", await soon(() => fs.existsSync(beside("Draw.svg")) && /<svg[^>]*>[\s\S]*<rect|<path/.test(fs.readFileSync(beside("Draw.svg"), "utf8"))), fs.existsSync(beside("Draw.svg")) ? fs.readFileSync(beside("Draw.svg"), "utf8").slice(0, 200) : "no file");
		}

		if (part("outside")) {
			await reset(BASE());
			await b.click([200, 160]);
			await one.call("window_act", { id: b.w.id, action: "insert", input: { node: { type: "note", id: "todo", content: "Book the tram", x: 420, y: 300 } } });
			check("an action run from outside adds its item to the canvas", await soon(async () => (await b.facts()).count === 4) && (await b.frame.locator("#layers .row .name").allTextContents()).includes("Book the tram"));
			check("and what the person had selected stays selected", (await selected()).join() === "r1");
			await b.drag([200, 160], [220, 200]);
			await one.call("window_act", { id: b.w.id, action: "update", input: { id: "e1", set: { fill: "#ffcc00" } } });
			check("the person's move and the outside change both hold", await itemIs("r1", (n) => n.x === 120 && n.y === 140) && (await itemIs("e1", (n) => n.fill === "#ffcc00")), JSON.stringify([item("r1"), item("e1")]));
			await press(one, `${mod}+z`);
			check("Undo takes back the person's own step only", await itemIs("r1", (n) => n.x === 100) && item("e1").fill === "#ffcc00" && items(D).some((n) => n.id === "todo"), JSON.stringify(items(D)));
		}

		if (part("two")) {
			await reset(BASE());
			const two = await screen(browser, url);
			await two.page.goto(url);
			const w2 = (await two.mirror()).desktop.windows.find((w) => w.id === b.w.id);
			const frame2 = await frameOf(two.page, w2.id, "#bar button");
			await until(frame2, () => globalThis.canvas);
			const count2 = () => frame2.evaluate(() => canvas.facts().count);
			await press(one, "r");
			await b.drag([100, 380], [220, 460]);
			check("what one screen draws, the other shows", await soon(async () => (await count2()) === 4));
			// both screens move their own item at once
			const stage2 = await frame2.locator("#stage").boundingBox();
			const v2 = await frame2.evaluate(() => canvas.view());
			const at2 = ([x, y]) => [stage2.x + x * v2.zoom + v2.x, stage2.y + y * v2.zoom + v2.y];
			await two.call("window_focus", { id: w2.id });
			await sleep(300);
			const p1 = [await b.onPage([200, 160]), await b.onPage([230, 200])];
			const p2 = [at2([460, 160]), at2([500, 140])];
			await Promise.all([
				(async () => { await one.page.mouse.move(...p1[0]); await one.page.mouse.down(); await one.page.mouse.move(...p1[1], { steps: 8 }); await one.page.mouse.up(); })(),
				(async () => { await two.page.mouse.move(...p2[0]); await two.page.mouse.down(); await two.page.mouse.move(...p2[1], { steps: 8 }); await two.page.mouse.up(); })(),
			]);
			check("two screens moving two items at once: both moves hold", await itemIs("r1", (n) => n.x === 130 && n.y === 140) && (await itemIs("e1", (n) => n.x === 440 && n.y === 80)), JSON.stringify([item("r1"), item("e1")]));
			const held = (f) => f.evaluate(() => JSON.stringify(canvas.state().children));
			await sleep(400);
			const file = JSON.stringify(onDisk(D).children);
			check("and both screens hold exactly what the file holds", (await held(b.frame)) === file && (await held(frame2)) === file, `${await held(b.frame)} / ${await held(frame2)} / ${file}`);
			check("nothing went wrong on the second screen", two.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, two.problems.join(" | "));
			await two.context.close();
		}
		if (part("look")) {
			const pictures = fs.readdirSync(path.join(root, "ana/Pictures")).filter((n) => /\.(png|jpe?g|svg)$/i.test(n));
			await reset([
				{ type: "frame", id: "card", name: "Card", x: 60, y: 60, width: 320, layout: "vertical", gap: 12, padding: 20, cornerRadius: 16, fill: "#FFFFFF", stroke: "#00000014", strokeWidth: 1, children: [
					{ type: "frame", id: "head", layout: "horizontal", gap: 8, alignItems: "center", children: [{ type: "icon", id: "ic", library: "lucide", icon: "tram-front", width: 22, height: 22, fill: "#007aff" }, { type: "text", id: "h", content: "Tram 28", fontFamily: "Inter", fontSize: 22, fontWeight: "700", fill: "#1d1d1f" }] },
					{ type: "text", id: "p", content: "The yellow one. It climbs from Martim Moniz through Graça and Alfama.", fontFamily: "Inter", fontSize: 14, lineHeight: 1.45, fill: "#6e6e73", textGrowth: "fixed-width", width: "fill_container" },
					{ type: "rectangle", id: "pic", width: "fill_container", height: 120, cornerRadius: 10, fill: { type: "image", url: `~/Pictures/${pictures[0]}`, mode: "fill" } },
				] },
				{ type: "note", id: "n", x: 430, y: 60, content: "Go before ten,\nor it is full" },
				{ type: "ellipse", id: "ring", x: 440, y: 220, width: 110, height: 110, innerRadius: 0.6, fill: { type: "gradient", gradientType: "linear", rotation: 45, colors: [{ color: "#ff9500", position: 0 }, { color: "#ff2d55", position: 1 }] } },
				{ type: "polygon", id: "star", x: 580, y: 220, width: 100, height: 100, polygonCount: 6, cornerRadius: 8, fill: "#34c759", stroke: "#1d1d1f", strokeWidth: 2, strokeDash: "dashed", rotation: 12 },
			]);
			await b.row("Card").click();
			await b.row("Card").locator(".twist").click();
			/** How many of the pixels of a box of the drawing pass a test of their colour. */
			const inked = (x, y, w, h, test) => b.frame.evaluate(([x, y, w, h, test]) => {
				const c = document.getElementById("stage");
				const v = canvas.view();
				const px = c.getContext("2d").getImageData((x * v.zoom + v.x) * v.dpr, (y * v.zoom + v.y) * v.dpr, w * v.zoom * v.dpr, h * v.zoom * v.dpr).data;
				const pass = new Function("r", "g", "b", `return ${test}`);
				let n = 0;
				for (let i = 0; i < px.length; i += 4) if (pass(px[i], px[i + 1], px[i + 2])) n++;
				return n;
			}, [x, y, w, h, test]);
			check("an icon from a library is drawn in its colour", await soon(async () => (await inked(80, 80, 24, 30, "b > 200 && r < 90")) > 40, 6000), await inked(80, 80, 24, 30, "b > 200 && r < 90"));
			check("a picture beside the file fills its box", await soon(async () => (await inked(100, 190, 200, 80, "r < 250 || g < 250")) > 15000, 6000), await inked(100, 190, 200, 80, "r < 250 || g < 250"));
			await one.page.screenshot({ path: `${SHOTS}/look-light.png` });
			await one.call("app_call", { app: "zimmo.shell", action: "set_mode", input: { mode: "dark" }, file: "~/Settings/Shell.shell" });
			check("the window follows the dark look", await until(b.frame, () => document.documentElement.dataset.theme === "dark" && getComputedStyle(document.getElementById("wrap")).backgroundColor === "rgb(21, 21, 22)"));
			await sleep(400);
			await one.page.screenshot({ path: `${SHOTS}/look-dark.png` });
			await one.call("app_call", { app: "zimmo.shell", action: "set_mode", input: { mode: "light" }, file: "~/Settings/Shell.shell" });
		}
		await one.page.screenshot({ path: `${SHOTS}/end.png` });
		check("nothing went wrong in the page", one.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, one.problems.join(" | "));
		done();
	}),
);
