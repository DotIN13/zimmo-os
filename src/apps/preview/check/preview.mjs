// Preview in a real browser, on a Core started for this check: reading a PDF, marking it up,
// changing its pages, filling a form, what the file on disk then holds (read back with the PDF
// engine, as another reader would), an agent's actions, and two screens on one PDF.
//
//   node check/preview.mjs            starts a Core on 4680, and stops it
//   ONLY=read,marks node check/…      some groups only: read, marks, disk, pages, form, agent, two, look

import fs from "node:fs";
import path from "node:path";
import { check, done, frameOf, screen, sleep, soon, until, withBrowser, withCore } from "../../check-lib/lib.mjs";
import { fixtures } from "./fixtures.mjs";

const SCRATCH = "/tmp/zpreview";
const SHOTS = `${SCRATCH}/shots`;
fs.mkdirSync(SHOTS, { recursive: true });
const only = (process.env.ONLY ?? "").split(",").filter(Boolean);
const wanted = (group) => !only.length || only.includes(group);

/** The file on disk as another reader sees it: Mozilla's engine, run here, lists each page's annotations and turn. */
async function readBack(file, password) {
	const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const doc = await getDocument({ data: new Uint8Array(fs.readFileSync(file)), verbosity: 0, password }).promise;
	const pages = [];
	for (let n = 1; n <= doc.numPages; n++) {
		const page = await doc.getPage(n);
		const annots = (await page.getAnnotations()).map((a) => ({ kind: a.subtype, rect: a.rect.map((v) => Math.round(v)), words: a.contentsObj?.str ?? "", who: a.titleObj?.str ?? "", look: a.hasAppearance, field: a.fieldName, value: a.fieldValue, name: a.id }));
		const text = (await page.getTextContent()).items.map((i) => i.str ?? "").join(" ");
		pages.push({ n, turn: page.rotate, annots, text, ref: page.ref.num });
	}
	await doc.loadingTask.destroy();
	return pages;
}

