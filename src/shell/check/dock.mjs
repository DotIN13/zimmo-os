// The dock that hides, in a real browser: it comes up at its edge, stays while it is in use (the
// pointer on it, a press begun on it, something it opened), and waits a moment before it goes, as
// the Mac's hidden Dock does (Dock.tsx).
//
//   node check/dock.mjs        starts a Core on 4658 for itself, and stops it

import { call, check, done, login, mirror, openPage, shot, sleep, withBrowser, withCore } from "./lib.mjs";

const isUp = (page) => page.evaluate(() => document.documentElement.hasAttribute("data-dock-up"));
/** Whether the dock is on screen, from where it is drawn. */
const onScreen = (page) => page.evaluate(() => document.querySelector(".dock").getBoundingClientRect().top < innerHeight - 20);

await withCore({ port: 4658 }, (url) =>
	withBrowser(async (browser) => {
		const { page, context, problems } = await openPage(browser, url, { width: 1400, height: 900 });
		await login(page);
		const home = (await mirror(page)).home;
		const set = await call(page, "app_call", { app: "zimmo.shell", action: "set_dock_autohide", input: { autohide: true }, file: `${home}/Settings/Shell.shell` });
		check("the dock is set to hide", !set.error, JSON.stringify(set.error ?? ""));
		await page.mouse.move(700, 400);
		await sleep(1400);
		check("hidden, it is off the screen", !(await isUp(page)) && !(await onScreen(page)));

		await page.mouse.move(700, 870, { steps: 4 });
		await sleep(600);
		check("passing near the bottom does not bring it up", !(await isUp(page)));
		await page.mouse.move(700, 899, { steps: 2 });
		await sleep(80);
		check("it waits for the pointer to rest at the edge", !(await isUp(page)));
		await sleep(600);
		check("resting at the edge brings it up", (await isUp(page)) && (await onScreen(page)));
		await shot(page, "dock-up");

		const box = await page.locator(".dock").boundingBox();
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
		await sleep(1200);
		check("it stays while the pointer is on it", await isUp(page));
		await page.mouse.move(700, 300, { steps: 4 });
		await sleep(350);
		check("off it, it waits before it goes, so a slip does not send it away", await isUp(page));
		await sleep(900);
		check("then it goes", !(await isUp(page)));

		// something it opened holds it
		await page.mouse.move(700, 899, { steps: 2 });
		await sleep(400);
		const apps = page.locator('.dock button[aria-label="Apps"]');
		const a = await apps.boundingBox();
		await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2, { steps: 4 });
		await page.mouse.click(a.x + a.width / 2, a.y + a.height / 2);
		await sleep(300);
		await page.mouse.move(700, 300, { steps: 6 });
		await sleep(1500);
		check("it stays up while what it opened (Apps) is open", (await isUp(page)) && (await page.locator(".apps").count()) > 0);
		await page.keyboard.press("Escape");
		await sleep(1400);
		check("and goes once that closes", !(await isUp(page)));

		// a press begun on it holds it until it ends
		await page.mouse.move(700, 899, { steps: 2 });
		await sleep(400);
		const t = await page.locator(".dock button").last().boundingBox();
		await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2, { steps: 4 });
		await page.mouse.down();
		// (to over an app's window, whose page would take the release)
		await page.mouse.move(700, 300, { steps: 8 });
		await sleep(1300);
		check("a press begun on it holds it, wherever the pointer goes", await isUp(page), await page.evaluate(() => `holds "${document.documentElement.dataset.dockHolds}" pressed ${document.documentElement.hasAttribute("data-dock-pressed")}`));
		await page.mouse.up();
		await sleep(1300);
		check("and it goes after the press ends", !(await isUp(page)), await page.evaluate(() => document.documentElement.dataset.dockHolds ));

		// a window dragged to the bottom does not bring it up
		await page.mouse.move(700, 400);
		await page.mouse.down();
		await page.mouse.move(700, 899, { steps: 6 });
		await sleep(500);
		check("a press dragged to the edge does not bring it up", !(await isUp(page)));
		await page.mouse.up();

		// a window that fills the desktop: the dock and the composer step out of its way, and come back the same way
		await call(page, "app_call", { app: "zimmo.shell", action: "set_dock_autohide", input: { autohide: false }, file: `${home}/Settings/Shell.shell` });
		const desk = (await mirror(page)).desktop;
		const win = desk.windows.filter((w) => !w.minimized && w.workspace === desk.current).sort((a, b) => b.z - a.z)[0];
		await page.mouse.move(700, 400, { steps: 3 });
		const made = await call(page, "window_arrange", { id: win.id, maximized: true });
		await sleep(500);
		check("a window fills the desktop", !made.error && (await page.evaluate(() => document.documentElement.hasAttribute("data-full"))), JSON.stringify(made.error ?? win));
		await page.evaluate(() => { window.__entered = 0; addEventListener("zimmo:frame-entered", () => window.__entered++); });
		await page.mouse.move(700, 400);
		await sleep(1400);
		check("the dock steps out of its way", !(await onScreen(page)), await page.evaluate(() => document.documentElement.dataset.dockHolds));
		await page.mouse.move(700, 899, { steps: 3 });
		await sleep(450);
		check("at the edge it comes back, the composer with it", (await onScreen(page)) && (await page.evaluate(() => Number(getComputedStyle(document.querySelector(".composer-wrap")).opacity) > 0.9)), await page.evaluate(() => [document.documentElement.dataset.dockHolds, document.documentElement.hasAttribute("data-dock-up"), getComputedStyle(document.querySelector(".composer-wrap")).opacity, document.elementFromPoint(700, 899)?.className, window.__entered].join(" / ")));
		const d = await page.locator(".dock").boundingBox();
		await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2, { steps: 4 });
		await page.mouse.move(100, d.y + d.height / 2, { steps: 4 });
		await page.mouse.move(100, 400, { steps: 4 });
		await sleep(400);
		check("off it, it waits a moment there too", await onScreen(page));
		// (a hand goes on moving in the window it went to)
		for (let i = 0; i < 4; i++) (await page.mouse.move(100 + i * 30, 400 + i * 10, { steps: 2 }), await sleep(420));
		check("then it goes", !(await onScreen(page)), await page.evaluate(() => [document.documentElement.dataset.dockHolds, document.documentElement.hasAttribute("data-dock-up"), !!document.querySelector(".composer-wrap:hover"), !!document.querySelector(".composer.open"), !!document.querySelector(".composer-wrap:focus-within"), document.activeElement?.className, "entered " + window.__entered].join(" / ")));
		await call(page, "window_arrange", { id: win.id, maximized: false });

		check("nothing wrong in the console", problems.length === 0, problems.slice(0, 4).join(" | "));
		await context.close();
	}),
);
done();
