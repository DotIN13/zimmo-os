// Notes in a real browser, on a Core started for this check: every main function by hand (keys,
// toolbar, menus), what each leaves in the Markdown file, an agent's change arriving while the
// person types, and two screens in one note.
//
//   node check/notes.mjs        starts a Core on 4661, and stops it

import fs from "node:fs";
import path from "node:path";
import { bare, check, done, frameOf, screen, sleep, soon, until, withBrowser, withCore } from "../../check-lib/lib.mjs";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const SHOTS = "/tmp/znotes/shots";
fs.mkdirSync(SHOTS, { recursive: true });

const RICH = "# Trip notes\n\nA paragraph with **bold**, *italic*, `code` and a [link](https://example.com).\n\n- one\n- two\n  - nested\n\n1. first\n2. second\n\n- [ ] to do\n- [x] done\n\n> A quote\n\n```js\nconst tram = 28;\n```\n\n| Place | Price |\n|---|---:|\n| Taberna | 24 |\n\n---\n\n<details>raw html kept</details>\n\nLast line.\n";

await withCore({ port: 4661, scratch: "/tmp/znotes" }, ({ url, root }) =>
	withBrowser(async (browser) => {
		const one = await screen(browser, url);
		await bare(one);
		const onDisk = (name) => fs.readFileSync(path.join(root, "ana/Documents", name), "utf8");
		const fileIs = (name, test) => soon(() => (typeof test === "function" ? test(onDisk(name)) : onDisk(name) === test));

		/** Opens a note in a window on a screen; answers its frame and the note's own element. */
		const open = async (s, name, place = { x: 100, y: 50, w: 760, h: 660 }) => {
			const w = await s.call("window_create", { file: `~/Documents/${name}`, place });
			if (!s.page.url().startsWith(url)) await s.page.goto(url);
			const frame = await frameOf(s.page, w.id, "#note");
			// the window the person works in is the focused one: a press on any other first brings it forward
			await s.call("window_focus", { id: w.id });
			await until(s.page, (id) => document.querySelector(`.window.focused[data-id="${id}"]`) && !document.querySelector(".window.leaving"), w.id);
			await sleep(150);
			return { w, frame, note: frame.locator("#note") };
		};
		const press = (s, keys) => s.page.keyboard.press(keys);
		const type = (s, text) => s.page.keyboard.type(text, { delay: 8 });
		/** Puts the caret at the end of the block that holds these words. */
		const caretAfter = async (frame, words) => {
			await frame.locator("#note").getByText(words, { exact: false }).first().click();
			// the press must have reached the note: only then do keys go to it
			if (!(await until(frame, () => document.hasFocus() && document.activeElement?.id === "note", null, 1500))) await frame.locator("#note").getByText(words, { exact: false }).first().click();
			await frame.evaluate((words) => {
				const walker = document.createTreeWalker(document.querySelector("#note"), NodeFilter.SHOW_TEXT);
				for (let n = walker.nextNode(); n; n = walker.nextNode()) {
					const at = n.data.indexOf(words);
					if (at >= 0) return getSelection().collapse(n, at + words.length);
				}
			}, words);
		};
		const select = (frame, words) =>
			frame.evaluate((words) => {
				const walker = document.createTreeWalker(document.querySelector("#note"), NodeFilter.SHOW_TEXT);
				for (let n = walker.nextNode(); n; n = walker.nextNode()) {
					const at = n.data.indexOf(words);
					if (at >= 0) return getSelection().setBaseAndExtent(n, at, n, at + words.length);
				}
			}, words);
		const tool = (frame, label) => frame.locator(`#bar button[aria-label="${label}"]`);

		// ── a file is opened and left exactly as it was ──
		await one.call("file_write", { path: "~/Documents/Rich.md", content: RICH });
		const a = await open(one, "Rich.md");
		await sleep(600);
		check("opening a note changes nothing in its file", onDisk("Rich.md") === RICH);
		check("it is drawn as rich text: a heading, lists, a check list, a quote, code, a table, a rule", await a.frame.evaluate(() => ["h1", "ul", "ol", 'li[data-checked="true"]', "blockquote", "pre code", "table th", "hr", "[data-raw]"].every((q) => document.querySelector(`#note ${q}`))));
		check("what it cannot show as rich text is kept as written", (await a.frame.locator("#note [data-raw]").textContent()).includes("<details>raw html kept</details>"));
		check("code is coloured by its language", (await a.frame.locator("#note pre code span[class^=hljs]").count()) > 0);
		await one.page.screenshot({ path: `${SHOTS}/rich.png` });

		// ── one word typed changes that word in the file, and nothing else ──
		await caretAfter(a.frame, "Last line");
		await type(one, " and more");
		check("typing reaches the file as typed, the rest untouched", await fileIs("Rich.md", RICH.replace("Last line.", "Last line and more.")), onDisk("Rich.md").slice(-40));

		// ── marks: toolbar and keys ──
		await select(a.frame, "paragraph");
		await tool(a.frame, "Bold").click();
		check("Bold from the toolbar", await fileIs("Rich.md", (t) => t.includes("A **paragraph** with")));
		check("and the tool is lit", (await tool(a.frame, "Bold").getAttribute("aria-pressed")) === "true");
		await press(one, `${mod}+b`);
		check("Cmd B takes it off again", await fileIs("Rich.md", (t) => t.includes("A paragraph with")));
		await select(a.frame, "paragraph");
		await press(one, `${mod}+i`);
		check("Cmd I makes it italic", await fileIs("Rich.md", (t) => /A [*_]paragraph[*_] with/.test(t)));
		await press(one, `${mod}+z`);
		check("Undo takes the person's last change back", await fileIs("Rich.md", (t) => t.includes("A paragraph with")));
		await press(one, `${mod}+Shift+z`);
		check("Redo brings it again", await fileIs("Rich.md", (t) => /A [*_]paragraph[*_] with/.test(t)));
		await press(one, `${mod}+z`);
		await select(a.frame, "paragraph");
		await tool(a.frame, "Highlight").click();
		check("Highlight", await fileIs("Rich.md", (t) => t.includes("==paragraph==")));
		await press(one, `${mod}+z`);

		// ── the style of a line ──
		await caretAfter(a.frame, "Last line and more");
		await a.frame.locator("#bar .style").click();
		await a.frame.locator(".pop .item", { hasText: "Heading 2" }).click();
		check("the style menu makes the line a heading", await fileIs("Rich.md", (t) => t.includes("## Last line and more.")));
		check("and names the style of the line the caret is in", (await a.frame.locator("#bar .style span").first().textContent()) === "Heading 2");
		await press(one, `${mod}+Alt+0`);
		check("Cmd Alt 0 makes it text again", await fileIs("Rich.md", (t) => t.includes("\nLast line and more.") && !t.includes("## Last")));

		// ── Markdown typed as Markdown ──
		await press(one, "End");
		await press(one, "Enter");
		await type(one, "## Typed heading");
		await press(one, "Enter");
		await type(one, "- first bullet");
		await press(one, "Enter");
		await type(one, "second bullet");
		await press(one, "Enter");
		await press(one, "Enter");
		await type(one, "1. numbered");
		await press(one, "Enter");
		await press(one, "Enter");
		await type(one, "> quoted");
		await press(one, "Enter");
		await press(one, "Enter");
		await type(one, "some **strong** words");
		check("Markdown typed is Markdown made: heading, bullets, numbers, a quote, bold", await fileIs("Rich.md", (t) => ["## Typed heading", "- first bullet\n- second bullet", "1. numbered", "> quoted", "some **strong** words"].every((x) => t.includes(x))), onDisk("Rich.md").slice(-160));

		// ── a check list ──
		await a.frame.locator('#note li[data-checked="false"] input').first().click();
		check("pressing a check box ticks it in the file", await fileIs("Rich.md", (t) => t.includes("- [x] to do")));
		await caretAfter(a.frame, "second bullet");
		await tool(a.frame, "Checklist").click();
		check("Checklist makes the line a check list item", await fileIs("Rich.md", (t) => t.includes("- [ ] second bullet")));
		await press(one, `${mod}+Enter`);
		check("Cmd Enter ticks it", await fileIs("Rich.md", (t) => t.includes("- [x] second bullet")));
		await press(one, "Tab");
		check("Tab nests a list item under the one before", await fileIs("Rich.md", (t) => /- first bullet\n {2,4}- \[x\] second bullet/.test(t)), JSON.stringify(onDisk("Rich.md").match(/- first bullet\n.*\n/)?.[0]));
		await press(one, "Shift+Tab");

		// ── a link ──
		await select(a.frame, "quoted");
		await press(one, `${mod}+k`);
		await a.frame.locator('.pop.form input[aria-label="Address of the link"]').fill("https://example.org/quote");
		await press(one, "Enter");
		check("Cmd K puts a link on the selection", await fileIs("Rich.md", (t) => t.includes("> [quoted](https://example.org/quote)")));
		await a.frame.locator('#note a[href="https://example.org/quote"]').click();
		check("with the caret in a link, a bubble offers to open, change or remove it", await until(a.frame, () => document.querySelectorAll(".pop.bubble button").length === 3), await a.frame.evaluate(() => JSON.stringify({ pops: [...document.querySelectorAll("#pops > *")].map((p) => p.className), lit: document.querySelector('#bar button[aria-label="Link"]').getAttribute("aria-pressed"), sel: getSelection().anchorNode?.textContent?.slice(0, 30), off: getSelection().anchorOffset, focus: document.activeElement?.id })));

		// ── a table ──
		await caretAfter(a.frame, "Taberna");
		await tool(a.frame, "Table").click();
		await a.frame.locator(".pop .item", { hasText: "Add row below" }).click();
		await type(one, "Cervejaria");
		check("a row is added to a table and typed in", await fileIs("Rich.md", (t) => /\| Taberna\s+\| 24\s*\|\n\| Cervejaria/.test(t)), onDisk("Rich.md").match(/\| Place[\s\S]*?\n\n/)?.[0]);
		check("the table keeps its right-aligned column", onDisk("Rich.md").includes("---:"));
		await caretAfter(a.frame, "some strong words".slice(0, 4));
		await press(one, "End");
		await press(one, "Enter");
		await tool(a.frame, "Table").click();
		check("Table puts a new table in", await fileIs("Rich.md", (t) => (t.match(/\|\s*-{3,}/g) ?? []).length >= 2));
		await press(one, `${mod}+z`);

		// ── a divider, a code block and its language ──
		await a.frame.locator('#bar button[aria-label="More"]').click();
		await a.frame.locator(".pop .item", { hasText: "Divider" }).click();
		check("More has Divider", await fileIs("Rich.md", (t) => (t.match(/^(---|\*\*\*)$/gm) ?? []).length >= 2));
		await press(one, `${mod}+z`);
		await caretAfter(a.frame, "const tram");
		await a.frame.locator('#bar button[aria-label="More"]').click();
		await a.frame.locator(".pop .item", { hasText: "Language of the code" }).click();
		await a.frame.locator('.pop.form input[aria-label="Language of the code"]').fill("ts");
		await press(one, "Enter");
		check("a code block's language is set", await fileIs("Rich.md", (t) => t.includes("```ts\nconst tram = 28;")));

		// ── a "/" alone asks what the line should be ──
		await caretAfter(a.frame, "some strong words".slice(0, 4));
		await press(one, "End");
		await press(one, "Enter");
		await type(one, "/");
		check("a slash on an empty line opens the menu of styles", await until(a.frame, () => [...document.querySelectorAll(".pop .item")].some((i) => i.textContent.includes("Heading 1"))));
		await a.frame.locator(".pop .item", { hasText: "Quote" }).click();
		await type(one, "from the slash");
		check("and the line becomes what was chosen", await fileIs("Rich.md", (t) => t.includes("> from the slash") && !t.includes("/from")), JSON.stringify(onDisk("Rich.md").slice(-220)));

		// ── find and replace ──
		await press(one, `${mod}+f`);
		await a.frame.locator("#q").fill("bullet");
		check("Find counts the matches", await until(a.frame, () => /of 2/.test(document.querySelector("#hits").textContent)), await a.frame.locator("#hits").textContent());
		check("and marks them in the note", (await a.frame.locator("#note .hit").count()) === 2);
		await a.frame.locator("#r").fill("point");
		await a.frame.locator("#r-all").click();
		check("Replace all changes every one", await fileIs("Rich.md", (t) => t.includes("first point") && t.includes("second point") && !t.includes("bullet")));
		await press(one, "Escape");
		await one.page.screenshot({ path: `${SHOTS}/edited.png` });

		// ── the outline and the count ──
		await a.frame.locator('#bar button[aria-label="More"]').click();
		await a.frame.locator(".pop .item", { hasText: "Outline" }).click();
		check("the outline lists the headings", await until(a.frame, () => [...document.querySelectorAll(".pop .item")].map((i) => i.textContent).join("|").includes("Trip notes|Typed heading")));
		await press(one, "Escape");
		check("the foot counts the words", /\d+ words/.test(await a.frame.locator("#count").textContent()));

		// ── actions: what the person does by hand, an agent or the menu bar does by name ──
		const acted = await one.call("window_act", { id: a.w.id, action: "append", input: { text: "Added by an action." } });
		check("the action append adds a line to the note", await fileIs("Rich.md", (t) => t.trimEnd().endsWith("Added by an action.")), JSON.stringify(acted).slice(0, 200));
		await one.call("window_act", { id: a.w.id, action: "check", input: { item: "to do", done: false } });
		check("the action check unticks an item by its words", await fileIs("Rich.md", (t) => t.includes("- [ ] to do")));
		check("and the open note shows what the action did", await until(a.frame, () => document.querySelector("#note").textContent.includes("Added by an action.") && document.querySelector('#note li[data-checked="false"]')));

		// ── a picture: pasted, it is saved beside the note and shown from there ──
		await caretAfter(a.frame, "Added by an action.");
		// a real picture on the clipboard and a real Cmd V: the shell saves a file for a frame only on the person's own key or click
		await one.page.evaluate(async () => {
			const canvas = Object.assign(document.createElement("canvas"), { width: 40, height: 24 });
			canvas.getContext("2d").fillRect(0, 0, 40, 24);
			const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
			window.focus();
			await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
		});
		await caretAfter(a.frame, "Added by an action.");
		await press(one, `${mod}+v`);
		check("a pasted picture is a file beside the note", await soon(() => fs.readdirSync(path.join(root, "ana/Documents")).some((f) => /^Picture.*\.png$/.test(f)), 4000), `said: ${await a.frame.locator("#say").textContent()}; files: ${fs.readdirSync(path.join(root, "ana/Documents")).join(", ")}`);
		check("and the note points at it by name", await fileIs("Rich.md", (t) => /!\[[^\]]*\]\(Picture[^)]*\.png\)/.test(t)), JSON.stringify(onDisk("Rich.md").slice(-80)));
		check("and shows it", await until(a.frame, () => { const img = document.querySelector("#note img"); return img && img.naturalWidth === 40; }));

		// ── what was kept as written is still as written ──
		check("after all that, the raw block and the fences are as they were", onDisk("Rich.md").includes("<details>raw html kept</details>\n") && onDisk("Rich.md").startsWith("# Trip notes\n\nA paragraph with **bold**, *italic*, `code` and a [link](https://example.com).\n"));

		// ── an agent's change arrives while the person types ──
		await one.call("file_write", { path: "~/Documents/Shared.md", content: "# Shared\n\nFirst paragraph.\n\nSecond paragraph.\n" });
		await one.call("window_close", { id: a.w.id });
		const b = await open(one, "Shared.md");
		await caretAfter(b.frame, "Second paragraph.");
		await type(one, " Typed by");
		const sameNode = await b.frame.locator("#note").evaluateHandle((n) => n.lastElementChild);
		await one.call("file_replace", { path: "~/Documents/Shared.md", old: "First paragraph.", new: "First paragraph, changed by a tool." });
		await type(one, " hand.");
		check("a tool's change shows in the open note", await until(b.frame, () => document.querySelector("#note").textContent.includes("changed by a tool")));
		check("the person's words and the tool's are both in the file", await fileIs("Shared.md", "# Shared\n\nFirst paragraph, changed by a tool.\n\nSecond paragraph. Typed by hand.\n"), JSON.stringify(onDisk("Shared.md")));
		check("the paragraph being typed in was not made again", await b.frame.evaluate((n) => n.isConnected && n === document.querySelector("#note").lastElementChild, sameNode));
		await press(one, `${mod}+z`);
		check("Undo takes back the person's typing, not the tool's change", await fileIs("Shared.md", (t) => t.includes("changed by a tool") && !t.includes("hand.")), JSON.stringify(onDisk("Shared.md")));

		// ── two screens in one note ──
		const two = await screen(browser, url);
		await two.page.goto(url);
		const b2 = { frame: await frameOf(two.page, b.w.id, "#note") };
		await sleep(300);
		await one.call("file_write", { path: "~/Documents/Shared.md", content: "# Shared\n\nLeft:\n\nRight:\n\nBoth:\n" });
		await until(b.frame, () => document.querySelector("#note").textContent.includes("Both:"));
		await until(b2.frame, () => document.querySelector("#note").textContent.includes("Both:"));
		await caretAfter(b.frame, "Left:");
		await caretAfter(b2.frame, "Right:");
		await Promise.all([one.page.keyboard.type(" Ana writes on the first screen.", { delay: 12 }), two.page.keyboard.type(" Ben writes on the second one.", { delay: 12 })]);
		check("two screens typing in different lines both land", await fileIs("Shared.md", (t) => t.includes("Left: Ana writes on the first screen.") && t.includes("Right: Ben writes on the second one.")), JSON.stringify(onDisk("Shared.md")));
		await caretAfter(b.frame, "Both:");
		await caretAfter(b2.frame, "Both:");
		await Promise.all([one.page.keyboard.type("-AAAAAAAAAA", { delay: 14 }), two.page.keyboard.type("+BBBBBBBBBB", { delay: 14 })]);
		check("typing at the very same place, each keeps its own words together", await fileIs("Shared.md", (t) => /Both:(-AAAAAAAAAA\+BBBBBBBBBB|\+BBBBBBBBBB-AAAAAAAAAA)\n/.test(t)), JSON.stringify(onDisk("Shared.md").split("\n").at(-2)));
		const text = (frame) => frame.evaluate(() => document.querySelector("#note").innerText);
		check("and both screens show the same", await soon(async () => (await text(b.frame)) === (await text(b2.frame))));
		await one.page.screenshot({ path: `${SHOTS}/two-screens.png` });

		// ── an emoji is one character ──
		await one.call("file_write", { path: "~/Documents/Shared.md", content: "Smile 😀 here\n" });
		await until(b.frame, () => document.querySelector("#note").textContent.includes("😀"));
		await caretAfter(b.frame, "Smile 😀");
		await press(one, "Backspace");
		await type(one, "😁");
		check("one emoji typed over another reaches the file whole", await fileIs("Shared.md", "Smile 😁 here\n"), JSON.stringify(onDisk("Shared.md")));

		// ── dark ──
		await one.call("window_close", { id: b.w.id });
		const dark = await screen(browser, url, { dark: true });
		await dark.call("desktop_arrange", { appearance: "dark" }).catch(() => {});
		const c = await open(dark, "Rich.md");
		await sleep(500);
		await dark.page.screenshot({ path: `${SHOTS}/dark.png` });
		check("the note is drawn in the dark too", (await c.frame.locator("#note h1").count()) === 1);

		for (const s of [one, two, dark]) check("nothing wrong in the console", s.problems.length === 0, s.problems.join(" | "));
	}),
);
done();
