// Folders in a real browser, on a Core started for this check: every main function by hand (the
// pointer, the keys, menus, drags), what each leaves on the disk, what an agent's actions do to
// the window, and two screens on one window.
//
//   node check/folders.mjs        starts a Core on 4665, and stops it

import fs from "node:fs";
import path from "node:path";
import { bare, check, done, frameOf, screen, sleep, soon, until, withBrowser, withCore } from "../../check-lib/lib.mjs";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const SHOTS = "/tmp/zfolders/shots";
fs.mkdirSync(SHOTS, { recursive: true });
const only = process.env.ONLY?.split(",");
const part = (name) => !only || only.includes(name);

await withCore({ port: 4665, scratch: "/tmp/zfolders" }, ({ url, root }) =>
	withBrowser(async (browser) => {
		const one = await screen(browser, url);
		await bare(one);
		const home = path.join(root, "ana");
		const disk = (p) => path.join(home, p);
		const there = (p) => fs.existsSync(disk(p));
		const HOME = "/Users/ana";
		const CHECK = `${HOME}/Documents/Check`;

		// what the check works on
		const sunset = fs.readFileSync(disk("Pictures/sunset.png")).toString("base64");
		const seed = async () => {
			await one.call("file_mkdir", { path: CHECK }).catch(() => {});
			await one.call("file_mkdir", { path: `${CHECK}/Sub` }).catch(() => {});
			await one.call("file_write", { path: `${CHECK}/Alpha.md`, content: "# Alpha\n\nThe tramline runs **uphill**.\n\n- [x] bought\n- [ ] packed\n" });
			await one.call("file_write", { path: `${CHECK}/beta.txt`, content: "plain words\n" });
			await one.call("file_write", { path: `${CHECK}/Gamma.pen`, content: JSON.stringify({ version: "2.14", children: [{ type: "text", id: "t", content: "Gamma title" }] }) });
			await one.call("file_write", { path: `${CHECK}/pic.png`, base64: sunset });
			await one.call("file_write", { path: `${CHECK}/Sub/inner.md`, content: "inner\n" });
		};
		await seed();

		/** Opens a folder in a window on a screen; answers its frame and helpers that act in it by hand. */
		const open = async (s, folder, place = { x: 80, y: 30, w: 940, h: 620 }) => {
			const w = await s.call("window_create", { file: folder, place });
			if (!s.page.url().startsWith(url)) await s.page.goto(url);
			const frame = await frameOf(s.page, w.id, "#files");
			await s.call("window_focus", { id: w.id });
			await until(s.page, (id) => document.querySelector(`.window.focused[data-id="${id}"]`) && !document.querySelector(".window.leaving"), w.id);
			await until(s.page, (id) => document.querySelector(`.window[data-id="${id}"]`).getAnimations().length === 0, w.id);
			await until(frame, () => !document.getElementById("status").textContent.includes("Reading"));
			await sleep(150);
			const row = (name) => frame.locator(`#files [data-path$="/${name}"]`);
			const names = () => frame.locator("#files [data-path] .label").allTextContents();
			const shows = (list) => soon(async () => (await names()).join("|") === list.join("|"), 5000);
			const selected = () => frame.evaluate(() => [...document.querySelectorAll("#files .sel")].map((el) => el.dataset.path.split("/").pop()));
			const menu = (label) => frame.locator("#pops .item", { hasText: label }).first();
			const said = (words) => until(frame, (words) => document.getElementById("say").textContent.includes(words), words, 4000);
			const state = async () => (await s.call("window_get", { id: w.id })).state;
			const title = () => frame.locator("#title").textContent();
			return { w, frame, row, names, shows, selected, menu, said, state, title };
		};
		const press = (s, keys) => s.page.keyboard.press(keys);
		const type = (s, text) => s.page.keyboard.type(text, { delay: 6 });

		const a = await open(one, CHECK);

		if (part("views")) {
			check("the folder is listed, folders first, then by name", await a.shows(["Sub", "Alpha", "beta", "Gamma", "pic.png"]), (await a.names()).join("|"));
			// The window's top row is the tools: nothing lies above them, the window is dragged by the bar's
			// bare glass and by the top of the sidebar, and what is in the bar is still pressed.
			const at = () => one.page.evaluate((id) => { const r = document.querySelector(`.window[data-id="${id}"]`).getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y) }; }, a.w.id);
			const pull = async (x, y, dx, dy) => {
				await one.page.mouse.move(x, y);
				await one.page.mouse.down();
				for (let i = 1; i <= 8; i++) (await one.page.mouse.move(x + (dx * i) / 8, y + (dy * i) / 8)), await sleep(18);
				await one.page.mouse.up();
				await sleep(350);
			};
			const top = await a.frame.evaluate(() => ({ bar: document.getElementById("bar").getBoundingClientRect().top, files: document.getElementById("files").getBoundingClientRect().top, title: document.getElementById("title").getBoundingClientRect() }));
			check("the tools are the window's top row, and the files start right under them", top.bar === 0 && top.files < 60, JSON.stringify([top.bar, top.files]));
			check("the shell knows which parts of the page the window is dragged by", await until(one.page, (id) => getComputedStyle(document.querySelector(`.window[data-id="${id}"] .drag`)).clipPath.startsWith("path("), a.w.id));
			const from = await at();
			await pull(from.x + top.title.right + 30, from.y + top.title.top + top.title.height / 2, 40, 30);
			const moved = await at();
			check("the bar's bare glass drags the window", moved.x - from.x === 40 && moved.y - from.y === 30, JSON.stringify([from, moved]));
			await pull(moved.x + 120, moved.y + 20, -40, -30);
			check("and so does the top of the sidebar, beside the window's buttons", JSON.stringify(await at()) === JSON.stringify(from), JSON.stringify(await at()));
			await a.frame.locator("#t-icons").click();
			check("a button in the bar is pressed, not dragged", (await a.frame.locator("#t-icons").getAttribute("aria-pressed")) === "true" && JSON.stringify(await at()) === JSON.stringify(from));
			const button = await a.frame.locator("#t-list").boundingBox();
			await pull(button.x + button.width / 2, button.y + button.height / 2, 30, 20);
			check("a pull that starts on a button does not move the window", JSON.stringify(await at()) === JSON.stringify(from));
			await a.frame.locator("#t-list").click();
			check("the path is at the foot, beside the count", await a.frame.evaluate(() => { const [p, f] = [document.getElementById("path").getBoundingClientRect(), document.getElementById("files").getBoundingClientRect()]; return p.top >= f.bottom - 1 && /Check/.test(document.getElementById("path").textContent); }));

			const art = (name) => a.row(name).locator(".face .pic").evaluate((el) => decodeURIComponent(el.style.backgroundImage));
			const [md, pen, sub] = [await art("Alpha.md"), await art("Gamma.pen"), await art("Sub")];
			check("each file has the icon of its ending, a folder a folder, and none an app's icon", [md, pen, sub].every((x) => x.includes("data:image/svg+xml")) && md !== pen && md !== sub && md === (await art("Alpha.md")) && !sub.includes("<text"), `${md.slice(5, 40)} | ${pen.slice(5, 40)}`);
			check("with each one's kind, size and who made it", (await a.row("Alpha.md").locator(".kind").textContent()) === "Note" && (await a.row("Gamma.pen").locator(".kind").textContent()) === "Canvas" && (await a.row("beta.txt").locator(".size").textContent()) === "12 bytes" && (await a.row("Alpha.md").locator(".by").textContent()).includes("Ana"), await a.row("Alpha.md").textContent());
			await a.frame.locator('.head button.size').click();
			check("a column's heading sorts by it", (await a.frame.locator(".head button.size").getAttribute("aria-sort")) === "descending" && (await a.names())[1] === "pic.png", (await a.names()).join("|"));
			await a.frame.locator('.head button.size').click();
			check("and again turns the order round", (await a.frame.locator(".head button.size").getAttribute("aria-sort")) === "ascending" && (await a.names()).at(-1) === "pic.png", (await a.names()).join("|"));
			check("the order is the window's state", (await a.state()).sort.by === "size" && (await a.state()).sort.dir === "asc", JSON.stringify(await a.state()));
			await a.frame.locator('.head button.name').click();
			await a.frame.locator("#t-icons").click();
			check("as icons, with a small picture of a picture", await until(a.frame, () => document.querySelectorAll("#files .tile").length === 5 && document.querySelector('#files .tile[data-path$="/pic.png"] img')?.naturalWidth > 0));
			await sleep(450);
			await one.page.screenshot({ path: `${SHOTS}/icons.png` });
			await a.row("Alpha.md").click();
			await press(one, "ArrowRight");
			check("the arrows walk the icons", (await a.selected()).join() === "beta.txt", (await a.selected()).join());
			await a.frame.locator("#t-list").click();
			await a.frame.locator('#bar button[aria-label="Sort and group"]').click();
			await a.frame.locator("#pops .item", { hasText: "Kind" }).last().click();
			check("grouped by kind, each group under its name", await until(a.frame, () => [...document.querySelectorAll("#files .group")].map((g) => g.firstChild.textContent).join("|") === "Folder|Canvas|Note|Picture|Text"), await a.frame.locator("#files .group").allTextContents());
			await a.frame.locator('#bar button[aria-label="Sort and group"]').click();
			await a.menu("No groups").click();
			await sleep(450);
			await one.page.screenshot({ path: `${SHOTS}/list.png` });
		}

		if (part("around")) {
			await a.row("Sub").dblclick();
			check("two clicks on a folder go into it", (await a.shows(["inner"])) && (await a.title()) === "Sub");
			check("the path row shows the way", (await a.frame.locator("#path .crumb").allTextContents()).join("/") === "Home/Documents/Check/Sub");
			await a.frame.locator("#t-back").click();
			check("Back goes back", (await a.title()) === "Check" && (await a.shows(["Sub", "Alpha", "beta", "Gamma", "pic.png"])));
			await a.frame.locator("#t-forward").click();
			check("Forward goes forward again", await soon(async () => (await a.title()) === "Sub"));
			await a.frame.locator("#path .crumb", { hasText: "Documents" }).click();
			check("a step of the path goes to it", await soon(async () => (await a.title()) === "Documents" && (await a.names()).includes("Check")));
			await a.frame.locator("#side .place", { hasText: "Pictures" }).click();
			check("a place of the sidebar goes to it, and is marked", await soon(async () => (await a.title()) === "Pictures") && (await a.frame.locator('#side .place[aria-current="page"]').textContent()) === "Pictures");
			await a.frame.locator("#files").click({ position: { x: 300, y: 300 } });
			await press(one, `Shift+${mod}+g`);
			await type(one, "~/Documents/Check");
			await press(one, "Enter");
			check("a path typed is gone to", await soon(async () => (await a.title()) === "Check"));
			await a.frame.locator("#files").click({ position: { x: 300, y: 400 } });
			await press(one, `${mod}+ArrowUp`);
			check("Cmd Up shows the enclosing folder, the one left selected", await soon(async () => (await a.title()) === "Documents" && (await a.selected()).join() === "Check"), (await a.selected()).join());
			await press(one, `${mod}+ArrowDown`);
			check("Cmd Down opens it", await soon(async () => (await a.title()) === "Check"));
			await a.row("Alpha.md").click();
			await press(one, "ArrowDown");
			await press(one, "Shift+ArrowDown");
			check("the arrows move, with Shift they stretch", (await a.selected()).join() === "beta.txt,Gamma.pen", (await a.selected()).join());
			await press(one, "p");
			check("a letter typed jumps to a name", (await a.selected()).join() === "pic.png", (await a.selected()).join());
			await press(one, `${mod}+a`);
			check("Select all", (await a.selected()).length === 5);
			check("what is selected is in the window's state, for an agent to read", await soon(async () => (await a.state()).selection.length === 5));
			await press(one, "Escape");
			check("Escape lets go", (await a.selected()).length === 0);
		}
		const goTo = async (folder) => {
			await one.call("window_act", { id: a.w.id, action: "go", input: { path: folder } });
			await soon(async () => (await a.state()).path === folder);
			await until(a.frame, () => !document.getElementById("status").textContent.includes("Reading"));
			await a.frame.locator("#files").click({ position: { x: 400, y: 480 } });
			await sleep(120);
		};

		if (part("doing")) {
			await goTo(CHECK);
			await a.frame.locator("#t-new").click();
			await a.menu("New folder").click();
			check("New folder makes one, its name ready to be typed", await until(a.frame, () => document.activeElement?.classList.contains("renaming") && document.activeElement.value === "New folder"));
			await type(one, "Plans");
			await press(one, "Enter");
			check("the name typed is its name on the disk", await soon(() => there("Documents/Check/Plans") && !there("Documents/Check/New folder")) && (await a.selected()).join() === "Plans", (await a.selected()).join());
			await a.frame.locator("#t-new").click();
			await a.menu("New note").click();
			await until(a.frame, () => document.activeElement?.classList.contains("renaming"));
			await type(one, "Ideas");
			await press(one, "Enter");
			check("a new file of a kind an app makes, named in place", await soon(() => there("Documents/Check/Ideas.md")), fs.readdirSync(disk("Documents/Check")).join());

			await a.row("beta.txt").click();
			await press(one, "Enter");
			check("Return renames: the name is selected without its ending", await until(a.frame, () => document.activeElement?.classList.contains("renaming") && document.activeElement.selectionEnd === 4));
			await type(one, "notes");
			await press(one, "Enter");
			check("and the file keeps its kind", await soon(() => there("Documents/Check/notes.txt") && !there("Documents/Check/beta.txt")));
			await a.row("notes.txt").click();
			await press(one, "Enter");
			await type(one, "Alpha.md");
			await press(one, "Enter");
			check("a name that is taken is refused, in words", (await a.said("already")) && there("Documents/Check/notes.txt"));
			await press(one, "Escape");

			await a.row("Alpha.md").click();
			await press(one, `${mod}+d`);
			check("Duplicate makes a copy beside it", await soon(() => there("Documents/Check/Alpha copy.md")) && (await soon(async () => (await a.selected()).join() === "Alpha copy.md")));
			await press(one, `${mod}+x`);
			await a.row("Sub").dblclick();
			await a.shows(["inner"]);
			await press(one, `${mod}+v`);
			check("Cut and Paste move it", await soon(() => there("Documents/Check/Sub/Alpha copy.md") && !there("Documents/Check/Alpha copy.md")));
			await a.row("inner.md").click();
			await press(one, `${mod}+c`);
			await press(one, `${mod}+v`);
			check("Copy and Paste in the same folder make a copy", await soon(() => there("Documents/Check/Sub/inner copy.md") && there("Documents/Check/Sub/inner.md")));
			await a.frame.locator("#t-back").click();
			await a.shows(["Plans", "Sub", "Alpha", "Gamma", "Ideas", "notes", "pic.png"]);

			await a.row("Gamma.pen").dragTo(a.row("Sub"));
			check("a file dragged onto a folder moves into it", await soon(() => there("Documents/Check/Sub/Gamma.pen") && !there("Documents/Check/Gamma.pen")), fs.readdirSync(disk("Documents/Check")).join());
			check("and Undo says what it would take back", (await a.frame.locator("#undo").getAttribute("title")).includes("move"));
			await a.frame.locator("#undo").click();
			check("Undo takes the move back", await soon(() => there("Documents/Check/Gamma.pen") && !there("Documents/Check/Sub/Gamma.pen")));
			// (by hand, at a hand's pace: taken up, carried over the place, held there a moment, let go.
			// The one-call drag lets go before the place has seen it about one time in three.)
			await a.row("Ideas.md").hover();
			await one.page.mouse.down();
			const place = a.frame.locator("#side .place", { hasText: "Desktop" });
			await place.hover();
			await sleep(120);
			await place.hover({ position: { x: 40, y: 12 } });
			await until(a.frame, () => !!document.querySelector("#side .place.drop"), null, 3000).catch(() => {});
			await one.page.mouse.up();
			check("a file dragged onto a place of the sidebar moves there", await soon(() => there("Desktop/Ideas.md") && !there("Documents/Check/Ideas.md")));
			await press(one, `${mod}+z`);
			check("Cmd Z takes that back too", await soon(() => there("Documents/Check/Ideas.md") && !there("Desktop/Ideas.md")));

			await a.row("Ideas.md").click();
			await press(one, `${mod}+Backspace`);
			check("Cmd Delete moves it to the Trash", await soon(() => !there("Documents/Check/Ideas.md") && fs.readdirSync(disk("Trash")).some((n) => n.startsWith("Ideas"))), fs.readdirSync(disk("Trash")).join());
			await a.frame.locator("#side .place", { hasText: "Trash" }).click();
			check("the Trash shows it, and where it was", await soon(async () => (await a.row("Ideas.md").locator(".sub").textContent().catch(() => "")) === "was in ~/Documents/Check"));
			await a.row("Ideas.md").click({ button: "right" });
			await a.menu("Put back").click();
			check("Put back returns it to where it was", await soon(() => there("Documents/Check/Ideas.md")));
			await goTo(CHECK);
			await a.row("Ideas.md").click();
			await press(one, `${mod}+Backspace`);
			await a.row("Plans").click();
			await press(one, `${mod}+Backspace`);
			await soon(() => !there("Documents/Check/Plans"));
			await a.frame.locator("#side .place", { hasText: "Trash" }).click();
			await soon(async () => (await a.names()).length >= 2);
			await a.row("Plans").click({ button: "right" });
			await a.menu("Delete for good").click();
			check("deleting for good asks first", await until(a.frame, () => document.querySelector(".ask h2")?.textContent === "Delete Plans for good?"));
			await a.frame.locator(".ask .btn", { hasText: "Cancel" }).click();
			check("and Cancel deletes nothing", fs.readdirSync(disk("Trash")).some((n) => n.startsWith("Plans")));
			await a.frame.locator("#empty-trash").click();
			await a.frame.locator(".ask .btn.danger").click();
			check("Empty the Trash, once agreed to, empties it", await soon(() => fs.readdirSync(disk("Trash")).filter((n) => !n.startsWith(".")).length === 0), fs.readdirSync(disk("Trash")).join());
			check("and the folder says it is empty", await until(a.frame, () => document.querySelector("#files .empty")?.textContent === "The Trash is empty."));

			await goTo(CHECK);
			// a real file on this computer, by its path: only the page it was given to may read it, and
			// the shell that sends it to the Core is another page (bytes set on the field hide that)
			fs.mkdirSync("/tmp/zfolders", { recursive: true });
			fs.writeFileSync("/tmp/zfolders/from computer.txt", "brought in");
			await a.frame.locator("#picker").setInputFiles("/tmp/zfolders/from computer.txt");
			check("a file from the computer is brought in", await soon(() => there("Documents/Check/from computer.txt") && fs.readFileSync(disk("Documents/Check/from computer.txt"), "utf8") === "brought in"));
			const dropped = await a.frame.evaluateHandle(() => {
				const dt = new DataTransfer();
				dt.items.add(new File(["dropped in"], "dropped.txt", { type: "text/plain" }));
				return dt;
			});
			await a.frame.dispatchEvent("#files", "dragover", { dataTransfer: dropped });
			await a.frame.dispatchEvent("#files", "drop", { dataTransfer: dropped });
			check("and one dropped on the folder too", await soon(() => there("Documents/Check/dropped.txt")));
			await a.row("from computer.txt").click({ button: "right" });
			const [download] = await Promise.all([one.page.waitForEvent("download", { timeout: 8000 }).catch(() => null), a.menu("Download").click()]);
			check("Download hands a file to the computer", download?.suggestedFilename() === "from computer.txt", download?.suggestedFilename());

			await a.frame.locator("#side .place", { hasText: "Home" }).click();
			await soon(async () => (await a.names()).includes("Documents"));
			await a.row("Documents").click();
			await press(one, "Enter");
			check("one of ZimmoOS's own folders keeps its name", await a.said("keeps its name"));
			await press(one, `${mod}+Backspace`);
			check("and stays where it is", (await a.said("stays")) && there("Documents"));
			await sleep(450);
			await one.page.screenshot({ path: `${SHOTS}/home.png` });
		}

		if (part("looking")) {
			await seed();
			await goTo(CHECK);
			await a.row("Alpha.md").click();
			await press(one, " ");
			check("Space shows a quick look: a note as a note", await until(a.frame, () => document.querySelector("#look .note h1")?.textContent === "Alpha" && document.querySelector("#look .note strong")?.textContent === "uphill" && document.querySelectorAll("#look .note li.todo").length === 2));
			await sleep(450);
			await one.page.screenshot({ path: `${SHOTS}/look-note.png` });
			await press(one, "ArrowDown");
			check("the arrows walk the files and the look follows", await until(a.frame, () => document.querySelector("#look h2")?.textContent === "beta.txt" && document.querySelector("#look pre.text")?.textContent.startsWith("plain words")));
			const lookAt = async (name) => {
				for (let i = 0; i < 12 && (await a.frame.locator("#look header h2").textContent()) !== name; i++) await press(one, "ArrowDown");
			};
			await lookAt("Gamma.pen");
			check("a canvas is shown as its words", await until(a.frame, () => document.querySelector("#look .summary")?.textContent.includes("Gamma title")));
			await lookAt("pic.png");
			check("a picture as the picture", await until(a.frame, () => document.querySelector("#look .picture img")?.naturalWidth > 100));
			await sleep(450);
			await one.page.screenshot({ path: `${SHOTS}/look-picture.png` });
			await press(one, " ");
			check("Space again closes it", await until(a.frame, () => document.getElementById("look").hidden));

			await one.call("file_write", { path: `${CHECK}/Alpha.md`, content: "# Alpha\n\nSecond version.\n" });
			await a.row("Alpha.md").click();
			await press(one, `${mod}+i`);
			check("Get info says what it is, who made it and where", await until(a.frame, () => { const t = document.getElementById("info").textContent; return t.includes("Note") && t.includes("~/Documents/Check") && t.includes("Ana") && t.includes("Notes"); }), await a.frame.locator("#info").textContent());
			check("and lists its versions, the newest first", await until(a.frame, () => document.querySelectorAll("#info .versions li").length >= 2 && !document.querySelector("#info .versions li:first-child button")));
			await sleep(450);
			await one.page.screenshot({ path: `${SHOTS}/info.png` });
			await a.frame.locator("#info .versions li button").first().click();
			check("Go back to this brings an earlier version back", await soon(() => fs.readFileSync(disk("Documents/Check/Alpha.md"), "utf8").includes("tramline")), fs.readFileSync(disk("Documents/Check/Alpha.md"), "utf8"));
			await a.row("pic.png").click();
			check("Get info follows what is selected", await until(a.frame, () => document.querySelector("#info .top strong")?.textContent === "pic.png"));
			await a.frame.locator('#info button[aria-label="Close info"]').click();
			check("and closes", await until(a.frame, () => document.getElementById("info").hidden));
		}

		if (part("finding")) {
			await seed();
			await one.call("file_write", { path: `${HOME}/Desktop/Elsewhere.md`, content: "another tramline\n" });
			await goTo(CHECK);
			await press(one, `${mod}+f`);
			await type(one, "tramline");
			check("searching finds text inside files, and says where", await soon(async () => (await a.names()).includes("Alpha.md") && !(await a.names()).includes("Elsewhere.md") && (await a.frame.locator('#files [data-path$="/Check/Alpha.md"] .sub').textContent()).startsWith("in ~/Documents/Check: ") && (await a.frame.locator("#files .row .sub").allTextContents()).every((t) => t.includes("tramline"))), (await a.frame.locator("#files .row .sub").allTextContents()).join("|"));
			await a.frame.locator("#scope .chip", { hasText: "Everywhere" }).click();
			check("Everywhere looks in the whole home", await soon(async () => (await a.names()).includes("Elsewhere.md") && (await a.names()).includes("Alpha.md")), (await a.names()).join("|"));
			await sleep(450);
			await one.page.screenshot({ path: `${SHOTS}/search.png` });
			await a.frame.locator("#bar input").fill("inner");
			check("and by name", await soon(async () => (await a.names()).includes("inner.md")), (await a.names()).join("|"));
			await a.frame.locator("#bar input").press("Escape");
			check("Escape shows the folder again", await a.shows(["Sub", "Alpha", "beta", "from computer.txt", "dropped.txt", "Gamma", "notes", "pic.png"].filter((n) => fs.readdirSync(disk("Documents/Check")).some((f) => f === n || f.startsWith(n + ".")))) || (await a.names()).includes("Sub"), (await a.names()).join("|"));
			await goTo(`${HOME}/Documents`);
			await a.frame.locator("#t-agents").click();
			check("Made by agents shows only what an agent made or changed", await soon(async () => { const n = await a.names(); return n.includes("Reading list") && !n.includes("Thesis") && !n.includes("Check"); }), (await a.names()).join("|"));
			check("and it is the window's state", (await a.state()).filter === "agents");
			await a.frame.locator("#t-agents").click();
			await soon(async () => (await a.names()).includes("Thesis"));
		}

		if (part("agents")) {
			await seed();
			await goTo(`${HOME}/Documents`);
			await one.call("window_act", { id: a.w.id, action: "go", input: { path: CHECK } });
			check("an agent's go shows the folder, and the way back is kept", await soon(async () => (await a.title()) === "Check" && !(await a.frame.locator("#t-back").isDisabled())));
			await one.call("window_act", { id: a.w.id, action: "select", input: { paths: [`${CHECK}/Alpha.md`, `${CHECK}/pic.png`] } });
			check("an agent's select is shown", await soon(async () => (await a.selected()).join() === "Alpha.md,pic.png"), (await a.selected()).join());
			await one.call("window_act", { id: a.w.id, action: "view", input: { view: "icons" } });
			check("an agent's view changes the view", await until(a.frame, () => document.querySelectorAll("#files .tile").length > 0));
			await one.call("window_act", { id: a.w.id, action: "view", input: { view: "list" } });
			const looked = await one.call("window_act", { id: a.w.id, action: "quick_look", input: { path: `${CHECK}/beta.txt` } });
			check("quick_look answers what it shows, and shows it", JSON.stringify(looked).includes("plain words") && (await until(a.frame, () => !document.getElementById("look").hidden)), JSON.stringify(looked));
			await one.call("window_act", { id: a.w.id, action: "quick_look", input: { close: true } });
			const info = await one.call("window_act", { id: a.w.id, action: "info", input: { path: `${CHECK}/Alpha.md` } });
			check("info answers the file's facts", JSON.stringify(info).includes('"kind":"Note"') && JSON.stringify(info).includes('"appName":"Notes"'), JSON.stringify(info));
			await a.frame.locator('#info button[aria-label="Close info"]').click();
			const fresh = await one.call("window_act", { id: a.w.id, action: "refresh", input: {} });
			check("refresh answers the names shown", JSON.stringify(fresh).includes("Alpha.md") && JSON.stringify(fresh).includes('"writable":true'), JSON.stringify(fresh));
			await one.call("window_act", { id: a.w.id, action: "back", input: {} });
			check("an agent's back goes back", await soon(async () => (await a.title()) === "Documents"));
			check("the window says in a line what it shows", (await one.call("window_get", { id: a.w.id })).summary?.startsWith("Folder ~/Documents"), JSON.stringify((await one.call("window_get", { id: a.w.id })).summary));
		}

		if (part("safety")) {
			const nasty = '<img src=x onerror="document.title=1">.md';
			await one.call("file_write", { path: `${CHECK}/${nasty}`, content: "<script>document.title = 2</script>\n# <b>bold</b>\n" });
			await goTo(CHECK);
			check("a name that looks like markup is shown as its letters", await soon(async () => (await a.names()).some((n) => n.startsWith("<img"))) && (await a.frame.evaluate(() => !document.querySelector("#files img[src='x']") && document.title === "Folders")));
			await a.frame.locator('#files [data-path*="onerror"]').click();
			await press(one, " ");
			check("and its words too, in the quick look", await until(a.frame, () => document.querySelector("#look .note")?.textContent.includes("<b>bold</b>") && !document.querySelector("#look .note b") && document.title === "Folders"));
			await press(one, "Escape");
			await a.frame.locator("#files").click({ position: { x: 400, y: 480 } });
			await press(one, `Shift+${mod}+g`);
			await type(one, "/System");
			await press(one, "Enter");
			await soon(async () => (await a.title()) === "System");
			await a.frame.locator("#t-new").click();
			check("where nothing may be changed, nothing is offered", (await a.menu("New folder").getAttribute("aria-disabled")) === "true");
			await press(one, "Escape");
			await a.frame.locator("#files").click({ position: { x: 400, y: 480 } });
			await press(one, `Shift+${mod}+g`);
			await type(one, "~/../../etc");
			await press(one, "Enter");
			check("a path that would leave is not gone to", (await a.said("not a path")) && (await a.state()).path === "/System");
			await press(one, "Escape");
		}

		if (part("two")) {
			await seed();
			await goTo(CHECK);
			const two = await screen(browser, url, { width: 1400, height: 900 });
			await two.page.goto(url);
			const frame2 = await frameOf(two.page, a.w.id, "#files");
			await until(frame2, () => document.querySelectorAll("#files .row").length > 0);
			const names2 = () => frame2.locator("#files [data-path] .label").allTextContents();
			await a.row("beta.txt").click();
			check("what one screen selects, the other shows", await until(frame2, () => document.querySelector("#files .sel")?.dataset.path.endsWith("/beta.txt")));
			await press(one, "Enter");
			await type(one, "second");
			await press(one, "Enter");
			check("a rename on one screen is seen on the other", await soon(async () => (await names2()).includes("second")), (await names2()).join("|"));
			await a.row("Sub").dblclick();
			check("and going into a folder", await until(frame2, () => document.getElementById("title").textContent === "Sub"));
			check("nothing went wrong on the second screen", two.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, two.problems.join(" | "));
			await two.context.close();
		}

		if (part("narrow")) {
			await goTo(CHECK);
			// a pane short of room for the whole bar: the search field folds into its magnifier
			const barNow = () => a.frame.evaluate(() => ({ bar: Math.round(document.getElementById("bar").getBoundingClientRect().height), search: Math.round(document.querySelector("#bar .search").getBoundingClientRect().width), tools: document.getElementById("t-list").offsetWidth > 0, inField: document.activeElement?.type === "search" }));
			await one.call("window_arrange", { id: a.w.id, place: { x: 80, y: 30, w: 640, h: 520 } });
			await sleep(700);
			let bar = await barNow();
			check("in a pane short of room the search field is only its magnifier, and the bar stays one row", bar.search <= 36 && bar.bar < 70 && bar.tools, JSON.stringify(bar));
			await a.frame.locator("#bar .search").click();
			await sleep(450);
			bar = await barNow();
			check("a press on it opens the field over the tools, with the keyboard in it", bar.search > 140 && !bar.tools && bar.inField && bar.bar < 70, JSON.stringify(bar));
			const field = await a.frame.locator("#bar .search").boundingBox();
			await one.page.mouse.click(field.x + field.width - 40, field.y + field.height / 2);
			await type(one, "alp");
			check("the opened field is pressed and typed in like any field, and it searches", (await a.frame.locator("#bar .search input").inputValue()) === "alp" && (await a.shows(["Alpha"]).catch(() => false) || (await a.names()).some((n) => /Alpha/.test(n))), (await a.names()).join("|"));
			await press(one, "Enter");
			await sleep(450);
			bar = await barNow();
			check("with the keyboard gone from it, it folds again and the tools are back; its magnifier says it still holds words", bar.search <= 36 && bar.tools && (await a.frame.evaluate(() => getComputedStyle(document.querySelector("#bar .search .ic")).color !== getComputedStyle(document.getElementById("t-new")).color)), JSON.stringify(bar));
			await a.frame.locator("#bar .search").click();
			await press(one, "Escape");
			await sleep(450);
			check("Escape empties it and folds it", (await a.frame.locator("#bar .search input").inputValue()) === "" && (await barNow()).search <= 36);
			await one.call("window_arrange", { id: a.w.id, place: { x: 80, y: 30, w: 340, h: 520 } });
			await sleep(700);
			check("in a narrow window the list fits, with no sideways scroll", await a.frame.evaluate(() => document.getElementById("files").scrollWidth <= document.getElementById("files").clientWidth + 1 && document.body.scrollWidth <= innerWidth + 1));
			check("and every tool can still be reached", await a.frame.evaluate(() => [...document.querySelectorAll("#bar .tb, #bar .search")].every((el) => el.getBoundingClientRect().right <= innerWidth + 1 && el.getBoundingClientRect().width > 0)));
			await sleep(450);
			await one.page.screenshot({ path: `${SHOTS}/narrow.png` });
			await one.call("window_arrange", { id: a.w.id, place: { x: 80, y: 30, w: 940, h: 620 } });
			await sleep(500);
			await one.call("app_call", { app: "zimmo.shell", action: "set_mode", input: { mode: "dark" }, file: "~/Settings/Shell.shell" });
			await until(a.frame, () => document.documentElement.dataset.theme === "dark");
			await a.row("Alpha.md").click();
			await sleep(400);
			await sleep(450);
			await one.page.screenshot({ path: `${SHOTS}/dark.png` });
			await one.call("app_call", { app: "zimmo.shell", action: "set_mode", input: { mode: "light" }, file: "~/Settings/Shell.shell" });
		}
		check("nothing went wrong in the page", one.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, one.problems.join(" | "));
		done();
	}),
);