await withCore({ port: 4680, scratch: SCRATCH }, ({ url, root }) =>
	withBrowser(async (browser) => {
		const files = await fixtures(`${SCRATCH}/fixtures`);
		const one = await screen(browser, url, { width: 1280, height: 860 });
		const m0 = await one.mirror();
		for (const w of m0.desktop.windows) await one.call("window_close", { id: w.id });
		const home = m0.home;
		const page = one.page;
		await page.goto(url);
		await until(page, () => !!document.querySelector(".dock"));
		const onDisk = (name) => path.join(root, "ana/Documents", name);

		/**
		 * Waits until a window is in front and has finished arriving: while it grows into place, a
		 * press aimed at a button in it lands beside the button.
		 */
		const arrived = async (s, w) => {
			await until(s.page, (id) => ((el) => el?.classList.contains("focused") && el.getAnimations().length === 0)(document.querySelector(`.window[data-id="${id}"]`)), w.id);
			await sleep(100);
		};
		/**
		 * Puts a fixture in ~/Documents under a name and opens it. The window stands clear of the
		 * composer and the dock, which lie over the foot of the screen: a press there is theirs.
		 */
		const openPdf = async (s, fixture, name, place = { x: 90, y: 34, w: 1000, h: 620 }) => {
			const up = await s.page.request.post(`${url}/api/upload?dir=${encodeURIComponent(`${home}/Documents`)}&name=${encodeURIComponent(name)}`, { data: fs.readFileSync(files[fixture]), headers: { origin: url } });
			const { path: file } = await up.json();
			const w = await s.call("window_create", { file, place });
			const frame = await frameOf(s.page, w.id, "#bar");
			await arrived(s, w);
			return { w, file, frame };
		};
		const drawn = (frame, n = 1) => until(frame, (n) => !!document.querySelector(`.page[data-n="${n}"].drawn .textLayer span`), n, 15000);
		const stateOf = async (w) => (await (await page.request.get(`${url}/api/state?window=${w.id}`)).json()).state;
		const marksOf = async (w) => Object.entries((await stateOf(w)).marks ?? {}).map(([id, m]) => ({ id, ...m }));
		/** Waits for the file's marks to satisfy a test, and gives them. */
		const marked = async (w, test) => soon(async () => ((list) => (test(list) ? list : false))(await marksOf(w)), 6000);
		const currentPage = (frame) => frame.evaluate(() => Number(document.getElementById("page-n").value));
		/** Opens a menu from the button that has it and presses an item, once the menu has come to rest. */
		const pickMenu = async (frame, opener, label) => {
			await frame.locator(opener).click();
			await frame.locator(".menu").waitFor();
			await sleep(220);
			await frame.locator(`.menu button:has-text("${label}")`).click();
		};
		const box = (frame, sel) => frame.locator(sel).first().boundingBox();
		/** The same, waited for: a thing that is drawn again as the Core's word arrives is not there for an instant. */
		const boxOf = (frame, sel) => soon(() => box(frame, sel), 4000);
		/** The window's frame on the screen: a frame's own boxes start at its corner. */
		const corner = (w) => page.locator(`.window[data-id="${w.id}"] iframe`).boundingBox();
		/** Where a run of the page's words is on screen: the box of the text layer's span that holds them. */
		const wordsBox = async (frame, w, n, words) => {
			// (a page's words are laid over it a moment after the page is drawn: wait for them)
			await until(frame, ([n, words]) => [...document.querySelectorAll(`.page[data-n="${n}"] .textLayer span`)].some((s) => s.textContent.includes(words)), [n, words], 6000).catch(() => {});
			const r = await frame.evaluate(
				([n, words]) => {
					const span = [...document.querySelectorAll(`.page[data-n="${n}"] .textLayer span`)].find((s) => s.textContent.includes(words));
					const r = span?.getBoundingClientRect();
					return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
				},
				[n, words],
			);
			const f = await corner(w);
			return r ? { x: f.x + r.x, y: f.y + r.y, w: r.w, h: r.h } : null;
		};
		/** A place on a page of the PDF, in points from its bottom left, as a place on the screen. */
		const onScreen = async (frame, w, n, x, y) => {
			const at = await frame.evaluate(
				([n, x, y]) => {
					const el = document.querySelector(`.page[data-n="${n}"]`);
					const [pw, ph] = [Number(el.dataset.w), Number(el.dataset.h)];
					const where = () => ((r) => ({ x: r.left + (x / pw) * r.width, y: r.top + (1 - y / ph) * r.height }))(el.getBoundingClientRect());
					// brought into view when it is under a bar or past the foot of the window
					const box = document.getElementById("pages");
					const view = box.getBoundingClientRect();
					const at = where();
					if (at.y > view.bottom - 24) box.scrollTop += at.y - (view.bottom - 60);
					if (at.y < view.top + 70) box.scrollTop -= view.top + 90 - at.y;
					return where();
				},
				[n, x, y],
			);
			const f = await corner(w);
			return { x: f.x + at.x, y: f.y + at.y };
		};

		// ── reading ──────────────────────────────────────────────────────────────
		if (wanted("read")) {
			const { w, frame } = await openPdf(one, "book", "Lisbon.pdf");
			check("a PDF opens in Preview", (await one.mirror()).desktop.windows.find((x) => x.id === w.id)?.appId === "zimmo.preview");
			check("its first page is drawn, with its words laid over it to select", await drawn(frame));
			check("every page has a sheet", (await frame.locator(".page").count()) === 5);
			check("the window says the file's name, and how many pages", (await frame.locator("#title").textContent()) === "Lisbon" && (await frame.locator("#page-of").textContent()) === "of 5");
			check("the sidebar shows the pages small", await until(frame, () => document.querySelectorAll(".thumb canvas").length >= 3));
			await page.screenshot({ path: `${SHOTS}/read.png` });

			// zoom
			const widthOf = () => frame.evaluate(() => document.querySelector('.page[data-n="1"]').offsetWidth);
			const sharp = () => frame.evaluate(() => document.querySelector('.page[data-n="1"] canvas').width);
			const [w0, c0] = [await widthOf(), await sharp()];
			await frame.locator('#bar button[aria-label="Zoom in"]').click();
			check("Zoom in makes the page larger at once", (await widthOf()) > w0 * 1.15);
			check("and it is drawn again, sharp, a moment later", await soon(async () => (await sharp()) > c0 * 1.15, 4000), `${c0} -> ${await sharp()}`);
			await pickMenu(frame, "#zoom", "Fit a page");
			check("Fit a page shows a whole page in the window", await soon(async () => frame.evaluate(() => document.querySelector('.page[data-n="1"]').offsetHeight <= document.getElementById("pages").clientHeight)));
			await pickMenu(frame, "#zoom", "True size");
			check("True size is 100%", await soon(async () => (await frame.locator("#zoom").textContent()) === "100%"));
			await pickMenu(frame, "#zoom", "Fit the width");
			await sleep(300);

			// getting around
			await frame.locator("#page-n").fill("4");
			await frame.locator("#page-n").press("Enter");
			check("typing a page number goes there", await soon(async () => (await currentPage(frame)) === 4));
			check("the page gone to is drawn", await drawn(frame, 4));
			await frame.locator("#pages").click({ position: { x: 20, y: 300 } });
			await page.keyboard.press("Home");
			check("Home goes to the first page", await soon(async () => (await currentPage(frame)) === 1));
			await page.keyboard.press("End");
			check("End goes to the last", await soon(async () => (await currentPage(frame)) === 5));
			await page.keyboard.press("Home");
			await sleep(200);

			// the outline
			await frame.locator("#tab-outline").click();
			check("the outline lists the PDF's chapters", await soon(async () => (await frame.locator("#side-outline .entry").allTextContents()).join("|") === "1. The tram|2. Belem|3. Alfama at night|4. Sintra|5. Going home"), (await frame.locator("#side-outline .entry").allTextContents()).join("|"));
			await frame.locator('#side-outline .entry:has-text("3. Alfama")').click();
			check("an entry of the outline goes to its page", await soon(async () => (await currentPage(frame)) === 3));
			await frame.locator("#tab-pages").click();

			// links
			await page.keyboard.press("Home");
			await sleep(300);
			check("the PDF's links are laid over the page", (await frame.locator('.page[data-n="1"] .links a').count()) === 2);
			await frame.locator('.page[data-n="1"] .links a').first().click();
			check("a link to another page goes there", await soon(async () => (await currentPage(frame)) === 4));
			await page.keyboard.press("Home");
			await sleep(300);
			await frame.locator('.page[data-n="1"] .links a').nth(1).click();
			check("a link that leaves shows its address to copy", await until(frame, () => !document.getElementById("leaving").hidden && /example\.com\/tram-28/.test(document.getElementById("leaving").textContent)));
			await frame.locator("#leaving button").click();
			check("and Copy link says so", await until(frame, () => document.getElementById("say").textContent === "Link copied"));

			// finding
			await frame.locator("#pages").click({ position: { x: 20, y: 300 } });
			await page.keyboard.press("ControlOrMeta+f");
			check("Command F opens the find bar", await until(frame, () => document.activeElement?.closest("#findbar")));
			await page.keyboard.type("tram");
			check("the matches are counted across the whole PDF", await until(frame, () => /^1 of \d+$/.test(document.getElementById("find-count").textContent)), await frame.locator("#find-count").textContent());
			const count = Number((await frame.locator("#find-count").textContent()).split(" of ")[1]);
			check("each chapter's tram is found, and the two on the first page", count === 7, String(count));
			check("matches are lit on the page", await until(frame, () => (CSS.highlights.get("found")?.size ?? 0) + (CSS.highlights.get("found-now")?.size ?? 0) >= 2));
			await page.keyboard.press("Enter");
			await page.keyboard.press("Enter");
			await page.keyboard.press("Enter");
			check("Enter goes to the next match, on to other pages", await soon(async () => (await frame.locator("#find-count").textContent()) === "4 of 7" && (await currentPage(frame)) >= 2), `${await frame.locator("#find-count").textContent()} page ${await currentPage(frame)}`);
			await frame.locator("#findbar input").fill("zeppelin");
			check("words the PDF does not have are said not to be found", await until(frame, () => document.getElementById("find-count").textContent === "Not found"));
			await page.keyboard.press("Escape");
			check("Escape closes the find bar and puts out the lights", await until(frame, () => document.getElementById("findbar").hidden && !CSS.highlights.has("found-now")));

			// selecting words
			await page.keyboard.press("Home");
			await sleep(400);
			const run = await wordsBox(frame, w, 1, "small notebook");
			await page.mouse.move(run.x + 4, run.y + run.h / 2);
			await page.mouse.down();
			await page.mouse.move(run.x + run.w - 4, run.y + run.h / 2, { steps: 8 });
			await page.mouse.up();
			check("words can be selected", /small notebook/.test(await frame.evaluate(() => getSelection().toString())));
			check("a small bar offers to mark them or copy them", await until(frame, () => !document.getElementById("bubble").hidden && document.querySelectorAll("#bubble button").length >= 8));
			await page.keyboard.press("Escape");

			// two fingers on a touch screen
			const before = await frame.locator("#zoom").textContent();
			await frame.evaluate(() => {
				const box = document.getElementById("pages");
				const r = box.getBoundingClientRect();
				const touch = (type, id, x) => box.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: "touch", clientX: r.left + x, clientY: r.top + 200, bubbles: true, cancelable: true }));
				touch("pointerdown", 11, 300);
				touch("pointerdown", 12, 400);
				for (let i = 1; i <= 10; i++) {
					touch("pointermove", 11, 300 - i * 5);
					touch("pointermove", 12, 400 + i * 5);
				}
				touch("pointerup", 11, 250);
				touch("pointerup", 12, 450);
			});
			check("two fingers moved apart zoom in", await soon(async () => parseInt(await frame.locator("#zoom").textContent()) > parseInt(before) * 1.7), `${before} -> ${await frame.locator("#zoom").textContent()}`);
			await pickMenu(frame, "#zoom", "Fit the width");
			await sleep(300);

			// the place is remembered
			await frame.locator("#page-n").fill("3");
			await frame.locator("#page-n").press("Enter");
			await sleep(900);
			await page.reload();
			await until(page, () => !!document.querySelector(".dock"));
			const again = await frameOf(page, w.id, "#bar");
			check("opened again, the PDF is where it was left", await soon(async () => (await currentPage(again).catch(() => 0)) === 3, 10000));
			check("nothing went wrong in the page", one.problems.length === 0, one.problems.join(" | "));
			await one.call("window_close", { id: w.id });

			// a locked PDF
			const locked = await openPdf(one, "locked", "Locked.pdf");
			check("a locked PDF asks for its password", await until(locked.frame, () => document.querySelector(".ask strong")?.textContent === "This PDF is locked", null, 10000));
			await locked.frame.locator(".ask input").fill("wrong");
			await locked.frame.locator(".ask input").press("Enter");
			check("a wrong password is said to be wrong", await until(locked.frame, () => /not its password/.test(document.querySelector(".ask p")?.textContent ?? "")));
			await locked.frame.locator(".ask input").fill("tram28");
			await locked.frame.locator(".ask input").press("Enter");
			check("the right one opens it", await drawn(locked.frame));
			// a mark on it goes into the PDF enciphered as the PDF is: with the password another reader finds it, and nothing of it is written in the clear
			await one.call("window_act", { id: locked.w.id, action: "mark_text", input: { page: 1, text: "small notebook", note: "kept between us" } });
			const lockedDisk = onDisk("Locked.pdf");
			const came = fs.readFileSync(files.locked);
			check("a mark on a locked PDF is written into it, readable with its password", await soon(async () => fs.readFileSync(lockedDisk).length > came.length && (await readBack(lockedDisk, "tram28").catch(() => []))[0]?.annots.some((a) => a.kind === "Highlight" && a.words === "kept between us"), 8000));
			const written = fs.readFileSync(lockedDisk);
			check("the PDF as it came is untouched, and the mark's words are nowhere in the clear", written.subarray(0, came.length).equals(came) && !written.includes("kept between us") && !written.includes(Buffer.from("kept between us").toString("base64").slice(0, 12)) && !written.includes("small notebook"));
			await one.call("window_close", { id: locked.w.id });
			const shut = await openPdf(one, "locked", "Locked again.pdf");
			await until(shut.frame, () => !!document.querySelector(".ask"), null, 10000);
			await shut.frame.locator('.ask button:has-text("Cancel")').click();
			check("given up on, it says why nothing is shown", await until(shut.frame, () => /locked/.test(document.getElementById("blank").textContent)), JSON.stringify(await shut.frame.evaluate(() => ({ asks: document.querySelectorAll(".ask").length, blank: document.getElementById("blank").textContent, say: document.getElementById("say").textContent, pages: document.querySelectorAll(".page").length }))));
			await one.call("window_close", { id: shut.w.id });
		}

		// ── marking up ───────────────────────────────────────────────────────────
		let marksFile = null;
		if (wanted("marks") || wanted("disk")) {
			const { w, frame, file } = await openPdf(one, "book", "Marked.pdf");
			marksFile = { w, frame, file };
			await drawn(frame);
			// a whole page in the window, so every place on it can be pressed
			await pickMenu(frame, "#zoom", "Fit a page");
			await sleep(600);
			const pages = frame.locator("#pages");
			const drag = async (from, to, steps = 10) => {
				await page.mouse.move(from.x, from.y);
				await page.mouse.down();
				await page.mouse.move(to.x, to.y, { steps });
				await page.mouse.up();
			};
			// (On whole pixels, as a hand's pointer is, and from the first letter's left edge: a drag that
			// starts past the middle of a letter rightly begins after it.)
			const selectWords = async (n, words) => {
				const r = await wordsBox(frame, w, n, words);
				const y = Math.round(r.y + r.h / 2);
				await drag({ x: Math.ceil(r.x) + 1, y }, { x: Math.round(r.x + r.w - 3), y });
				return r;
			};
			const at = (n, x, y) => onScreen(frame, w, n, x, y);
			const tool = (name) => frame.locator(`#bar button[data-tool="${name}"]`);
			const selectedId = () => frame.evaluate(() => document.querySelector(".sel")?.dataset.id ?? null);

			// A drag selects words wherever along a letter it starts, also with the pointer on a fraction of
			// a pixel (a display or a browser scaled by half as much again gives such places). There the
			// browser reads the press twice, as it is and rounded down, and when the two fall on different
			// sides of a letter's middle it loses where the drag began: view.ts keeps it.
			{
				const line = await wordsBox(frame, w, 1, "Pasteis de nata");
				const y = Math.round(line.y + line.h / 2);
				const lost = [];
				for (let dx = 1; dx <= 16; dx += 0.5) {
					const x = Math.round(line.x) + dx;
					await page.mouse.move(x, y);
					await page.mouse.down();
					await page.mouse.move(x + 60, y, { steps: 6 });
					const picked = await frame.evaluate(() => String(getSelection()).length);
					await page.mouse.up();
					if (picked < 5) lost.push(dx);
					await page.keyboard.press("Escape");
					await frame.evaluate(() => getSelection().removeAllRanges());
				}
				check("a drag over a line selects its words, wherever along a letter it starts, to the half pixel", lost.length === 0, `nothing selected from ${lost.join(", ")} px in`);
				await pages.click({ position: { x: 12, y: 300 } });
			}

			// a highlight, from words
			const words = await selectWords(1, "We carry a small notebook");
			await frame.locator('#bubble button[aria-label="Highlight yellow"]').click();
			let marks = await marked(w, (l) => l.length === 1);
			check("selected words are highlighted from the small bar", marks && marks[0].k === "highlight" && marks[0].c === "#ffd60a" && /small notebook/.test(marks[0].text) && marks[0].q.length === 1, JSON.stringify(marks));
			check("the highlight knows who made it and when", marks && marks[0].as === "Ana" && marks[0].by === "ana" && marks[0].at > 1.7e12);
			const lit = await frame.evaluate(() => {
				const r = document.querySelector("svg.marks.under .highlight")?.getBoundingClientRect();
				return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
			});
			const f0 = await corner(w);
			check("it is drawn over the words it marks", lit && Math.abs(f0.x + lit.x - words.x) < 6 && Math.abs(lit.w - words.w) < 12 && Math.abs(f0.y + lit.y - words.y) < 6, JSON.stringify({ lit, words }));
			check("a new highlight is selected, with its colours and a way to remove it", await until(frame, () => !!document.querySelector(".sel.highlight") && !document.getElementById("inspector").hidden));
			await frame.locator('#inspector button[aria-label="Colour green"]').click();
			check("its colour is changed from the bar under it", !!(await marked(w, (l) => l[0]?.c === "#34c759")));
			await frame.locator('#inspector button[aria-label="Add a comment"]').click();
			await frame.locator(".comment textarea").fill("Buy one at the station");
			await pages.click({ position: { x: 12, y: 300 } });
			check("a comment is kept with it", !!(await marked(w, (l) => l[0]?.note === "Buy one at the station")));

			// the marking tools: each selection is marked at once
			await pages.click({ position: { x: 12, y: 300 } });
			const sizeBefore = await frame.evaluate(() => document.querySelector('.page[data-n="1"]').offsetHeight);
			await page.keyboard.press("u");
			await sleep(300);
			check("taking a tool does not make the pages jump", (await frame.evaluate(() => document.querySelector('.page[data-n="1"]').offsetHeight)) === sizeBefore);
			check("U takes the underline tool, and says what to do", (await tool("underline").getAttribute("aria-pressed")) === "true" && /Select words/.test(await frame.locator("#options").textContent()));
			await selectWords(1, "By noon the light is white");
			check("words selected with it are underlined at once", !!(await marked(w, (l) => l.length === 2 && l.some((m) => m.k === "underline" && /By noon/.test(m.text)))));
			await page.keyboard.press("s");
			await selectWords(1, "Pasteis de nata");
			check("and struck through with the strike tool", !!(await marked(w, (l) => l.length === 3 && l.some((m) => m.k === "strike" && /Pasteis/.test(m.text)))));
			await page.keyboard.press("Escape");
			check("Escape puts the tool down", (await frame.evaluate(() => document.body.dataset.tool)) === "read" && (await frame.locator("#options").isHidden()));

			// the pen and the highlighter pen
			await page.keyboard.press("p");
			await frame.locator('#options button[aria-label="Colour red"]').click();
			const a = await at(1, 60, 250);
			await page.mouse.move(a.x, a.y);
			await page.mouse.down();
			for (let i = 1; i <= 12; i++) await page.mouse.move(a.x + i * 9, a.y + Math.sin(i / 2) * 14);
			await page.mouse.up();
			marks = await marked(w, (l) => l.some((m) => m.k === "ink"));
			const ink = marks && marks.find((m) => m.k === "ink");
			check("the pen draws a stroke, in the colour chosen", ink && ink.c === "#ff3b30" && ink.paths.length === 1 && ink.paths[0].length >= 6 && !ink.mul, JSON.stringify(ink));
			check("the stroke is where it was drawn, in the page's own points", ink && Math.abs(ink.paths[0][0] - 60) < 2 && Math.abs(ink.paths[0][1] - 250) < 2, JSON.stringify(ink?.paths[0].slice(0, 2)));
			check("the pen stays in the hand for the next stroke", (await frame.evaluate(() => document.body.dataset.tool)) === "pen");
			await page.keyboard.press("m");
			const b = await at(1, 60, 210);
			await drag(b, { x: b.x + 120, y: b.y });
			check("the highlighter pen draws wide and see-through", !!(await marked(w, (l) => l.some((m) => m.k === "ink" && m.mul && m.w === 12 && m.o < 1))));
			await page.keyboard.press("Escape");

			// shapes
			await pickMenu(frame, '#bar button[data-tool="shapes"]', "Box");
			const c = await at(1, 250, 180);
			const c2 = await at(1, 330, 130);
			await drag(c, c2);
			marks = await marked(w, (l) => l.some((m) => m.k === "rect"));
			const rect = marks && marks.find((m) => m.k === "rect");
			check("a box is drawn from corner to corner", rect && Math.abs(rect.r[0] - 250) < 2 && Math.abs(rect.r[1] - 130) < 2 && Math.abs(rect.r[2] - 330) < 2 && Math.abs(rect.r[3] - 180) < 2, JSON.stringify(rect?.r));
			check("once drawn, the box is selected and the tool is put down", (await selectedId()) === rect?.id && (await frame.evaluate(() => document.body.dataset.tool)) === "read");
			// moved by dragging it
			const edge = await at(1, 270, 180);
			await drag({ x: edge.x, y: edge.y + 1 }, { x: edge.x + 40, y: edge.y + 31 });
			const movedRect = await marked(w, (l) => Math.abs(l.find((m) => m.k === "rect").r[0] - 250) > 10);
			const mr = movedRect && movedRect.find((m) => m.k === "rect");
			check("a mark is moved by dragging it", mr && Math.abs(mr.r[2] - mr.r[0] - 80) < 0.5 && Math.abs(mr.r[3] - mr.r[1] - 50) < 0.5 && mr.r[0] > 270, JSON.stringify(mr?.r));
			// resized by a grip
			const grip = await boxOf(frame, '.sel .grip[data-grip="20"]');
			// (a locator's box is counted from the corner of the screen already)
			await drag({ x: grip.x + 4, y: grip.y + 4 }, { x: grip.x + 44, y: grip.y + 34 });
			const sized = await marked(w, (l) => l.find((m) => m.k === "rect").r[2] - l.find((m) => m.k === "rect").r[0] > 100);
			check("and resized by a grip at its corner", !!sized, JSON.stringify((await marksOf(w)).find((m) => m.k === "rect")?.r));
			await page.keyboard.press("ArrowLeft");
			await page.keyboard.press("Shift+ArrowUp");
			const before = (sized || []).find((m) => m.k === "rect")?.r ?? [0, 0, 0, 0];
			check("the arrow keys nudge it", !!(await marked(w, (l) => ((r) => Math.abs(r[0] - (before[0] - 1)) < 0.01 && Math.abs(r[1] - (before[1] + 10)) < 0.01)(l.find((m) => m.k === "rect").r))));
			await frame.locator('#inspector button[aria-label="Thick line"]').click();
			check("its line is made thicker from the bar under it", !!(await marked(w, (l) => l.find((m) => m.k === "rect").w === 4)));

			await page.keyboard.press("a");
			const d1 = await at(1, 60, 150);
			const d2 = await at(1, 160, 110);
			await drag(d1, d2);
			check("an arrow is drawn from its tail to its head", !!(await marked(w, (l) => l.some((m) => m.k === "arrow" && Math.abs(m.l[0] - 60) < 2 && Math.abs(m.l[2] - 160) < 2 && Math.abs(m.l[3] - 110) < 2))));
			await page.keyboard.press("o");
			await drag(await at(1, 200, 110), await at(1, 240, 80));
			check("and an oval", !!(await marked(w, (l) => l.some((m) => m.k === "ellipse"))), JSON.stringify({ kinds: (await marksOf(w)).map((m) => m.k), tool: await frame.evaluate(() => document.body.dataset.tool), focus: await frame.evaluate(() => document.activeElement?.tagName + "#" + document.activeElement?.id) }));

			// words typed on the page
			await page.keyboard.press("t");
			const t = await at(1, 60, 90);
			await page.mouse.click(t.x, t.y);
			check("a press with the text tool opens a place to type", await until(frame, () => document.activeElement?.classList.contains("typing")));
			await page.keyboard.type("Checked with Ana, 4 December");
			await page.keyboard.press("Escape");
			marks = await marked(w, (l) => l.some((m) => m.k === "text" && m.text === "Checked with Ana, 4 December"));
			const text = marks && marks.find((m) => m.k === "text");
			check("what is typed is kept, with its lines and its place", text && text.lines.length === 1 && Math.abs(text.r[0] - 60) < 2 && Math.abs(text.r[3] - 90) < 2 && text.size === 14, JSON.stringify(text));
			check("and is drawn on the page as text", (await frame.locator("svg.marks text").textContent()) === "Checked with Ana, 4 December");
			await frame.locator('#inspector button[aria-label="Edit the words"]').click();
			await page.keyboard.type(" at the tram stop by the river where the long line of people waits");
			await page.keyboard.press("Escape");
			check("typed again, long words wrap inside their box", !!(await marked(w, (l) => ((m) => m.lines.length >= 2 && /river/.test(m.text))(l.find((m) => m.k === "text")))), JSON.stringify((await marksOf(w)).find((m) => m.k === "text")?.lines));

			// a sticky note
			await page.keyboard.press("n");
			const nn = await at(1, 380, 520);
			await page.mouse.click(nn.x, nn.y);
			check("a press with the note tool opens a note to write", await until(frame, () => document.activeElement?.closest(".comment")));
			await page.keyboard.type("Ask about the timetable");
			await pages.click({ position: { x: 12, y: 300 } });
			check("the note is kept where it was put", !!(await marked(w, (l) => l.some((m) => m.k === "note" && m.note === "Ask about the timetable" && Math.abs(m.r[0] - 370) < 2))));

			// a signature
			await pickMenu(frame, '#bar button[data-tool="sign"]', "Draw my signature");
			const pad = await boxOf(frame, ".pad");
			const px = pad.x;
			const py = pad.y;
			await page.mouse.move(px + 60, py + 90);
			await page.mouse.down();
			for (let i = 1; i <= 14; i++) await page.mouse.move(px + 60 + i * 16, py + 90 - Math.sin(i) * 30);
			await page.mouse.up();
			await frame.locator('.ask button:has-text("Use it")').click();
			check("a signature is drawn once, and then placed with a press", (await frame.evaluate(() => document.body.dataset.tool)) === "sign", JSON.stringify(await frame.evaluate(() => ({ tool: document.body.dataset.tool, say: document.getElementById("say").textContent, ask: !!document.querySelector(".ask"), strokes: document.querySelectorAll(".pad .stroke").length }))));
			const sg = await at(1, 300, 60);
			await page.mouse.click(sg.x, sg.y);
			marks = await marked(w, (l) => l.filter((m) => m.k === "ink").length === 3);
			const sig = marks && marks.filter((m) => m.k === "ink").at(-1);
			check("the placed signature is ink on the page, about where the press was", sig && !sig.mul && sig.paths[0].length > 8 && sig.paths[0][0] > 200 && sig.paths[0][0] < 400, JSON.stringify(sig?.paths[0].slice(0, 4)));
			await tool("sign").click();
			check("the signature is there to place again", await frame.locator('.menu button:has-text("Place my signature")').isEnabled());
			await page.keyboard.press("Escape");

			// removing, and undo
			const count = (await marksOf(w)).length;
			check("eleven marks so far, one of each kind and three of ink", count === 11, String(count));
			await page.keyboard.press("Backspace");
			check("Delete removes the selected mark", !!(await marked(w, (l) => l.length === count - 1)));
			await page.keyboard.press("ControlOrMeta+z");
			check("Undo brings it back", !!(await marked(w, (l) => l.length === count)));
			await page.keyboard.press("ControlOrMeta+z");
			check("Undo again takes back the step before (placing the signature)", !!(await marked(w, (l) => l.length === count - 1)));
			await page.keyboard.press("ControlOrMeta+Shift+z");
			check("Redo makes it again", !!(await marked(w, (l) => l.length === count)));

			// the list of marks
			await frame.locator("#tab-marks").click();
			const rows = await frame.locator("#side-marks .row").allTextContents();
			check("the sidebar lists every mark with its words and who made it", rows.length === count && rows.some((r) => /Highlight: Buy one at the station/.test(r) && /Ana/.test(r)) && rows.some((r) => /Note: Ask about/.test(r)), rows.join(" | "));
			await frame.locator('#side-marks .row:has-text("Note: Ask about")').click();
			check("a row of the list selects its mark on the page", await until(frame, () => !!document.querySelector(".sel.note")));
			await frame.locator("#tab-pages").click();

			// zoom: marks stay on their words
			await frame.locator('#bar button[aria-label="Zoom in"]').click();
			await sleep(500);
			const again = await wordsBox(frame, w, 1, "We carry a small notebook");
			const lit2 = await frame.evaluate(() => ((r) => ({ x: r.left, y: r.top, w: r.width }))(document.querySelector("svg.marks.under .highlight").getBoundingClientRect()));
			const f1 = await corner(w);
			check("zoomed, a highlight is still on its words", Math.abs(f1.x + lit2.x - again.x) < 8 && Math.abs(lit2.w - again.w) < 14 && Math.abs(f1.y + lit2.y - again.y) < 8, JSON.stringify({ lit2, again }));
			await page.screenshot({ path: `${SHOTS}/marks.png` });
			check("nothing went wrong in the page", one.problems.length === 0, one.problems.join(" | "));
		}

		// ── what the file on disk holds ──────────────────────────────────────────
		if (wanted("disk") && marksFile) {
			const { w, frame } = marksFile;
			const disk = onDisk("Marked.pdf");
			const original = fs.readFileSync(files.book);
			const now = await soon(async () => ((b) => (b.length > original.length ? b : false))(fs.readFileSync(disk)));
			check("the file on disk starts with the PDF exactly as it came", now && now.subarray(0, original.length).equals(original));
			check("and eleven marks add little to it", now && now.length - original.length < 40_000, `${now.length - original.length} bytes`);
			const read = await readBack(disk);
			const kinds = read[0].annots.filter((a) => a.kind !== "Link").map((a) => a.kind).sort().join(" ");
			check("another reader finds each mark as an annotation of its kind", kinds === "Circle FreeText Highlight Ink Ink Ink Line Square StrikeOut Text Underline", kinds);
			check("each has a picture of itself, so any reader draws it", read[0].annots.filter((a) => a.kind !== "Link").every((a) => a.look));
			const hl = read[0].annots.find((a) => a.kind === "Highlight");
			check("the highlight carries its comment and who made it", hl?.words === "Buy one at the station" && hl?.who === "Ana", JSON.stringify(hl));
			check("the typed words and the note are there as words", read[0].annots.some((a) => a.kind === "FreeText" && /Checked with Ana/.test(a.words)) && read[0].annots.some((a) => a.kind === "Text" && a.words === "Ask about the timetable"));
			check("the pages beyond the first are untouched", read.slice(1).every((p) => p.annots.length === 0) && read.length === 5);

			// a copy made outside ZimmoOS keeps its marks as marks
			fs.copyFileSync(disk, onDisk("Marked copy.pdf"));
			const copy = await one.call("window_create", { file: `${home}/Documents/Marked copy.pdf`, place: { x: 120, y: 60, w: 900, h: 560 } });
			const copyFrame = await frameOf(page, copy.id, "#bar");
			await arrived(one, copy);
			await drawn(copyFrame);
			const copied = await marksOf(copy);
			check("a copy of the file made by another program opens with its marks as marks", copied.length === 11 && (await copyFrame.locator("svg.marks .mark").count()) === 11, String(copied.length));
			check("and the page is not drawn with them twice", fs.readFileSync(onDisk("Marked copy.pdf")).length === fs.readFileSync(disk).length);
			await one.call("window_close", { id: copy.id });

			// rewritten by another program, the marks are the PDF's own annotations
			const { PDFDocument } = await import("@cantoo/pdf-lib");
			const other = await PDFDocument.load(fs.readFileSync(disk));
			fs.writeFileSync(onDisk("Rewritten.pdf"), await other.save());
			const re = await one.call("window_create", { file: `${home}/Documents/Rewritten.pdf`, place: { x: 120, y: 60, w: 900, h: 560 } });
			const reFrame = await frameOf(page, re.id, "#bar");
			await arrived(one, re);
			await drawn(reFrame);
			check("a PDF another program rewrote has no marks of ours", (await marksOf(re)).length === 0);
			await reFrame.locator("#tab-marks").click();
			check("its annotations are listed as what the PDF came with", await soon(async () => (await reFrame.locator("#side-marks .row.came").count()) === 11), String(await reFrame.locator("#side-marks .row.came").count()));
			// an annotation the PDF came with is picked up by a press, as a mark
			const came = await wordsBox(reFrame, re, 1, "We carry a small notebook");
			await page.mouse.click(came.x + 30, came.y + came.h / 2);
			const picked = await marked(re, (l) => l.length === 1);
			check("a press on an annotation the PDF came with picks it up as a mark", picked && picked[0].k === "highlight" && picked[0].c === "#34c759" && picked[0].note === "Buy one at the station" && picked[0].as === "Ana" && !!picked[0].from && (await stateOf(re)).gone?.[picked[0].from] === true, JSON.stringify(picked));
			check("it is selected, to change as any mark", await until(reFrame, () => !!document.querySelector(".sel.highlight") && !document.getElementById("inspector").hidden));
			await reFrame.locator('#inspector button[aria-label="Colour pink"]').click();
			check("its colour is changed", !!(await marked(re, (l) => l[0]?.c === "#ff375f")));
			check("the file has it once, in its new colour", await soon(async () => ((annots) => annots.filter((a) => a.kind === "Highlight").length === 1 && annots.filter((a) => a.kind !== "Link").length === 11)((await readBack(onDisk("Rewritten.pdf")))[0].annots)));
			check("the list shows it once, as a mark", await soon(async () => (await reFrame.locator("#side-marks .row.came").count()) === 10 && (await reFrame.locator("#side-marks .row:not(.came)").count()) === 1));
			await page.keyboard.press("ControlOrMeta+z");
			await page.keyboard.press("ControlOrMeta+z");
			check("Undo twice puts the annotation back as it came", await soon(async () => ((st) => !st.marks && !st.gone)(await stateOf(re))) && (await soon(async () => (await reFrame.locator("#side-marks .row.came").count()) === 11)));
			await reFrame.locator('#side-marks .row.came:has-text("Note: Ask about") button[aria-label^="Remove"]').click();
			check("one of them can be taken off", await soon(async () => Object.keys((await stateOf(re)).gone ?? {}).length === 1));
			check("and is gone from the file as another reader sees it", await soon(async () => (await readBack(onDisk("Rewritten.pdf")))[0].annots.filter((a) => a.kind === "Text").length === 0));
			await reFrame.locator('#side-marks .row.away button:has-text("Put back")').click();
			check("Put back brings it back", await soon(async () => (await readBack(onDisk("Rewritten.pdf")))[0].annots.filter((a) => a.kind === "Text").length === 1));
			await one.call("window_close", { id: re.id });
			await one.call("window_close", { id: w.id });
		} else if (marksFile) await one.call("window_close", { id: marksFile.w.id });

		// ── the pages themselves ─────────────────────────────────────────────────
		if (wanted("pages")) {
			// a tall window: three small pages are in view whole, so one can be dragged onto another without the list moving under it
			const { w, frame } = await openPdf(one, "book", "Pages.pdf", { x: 20, y: 30, w: 1000, h: 800 });
			await drawn(frame);
			const disk = onDisk("Pages.pdf");
			const count = () => frame.locator(".page").count();
			const titles = async () => (await readBack(disk)).map((p) => (/Chapter \d+\s+(.*?)\s+Day/.exec(p.text)?.[1] ?? /Appendix \w+/.exec(p.text)?.[0] ?? "").trim());
			const thumb = (n) => frame.locator(`.thumb[data-n="${n}"]`);
			const pagesMenu = (label) => pickMenu(frame, "#pages-more button", label);

			// a mark on the first page, to see that it stays with its page
			await one.call("window_act", { id: w.id, action: "mark_text", input: { page: 1, text: "number 28 tram" } });
			await soon(async () => (await marksOf(w)).length === 1);
			const ref1 = (await marksOf(w))[0].p;

			await frame.locator("#pages").click({ position: { x: 12, y: 200 } });
			await page.keyboard.press("ControlOrMeta+r");
			check("Command R turns the page a quarter", await soon(async () => (await stateOf(w)).turns?.[String(ref1)] === 90));
			check("the sheet lies on its side at once", await until(frame, () => ((el) => el.offsetWidth > el.offsetHeight)(document.querySelector('.page[data-n="1"]'))));
			check("and the file says so to other readers", await soon(async () => (await readBack(disk))[0].turn === 90));
			await page.keyboard.press("ControlOrMeta+l");
			check("Command L turns it back, and nothing is left in the state", await soon(async () => (await stateOf(w)).turns === undefined));

			// order
			// (dropped on the lower half of the third small page: after it)
			await page.keyboard.press("Home");
			await frame.locator("#side-pages .thumbs").evaluate((el) => (el.scrollTop = 0));
			await sleep(400);
			const third = await thumb(3).boundingBox();
			await thumb(1).dragTo(thumb(3), { targetPosition: { x: third.width / 2, y: third.height * 0.8 } });
			check("a small page dragged between two others moves there", await soon(async () => (await titles()).join("|") === "Belem|Alfama at night|The tram|Sintra|Going home", 10000), (await titles()).join("|"));
			check("the window shows the new order", await soon(async () => (await count()) === 5 && /Belem/.test(await frame.locator('.page[data-n="1"] .textLayer').textContent().catch(() => ""))));
			const moved = await readBack(disk);
			check("the mark went with its page", moved[2].annots.filter((a) => a.kind === "Highlight").length === 1 && moved[0].annots.length === 0 && (await marksOf(w))[0].p === ref1);
			check("the page kept its number inside the PDF", moved[2].ref === ref1, `${moved[2].ref} ${ref1}`);

			// removing, and Undo
			await thumb(2).click();
			await pagesMenu("Remove the page");
			check("a page is removed", await soon(async () => (await titles()).join("|") === "Belem|The tram|Sintra|Going home", 10000), (await titles()).join("|"));
			await frame.locator("#pages").click({ position: { x: 12, y: 200 } });
			await page.keyboard.press("ControlOrMeta+z");
			check("Undo brings the page back", await soon(async () => (await titles()).length === 5, 10000));

			// adding
			await thumb(5).click();
			await pagesMenu("Add a blank page after");
			check("a blank page is added", await soon(async () => (await readBack(disk)).length === 6 && (await readBack(disk))[5].text.trim() === "", 10000));
			await thumb(1).click();
			const chooser = page.waitForEvent("filechooser");
			await pagesMenu("Add a PDF or a picture after");
			await (await chooser).setFiles(files.extra);
			check("another PDF's pages are put in after the chosen page", await soon(async () => (await titles()).slice(0, 4).join("|") === "Belem|Appendix one|Appendix two|Alfama at night", 10000), (await titles()).join("|"));
			// (the window opens the new PDF, and the small pages are made again: waited for)
			await until(frame, () => document.querySelectorAll(".page").length === 8 && document.querySelectorAll(".thumb").length === 8, null, 10000);
			await sleep(500);
			await thumb(8).scrollIntoViewIfNeeded();
			await thumb(8).click();
			const chooser2 = page.waitForEvent("filechooser");
			await pagesMenu("Add a PDF or a picture after");
			await (await chooser2).setFiles(files.picture);
			check("a picture becomes a page of its own shape", await soon(async () => (await readBack(disk)).length === 9, 10000) && (await frame.evaluate(() => ((el) => el.offsetWidth > el.offsetHeight)(document.querySelector('.page[data-n="9"]')))));

			// taking pages out as a PDF of their own
			await until(frame, () => document.querySelectorAll(".page").length === 9 && document.querySelectorAll(".thumb").length === 9, null, 10000);
			await sleep(500);
			await thumb(2).scrollIntoViewIfNeeded();
			await thumb(2).click();
			await thumb(3).click({ modifiers: ["Shift"] });
			check("Shift chooses a run of pages", (await frame.locator("#pages-count").textContent()) === "2 pages chosen");
			await pagesMenu("Save 2 pages as a new PDF");
			const made = onDisk("Pages, 2 pages.pdf");
			check("chosen pages are saved as a PDF beside this one", await soon(() => fs.existsSync(made), 10000) && (await readBack(made)).map((p) => p.text.trim()).join("|") === "Appendix one|Appendix two");
			check("the PDF they were taken from is as it was", (await readBack(disk)).length === 9);
			check("nothing went wrong in the page", one.problems.length === 0, one.problems.join(" | "));
			await page.screenshot({ path: `${SHOTS}/pages.png` });
			await one.call("window_close", { id: w.id });
		}

		// ── a form ───────────────────────────────────────────────────────────────
		if (wanted("form")) {
			const { w, frame } = await openPdf(one, "form", "Form.pdf");
			await until(frame, () => document.querySelectorAll(".page .field").length >= 5, null, 15000);
			const disk = onDisk("Form.pdf");
			check("a form's fields are fields of the page", (await frame.locator(".page .field").count()) === 5);
			await frame.locator('.field[data-field="guest.name"]').fill("Ana Sousa");
			await frame.locator('.field[data-field="guest.name"]').press("Tab");
			check("what is typed into a field is kept by its name", await soon(async () => (await stateOf(w)).fields?.["guest.name"] === "Ana Sousa"));
			await frame.locator('.field[data-field="breakfast"]').check();
			await frame.locator('.field[data-field="room"]').selectOption("Double");
			await frame.locator('.field[data-field="bed"][value="firm"]').check();
			check("a tick, a choice from a list and a one-of are kept", await soon(async () => ((f) => f?.breakfast === true && f?.room === "Double" && f?.bed === "firm")((await stateOf(w)).fields)), JSON.stringify((await stateOf(w)).fields));
			const values = async () => Object.fromEntries((await readBack(disk))[0].annots.filter((a) => a.field).map((a) => [`${a.field}${a.kind === "Widget" && a.name ? "" : ""}`, a.value]));
			check("the file holds the values for other readers", await soon(async () => ((v) => v["guest.name"] === "Ana Sousa" && v.room?.[0] === "Double" && v.breakfast === "Yes" && v.bed === "firm")(await values())), JSON.stringify(await values()));
			await page.screenshot({ path: `${SHOTS}/form.png` });
			await page.reload();
			await until(page, () => !!document.querySelector(".dock"));
			const again = await frameOf(page, w.id, "#bar");
			check("opened again, the form shows what was filled in", await until(again, () => document.querySelector('.field[data-field="guest.name"]')?.value === "Ana Sousa" && document.querySelector('.field[data-field="breakfast"]')?.checked && document.querySelector('.field[data-field="room"]')?.value === "Double" && document.querySelector('.field[data-field="bed"][value="firm"]')?.checked, null, 15000));
			await one.call("window_close", { id: w.id });
		}

		// ── an agent's actions ───────────────────────────────────────────────────
		if (wanted("agent")) {
			const { w, frame } = await openPdf(one, "book", "Agent.pdf");
			await drawn(frame);
			const disk = onDisk("Agent.pdf");
			const act = (action, input = {}) => one.call("window_act", { id: w.id, action, input });
			const info = await act("info");
			check("info says what the PDF is", info.value?.pages === 5 && info.value?.title === "Five days in Lisbon" && info.value?.author === "Ana" && info.value?.outline?.length === 5 && info.value?.firstPage?.width === 420, JSON.stringify(info.value ?? info));
			const text = await act("text", { page: 3 });
			check("text gives a page's words", /Alfama at night/.test(text.value?.pages?.[0]?.text ?? "") && /fado/.test(text.value.pages[0].text));
			const found = await act("find", { query: "FADO" });
			check("find looks through every page, capitals or not", found.value?.matches?.length === 1 && found.value.matches[0].page === 3 && /amber/.test(found.value.matches[0].around), JSON.stringify(found.value));
			const hl = await act("mark_text", { page: 3, text: "the alleys of Alfama  fill with fado", color: "green", note: "Go on Thursday" });
			check("mark_text highlights a passage by its words", hl.value?.id && hl.value.page === 3 && /alleys of alfama fill with fado/.test(hl.value.words), JSON.stringify(hl.value ?? hl));
			const made = await soon(async () => (await marksOf(w)).find((m) => m.id === hl.value?.id));
			check("the highlight is on those words, in the colour asked for, with its comment", made && made.c === "#34c759" && made.note === "Go on Thursday" && made.q.length === 1 && Math.abs(made.q[0][1] - 399) < 6, JSON.stringify(made));
			const missing = await one.call("window_act", { id: w.id, action: "mark_text", input: { page: 3, text: "a zeppelin over the river" } }).then((r) => r, (e) => ({ error: e.message }));
			check("words the page does not have are refused, with what to do", /does not have those words/.test(JSON.stringify(missing)), JSON.stringify(missing).slice(0, 200));
			const note = await act("note", { page: 2, text: "Check the opening hours" });
			const wrote = await act("write", { page: 2, x: 48, y: 300, text: "Tower: closed on Mondays", size: 12, color: "red" });
			check("note and write put a sticky note and words on a page", !!(await marked(w, (l) => l.some((m) => m.id === note.value?.id && m.k === "note") && l.some((m) => m.id === wrote.value?.id && m.k === "text" && m.c === "#ff3b30" && m.r[3] === 300))));
			const list = await act("marks");
			check("marks lists them, each with its page and words", list.value?.marks?.length === 3 && list.value.marks.some((m) => m.page === 3 && /Highlight: Go on Thursday/.test(m.says)), JSON.stringify(list.value?.marks?.map((m) => [m.page, m.says])));
			check("an agent's marks are in the file for other readers", await soon(async () => ((p) => p[2].annots.some((a) => a.kind === "Highlight" && a.words === "Go on Thursday") && p[1].annots.some((a) => a.kind === "FreeText"))(await readBack(disk))));
			await act("remove_mark", { id: note.value.id });
			check("remove_mark takes one off", !!(await marked(w, (l) => l.length === 2)));
			await act("turn", { pages: [1, 2], by: 90 });
			check("turn turns pages", await soon(async () => (await readBack(disk)).map((p) => p.turn).join(",") === "90,90,0,0,0"));
			await act("add_blank_page", { after: 5 });
			check("add_blank_page adds one", await soon(async () => (await readBack(disk)).length === 6, 10000));
			await act("move_pages", { pages: [6], before: 1 });
			check("move_pages puts pages elsewhere", await soon(async () => ((p) => p[0].text.trim() === "" && /The tram/.test(p[1].text))(await readBack(disk)), 10000));
			await act("remove_pages", { pages: [1] });
			check("remove_pages takes pages out, and the marks stay on theirs", await soon(async () => ((p) => p.length === 5 && p[2].annots.some((a) => a.kind === "Highlight"))(await readBack(disk)), 10000));
			await act("go_to", { page: 4 });
			check("go_to scrolls the window", await soon(async () => (await currentPage(frame)) === 4));
			check("the window describes itself in a line", await soon(async () => /Agent: 5 pages, 2 marks/.test(JSON.stringify(await one.call("desktop_get", {}))), 8000), JSON.stringify((await one.call("desktop_get", {})).windows?.map((x) => x.summary)));
			await one.call("window_close", { id: w.id });

			const form = await openPdf(one, "form", "Agent form.pdf");
			await until(form.frame, () => document.querySelectorAll(".page .field").length >= 5, null, 15000);
			const fields = await one.call("window_act", { id: form.w.id, action: "fields", input: {} });
			check("fields lists a form's fields with their kinds and choices", fields.value?.fields?.map((f) => `${f.name}:${f.kind}`).sort().join(" ") === "bed:one of breakfast:tick box guest.name:text room:choice" && fields.value.fields.find((f) => f.name === "bed").choices.join() === "soft,firm", JSON.stringify(fields.value));
			await one.call("window_act", { id: form.w.id, action: "fill", input: { values: { "guest.name": "Scout", breakfast: true, room: "Suite" } } });
			check("fill fills them, and the page shows it", await until(form.frame, () => document.querySelector('.field[data-field="guest.name"]')?.value === "Scout" && document.querySelector('.field[data-field="breakfast"]')?.checked && document.querySelector('.field[data-field="room"]')?.value === "Suite"));
			await one.call("window_close", { id: form.w.id });
		}

		// ── two screens ──────────────────────────────────────────────────────────
		if (wanted("two")) {
			const { w, frame } = await openPdf(one, "book", "Shared.pdf");
			await drawn(frame);
			const two = await screen(browser, url, { width: 1280, height: 860 });
			await two.page.goto(url);
			await until(two.page, () => !!document.querySelector(".dock"));
			const other = await frameOf(two.page, w.id, "#bar");
			await drawn(other);
			await one.call("window_act", { id: w.id, action: "mark_text", input: { page: 1, text: "small notebook" } });
			check("a mark made on one screen shows on the other", await until(other, () => document.querySelectorAll("svg.marks .highlight").length === 1));
			await Promise.all([one.call("window_act", { id: w.id, action: "note", input: { page: 1, text: "From the first screen" } }), two.call("window_act", { id: w.id, action: "write", input: { page: 1, x: 48, y: 250, text: "From the second" } })]);
			check("two marks made at the same moment both land", !!(await marked(w, (l) => l.length === 3)) && (await until(frame, () => document.querySelectorAll("svg.marks .mark").length === 3)) && (await until(other, () => document.querySelectorAll("svg.marks .mark").length === 3)));
			await one.call("window_act", { id: w.id, action: "turn", input: { pages: [1] } });
			check("a turned page turns on the other screen", await until(other, () => ((el) => el.offsetWidth > el.offsetHeight)(document.querySelector('.page[data-n="1"]'))));
			await one.call("window_act", { id: w.id, action: "remove_pages", input: { pages: [2] } });
			check("pages removed on one screen are gone from the other", await until(other, () => document.querySelectorAll(".page").length === 4, null, 12000));
			check("nothing went wrong on either screen", one.problems.length + two.problems.length === 0, [...one.problems, ...two.problems].join(" | "));
			await two.context.close();
			await one.call("window_close", { id: w.id });
		}

		// ── the look: dark, and a narrow window ───────────────────────────────────
		if (wanted("look")) {
			const { w, frame } = await openPdf(one, "book", "Look.pdf", { x: 60, y: 34, w: 360, h: 600 });
			await drawn(frame);
			check("in a narrow window the sidebar starts closed", await frame.evaluate(() => document.body.classList.contains("side-closed")));
			check("nothing is wider than the window", await frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.getElementById("pane").offsetWidth <= innerWidth));
			check("the page is fitted to the narrow window", await frame.evaluate(() => document.querySelector('.page[data-n="1"]').offsetWidth <= document.getElementById("pages").clientWidth));
			check("every button of the tools says what it is", await frame.evaluate(() => [...document.querySelectorAll("#bar button")].every((b) => (b.getAttribute("aria-label") ?? b.textContent).trim().length > 0)));
			await page.screenshot({ path: `${SHOTS}/narrow.png` });
			await one.call("window_arrange", { id: w.id, place: { x: 90, y: 34, w: 1000, h: 620 } });
			await sleep(500);
			await frame.locator("#side-toggle").click();
			await one.call("window_act", { id: w.id, action: "mark_text", input: { page: 1, text: "number 28 tram" } });
			await one.call("app_call", { app: "zimmo.shell", file: `${home}/Settings/Shell.shell`, action: "set_mode", input: { mode: "dark" } });
			check("in the dark look the window is dark and the paper stays white", (await until(frame, () => document.documentElement.dataset.theme === "dark" && getComputedStyle(document.body).backgroundColor !== "rgb(251, 251, 253)" && getComputedStyle(document.querySelector(".page")).backgroundColor === "rgb(255, 255, 255)")), await frame.evaluate(() => `${document.documentElement.dataset.theme} ${getComputedStyle(document.body).backgroundColor}`));
			await pickMenu(frame, '#bar button[data-tool="shapes"]', "Arrow");
			await sleep(400);
			await page.screenshot({ path: `${SHOTS}/dark.png` });
			await page.keyboard.press("Escape");
			await one.call("app_call", { app: "zimmo.shell", file: `${home}/Settings/Shell.shell`, action: "set_mode", input: { mode: "light" } });
			await one.call("window_close", { id: w.id });
		}

		done();
	}),
);
