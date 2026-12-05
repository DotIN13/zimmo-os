// The pile of windows, and a window that fills the desktop (spec §5): which window lies over
// which after presses, moves, a lost focus and a trip to the dock; the dock and the composer
// stepping out of a filled window's way and coming back at the screen's edge; the composer folding
// at a press inside an app; a minimised window's tile in the dock.
//
//   node check/pile.mjs

import { bare, check, done, frameOf, screen, sleep, until, withBrowser, withCore } from "../../apps/check-lib/lib.mjs";
await withCore({ port: 4677, scratch: "/tmp/zpile" }, ({ url }) =>
	withBrowser(async (browser) => {
		const s = await screen(browser, url, { height: 800 });
		await bare(s);
		const home = (await s.mirror()).home;
		const ids = [];
		for (const [i, n] of ["A", "B", "C"].entries()) {
			await s.call("file_write", { path: `${home}/Documents/${n}.md`, content: `# ${n}\n` });
			ids.push((await s.call("window_create", { file: `${home}/Documents/${n}.md`, place: { x: 200 + i * 160, y: 80 + i * 70, w: 420, h: 320 } })).id);
		}
		const [A, B, C] = ids;
		await s.page.goto(url);
		for (const id of ids) await frameOf(s.page, id, "#note");
		await sleep(900);
		const name = Object.fromEntries(ids.map((id, i) => [id, "ABC"[i]]));
		const shown = () => s.page.evaluate((name) => [...document.querySelectorAll(".window:not([hidden])")].map((w) => [name[w.dataset.id], +w.style.zIndex]).sort((a, b) => a[1] - b[1]).map((x) => x[0]).join(""), name);
		const zs = () => s.page.evaluate(() => [...document.querySelectorAll(".window:not([hidden])")].map((w) => +w.style.zIndex).sort((a, b) => a - b).join(","));
		const core = async () => (await s.mirror()).desktop.windows.sort((a, b) => a.z - b.z).map((w) => name[w.id]).join("");
		const strip = async (id) => { const b = await s.page.locator(`.window[data-id="${id}"]`).boundingBox(); return { x: b.x + b.width - 150, y: b.y + 12 }; };
		const press = async (id) => { const p = await strip(id); await s.page.mouse.click(p.x, p.y); await sleep(220); };
		const onTop = (id) => s.page.evaluate((id) => { const w = document.querySelector(`.window[data-id="${id}"]`); const r = w.getBoundingClientRect(); return [[r.left + 30, r.top + 60], [r.right - 30, r.top + 60], [r.left + r.width / 2, r.bottom - 30]].every(([x, y]) => document.elementFromPoint(x, y)?.closest(".window")?.dataset.id === id); }, id);
		check("windows open one over the other, as the Core has them", (await shown()) === "ABC" && (await core()) === "ABC", `${await shown()} / ${await core()}`);
		for (const id of [A, B, A, C, B, A, C, B, A, B, C, A, B, C, A, B, C, A, B, C, A, B]) await press(id);
		check("after 22 presses the pile is the Core's, and its numbers have not crept up", (await shown()) === (await core()) && (await shown()) === "CAB" && (await zs()) === "1,2,3", `${await shown()} / ${await core()} / ${await zs()}`);
		check("the pressed window is whole on top", await onTop(B));
		// moved, it stays on top; so does a window that is sized
		const p = await strip(B);
		await s.page.mouse.move(p.x, p.y); await s.page.mouse.down(); for (let i = 1; i <= 8; i++) { await s.page.mouse.move(p.x + i * 6, p.y + i * 4); await sleep(18); } await s.page.mouse.up(); await sleep(400);
		check("moved, a window stays where it was in the pile", (await shown()) === "CAB" && (await core()) === "CAB" && (await onTop(B)), await shown());
		// the focus goes (a press on the desktop): nothing moves in the pile
		await s.page.mouse.click(1330, 560); await sleep(300);
		check("the focus gone, no window has the focus and the pile is as it was", (await shown()) === "CAB" && (await s.page.locator(".window.focused").count()) === 0 && (await onTop(B)), await shown());
		// an agent's window opens behind the one the person is in, and another's change moves nothing
		await press(A);
		await s.call("window_arrange", { id: C, place: { x: 560, y: 260 } }); await sleep(300);
		check("a window moved from elsewhere keeps its place in the pile", (await shown()) === "CBA" && (await core()) === "CBA", `${await shown()} / ${await core()}`);
		// minimised and brought back: on top
		await s.page.locator(`.window[data-id="${B}"] .lights .min`).click({ force: true }).catch(() => {}); await sleep(100);
		await press(B).catch(() => {});
		await s.call("window_arrange", { id: B, minimized: true }); await sleep(700);
		check("a minimised window wears its app's icon in the dock", await until(s.page, () => /icon-notes/.test(document.querySelector(".dock .mini .tile")?.style.backgroundImage ?? "")), await s.page.evaluate(() => document.querySelector(".dock .mini")?.outerHTML.slice(0, 200)));
		await s.page.screenshot({ path: "/tmp/zpile/dock-mini.png", clip: { x: 400, y: 690, width: 600, height: 110 } });
		await s.page.locator(".dock .mini").click(); await sleep(700);
		check("brought back from the dock, it is on top and has the focus", (await shown()).endsWith("B") && (await onTop(B)) && (await s.page.locator(`.window.focused[data-id="${B}"]`).count()) === 1, await shown());

		// ── a window that fills the desktop ──
		const away = () => s.page.evaluate(() => ["dock", "composer-wrap"].map((c) => { const el = document.querySelector(`.${c}`); return getComputedStyle(el).opacity === "0" && el.getBoundingClientRect().top >= innerHeight - 2; }).join());
		const here = () => s.page.evaluate(() => ["dock", "composer-wrap"].map((c) => { const el = document.querySelector(`.${c}`); const r = el.getBoundingClientRect(); return getComputedStyle(el).opacity === "1" && r.bottom <= innerHeight && r.top > 100; }).join());
		await press(A);
		await s.page.locator(`.window[data-id="${A}"] .lights .max`).click(); await s.page.mouse.move(700, 300); await sleep(1400);
		check("a window fills the desktop: the dock and the composer leave", (await away()) === "true,true", await away());
		const box = await s.page.locator(`.window[data-id="${A}"]`).boundingBox();
		check("and the window has the whole desktop, to its bottom edge", Math.round(box.y + box.height) === 800 && box.x === 0 && box.width === 1400, JSON.stringify(box));
		await s.page.screenshot({ path: "/tmp/zpile/full-away.png" });
		await s.page.mouse.move(700, 798, { steps: 12 }); await sleep(900);
		check("the pointer at the bottom edge brings both back", (await here()) === "true,true", await here());
		await s.page.screenshot({ path: "/tmp/zpile/full-near.png" });
		const dock = await s.page.locator(".dock").boundingBox();
		await s.page.mouse.move(dock.x + dock.width / 2, dock.y + dock.height / 2, { steps: 10 }); await sleep(500);
		check("they stay while the pointer goes from the edge up to the dock", (await here()) === "true,true", await here());
		const comp = await s.page.locator(".composer").boundingBox();
		await s.page.mouse.move(comp.x + comp.width / 2, comp.y + comp.height / 2, { steps: 10 }); await sleep(500);
		check("and on up to the composer", (await here()) === "true,true", await here());
		await s.page.mouse.click(comp.x + comp.width / 2, comp.y + comp.height / 2); await s.page.keyboard.type("half a thought"); await s.page.mouse.move(700, 300, { steps: 8 }); await sleep(1200);
		check("with words waiting in the composer they stay, pointer away or not", (await here()) === "true,true", await here());
		await s.page.keyboard.press("Meta+A"); await s.page.keyboard.press("Backspace");
		// a press inside the app: the composer folds, and both leave again
		const fa = await frameOf(s.page, A, "#note");
		void fa; await s.page.mouse.click(700, 330); await sleep(1500);
		check("a press inside the app folds the composer", (await s.page.locator(".composer.open").count()) === 0);
		check("and both leave again", (await away()) === "true,true", await away());
		// another window comes to the front over the filled one: it is seen, and the dock is back
		await s.call("window_focus", { id: C }); await sleep(1300);
		check("a window focused over the filled one is in front of it", await onTop(C), await shown());
		check("and with a plain window in front the dock and the composer are back", (await here()) === "true,true", await here());
		await press(A); await sleep(1200);
		check("the filled window pressed again: in front, and they leave", (await shown()).endsWith("A") && (await away()) === "true,true", `${await shown()} ${await away()}`);
		await s.page.keyboard.press("Control+Alt+Space"); await sleep(900);
		check("the composer's shortcut brings them back", (await here()) === "true,true", await here());
		// ── closing: gone at the press, not when the Core has answered ──
		await s.call("window_arrange", { id: A, maximized: false }); await sleep(600);
		await press(C);
		await s.page.locator(`.window[data-id="${C}"] .lights .close`).click();
		check("a closed window is off the page at the press itself", await s.page.evaluate((id) => !document.querySelector(`.window[data-id="${id}"]`), C));
		check("and the Core closes it", await until(s.page, async () => true) && (await (async () => { for (let i = 0; i < 40; i++) { if (!(await s.mirror()).desktop.windows.some((w) => w.id === C)) return true; await sleep(50); } return false; })()));
		await press(B);
		await s.page.locator(`.window[data-id="${B}"] .lights .min`).click();
		check("a minimised window starts for the dock at the press", await s.page.evaluate((id) => { const w = document.querySelector(`.window[data-id="${id}"]`); return !!w && (w.classList.contains("minimizing") || w.hidden); }, B));
		// ── the dock: an app someone made opens the file it was last used on; an empty page says it is empty ──
		await sleep(700);
		await s.page.locator('.dock button[aria-label="Trip Planner"]').click();
		check("Trip Planner, with no window open, opens the plan it was last used on", await until(s.page, () => [...document.querySelectorAll(".window:not([hidden])")].some((w) => /^Trip plan, /.test(w.getAttribute("aria-label") ?? "")), null, 8000), JSON.stringify((await s.mirror()).desktop.windows.map((w) => w.file)));
		const blank = await s.call("window_create", { app: "github.com/ana/trip-planner", title: "Blank", place: { x: 260, y: 100, w: 520, h: 360 } });
		const bf = await frameOf(s.page, blank.id, ".page-empty");
		check("a page with nothing on it says so, and how it gets something", /This page is empty/.test(await bf.locator(".page-empty").innerText()));
		check("nothing went wrong in the page", s.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, s.problems.join(" | "));
		done();
	}),
);
