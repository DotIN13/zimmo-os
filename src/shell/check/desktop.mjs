// First run, login and lock; then the desktop: wallpaper, the menu bar and its menus, status
// items, the dock, desktop icons that are moved and kept, stickers, windows (focus, move, size,
// minimise, fill, close), held changes, files dropped on the desk, the look that follows the
// system. In a real browser, on a Core started for this check.
//
//   node check/desktop.mjs        starts Cores on 4653 and 4654, and stops them

import { call, check, done, drag, login, middle, mirror, openPage, shot, sleep, until, withBrowser, withCore } from "./lib.mjs";

const menuItem = async (page, menu, item) => {
	await page.locator(menu === "Zimmo" ? ".menubar .mark" : `.menubar .menu:text-is("${menu}")`).click();
	// (the menu has just opened: a press waits until it has arrived, or it can land beside the item)
	await until(page, () => document.querySelector(".popover:not(.leaving)")?.getAnimations().length === 0);
	await page.locator(".popover:not(.leaving) .item", { hasText: item }).click();
};

// ── first run, the login window, lock, the security image ──────────────────
await withCore({ port: 4654, demo: false }, (url) =>
	withBrowser(async (browser) => {
		const { page, context, problems } = await openPage(browser, url);
		await page.locator(".setup").waitFor();
		check("with no account yet, first run shows", (await page.locator(".setup h1").textContent()) === "Welcome to ZimmoOS");
		await shot(page, "desktop-first-run");
		await page.locator('.setup input[aria-label="Your name"]').fill("Bea");
		await page.locator('.setup input[aria-label="Password"]').fill("abc");
		await page.locator(".setup .go").click();
		check("a password that is too short is refused, in words", await until(page, () => /at least 4/.test(document.querySelector(".setup .error")?.textContent ?? "")));
		await page.locator('.setup input[aria-label="Password"]').fill("open sesame");
		await page.locator('.setup .images button[aria-label="moon"]').click();
		check("a security image is chosen", (await page.locator('.setup .images button[aria-pressed="true"]').getAttribute("aria-label")) === "moon");
		await page.locator(".setup .check input").uncheck();
		await page.locator(".setup .go").click();
		await page.locator(".desk").waitFor({ timeout: 10_000 });
		const m = await mirror(page);
		check("the account is made and the desktop arrives", m.person.name === "Bea" && m.person.securityImage === "moon", JSON.stringify(m.person));
		check("with the sticky notes unticked, the desktop is bare", m.desktop.windows.length === 0 && m.desktop.widgets.length === 0);
		await sleep(1500);
		// lock
		await menuItem(page, "Zimmo", "Lock Screen");
		await page.locator(".login").waitFor();
		check("Lock Screen brings the login window, with the person's name", (await page.locator(".login-name").textContent()) === "Bea");
		check("it carries the security image the person chose", (await page.locator(".login .security .leaf").innerHTML()).includes("M12 3a6 6 0 0 0 9 9"), "the moon");
		await page.locator(".login-field input").fill("wrong");
		await page.locator(".login-field input").press("Enter");
		check("a wrong password shakes the field and says so", await until(page, () => document.querySelector(".login-field").classList.contains("wrong") && document.querySelector(".login-hint").textContent !== "Enter Password"), await page.locator(".login-hint").textContent());
		await shot(page, "desktop-login-wrong");
		await page.locator(".login-field input").fill("open sesame");
		await page.locator(".login-go").click();
		await page.locator(".desk").waitFor({ timeout: 10_000 });
		check("the right one unlocks", true);
		// the Core's refusals here are the point (a short password, a wrong one); anything else is not
		const others = problems.filter((p) => !/Failed to load resource: the server responded with a status of 40[01]/.test(p));
		check("nothing wrong in the console", others.length === 0, others.slice(0, 4).join(" | "));
		await context.close();
	}),
);

