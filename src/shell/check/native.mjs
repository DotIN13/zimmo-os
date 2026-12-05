// What the shell does inside the native app, in a real browser: one window asked for alone
// (`/?window=<id>`, the page a window of the system's own shows), the desktop letting go of that
// window meanwhile and taking it back, and the menu's command reaching the app. The app itself
// (the Core inside the program, the system's window) is checked by starting it: docs/NATIVE.md.
//
//   ZIMMO_CORE_CMD=<zimmod> node check/native.mjs

import { bare, check, done, frameOf, screen, sleep, soon, until, withBrowser, withCore } from "../../apps/check-lib/lib.mjs";

await withCore({ port: 4673, scratch: "/tmp/znative" }, ({ url }) =>
	withBrowser(async (browser) => {
		const one = await screen(browser, url);
		// the app's door, stood in for: it keeps what it was asked
		await one.context.addInitScript(() => {
			if (new URLSearchParams(location.search).has("plain")) return;
			window.asked = [];
			window.__TAURI__ = { core: { invoke: async (command, args) => void window.asked.push([command, args]) } };
		});
		await bare(one);
		await one.call("file_write", { path: "/Users/ana/Documents/Out.md", content: "# Out\n\nA note in a window of its own.\n" });
		const w = await one.call("window_create", { file: "/Users/ana/Documents/Out.md", place: { x: 120, y: 60, w: 640, h: 480 } });
		await one.page.goto(url);
		await frameOf(one.page, w.id, "#note");
		await until(one.page, (id) => document.querySelector(`.window[data-id="${id}"]`)?.getAnimations().length === 0, w.id);
		await one.call("window_focus", { id: w.id });
		await sleep(300);

		// the menu's command
		await one.page.locator(".menubar .menu", { hasText: "View" }).click();
		const item = one.page.locator(".popover:not(.leaving) .item", { hasText: "Move Window to a Window of Its Own" });
		check("inside the app, the View menu offers a window of its own", (await item.count()) === 1);
		// (the menu has just opened: a press waits until it has arrived)
		await until(one.page, () => document.querySelector(".popover:not(.leaving)")?.getAnimations().length === 0);
		await item.click();
		const asked = await soon(() => one.page.evaluate(() => window.asked[0] ?? null));
		check("the app is asked for it, with the window's name and size", asked?.[0] === "window_out" && asked[1].id === w.id && asked[1].title === "Out" && asked[1].width === 640 && asked[1].height === 480, JSON.stringify(asked));
		check("and the desktop lets go of the window at once", await until(one.page, (id) => document.querySelector(`.window[data-id="${id}"]`)?.hidden === true, w.id));

		// the page that window of the system's shows
		const solo = await one.context.newPage();
		const problems = [];
		solo.on("pageerror", (e) => problems.push(e.message));
		await solo.goto(`${url}/?window=${w.id}`);
		const frame = await frameOf(solo, w.id, "#note");
		check("asked for one window, the shell draws that window alone", (await solo.locator(".solo iframe").count()) === 1 && (await solo.locator(".menubar, .dock, .composer").count()) === 0);
		check("the system's window is named after it", await until(solo, () => document.title === "Out"), await solo.title());
		check("its page has the top of the window to itself", await until(frame, () => getComputedStyle(document.documentElement).getPropertyValue("--z-strip").trim() === "0px"));
		await solo.bringToFront();
		await frame.locator("#note").click();
		await solo.keyboard.press("Meta+ArrowDown");
		await solo.keyboard.type(" Typed outside.", { delay: 8 });
		check("what is typed there reaches the file", await soon(async () => (await one.call("file_read", { path: "/Users/ana/Documents/Out.md" })).content.includes("Typed outside.")), (await one.call("file_read", { path: "/Users/ana/Documents/Out.md" })).content);
		check("the desktop keeps the window away while it is out", await one.page.evaluate((id) => document.querySelector(`.window[data-id="${id}"]`)?.hidden === true, w.id));

		// closed in ZimmoOS: the window of the system's is asked to close; left by itself: the desktop takes it back
		await solo.close();
		check("its page gone, the desktop shows the window again", await until(one.page, (id) => document.querySelector(`.window[data-id="${id}"]`)?.hidden === false, w.id, 12_000));
		const again = await one.context.newPage();
		await again.goto(`${url}/?window=${w.id}`);
		await frameOf(again, w.id, "#note");
		await one.call("window_close", { id: w.id });
		check("closed in ZimmoOS, the app is asked to close its window", await soon(() => again.evaluate((id) => window.asked.some(([c, a]) => c === "window_in" && a.id === id), w.id)));
		await again.close();

		// in a browser there is no such menu
		const plain = await one.context.newPage();
		await plain.goto(`${url}/?plain`);
		await plain.locator(".menubar .menu", { hasText: "View" }).click();
		check("in a browser the menu has no such item", (await plain.locator(".popover:not(.leaving) .item", { hasText: "Window of Its Own" }).count()) === 0 && (await plain.locator(".popover:not(.leaving) .item").count()) > 3);
		check("nothing went wrong in the pages", [...one.problems, ...problems].filter((p) => !p.includes("focus-without-user-activation")).length === 0, [...one.problems, ...problems].join(" | "));
		done();
	}),
);
