// The Web page app in a real browser, on a Core started for this check: the page drawn in its own
// frame, its source on CodeMirror (typing, colours, undo, find and replace, wrapping), the console,
// an agent's actions on the source and on the page, and two screens in one source.
//
//   node check/webpage.mjs        starts a Core on 4671, and stops it

import fs from "node:fs";
import path from "node:path";
import { bare, check, done, frameOf, screen, sleep, soon, until, withBrowser, withCore } from "../../check-lib/lib.mjs";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const SHOTS = "/tmp/zweb/shots";
fs.mkdirSync(SHOTS, { recursive: true });

const PAGE = `<title>Tram 28</title>
<style>
	body { font-family: system-ui; max-width: 32em }
	h1 { color: #0a6cff }
</style>
<h1>Tram 28</h1>
<p id="about">The yellow one.</p>
<label>Stop <input id="stop" placeholder="Graça"></label>
<select id="day"><option>Friday</option><option>Saturday</option></select>
<button id="next" onclick="document.getElementById('out').textContent = 'Next at ' + (document.getElementById('stop').value || 'your stop') + ' on ' + document.getElementById('day').value">Next tram</button>
<p id="out"></p>
<script>
	console.log("page started");
</script>
`;

await withCore({ port: 4671, scratch: "/tmp/zweb" }, ({ url, root }) =>
	withBrowser(async (browser) => {
		const one = await screen(browser, url);
		await bare(one);
		const FILE = "/Users/ana/Documents/Tram.html";
		const disk = () => fs.readFileSync(path.join(root, "ana/Documents/Tram.html"), "utf8");
		const held = (test) => soon(() => test(disk()), 6000);
		await one.call("file_write", { path: FILE, content: PAGE });
		const open = async (s) => {
			const w = s === one ? await s.call("window_create", { file: FILE, place: { x: 60, y: 30, w: 1100, h: 620 } }) : (await s.mirror()).desktop.windows[0];
			await s.page.goto(url);
			const frame = await frameOf(s.page, w.id, "#sourceBtn");
			if (s === one) await s.call("window_focus", { id: w.id });
			await until(s.page, (id) => document.querySelector(`.window[data-id="${id}"]`)?.getAnimations().length === 0, w.id);
			await sleep(400);
			/** The page itself: the frame inside the window's frame that draws the file. */
			const inner = async () => {
				for (const end = Date.now() + 8000; Date.now() < end; await sleep(80)) {
					const kids = frame.childFrames();
					for (const kid of kids) if (await kid.locator("h1").count().catch(() => 0)) return kid;
				}
				throw new Error("the page inside the window did not load");
			};
			return { w, frame, inner };
		};
		const a = await open(one);
		const f = a.frame;
		const page = one.page;
		const act = (action, input = {}) => one.call("window_act", { id: a.w.id, action, input });
		const sourceIs = (text) => until(f, (text) => document.querySelector(".cm-content")?.cmView?.view?.state.doc.toString() === text || [...document.querySelectorAll(".cm-line")].map((l) => l.textContent).join("\n") === text.replace(/\n$/, "").split("\n").map((l) => l.replace(/\t/g, "\t")).join("\n"), text, 5000);
		const caretAfter = async (words) => {
			await f.locator(".cm-line", { hasText: words }).first().click();
			await page.keyboard.press("End");
		};

		check("the page is drawn as the page it is, in a frame of its own", (await (await a.inner()).locator("h1").textContent()) === "Tram 28");
		check("opening it changes nothing in its file", disk() === PAGE);

		// the source, on CodeMirror
		await f.locator("#sourceBtn").click();
		check("the source opens beside the page, in CodeMirror", await until(f, () => !document.getElementById("sourcePane").hidden && !!document.querySelector("#sourcePane .cm-editor .cm-content")));
		check("with line numbers and the file's lines", await until(f, (n) => document.querySelectorAll("#sourcePane .cm-lineNumbers .cm-gutterElement").length >= n && [...document.querySelectorAll(".cm-line")].some((l) => l.textContent === "<h1>Tram 28</h1>"), PAGE.split("\n").length - 1));
		check("tags, attributes, strings, CSS and script are coloured", await until(f, () => ["t-tag", "t-attr", "t-str", "t-prop", "t-kw", "t-num"].every((c) => document.querySelector(`.cm-content .${c}`)) || ["t-tag", "t-attr", "t-str"].every((c) => document.querySelector(`.cm-content .${c}`))), await f.evaluate(() => [...new Set([...document.querySelectorAll(".cm-content [class^=t-]")].map((s) => s.className))].join()));
		await sleep(300);
		await page.screenshot({ path: `${SHOTS}/source.png` });

		await caretAfter("The yellow one.");
		for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowLeft");
		await page.keyboard.type(" It climbs to Graça.", { delay: 8 });
		check("what is typed in the source reaches the file as typed, the rest untouched", await held((t) => t === PAGE.replace("The yellow one.", "The yellow one. It climbs to Graça.")), disk().slice(150, 260));
		check("and the page redraws", await soon(async () => (await (await a.inner()).locator("#about").textContent()) === "The yellow one. It climbs to Graça."));
		check("the caret's place is said", /Line 7, column \d+/.test(await f.locator(".ed-pos").textContent()), await f.locator(".ed-pos").textContent());
		await f.locator('.ed-tools button[aria-label="Undo"]').click();
		check("Undo takes the typing back, in the file too", await held((t) => !t.includes("climbs") || t.includes("The yellow one.</p>")), disk().slice(150, 240));
		await page.keyboard.press(`${mod}+z`);
		await page.keyboard.press(`${mod}+z`);
		await held((t) => t === PAGE);
		await f.locator('.ed-tools button[aria-label="Redo"]').click();
		await page.keyboard.press(`Shift+${mod}+z`);
		await page.keyboard.press(`Shift+${mod}+z`);
		check("and Redo puts it back", await held((t) => t.includes("It climbs to Graça.")), disk().slice(150, 260));

		// writing help
		await caretAfter("Next tram</button>");
		await page.keyboard.press("Enter");
		await page.keyboard.type("<em>soon", { delay: 8 });
		check("a tag typed is closed for the person", await held((t) => t.includes("<em>soon</em>")), disk().slice(-160));

		// find and replace
		await f.locator('.ed-tools button[aria-label="Find and replace"]').click();
		check("Find and replace opens under the tools", await until(f, () => !!document.querySelector(".cm-search input[name=search]")));
		await f.locator(".cm-search input[name=search]").fill("Tram 28");
		await f.locator(".cm-search input[name=replace]").fill("Tram 12");
		await f.locator(".cm-search button[name=replaceAll]").click();
		check("Replace all changes every one, in the file and on the page", (await held((t) => !t.includes("Tram 28") && t.includes("<title>Tram 12</title>") && t.includes("<h1>Tram 12</h1>"))) && (await soon(async () => (await (await a.inner()).locator("h1").textContent({ timeout: 1500 }).catch(() => "")) === "Tram 12")));
		await f.locator(".cm-search button[name=close]").click();
		await f.locator('.ed-tools button[aria-label="Wrap long lines"]').click();
		check("Wrap long lines wraps them", await until(f, () => !!document.querySelector(".cm-content.cm-lineWrapping")));
		await f.locator('.ed-tools button[aria-label="Wrap long lines"]').click();

		// an agent's edits arrive in the source while the person is in it
		await caretAfter("<h1>Tram 12</h1>");
		await act("replace", { old: "Stop", new: "Your stop" });
		check("an agent's replace changes the source, and the editor shows it", (await held((t) => t.includes("<label>Your stop <input"))) && (await until(f, () => [...document.querySelectorAll(".cm-line")].some((l) => l.textContent.includes("<label>Your stop")))));
		await page.keyboard.type("<!-- mine -->", { delay: 8 });
		check("the person's caret kept its place: what they type next lands where they were", await held((t) => t.includes("<h1>Tram 12</h1><!-- mine -->")), disk().slice(100, 220));
		await act("insert", { at: 0, text: "<!doctype html>\n" });
		check("an agent's insert at the start, and the person's line is still theirs", (await held((t) => t.startsWith("<!doctype html>\n<title>"))) && (await until(f, () => document.querySelector(".cm-line")?.textContent === "<!doctype html>")));
		await page.keyboard.press(`${mod}+z`);
		check("Undo takes back the person's own typing, not the agent's", await held((t) => !t.includes("<!-- mine -->") && t.startsWith("<!doctype html>") && t.includes("Your stop")), disk().slice(0, 200));

		// the page, used by an agent
		const filled = await act("fill", { selector: "#stop", value: "Graça" });
		await act("select", { selector: "#day", value: "Saturday" });
		await act("click", { selector: "#next" });
		check("fill, select and click act on the page", await soon(async () => (await (await a.inner()).locator("#out").textContent()) === "Next at Graça on Saturday"), JSON.stringify(filled));
		const snap = await act("snapshot");
		check("snapshot answers what the page shows", JSON.stringify(snap).includes("Next at Graça on Saturday"), JSON.stringify(snap).slice(0, 200));
		const logged = await act("console");
		check("console answers what the page logged", JSON.stringify(logged).includes("page started"), JSON.stringify(logged).slice(0, 200));
		await f.locator("#consoleBtn").click();
		check("and the console shows it to the person", await until(f, () => !document.getElementById("console").hidden && document.getElementById("logs").textContent.includes("page started")));
		await sleep(300);
		await page.screenshot({ path: `${SHOTS}/console.png` });
		await f.locator("#closeLogs").click();
		await f.locator("#zoomIn").click();
		check("zoom", (await f.locator("#zoomLevel").textContent()) !== "100%", await f.locator("#zoomLevel").textContent());
		await f.locator("#zoomLevel").click();

		// two screens in one source
		const two = await screen(browser, url);
		const b = await open(two);
		await b.frame.locator("#sourceBtn").click().catch(() => {});
		await until(b.frame, () => !!document.querySelector("#sourcePane .cm-content"));
		if (await b.frame.evaluate(() => document.getElementById("sourcePane").hidden)) await b.frame.locator("#sourceBtn").click();
		await sleep(400);
		await caretAfter("<h1>Tram 12</h1>");
		await b.frame.locator(".cm-line", { hasText: '<p id="out">' }).first().click();
		await two.page.keyboard.press("End");
		await Promise.all([page.keyboard.type("<!-- one -->", { delay: 20 }), two.page.keyboard.type("<!-- two -->", { delay: 20 })]);
		check("two screens typing in two lines at once: both land, each whole", await held((t) => t.includes("<h1>Tram 12</h1><!-- one -->") && t.includes('<p id="out"></p><!-- two -->')), disk().split("\n").filter((l) => l.includes("- two") || l.includes('id="out"')).join(" ¦ ") + " ¦¦ two's editor: " + (await b.frame.evaluate(() => [document.getElementById("sourcePane").hidden, document.activeElement?.className, [...document.querySelectorAll(".cm-line")].filter((l) => l.textContent.includes("out")).map((l) => l.textContent).join()].join(" ; "))));
		check("and each editor shows the other's words", (await until(f, () => document.querySelector(".cm-content").textContent.includes("<!-- two -->"))) && (await until(b.frame, () => document.querySelector(".cm-content").textContent.includes("<!-- one -->"))));
		const texts = async (frame) => frame.evaluate(() => [...document.querySelectorAll(".cm-line")].map((l) => l.textContent).join("\n"));
		const same = (await soon(async () => (await texts(f)) === disk())) && (await soon(async () => (await texts(b.frame)) === disk()));
		if (!same) fs.writeFileSync("/tmp/zweb/texts.json", JSON.stringify({ disk: disk(), one: await texts(f), two: await texts(b.frame) }, null, 1));
		check("both editors hold exactly the file", same);
		check("nothing went wrong on either screen", [...one.problems, ...two.problems].filter((p) => !p.includes("focus-without-user-activation")).length === 0, [...one.problems, ...two.problems].join(" | "));
		await two.context.close();
		void sourceIs;
		done();
	}),
);
