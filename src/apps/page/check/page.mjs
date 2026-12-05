// The stateful page in a real browser, on a Core started for this check: every part of the
// catalog drawn, the data changed by hand, a button's action raised, design mode changing the
// spec, an agent's actions, and two screens on one page.
//
//   node check/page.mjs        starts a Core on 4670, and stops it

import fs from "node:fs";
import path from "node:path";
import { bare, check, done, frameOf, screen, sleep, soon, until, withBrowser, withCore } from "../../check-lib/lib.mjs";
import { EVERYTHING, PLAN } from "./everything.mjs";

const SHOTS = "/tmp/zpage/shots";
fs.mkdirSync(SHOTS, { recursive: true });
const only = process.env.ONLY?.split(",");
const part = (name) => !only || only.includes(name);
const CATALOG = JSON.parse(fs.readFileSync(new URL("../../../../system/lib/page-catalog.json", import.meta.url), "utf8"));

await withCore({ port: 4670, scratch: "/tmp/zpage" }, ({ url, root }) =>
	withBrowser(async (browser) => {
		const one = await screen(browser, url);
		await bare(one);
		const HOME = "/Users/ana";
		const disk = (name) => JSON.parse(fs.readFileSync(path.join(root, "ana/Documents", name), "utf8"));
		const open = async (s, name, state, place = { x: 80, y: 30, w: 760, h: 620 }) => {
			if (state) await s.call("file_write", { path: `${HOME}/Documents/${name}`, content: JSON.stringify(state) });
			const w = await s.call("window_create", { file: `${HOME}/Documents/${name}`, place });
			if (!s.page.url().startsWith(url)) await s.page.goto(url);
			const frame = await frameOf(s.page, w.id, "#root > *");
			await s.call("window_focus", { id: w.id });
			await until(s.page, (id) => document.querySelector(`.window.focused[data-id="${id}"]`) && document.querySelector(`.window[data-id="${id}"]`).getAnimations().length === 0, w.id);
			await sleep(300);
			return { w, frame, data: () => disk(name).data, spec: () => disk(name).spec, held: (test) => soon(() => test(disk(name).data, disk(name).spec), 5000) };
		};
		const press = (s, keys) => s.page.keyboard.press(keys);

		if (part("parts")) {
			const a = await open(one, "Everything.jui", EVERYTHING);
			const f = a.frame;
			const text = () => f.locator("#root").innerText();
			check("opening a page changes nothing in its file", JSON.stringify(disk("Everything.jui")) === JSON.stringify(EVERYTHING));
			check("words with what they bind to: counts, money, a date", (await text()).includes("1 of 4 done, €1,234.50") && (await text()).includes("Budget"), (await text()).slice(0, 300));
			check("a rich line is drawn as its marks, a link as a link that is shown first", (await f.locator("#root strong", { hasText: "bold" }).count()) > 0 && (await f.locator("#root code", { hasText: "code" }).count()) > 0 && (await f.locator('#root a[href^="https://example.com"]').count()) >= 1);
			check("a part the catalog does not have draws as a quiet placeholder", (await text()).includes("Sparkle"));
			const drawn = await f.evaluate(() => ({ stats: document.querySelectorAll(".stat").length, charts: document.querySelectorAll("svg.chart, .chart svg").length, progress: document.querySelectorAll('[role="progressbar"], progress').length, meter: document.querySelectorAll('[role="meter"], meter').length, tabs: document.querySelectorAll('[role="tab"]').length, picture: document.querySelector("#root img")?.naturalWidth ?? 0, fields: document.querySelectorAll(".field").length }));
			check("numbers, charts, a progress bar, a meter, tabs, a picture and fields are all drawn", drawn.stats >= 2 && drawn.charts >= 2 && drawn.progress >= 1 && drawn.meter >= 1 && drawn.tabs === 3 && drawn.picture > 0 && drawn.fields >= 11, JSON.stringify(drawn));
			await sleep(400);
			await one.page.screenshot({ path: `${SHOTS}/everything.png` });

			// a check list by hand
			await f.locator('[role="checkbox"][aria-label="Hotel"]').click();
			check("a tick changes the data, and the words that count it", (await a.held((d) => d.items[1].done === true)) && (await soon(async () => (await text()).includes("2 of 4 done"))));
			const add = f.locator('.rows-add input, input[placeholder*="Add"]').first();
			await add.fill("Travel insurance");
			await add.press("Enter");
			check("an item added", await a.held((d) => d.items.length === 5 && d.items[4].label === "Travel insurance" && d.items[4].done === false), JSON.stringify(a.data().items));
			await f.locator(".row-item .row-label", { hasText: "Tram tickets" }).dblclick();
			await f.locator('input[aria-label="New words for Tram tickets"]').fill("Tram passes");
			await f.locator('input[aria-label="New words for Tram tickets"]').press("Enter");
			check("an item renamed in place", await a.held((d) => d.items[2].label === "Tram passes"), JSON.stringify(a.data().items));
			await f.locator(".row-item .row-label", { hasText: "Tram passes" }).focus();
			await press(one, "Alt+ArrowUp");
			check("an item moved with Alt and an arrow", await a.held((d) => d.items[1].label === "Tram passes" && d.items[2].label === "Hotel"), JSON.stringify(a.data().items.map((i) => i.label)));
			await f.locator('button[aria-label="Remove Travel insurance"]').click();
			check("an item removed", await a.held((d) => d.items.length === 4));

			// tabs and a table
			await f.locator('[role="tab"]', { hasText: "Costs" }).click();
			check("a tab shows its own part", await until(f, () => !!document.querySelector("table")));
			const cell = f.locator("table tbody tr").nth(1).locator("td").nth(1);
			await cell.dblclick();
			await press(one, "Meta+a");
			await one.page.keyboard.type("260");
			await press(one, "Enter");
			check("a table's cell is edited in place, as a number", await a.held((d) => d.rows[1].cost === 260), JSON.stringify(a.data().rows));
			check("and the column's sum follows", await soon(async () => (await f.locator("table tfoot").innerText().catch(() => "")).includes("453")), await f.locator("table").innerText());
			await f.locator('[role="tab"]', { hasText: "Reading" }).click();
			check("a numbered list", await until(f, () => document.querySelector("ol.rows")?.children.length === 2));

			// the fields: each control goes by its label
			const ctl = (label) => f.locator(`#root input[aria-label="${label}"], #root textarea[aria-label="${label}"], #root select[aria-label="${label}"]`).first();
			await ctl("Name").fill("Ana Sousa");
			await ctl("Name").press("Tab");
			check("a text field sets its place in the data", await a.held((d) => d.name === "Ana Sousa"));
			await ctl("Email").fill("ana@example.com");
			await ctl("Email").press("Tab");
			await ctl("Notes").fill("Aisle is fine too.");
			await ctl("Notes").press("Tab");
			await ctl("Nights").fill("5");
			await ctl("Nights").press("Tab");
			await ctl("Leaving").fill("2026-12-20");
			await ctl("Leaving").press("Tab");
			await ctl("At").fill("09:30");
			await ctl("At").press("Tab");
			await ctl("Seat").selectOption({ label: "Middle" });
			await f.locator('[role="radiogroup"][aria-label="Meal"] .radio', { hasText: "Vegetable" }).click();
			await f.locator('[role="switch"][aria-label="Window blind down"]').click();
			await f.locator('button[aria-label="More Travellers"]').click();
			await f.locator('#root [aria-label="#34c759"]').first().click();
			check("every kind of field writes its value: long text, number, date, time, select, radio, toggle, stepper, colour", await a.held((d) => d.email === "ana@example.com" && d.texts.notes === "Aisle is fine too." && d.nights === 5 && d.date === "2026-12-20" && d.time === "09:30" && d.seat === "mid" && d.meal === "Vegetable" && d.blind === true && d.people_count === 3 && d.colour === "#34c759"), JSON.stringify(a.data()));
			await ctl("Luggage").fill("18");
			check("a slider, and the meter that reads the same place", (await a.held((d) => d.kilos === 18)) && (await soon(async () => (await text()).includes("18"))));

			// buttons
			const cursor = (await one.call("event_wait", { wait: 0 })).cursor;
			await f.locator("button", { hasText: "One more night" }).click();
			check("a button that sets data sets it", await a.held((d) => d.nights === 6));
			await f.locator("button", { hasText: "Book it" }).click();
			const heard = await one.call("event_wait", { cursor, types: ["ui.action"], wait: 3 });
			const raised = heard.events?.find((e) => e.action === "book");
			check("a button's action is raised as ui.action, with its input", raised?.input?.id === 3 && raised.window === a.w.id, JSON.stringify(heard.events));
			await one.call("window_close", { id: a.w.id });
		}

		if (part("design")) {
			const b = await open(one, "Plan.jui", PLAN);
			const f = b.frame;
			await f.locator('button[aria-label="Design this page"]').click();
			check("design mode shows the page's parts", await until(f, () => document.querySelectorAll(".design-tree .tree-item").length >= 7), await f.locator(".design-panel").innerText().catch(() => "no panel"));
			await f.locator("#root h1, #root .heading", { hasText: "Plan" }).first().click();
			check("a press on a part selects it and shows its options", await until(f, () => !!document.querySelector('.design-form [aria-label="text"]')), await f.locator(".design-panel").innerText().catch(() => ""));
			const words = f.locator('.design-form [aria-label="text"]').first();
			await words.fill("The plan");
			await words.press("Tab");
			check("an option changed changes the spec, not the data", (await b.held((d, s) => s.children[0].text === "The plan")) && JSON.stringify(b.data()) === JSON.stringify(PLAN.data));
			await f.locator('button[aria-label="Move down"]').click();
			check("Move down moves the part", await b.held((d, s) => s.children[1].type === "Heading" && s.children[0].type === "Checklist"), JSON.stringify(b.spec().children.map((c) => c.type)));
			await f.locator('button[aria-label="Duplicate"]').click();
			check("Duplicate makes one more", await b.held((d, s) => s.children.filter((c) => c.type === "Heading").length === 2));
			await f.locator('button[aria-label="Remove this part"]').click();
			check("Remove takes it away", await b.held((d, s) => s.children.filter((c) => c.type === "Heading").length === 1));
			// after the removal the part before it is selected: one more is added after that
			await f.locator(".design-tree .tree-item").nth(1).click();
			await f.locator(".design-tools button", { hasText: "Add after" }).click();
			await f.locator(".design-add .design-parts button", { hasText: /^Divider$/ }).click();
			check("a part added from the catalog joins the spec", await b.held((d, s) => s.children.some((c) => c.type === "Divider")), JSON.stringify(b.spec().children.map((c) => c.type)));
			await sleep(300);
			await one.page.screenshot({ path: `${SHOTS}/design.png` });
			await press(one, "Escape");
			await f.locator(".design-head button", { hasText: "Done" }).click().catch(() => {});
			check("leaving design mode gives the page back to use", await until(f, () => !document.querySelector(".design-panel")));
			await one.call("window_close", { id: b.w.id });
		}

		if (part("agents")) {
			const c = await open(one, "Agent.jui", PLAN);
			const act = (action, input) => one.call("window_act", { id: c.w.id, action, input });
			await act("check", { list: "/items", index: 0, done: true });
			check("an agent's check ticks an item", await c.held((d) => d.items[0].done === true), JSON.stringify(c.data().items));
			await act("add_item", { list: "/items", item: { label: "Insurance", done: false } });
			check("add_item adds one", await c.held((d) => d.items.some((i) => i.label === "Insurance")), JSON.stringify(c.data().items));
			await act("set_field", { pointer: "/city", value: "Porto" });
			check("set_field sets a field, and the page shows it", (await c.held((d) => d.city === "Porto")) && (await until(c.frame, () => [...document.querySelectorAll(".field input")].some((i) => i.value === "Porto"))));
			await act("set_part", { at: "/children/0", part: { type: "Heading", text: "<img src=x onerror=document.title=1> Plan" } });
			check("a spec is data: markup in it is shown as its letters", (await until(c.frame, () => [...document.querySelectorAll("#root *")].some((el) => el.children.length === 0 && el.textContent.includes("<img src=x")))) && (await c.frame.evaluate(() => !document.querySelector('#root img[src="x"]') && document.title !== "1")));
			const cat = await act("catalog", {});
			check("the catalog is answered to whoever asks, part by part", JSON.stringify(cat).includes("Checklist") && Object.keys(CATALOG.parts).length === 33, JSON.stringify(cat).slice(0, 200));
			await one.call("window_close", { id: c.w.id });
		}

		if (part("two")) {
			const d = await open(one, "Two.jui", PLAN);
			const two = await screen(browser, url);
			await two.page.goto(url);
			const frame2 = await frameOf(two.page, d.w.id, "#root > *");
			await until(two.page, (id) => document.querySelector(`.window[data-id="${id}"]`)?.getAnimations().length === 0, d.w.id);
			await sleep(300);
			const input = (frame, label) => frame.locator(`#root input[aria-label="${label}"], #root textarea[aria-label="${label}"]`).first();
			await input(d.frame, "Name").click();
			await input(frame2, "City").click();
			await input(d.frame, "Name").fill("Ana S.");
			await input(frame2, "City").fill("Faro");
			await Promise.all([input(d.frame, "Name").press("Tab"), input(frame2, "City").press("Tab")]);
			check("two screens changing two fields at once: both land", await d.held((x) => x.name === "Ana S." && x.city === "Faro"), JSON.stringify(d.data()));
			check("and each shows the other's", (await until(d.frame, () => [...document.querySelectorAll(".field input")].some((i) => i.value === "Faro"))) && (await until(frame2, () => [...document.querySelectorAll(".field input")].some((i) => i.value === "Ana S."))));
			await d.frame.locator('[role="checkbox"][aria-label="Flights"]').click();
			await frame2.locator('[role="checkbox"][aria-label="Tram"]').click();
			check("two ticks on two items both land", await d.held((x) => x.items[0].done === true && x.items[2].done === true), JSON.stringify(d.data().items));
			check("nothing went wrong on the second screen", two.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, two.problems.join(" | "));
			await two.context.close();
		}
		check("nothing went wrong in the page", one.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, one.problems.join(" | "));
		done();
	}),
);