// ── the desktop ─────────────────────────────────────────────────────────────
await withCore({ port: 4653 }, (url) =>
	withBrowser(async (browser) => {
		const { page, context, problems } = await openPage(browser, url);
		await page.locator(".login").waitFor();
		check("the login window says what happened while the person was away", /While you were away: 1 done, 3 waiting on you/.test((await page.locator(".login-footer .pill").first().textContent()) ?? ""));
		await login(page);
		let m = await mirror(page);
		const home = m.home;

		// wallpaper, menu bar, status items
		check("the wallpaper is the shell's", (await page.evaluate(() => document.getElementById("screen").style.backgroundImage)).includes(encodeURIComponent("/System/Art/wallpaper.jpg")));
		check("the menu bar names the focused window's app", (await page.locator(".menubar .app-name").textContent()) === "Trip Planner");
		check("it shows the workspace, the roster, the bell with its badge, Stop, the clock", (await page.locator(".menubar .ws").textContent()) === "Trip" && /3 agents/.test(await page.locator(".menubar .agents").textContent()) && (await page.locator(".menubar .bell .badge").count()) === 1 && /Stop/.test(await page.locator(".menubar .stop").textContent()) && /^\w{3} \d+ \w{3}\s+\d+:\d\d$/.test(await page.locator(".menubar .clock").textContent()), await page.locator(".menubar .clock").textContent());
		check("a glance sits in the menu bar, in its own frame", (await page.locator('.menubar .extra iframe[sandbox="allow-scripts"]').count()) === 1);

		// menus
		await page.locator('.menubar .menu:text-is("File")').click();
		const fileItems = await page.locator(".popover:not(.leaving) .item").allTextContents();
		check("the File menu has its items", ["New Sticker", "New Note", "New Page", "New Canvas", "New Web Page", "Open Home Folder", "Get Info", "Close Window"].every((i) => fileItems.includes(i)), fileItems.join(", "));
		check("the first item of a menu has the focus", await page.evaluate(() => document.activeElement?.textContent === "New Sticker"));
		await page.keyboard.press("Escape");
		check("Escape closes a menu", await until(page, () => !document.querySelector(".popover:not(.leaving)")));
		await page.locator('.menubar .menu:text-is("File")').click();
		await page.locator(".desk-icon").first().click({ force: true });
		check("a press elsewhere closes a menu", await until(page, () => !document.querySelector(".popover:not(.leaving)")));

		// File > New Note: a window opens in front with the focus
		await menuItem(page, "File", "New Note");
		check("New Note opens a window, focused", await until(page, () => document.querySelector(".window.focused")?.getAttribute("aria-label")?.includes("Notes")));
		const note = await page.locator(".window.focused").getAttribute("data-id");
		check("its app runs in a sandboxed frame", (await page.locator(`.window[data-id="${note}"] iframe`).getAttribute("sandbox")) === "allow-scripts");
		await menuItem(page, "File", "Get Info");
		check("Get Info says where the file is and what opens it", await until(page, () => /Opens in Notes/.test(document.querySelector(".sheet")?.textContent ?? "")), await page.locator(".sheet .lead").textContent().catch(() => ""));
		await shot(page, "desktop-info");
		await page.locator(".sheet button.primary").click();
		check("a sheet leaves when done", await until(page, () => !document.querySelector(".sheet")));

		// windows: move, size, fill, minimise, close
		const win = page.locator(`.window[data-id="${note}"]`);
		const at = await win.boundingBox();
		await drag(page, { x: at.x + at.width / 2, y: at.y + 12 }, { x: at.x + at.width / 2 + 120, y: at.y + 12 + 70 });
		const moved = await win.boundingBox();
		check("a window is moved by its top strip", Math.round(moved.x - at.x) === 120 && Math.round(moved.y - at.y) === 70, `${moved.x - at.x}, ${moved.y - at.y}`);
		await sleep(300);
		m = await mirror(page);
		const kept = m.desktop.windows.find((w) => w.id === note).place.desktop;
		check("and the Core keeps the new place", kept.x === Math.round(moved.x) && kept.y === Math.round(moved.y - 30), JSON.stringify(kept));
		// (taken hold of just inside the corner's curve: a window is cut to its rounded corner, 19 px in the soft look)
		await drag(page, { x: moved.x + moved.width - 9, y: moved.y + moved.height - 9 }, { x: moved.x + moved.width + 71, y: moved.y + moved.height + 51 });
		const sized = await win.boundingBox();
		check("it is sized from its bottom corner", Math.round(sized.width - moved.width) === 80 && Math.round(sized.height - moved.height) === 60, `${sized.width - moved.width}, ${sized.height - moved.height}`);
		await drag(page, { x: sized.x + 2, y: sized.y + sized.height / 2 }, { x: sized.x - 38, y: sized.y + sized.height / 2 });
		const left = await win.boundingBox();
		check("and from its left edge, the right side staying", Math.round(sized.x - left.x) === 40 && Math.round(left.x + left.width) === Math.round(sized.x + sized.width), JSON.stringify(left));
		await win.locator(".lights .max").click();
		check("the green light fills the desktop", await until(page, (id) => document.querySelector(`.window[data-id="${id}"]`).classList.contains("maximized") && document.querySelector(`.window[data-id="${id}"]`).offsetWidth === document.querySelector(".desk").clientWidth, note));
		await shot(page, "desktop-maximized");
		await win.locator(".lights .max").click();
		check("and brings it back", await until(page, (id) => !document.querySelector(`.window[data-id="${id}"]`).classList.contains("maximized"), note));
		await sleep(500);
		// focus and order
		const trip = m.desktop.windows.find((w) => w.appName === "Trip Planner").id;
		const tripBox = await page.locator(`.window[data-id="${trip}"]`).boundingBox();
		await page.mouse.click(tripBox.x + 30, tripBox.y + tripBox.height - 20);
		check("a press on a window behind brings it forward", await until(page, (id) => document.querySelector(".window.focused")?.dataset.id === id, trip));
		const order = await page.evaluate(([a, b]) => [Number(document.querySelector(`.window[data-id="${a}"]`).style.zIndex), Number(document.querySelector(`.window[data-id="${b}"]`).style.zIndex)], [trip, note]);
		check("and it is in front", order[0] > order[1], order.join(" over "));
		check("the menu bar follows the focus", (await page.locator(".menubar .app-name").textContent()) === "Trip Planner");
		await page.mouse.click(700, 760);
		check("a press on the bare desk takes the focus away", await until(page, () => !document.querySelector(".window.focused") && document.querySelector(".menubar .app-name").textContent === "Zimmo"));
		// minimise to the dock and back
		const frameBefore = await win.locator("iframe").evaluateHandle((f) => f);
		const strip = await win.boundingBox();
		await page.mouse.click(strip.x + strip.width / 2, strip.y + strip.height - 20); // a first press on a window behind only brings it forward (its foot shows under the other)
		await win.locator(".lights .min").click();
		check("the yellow light sends it to the dock", await until(page, (id) => document.querySelector(`.window[data-id="${id}"]`).hidden && [...document.querySelectorAll(".dock .mini")].length >= 1, note));
		await shot(page, "desktop-minimised");
		await page.locator(".dock .mini").last().click();
		check("pressed in the dock it comes back, focused", await until(page, (id) => !document.querySelector(`.window[data-id="${id}"]`).hidden && document.querySelector(".window.focused")?.dataset.id === id, note));
		check("with the same frame as before (it was not loaded again)", await page.evaluate(([f, id]) => f.isConnected && f === document.querySelector(`.window[data-id="${id}"] iframe`), [frameBefore, note]));
		await win.locator(".lights .close").click();
		check("the red light closes it", await until(page, (id) => !document.querySelector(`.window[data-id="${id}"]`), note));

		// held changes (the example: Scout has 3 changes waiting on the focused window)
		const held = page.locator(`.window[data-id="${trip}"] .held`);
		check("changes an agent made to the window the person is in are held", /Scout has 3 changes/.test(await held.locator(".words").textContent()));
		await held.locator(".show").click();
		check("Show lists them in plain words", await until(page, (id) => document.querySelectorAll(`.window[data-id="${id}"] .held-list .row`).length === 3, trip), (await page.locator(".held-list .row").allTextContents()).join(" / "));
		await shot(page, "desktop-held");
		await held.locator(".apply").click();
		check("Apply lets them in, and the bar goes", await until(page, (id) => !document.querySelector(`.window[data-id="${id}"] .held`), trip));
		check("the agent's name shows on the window it changed", await until(page, (id) => /Scout changed this/.test(document.querySelector(`.window[data-id="${id}"] .by-tag`)?.textContent ?? ""), trip));

		// the dock
		const dockLabels = await page.locator(".dock button").evaluateAll((list) => list.map((b) => b.getAttribute("aria-label")));
		check("the dock has its places, apps, Agent work and the Trash", ["Folders", "Trip Planner", "Notes", "Photos", "Agent work", "Trash"].every((l) => dockLabels.includes(l)), dockLabels.join(", "));
		check("an app with a window open has its dot", (await page.locator('.dock button[aria-label="Trip Planner"].running').count()) === 1);
		check("Agent work counts the tasks going on", (await page.locator('.dock button[aria-label="Agent work"] .count').textContent()) === "1");
		await page.locator('.dock button[aria-label="Folders"]').click();
		check("pressing Folders opens the home folder", await until(page, () => document.querySelector(".window.focused")?.getAttribute("aria-label")?.includes("Folders")));
		check("the pressed tile hops", (await page.locator('.dock button[aria-label="Folders"].hop').count()) === 1);
		await page.locator(".window.focused .lights .close").click();
		await page.locator('.dock button[aria-label="Trash"]').click();
		check("the Trash opens too", await until(page, () => /Trash/.test(document.querySelector(".window.focused")?.getAttribute("aria-label") ?? "")));

		// the launchpad: every app, one press from the dock
		const settledApps = () => until(page, () => document.querySelector(".apps")?.getAnimations().length === 0);
		await page.locator('.dock button[aria-label="Apps"]').click();
		check("the dock's Apps tile opens a panel", (await settledApps()) && (await page.locator(".apps .app").count()) >= 9);
		const listed = await page.locator(".apps .app").evaluateAll((l) => l.map((b) => b.getAttribute("aria-label")));
		check("the apps that come with ZimmoOS are there by name, and the ones made here under their own heading", ["Canvas", "Folders", "Notes", "Page", "Photos", "Preview", "Settings", "Sticker", "Web page"].every((n) => listed.includes(n)) && listed.includes("Trip Planner") && (await page.locator(".apps h3").textContent()) === "Made here", listed.join(", "));
		check("a small page an app puts in the menu bar is not an app to open", !listed.includes("Trip countdown") && !listed.some((n) => /countdown/i.test(n)), listed.join(", "));
		check("the keyboard is in its field", await page.evaluate(() => !!document.activeElement?.closest(".apps header")));
		await page.keyboard.type("can");
		check("typing a name leaves the apps called that, the first one marked", await until(page, () => [...document.querySelectorAll(".apps .app")].map((b) => b.getAttribute("aria-label")).join() === "Canvas" && document.querySelector('.apps .app[aria-selected="true"]')?.getAttribute("aria-label") === "Canvas"));
		await page.keyboard.press("Enter");
		check("Enter opens it, and the panel goes away", (await until(page, () => !document.querySelector(".apps"))) && (await until(page, () => /Canvas/.test(document.querySelector(".window.focused")?.getAttribute("aria-label") ?? ""), null, 8000)), await page.evaluate(() => document.querySelector(".window.focused")?.getAttribute("aria-label")));
		await page.locator('.dock button[aria-label="Apps"]').click();
		await settledApps();
		await page.keyboard.type("zzz");
		check("a name no app has is said so", (await page.locator(".apps .none").textContent()) === "No app is called that.");
		await page.keyboard.press("Escape");
		check("Escape puts it away", await until(page, () => !document.querySelector(".apps")));
		await page.locator('.dock button[aria-label="Apps"]').click();
		await settledApps();
		await page.locator('.apps .app[aria-label="Settings"]').click();
		check("a press on an app opens it: Settings, which the dock does not hold", await until(page, () => /Settings|Shell/.test(document.querySelector(".window.focused")?.getAttribute("aria-label") ?? ""), null, 8000), await page.evaluate(() => document.querySelector(".window.focused")?.getAttribute("aria-label")));
		await page.locator('.dock button[aria-label="Apps"]').click();
		await settledApps();
		await page.mouse.click(40, 560);
		check("a press anywhere else puts it away", await until(page, () => !document.querySelector(".apps")));
		await page.keyboard.press("Control+Alt+a");
		check("Ctrl ⌥ A opens it from the keyboard", await until(page, () => !!document.querySelector(".apps")));
		await page.keyboard.press("Escape");
		check("and Escape at once, before the field has the keyboard, still puts it away", await until(page, () => !document.querySelector(".apps")));
		// (the two windows the launchpad opened are closed again: what follows starts from the desktop as it was)
		for (const w of (await mirror(page)).desktop.windows.filter((w) => ["zimmo.canvas", "zimmo.shell"].includes(w.appId))) await call(page, "window_close", { id: w.id });
		const stillOpen = (await mirror(page)).desktop.windows;
		const trash = stillOpen.find((w) => /Trash/.test(w.file ?? ""));
		if (!trash) console.log("     windows left:", JSON.stringify(stillOpen.map((w) => [w.appId, w.file])));
		await call(page, "window_focus", { id: trash.id });
		await until(page, () => /Trash/.test(document.querySelector(".window.focused")?.getAttribute("aria-label") ?? ""));
		await page.locator(".window.focused .lights .close").click();
		await sleep(400);

		// desktop icons
		const icons = await page.locator(".desk-icon").evaluateAll((list) => list.map((b) => ({ name: b.textContent, left: b.offsetLeft, top: b.offsetTop })));
		check("the Desktop's files are icons, in a grid from the top right, and after them the places Settings keeps there", icons.length === 3 && icons[0].left === 1600 - 24 - 90 && icons[0].top === 120 && icons[1].top === 216 && icons[2].name === "Documents" && icons[2].top === 312, JSON.stringify(icons));
		// (a file wears its own icon, drawn by its ending; an app's icon is the app's alone)
		const arts = await page.locator(".desk-icon").evaluateAll((list) => list.map((b) => ({ name: b.textContent, art: decodeURIComponent(getComputedStyle(b.querySelector(".tile")).backgroundImage) })));
		check("a file on the desktop wears the icon of its ending, and a folder a folder: none wears an app's icon", arts.every((a) => a.art.includes("data:image/svg+xml") && !a.art.includes("/art/icon-")) && arts.find((a) => a.name === "Trip plan").art.includes(">trip</text>") && !arts.find((a) => a.name === "Documents").art.includes("<text"), arts.map((a) => `${a.name}: ${a.art.slice(5, 30)}`).join(" | "));
		check("the word on the sheet is part of the picture: an icon's text is still the file's name", icons.some((i) => i.name === "Trip plan"));
		const icon = page.locator(".desk-icon", { hasText: "Trip plan" });
		const from = await middle(icon);
		await drag(page, from, { x: 420, y: 700 });
		check("an icon is moved by hand", await until(page, () => [...document.querySelectorAll(".desk-icon")].find((b) => b.textContent === "Trip plan")?.classList.contains("placed")));
		await sleep(400);
		m = await mirror(page);
		const place = m.shell.desktop.places?.["Trip plan.trip"];
		check("and the Core keeps its place (desktop_arrange)", !!place && Math.abs(place.x - (420 - 45)) <= 2, JSON.stringify(place));
		await page.reload();
		await page.locator(".desk").waitFor();
		await sleep(1500);
		const again = await page.locator(".desk-icon", { hasText: "Trip plan" }).evaluate((b) => ({ left: b.offsetLeft, top: b.offsetTop }));
		check("so it is there after the page loads again", again.left === place.x && again.top === place.y, JSON.stringify(again));
		check("the other icon did not shift", (await page.locator(".desk-icon", { hasText: "Projects" }).evaluate((b) => b.offsetTop)) === 120);
		await shot(page, "desktop-icon-moved");
		// dropped on the composer, a file is sent along
		await drag(page, await middle(page.locator(".desk-icon", { hasText: "Trip plan" })), await middle(page.locator(".composer")));
		check("an icon dropped on the composer is a file to send along", await until(page, () => /Trip plan\.trip/.test(document.querySelector(".composer .sending .file")?.textContent ?? "")));
		// it glides back from where the hand let go
		check("and the icon goes back to where it was", await until(page, (at) => { const b = [...document.querySelectorAll(".desk-icon")].find((b) => b.textContent === "Trip plan"); return b.offsetLeft === at.x && b.offsetTop === at.y; }, place));
		await page.locator(".composer .sending .file button").click();
		await page.mouse.click(700, 760);
		await menuItem(page, "View", "Tidy Desktop Icons");
		check("Tidy puts it back in the grid", await until(page, () => [...document.querySelectorAll(".desk-icon")].find((b) => b.textContent === "Trip plan")?.offsetTop === 216));
		await page.locator(".desk-icon", { hasText: "Projects" }).dblclick();
		check("a double press opens what an icon stands for", await until(page, () => /Projects/.test(document.querySelector(".window.focused")?.getAttribute("aria-label") ?? "")));
		await page.locator(".window.focused .lights .close").click();

		// a file dropped on the desk from this computer
		await page.evaluate(() => {
			const data = new DataTransfer();
			data.items.add(new File(["# Dropped\n"], "Dropped here.md", { type: "text/markdown" }));
			const desk = document.querySelector(".desk");
			desk.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true }));
			desk.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
		});
		check("a file dropped on the desk lands in the Desktop folder, as an icon", await until(page, () => [...document.querySelectorAll(".desk-icon")].some((b) => b.textContent === "Dropped here")));

		// stickers
		const stickers = await page.locator(".widget").count();
		check("the stickers are on the wallpaper, each in its frame", stickers === 2 && (await page.locator('.widget iframe[sandbox="allow-scripts"]').count()) === 2);
		const sticker = page.locator('.widget[aria-label*="Keep thinking"]');
		const sid = await sticker.getAttribute("data-id");
		const sbox = await sticker.boundingBox();
		const grip = await middle(sticker.locator(".grip"));
		// moved down the left edge, clear of the windows (a sticker lies on the wallpaper, under them)
		const was = await sticker.evaluate((b) => ({ x: b.offsetLeft, y: b.offsetTop }));
		await drag(page, grip, { x: grip.x + 10, y: grip.y + 460 });
		const sboxAfter = await sticker.boundingBox();
		check("a sticker is moved by its grip", Math.round(sboxAfter.x - sbox.x) === 10 && Math.round(sboxAfter.y - sbox.y) === 460, `${sboxAfter.x - sbox.x}, ${sboxAfter.y - sbox.y}`);
		await sleep(300);
		m = await mirror(page);
		// its place is its own corner, not the corner of the box round its tilt
		const keptAt = m.desktop.widgets.find((w) => w.id === sid).place.desktop;
		check("and the Core keeps where", keptAt.x === was.x + 10 && keptAt.y === was.y + 460, `${JSON.stringify(keptAt)} from ${JSON.stringify(was)}`);
		await sticker.hover();
		await sticker.locator(".close").click({ force: true });
		check("put away, it leaves the desktop and shows as an icon", await until(page, (id) => !document.querySelector(`.widget[data-id="${id}"]`) && document.querySelectorAll(".desk-icon").length === 5, sid), `${await page.locator(".desk-icon").count()} icons`);
		await page.locator(".desk-icon", { hasText: "Keep thinking" }).dblclick();
		check("opened from its icon it is a sticker again, and no longer an icon", await until(page, () => document.querySelectorAll(".widget").length === 2 && document.querySelectorAll(".desk-icon").length === 4));
		await shot(page, "desktop-stickers");

		// status items: Stop and Resume, Do Not Disturb, About
		await page.locator(".menubar .stop").click();
		check("Stop halts every agent and turns into Resume", await until(page, () => /Resume/.test(document.querySelector(".menubar .stop").textContent) && /Every agent is stopped/.test(document.querySelector(".banner")?.textContent ?? "")));
		await page.keyboard.press("Control+Alt+Escape");
		check("Ctrl ⌥ Esc resumes them", await until(page, () => /Stop/.test(document.querySelector(".menubar .stop").textContent)));
		await menuItem(page, "View", "Do Not Disturb");
		check("Do Not Disturb shows on the bell", await until(page, () => document.querySelector(".menubar .bell").innerHTML.includes("M17 17H4a1")));
		await menuItem(page, "View", "Turn Off Do Not Disturb");
		await menuItem(page, "Zimmo", "About ZimmoOS");
		check("About says a line where banners show", await until(page, () => [...document.querySelectorAll(".banner")].some((b) => /ZimmoOS 0\.1/.test(b.textContent))));
		await menuItem(page, "Zimmo", "Settings…");
		check("Settings opens the shell's own file", await until(page, () => /Settings/.test(document.querySelector(".window.focused")?.getAttribute("aria-label") ?? "")), await page.locator(".window.focused").getAttribute("aria-label").catch(() => ""));
		await page.locator(".window.focused .lights .close").click();
		await page.keyboard.press("Control+Alt+Slash");
		check("Ctrl ⌥ / opens the shortcut sheet", await until(page, () => /Keyboard shortcuts/.test(document.querySelector(".sheet h2")?.textContent ?? "")));
		await page.locator(".sheet button.primary").click();

		// Edit > Undo the last task
		await page.locator('.menubar .menu:text-is("Edit")').click();
		const undo = await page.locator(".popover:not(.leaving) .item").first().textContent();
		check("Edit offers to undo the last task that changed something", /^Undo “/.test(undo), undo);
		await page.keyboard.press("Escape");

		// workspaces by the keyboard
		await page.keyboard.press("Control+Alt+ArrowRight");
		check("Ctrl ⌥ → goes to the next workspace", await until(page, () => document.querySelector(".menubar .ws").textContent === "Thesis"));
		check("its windows show and the others are hidden", await until(page, () => [...document.querySelectorAll(".window:not([hidden])")].every((w) => !/Trip plan/.test(w.getAttribute("aria-label")))), (await page.locator(".window:not([hidden])").evaluateAll((l) => l.map((w) => w.getAttribute("aria-label")))).join(" / "));
		check("stickers are on every workspace", (await page.locator(".widget").count()) === 2);
		await page.keyboard.press("Control+Alt+Digit1");
		check("Ctrl ⌥ 1 goes to the first", await until(page, () => document.querySelector(".menubar .ws").textContent === "Trip"));

		// the look: dark, and auto following the system
		const shellFile = `${home}/Settings/Shell.shell`;
		await call(page, "file_replace", { path: shellFile, old: '"mode": "light"', new: '"mode": "dark"' });
		check("a dark look reaches the windows", await until(page, () => [...document.querySelectorAll(".window")].every((w) => w.classList.contains("dark"))));
		const themes = async () => Promise.all(page.frames().filter((f) => f !== page.mainFrame() && f.url().includes("/frame/")).map((f) => f.evaluate(() => [document.title || location.pathname, document.documentElement.dataset.theme]).catch(() => null)));
		await sleep(400);
		const darkThemes = (await themes()).filter(Boolean);
		check("and their pages, through the bridge (stickers keep their paper)", darkThemes.some((t) => t[1] === "dark") && darkThemes.some((t) => t[1] === "light"), JSON.stringify(darkThemes));
		await call(page, "file_replace", { path: shellFile, old: '"mode": "dark"', new: '"mode": "auto"' });
		check("on auto, a light system gives a light look", await until(page, () => [...document.querySelectorAll(".window")].every((w) => !w.classList.contains("dark"))));
		await page.emulateMedia({ colorScheme: "dark" });
		check("and when the system turns dark, so does the look", await until(page, () => [...document.querySelectorAll(".window")].every((w) => w.classList.contains("dark"))));
		await sleep(300);
		check("and the pages follow", (await themes()).filter(Boolean).some((t) => t[1] === "dark"));
		await shot(page, "desktop-auto-dark");
		await page.emulateMedia({ colorScheme: "light" });
		check("and light again with it", await until(page, () => [...document.querySelectorAll(".window")].every((w) => !w.classList.contains("dark"))));
		// accent and corners
		await call(page, "file_replace", { path: shellFile, old: '"accent": "#007aff"', new: '"accent": "#ff2d55"' });
		await call(page, "file_replace", { path: shellFile, old: '"corners": "soft"', new: '"corners": "round"' });
		check("the accent and the corners are the shell's state", await until(page, () => document.documentElement.style.getPropertyValue("--blue") === "#ff2d55" && document.documentElement.style.getPropertyValue("--r") === "26px"));
		await shot(page, "desktop-round-pink");

		check("nothing wrong in the console", problems.length === 0, problems.slice(0, 4).join(" | "));
		await context.close();
	}),
);
done();
