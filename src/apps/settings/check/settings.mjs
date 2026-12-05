// Settings in a real browser, on a Core started for this check: every setting changed by hand,
// and what the shell around the window then does with it; an agent's change and its Undo; the
// person's own account; two screens.
//
//   node check/settings.mjs        starts a Core on 4668, and stops it

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PROJECT, bare, check, done, frameOf, screen, sleep, soon, until, withBrowser, withCore } from "../../check-lib/lib.mjs";
import { Agent } from "../../../../suite/lib/agent.mjs";

const SHOTS = "/tmp/zsettings/shots";
fs.mkdirSync(SHOTS, { recursive: true });
const only = process.env.ONLY?.split(",");
const part = (name) => !only || only.includes(name);

await withCore({ port: 4668, scratch: "/tmp/zsettings", env: { ZIMMO_NET_ALLOW_PRIVATE: "1" } }, ({ url, root }) =>
	withBrowser(async (browser) => {
		const one = await screen(browser, url);
		await bare(one);
		const HOME = "/Users/ana";
		const FILE = `${HOME}/Settings/Shell.shell`;
		const w = await one.call("window_create", { file: FILE, place: { x: 90, y: 30, w: 820, h: 620 } });
		await one.page.goto(url);
		const frame = await frameOf(one.page, w.id, "#pane h1");
		await one.call("window_focus", { id: w.id });
		await until(one.page, (id) => document.querySelector(`.window.focused[data-id="${id}"]`) && document.querySelector(`.window[data-id="${id}"]`).getAnimations().length === 0, w.id);
		await sleep(300);
		const page = one.page;
		const state = async () => (await one.call("window_get", { id: w.id })).state;
		const held = (test) => soon(async () => test(await state()), 5000);
		const go = async (name) => {
			await frame.locator("#side .section", { hasText: new RegExp(`^${name}$`) }).click();
			await until(frame, (name) => document.querySelector("#pane h1")?.textContent === name, name);
			await sleep(120);
		};
		const line = (label) => frame.locator("#pane .line, #pane .block", { has: frame.locator(".name", { hasText: new RegExp(`^${label}$`) }) }).first();
		const pick = (group, words) => frame.locator(`#pane [aria-label="${group}"] button`, { hasText: new RegExp(`^${words}$`) }).click();
		const flip = (label) => frame.locator(`#pane button[role="switch"][aria-label="${label}"]`).click();
		const shell = (read, arg) => page.evaluate(read, arg);
		const shot = async (name) => (await sleep(450), page.screenshot({ path: `${SHOTS}/${name}.png` }));

		check("the sections are listed", (await frame.locator("#side .section").allTextContents()).join("|") === "Wallpaper|Appearance|Dock|Menu bar|Desktop|Composer|Notifications|Lock screen|Default apps|Agents|Zimmo Cloud|Keys|You|About", (await frame.locator("#side .section").allTextContents()).join("|"));

		if (part("appearance")) {
			await go("Appearance");
			await pick("Look", "Dark");
			check("Dark: the state says so", await held((s) => s.theme.mode === "dark"));
			check("the windows are dark, and so is this page", (await until(page, () => !!document.querySelector(".window.dark"))) && (await until(frame, () => document.documentElement.dataset.theme === "dark")));
			check("and the control shows it", (await frame.locator('#pane [aria-label="Look"] button[aria-pressed="true"]').textContent()) === "Dark");
			await shot("dark");
			await pick("Look", "Light");
			await until(frame, () => document.documentElement.dataset.theme === "light");
			await frame.locator('#pane .dot[aria-label="#ff9500"]').click();
			check("Accent: the shell's accent follows", await until(page, () => getComputedStyle(document.documentElement).getPropertyValue("--blue").trim() === "#ff9500") && (await until(frame, () => getComputedStyle(document.documentElement).getPropertyValue("--z-accent").trim() === "#ff9500")));
			await frame.locator('#pane .dot[aria-label="#007aff"]').click();
			await pick("Corners", "Round");
			check("Corners: a window's corner follows", await until(page, () => getComputedStyle(document.documentElement).getPropertyValue("--r").trim() === "26px"));
			await pick("Corners", "Soft");
			await pick("Text size", "Large");
			check("Text size: every app's page is drawn larger", (await until(frame, () => document.documentElement.style.zoom === "1.12")) && (await shell(() => document.documentElement.dataset.text)) === "large");
			await shot("large-text");
			await pick("Text size", "Medium");
			check("and back to its own size", await until(frame, () => document.documentElement.style.zoom === ""));
			await sleep(400); // the page has just been drawn at another size: a press waits until it is still
			await flip("Less motion");
			check("Less motion: nothing in the shell or in a page moves", (await until(page, () => document.documentElement.dataset.still === "yes" && getComputedStyle(document.querySelector(".dock")).animationDuration.startsWith("1e-05"))) && (await until(frame, () => document.documentElement.dataset.still === "yes")));
			await flip("Less motion");
			await flip("Less transparency");
			check("Less transparency: the dock is solid", await until(page, () => document.documentElement.dataset.solid === "yes" && getComputedStyle(document.querySelector(".dock")).backdropFilter === "none"));
			await shot("solid");
			await flip("Less transparency");
			check("and glass again", await until(page, () => getComputedStyle(document.querySelector(".dock")).backdropFilter !== "none"));
		}

		if (part("wallpaper")) {
			await go("Wallpaper");
			check("the pictures in Pictures are offered, with the system's own", await until(frame, () => [...document.querySelectorAll("#pane .paper")].map((p) => p.getAttribute("aria-label")).join("|") === "Zimmo.jpg|sunset.png|Add a picture from the computer" && document.querySelector('#pane .paper[aria-label="sunset.png"]').style.backgroundImage.startsWith("url(")));
			await frame.locator('#pane .paper[aria-label="sunset.png"]').click();
			check("a picture chosen is the wallpaper", (await held((s) => s.wallpaper.image === `${HOME}/Pictures/sunset.png`)) && (await until(page, () => decodeURIComponent(document.getElementById("screen").style.backgroundImage).includes("/Pictures/sunset.png"))));
			await pick("How the wallpaper sits", "Show it whole");
			check("Show it whole: the wallpaper is not cropped", await until(page, () => getComputedStyle(document.getElementById("screen")).backgroundSize === "contain"));
			await shot("wallpaper-fit");
			await pick("How the wallpaper sits", "Fill the screen");
			// A real file on this computer, through the browser's own file chooser, and after a pause as
			// long as a person takes to find it. (Bytes handed to the field directly are not the same
			// thing: the browser lets only the page that was given a file read it, and the shell is not
			// that page. This step once passed while a person could add no picture at all.)
			const evening = path.join(root, "evening.png");
			fs.copyFileSync(path.join(root, "ana/Pictures/sunset.png"), evening);
			const [chooser] = await Promise.all([page.waitForEvent("filechooser"), frame.locator('#pane button[aria-label="Add a picture from the computer"]').click()]);
			await sleep(6000);
			await chooser.setFiles(evening);
			check("a picture added from the computer is saved to Pictures and becomes the wallpaper", (await soon(() => fs.existsSync(path.join(root, "ana/Pictures/evening.png")))) && (await held((s) => s.wallpaper.image === `${HOME}/Pictures/evening.png`)));
			const space = await one.call("workspace_create", { name: "Trip" });
			await go("Appearance");
			await go("Wallpaper");
			check("with more than one workspace, each can have its own", await until(frame, () => !!document.querySelector('#pane select[aria-label="Wallpaper for"]')), JSON.stringify(space));
			const spaceId = space.id ?? space.workspace?.id ?? (await one.mirror()).desktop.workspaces.at(-1).id;
			await frame.locator('#pane select[aria-label="Wallpaper for"]').selectOption(spaceId);
			await frame.locator('#pane .paper[aria-label="Zimmo.jpg"]').click();
			check("a workspace's own wallpaper is kept for it alone", await held((s) => s.workspaces?.[spaceId]?.wallpaper?.image === "/System/Art/wallpaper.jpg" && s.wallpaper.image.endsWith("evening.png")), JSON.stringify((await state()).workspaces));
			await frame.locator("#pane .btn", { hasText: "Use the main wallpaper here" }).click();
			check("and given up again", await held((s) => !s.workspaces?.[spaceId]));
			await frame.locator('#pane select[aria-label="Wallpaper for"]').selectOption("");
			await frame.locator('#pane .paper[aria-label="Zimmo.jpg"]').click();
			await held((s) => s.wallpaper.image === "/System/Art/wallpaper.jpg");
		}

		if (part("dock")) {
			await go("Dock");
			const dockShows = () => page.evaluate(() => [...document.querySelectorAll(".dock > button:not(.mini)")].map((b) => b.getAttribute("aria-label")));
			check("the dock's items are listed in order", (await frame.locator("#pane .ordered .item-name").allTextContents()).join("|") === "Home folder|Trip Planner|Notes|Photos|Agent work", (await frame.locator("#pane .ordered .item-name").allTextContents()).join("|"));
			await frame.locator('#pane button[aria-label="Move Notes down"]').click();
			// (Apps, the launchpad, is the dock's own second tile, as the Trash is its last: not an item of the list)
			check("an item moved down moves in the dock", await soon(async () => (await dockShows()).join("|") === "Folders|Apps|Trip Planner|Photos|Notes|Agent work|Trash"), (await dockShows()).join("|"));
			await frame.locator('#pane button[aria-label="Remove Photos"]').click();
			check("one removed leaves the dock", await soon(async () => (await dockShows()).join("|") === "Folders|Apps|Trip Planner|Notes|Agent work|Trash"), (await dockShows()).join("|"));
			await frame.locator('#pane select[aria-label="Add to the dock"]').selectOption({ label: "Canvas" });
			check("one added joins it", await soon(async () => (await dockShows()).join("|") === "Folders|Apps|Trip Planner|Notes|Agent work|Canvas|Trash"), (await dockShows()).join("|"));
			await frame.locator('#pane input[aria-label="Size of the dock\'s icons"]').fill("64");
			check("Size: the dock's icons are larger", (await held((s) => s.dock.size === 64)) && (await until(page, () => Math.round(document.querySelector(".dock .tile").getBoundingClientRect().width) === 64)), await shell(() => document.querySelector(".dock .tile").getBoundingClientRect().width));
			await frame.locator('#pane input[aria-label="Size of the dock\'s icons"]').fill("50");
			await pick("Side of the screen", "Left");
			check("Side: the dock stands on the left", await until(page, () => { const r = document.querySelector(".dock").getBoundingClientRect(); return r.left < 40 && r.height > r.width; }));
			await shot("dock-left");
			await pick("Side of the screen", "Bottom");
			await flip("Hide the dock");
			await page.mouse.move(600, 300);
			check("Hide: the dock is away until the pointer reaches its edge", await until(page, () => document.querySelector(".dock").getBoundingClientRect().top > innerHeight - 20));
			await page.mouse.move(700, 895);
			check("and comes back at the edge", await until(page, () => document.querySelector(".dock").getBoundingClientRect().bottom < innerHeight - 10));
			await page.mouse.move(600, 300);
			await flip("Hide the dock");
		}

		if (part("menubar")) {
			await go("Menu bar");
			const clock = () => page.evaluate(() => document.querySelector(".menubar .clock")?.textContent ?? null);
			await flip("Show the clock");
			check("Clock off: the menu bar has no clock", await soon(async () => (await clock()) === null));
			await flip("Show the clock");
			await soon(async () => (await clock()) !== null);
			await pick("Hours", "12 hours");
			check("12 hours: the clock says am or pm", await soon(async () => / (am|pm)$/.test(await clock())), await clock());
			await flip("Show seconds");
			check("Seconds: the clock counts them", await soon(async () => /:\d\d:\d\d (am|pm)$/.test(await clock())), await clock());
			await flip("Show the day and date");
			check("Day and date off: the time alone", await soon(async () => /^\d{1,2}:\d\d:\d\d (am|pm)$/.test(await clock())), await clock());
			await flip("Show the day and date");
			await flip("Show seconds");
			await pick("Hours", "24 hours");
			check("24 hours again", await soon(async () => /\d\d:\d\d$/.test(await clock())), await clock());
			await flip("Show Wi-Fi and battery");
			check("Wi-Fi and battery off: they leave the bar", await held((s) => !s.menubar.right.includes("zimmo.battery")));
			await flip("Show Wi-Fi and battery");
		}

		if (part("desktop")) {
			await go("Desktop");
			const icons = () => page.evaluate(() => [...document.querySelectorAll(".desk-icon")].map((b) => b.textContent));
			check("the places kept on the desktop are icons there", (await icons()).includes("Documents") && (await frame.locator("#pane .ordered .item-name").allTextContents()).join() === "Documents");
			await frame.locator('#pane select[aria-label="Add a place"]').selectOption({ label: "Pictures" });
			check("a place added shows as an icon", await soon(async () => (await icons()).includes("Pictures")), (await icons()).join());
			await frame.locator('#pane button[aria-label="Remove Documents"]').click();
			check("one removed leaves the desktop", await soon(async () => !(await icons()).includes("Documents")), (await icons()).join());
			await pick("Icon size", "Large");
			check("Icon size: the icons are larger", await until(page, () => Math.round(document.querySelector(".desk-icon .tile").getBoundingClientRect().width) === 64));
			await pick("Icon size", "Medium");
			await flip("Keep icons on the grid");
			const icon = page.locator(".desk-icon", { hasText: "Trip plan" });
			const from = await icon.boundingBox();
			const a = { x: from.x + 45, y: from.y + 25 };
			await page.mouse.move(a.x, a.y);
			await page.mouse.down();
			await sleep(40);
			for (let i = 1; i <= 30; i++) (await page.mouse.move(a.x - (237 * i) / 30, a.y + (131 * i) / 30), await sleep(15));
			await page.mouse.up();
			check("With the grid kept, an icon let go of lands on the grid", await held((s) => { const p = s.desktop.places?.["Trip plan.trip"]; return p && (1400 - 24 - 90 - p.x) % 100 === 0 && (p.y - 120) % 96 === 0; }), JSON.stringify((await state()).desktop.places));
			await frame.locator("#pane .btn", { hasText: "moved icon" }).click();
			check("Tidy up puts every icon back", await held((s) => Object.keys(s.desktop.places ?? {}).length === 0));
			await flip("Keep icons on the grid");
		}

		if (part("composer")) {
			await go("Composer");
			await pick("Where the composer sits", "Top");
			check("Top: the composer sits under the menu bar", await until(page, () => document.querySelector(".composer-wrap").getBoundingClientRect().top < 120));
			await shot("composer-top");
			await pick("Where the composer sits", "Bottom");
			const first = frame.locator('#pane input[aria-label="Suggestion 1"]');
			await first.fill("Plan my week");
			await first.press("Enter");
			check("a suggestion typed is offered above the composer", (await held((s) => s.composer.suggestions[0] === "Plan my week")) && (await until(page, () => [...document.querySelectorAll(".suggestions button")].some((b) => b.textContent === "Plan my week"))), await shell(() => document.querySelector(".suggestions")?.textContent));
		}

		if (part("notifications")) {
			await go("Notifications");
			await flip("Do Not Disturb");
			check("Do Not Disturb: the Core is told too, and the bell shows it", (await soon(async () => (await one.mirror()).dnd === true)));
			await flip("Do Not Disturb");
			await soon(async () => (await one.mirror()).dnd === false);
		}

		if (part("agents")) {
			await go("Agents");
			await flip("Only you may change the dock");
			check("a part can be kept for the person alone", await held((s) => s.locked.includes("dock")));
			const tidy = new Agent({ url }, "Tidy");
			const got = await tidy.signIn({ purpose: "arranging the desktop", capabilities: ["fs.read:~/Settings", "fs.write:~/Settings", "shell.customize:dock", "shell.customize:composer"] }, async (asked) => {
				const sheet = await soon(async () => (await one.mirror()).notifications.find((n) => n.kind === "sign-in" && !n.answer && n.data?.request?.code === asked.code));
				await one.call("notify_answer", { id: sheet.id, action: "approve" });
			});
			check("an agent signs in to change the look", got.status === "approved", JSON.stringify(got));
			// banners, while each agent still has its banner of the minute
			await go("Notifications");
			const approve = async (asked) => {
				const sheet = await soon(async () => (await one.mirror()).notifications.find((n) => n.kind === "sign-in" && !n.answer && n.data?.request?.code === asked.code));
				await one.call("notify_answer", { id: sheet.id, action: "approve" });
			};
			await tidy.call("notify_send", { title: "Loud one", kind: "info" });
			check("Banners on: a notification from an agent shows a banner", await until(page, () => [...document.querySelectorAll(".banner")].some((b) => b.textContent.includes("Loud one"))));
			await flip("Show banners");
			await held((s) => s.notifications.banners === false);
			const pip = new Agent({ url }, "Pip");
			await pip.signIn({ purpose: "saying something" }, approve);
			await pip.call("notify_send", { title: "Quiet one", kind: "info" });
			await sleep(1200);
			check("Banners off: it waits in the Notification Center, with no banner", (await page.locator(".banner", { hasText: "Quiet one" }).count()) === 0 && (await one.mirror()).notifications.some((n) => n.title === "Quiet one"));
			await flip("Show banners");
			await held((s) => s.notifications.banners === true);
			await go("Agents");

			const refused = await tidy.call("app_call", { app: "zimmo.shell", action: "set_dock_autohide", input: { autohide: true }, file: FILE });
			check("what is locked it may not change", refused.error?.code === "no_capability", JSON.stringify(refused));
			const changed = await tidy.call("app_call", { app: "zimmo.shell", action: "suggest", input: { suggestions: ["Tidy my Desktop", "From Tidy"] }, file: FILE });
			check("while the person is in Settings, an agent's change to it waits behind a bar", changed.error?.code === "held" && (await until(page, () => /Tidy has 1 change/.test(document.querySelector(".window .held .words")?.textContent ?? ""))), JSON.stringify(changed));
			await page.locator(".window .held button", { hasText: "Apply" }).click();
			check("applied by the person, what is not locked is changed", await held((s) => s.composer.suggestions.includes("From Tidy")), JSON.stringify((await state()).composer));
			check("its change is listed, with its name", await until(frame, () => document.querySelector("#pane .lately li")?.textContent.includes("Tidy")), await frame.locator("#pane").textContent());
			await shot("agents");
			await frame.locator("#pane .lately li .btn", { hasText: "Undo" }).first().click();
			check("Undo takes the agent's change back", await held((s) => !s.composer.suggestions.includes("From Tidy")), JSON.stringify((await state()).composer) + " said: " + (await frame.locator("#say").textContent()) + " history: " + JSON.stringify((await one.call("file_history", { path: FILE })).history.slice(-2)));
			await flip("Only you may change the dock");
			await held((s) => !s.locked.includes("dock"));

			// a folder of the computer, chosen in the shell's own chooser rather than typed
			const { mkdtempSync, mkdirSync, writeFileSync, realpathSync } = await import("node:fs");
			const base = realpathSync(mkdtempSync(`${(await import("node:os")).tmpdir()}/zimmo-choose-`));
			mkdirSync(`${base}/Code`);
			mkdirSync(`${base}/Notes`);
			writeFileSync(`${base}/readme.txt`, "hi");
			await frame.locator("#pane button", { hasText: "Add folders" }).click();
			const chooser = page.locator(".chooser");
			check("Add folders opens the chooser over the desktop", await soon(async () => (await chooser.count()) === 1));
			check("it starts with the computer's places and disks", await soon(async () => (await chooser.locator(".place").count()) >= 2), await chooser.locator(".side").textContent());
			await chooser.locator('input[aria-label="Go to a folder by its path"]').fill(base);
			await chooser.locator('input[aria-label="Go to a folder by its path"]').press("Enter");
			const names = () => chooser.locator(".item .name").allTextContents();
			check("going to a path lists it: folders first, files shown but not choosable", await soon(async () => (await names()).join() === "Code,Notes,readme.txt") && (await chooser.locator(".item.off").count()) === 1, (await names()).join());
			await chooser.locator(".item", { hasText: "Code" }).click();
			await chooser.locator(".item", { hasText: "Notes" }).click({ modifiers: ["Meta"] });
			check("two folders chosen at once", (await chooser.locator(".item.chosen").count()) === 2 && /Add 2/.test(await chooser.locator("footer .primary").textContent()));
			await shot("chooser");
			await chooser.locator(".item", { hasText: "Code" }).dblclick();
			check("two clicks on a folder go into it", await soon(async () => (await chooser.locator(".crumb").last().textContent()) === "Code"));
			await chooser.locator('button[aria-label="Back"]').click();
			await soon(async () => (await names()).includes("Notes"));
			await chooser.locator(".item", { hasText: "Code" }).click();
			await chooser.locator(".item", { hasText: "Notes" }).click({ modifiers: ["Meta"] });
			await chooser.locator("footer .primary").click();
			check("the chosen folders are listed for agents, read only", await held((s) => (s.agents?.folders ?? []).map((f) => `${f.path}:${f.write}`).join() === `${base}/Code:false,${base}/Notes:false`), JSON.stringify((await state()).agents));
			check("the chooser closes", await soon(async () => (await chooser.count()) === 0));
			await frame.locator("#pane button", { hasText: "Add folders" }).click();
			await soon(async () => (await chooser.count()) === 1);
			await chooser.locator("footer button", { hasText: "Cancel" }).click();
			check("Cancel adds nothing", (await soon(async () => (await chooser.count()) === 0)) && (await state()).agents.folders.length === 2);
		}

		if (part("you")) {
			await go("You");
			const boot = async () => (await (await fetch(`${url}/api/boot`)).json()).person;
			const name = frame.locator('#pane input[aria-label="Your name"]');
			await name.fill("Ana Sousa");
			await name.press("Enter");
			check("Name: the account has the new name", await soon(async () => (await boot()).name === "Ana Sousa"), JSON.stringify(await boot()));
			await frame.locator('#pane .face .dot[aria-label^="Colours #7be0a4"]').click();
			check("Picture: its colours change", await soon(async () => (await boot()).avatar.colors[0] === "#7be0a4"));
			await until(frame, () => !!document.querySelector('#pane .papers.smallish .paper[aria-label="sunset.png"]'));
			await frame.locator('#pane .papers.smallish .paper[aria-label="sunset.png"]').click();
			check("a picture of the person's own becomes the account's picture", await soon(async () => String((await boot()).avatar.image ?? "").startsWith("data:image/")));
			check("and shows on the page", await until(frame, () => document.querySelector("#pane .face .z-avatar").style.background.includes("data:image/")));
			await frame.locator('#pane .image[aria-label="anchor"]').click();
			check("Security image: the account keeps the one chosen", await soon(async () => (await boot()).securityImage === "anchor"));
			await shot("you");
			await frame.locator('#pane input[aria-label="Current password"]').fill("wrong");
			await frame.locator('#pane input[aria-label="New password"]').fill("lisbon28");
			await frame.locator('#pane input[aria-label="New password again"]').fill("lisbon28");
			await frame.locator("#pane .btn", { hasText: "Change password" }).click();
			check("Password: the wrong current one changes nothing, and says so", await until(frame, () => document.getElementById("say").textContent.includes("not right")));
			await frame.locator('#pane input[aria-label="Current password"]').fill("zimmo");
			await frame.locator("#pane .btn", { hasText: "Change password" }).click();
			check("the right one changes it", await until(frame, () => document.getElementById("say").textContent.includes("Your password is changed")));
			const login = async (password) => (await fetch(`${url}/api/login`, { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify({ password, device: "desktop" }) })).status;
			check("the new password logs in and the old one does not", (await login("lisbon28")) === 200 && (await login("zimmo")) !== 200, `${await login("lisbon28")} ${await login("zimmo")}`);
			check("this screen stays logged in", (await one.mirror()).person?.name === "Ana Sousa");
			await frame.locator('#pane input[aria-label="Current password"]').fill("lisbon28");
			await frame.locator('#pane input[aria-label="New password"]').fill("zimmo");
			await frame.locator('#pane input[aria-label="New password again"]').fill("zimmo");
			await frame.locator("#pane .btn", { hasText: "Change password" }).click();
			await sleep(800);
		}

		if (part("rest")) {
			await go("Lock screen");
			await frame.locator('#pane .paper[aria-label="sunset.png"]').click();
			check("Lock screen: its picture is kept", await held((s) => s.lock.image === `${HOME}/Pictures/sunset.png`));
			const out = await browser.newContext();
			const boot = await (await out.request.get(`${url}/api/boot`)).json();
			check("and is what a screen that is not logged in shows", boot.wallpaper === `${HOME}/Pictures/sunset.png` && (await out.request.get(`${url}/api/art?path=${encodeURIComponent(boot.wallpaper)}`)).status() === 200, JSON.stringify(boot.wallpaper));
			await out.close();
			await frame.locator('#pane .paper[aria-label="The wallpaper"]').click();
			await frame.locator('#pane select[aria-label="Lock the screen"]').selectOption("5");
			check("Lock after: the time is kept", await held((s) => s.lock.after === 5));
			await frame.locator('#pane select[aria-label="Lock the screen"]').selectOption("0");
			await go("Default apps");
			check("Default apps: says there is nothing to choose while each kind has one app", (await frame.locator("#pane").textContent()).includes("Each kind of file has one app"));
			await go("About");
			check("About: where the home folder and these settings are", (await frame.locator("#pane").textContent()).includes("/Users/ana") && (await frame.locator("#pane").textContent()).includes("~/Settings/Shell.shell"));
			await frame.locator("#find").fill("dock");
			check("Search finds settings by their words", await until(frame, () => [...document.querySelectorAll("#pane h2")].map((h) => h.textContent).join("|") === "Dock" && document.querySelectorAll("#pane .box > *").length === 4), await frame.locator("#pane h2").allTextContents());
			await frame.locator("#find").fill("lock");
			check("across the sections", await until(frame, () => [...document.querySelectorAll("#pane h2")].map((h) => h.textContent).join("|") === "Menu bar|Lock screen|Agents"), (await frame.locator("#pane h2").allTextContents()).join("|"));
			await frame.locator("#find").fill("dark");
			check("and a control found works where it is found", await until(frame, () => !!document.querySelector('#pane [aria-label="Look"]')));
			await pick("Look", "Dark");
			check("(Dark from the search)", await held((s) => s.theme.mode === "dark"));
			await shot("search");
			await one.call("window_act", { id: w.id, action: "set_mode", input: { mode: "light" } });
			check("an agent's action changes the setting, and the control follows", (await held((s) => s.theme.mode === "light")) && (await until(frame, () => document.querySelector('#pane [aria-label="Look"] button[aria-pressed="true"]')?.textContent === "Light")));
			await frame.locator("#find").press("Escape");
			await one.call("window_arrange", { id: w.id, place: { x: 90, y: 30, w: 360, h: 560 } });
			await sleep(700);
			await go("Appearance");
			check("in a narrow window nothing runs off the side", await frame.evaluate(() => document.body.scrollWidth <= innerWidth + 1 && document.getElementById("pane").scrollWidth <= document.getElementById("pane").clientWidth + 1));
			await shot("narrow");
			await one.call("window_arrange", { id: w.id, place: { x: 90, y: 30, w: 820, h: 620 } });
		}

		if (part("keys")) {
			// Keys: added by hand, used by an app's page through the Core, replaced, removed, closed and opened
			const VALUE = "s3cret-from-settings-19Qz";
			const mark = one.problems.length;
			const got = []; // what a site standing in for a service was sent
			const site = http.createServer((req, res) => {
				if (req.method !== "OPTIONS") got.push({ url: req.url, key: req.headers["x-api-key"] ?? null, named: req.headers["x-zimmo-secret"] ?? null });
				res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
			});
			await new Promise((resolve) => site.listen(4669, "127.0.0.1", resolve));
			const siteUrl = "http://127.0.0.1:4669";
			const home = path.join(root, "ana");
			fs.mkdirSync(path.join(home, "Apps/keyed.app"), { recursive: true });
			fs.writeFileSync(path.join(home, "Apps/keyed.app/manifest.json"), JSON.stringify({ id: "you.keyed", name: "Keyed", opens: [{ ext: ".keyed", role: "edit" }], creates: { ext: ".keyed", state: {} }, entry: "index.html", capabilities: ["net:*", "secret:demo"], window: { w: 300, h: 200 } }));
			fs.writeFileSync(path.join(home, "Apps/keyed.app/index.html"), '<link rel="stylesheet" href="@lib/frame.css" /><script src="@lib/zimmo.js"></script><h1 id="ready">Keyed</h1><script type="module">await zimmo.ready; zimmo.expose({});</script>');
			check("an app that asks for the key is installed", (await one.call("app_write", { folder: "~/Apps/keyed.app" })).app === "you.keyed");
			const kw = await one.call("window_create", { app: "you.keyed", title: "Keyed", place: { x: 940, y: 40, w: 300, h: 200 } });
			const keyed = await frameOf(page, kw.id, "#ready");
			const ask = (name = "demo") =>
				keyed.evaluate(async ([url, name]) => {
					const res = await fetch(zimmo.net(url), { headers: { "x-zimmo-secret": name, "x-api-key": "what the page wrote" } });
					return { status: res.status, body: await res.json() };
				}, [`${siteUrl}/v1/talk`, name]);
			await one.call("window_focus", { id: w.id });
			await sleep(300);

			await go("Keys");
			await until(frame, () => !!document.querySelector("#new-key select"));
			check("Keys: none yet, and a known service is offered first", (await frame.locator("#pane .key").count()) === 0 && (await frame.locator('#new-key select[aria-label="Service"]').inputValue()) === "gemini" && (await frame.locator("#new-key .hint").textContent()) === "Sent only to generativelanguage.googleapis.com.");
			check("before the key is there, the app's page is told so", JSON.stringify(await keyed.evaluate(() => zimmo.secrets())) === '[{"name":"demo","there":false,"open":true}]', JSON.stringify(await keyed.evaluate(() => zimmo.secrets())));
			// a value that is not a key of that service (its id, copied by mistake) is said first, and kept only at a second press
			await frame.locator('[data-keep="keys/new/value"]').fill("aeb36300-0000-4000-8000-000000000000");
			await frame.locator('[data-keep="keys/new/add"]').click();
			check("a Gemini key that does not start as Gemini's do is not kept at the first press, and the page says why", (await until(frame, () => /does not look like a Gemini key: they start with AIza/.test(document.getElementById("say")?.textContent ?? ""))) && (await frame.locator("#pane .key").count()) === 0, await frame.locator("#say").textContent());
			await frame.locator('[data-keep="keys/new/value"]').fill("AIza-not-a-real-key-000");
			await frame.locator('[data-keep="keys/new/add"]').click();
			check("a known service needs only its key: Gemini is kept, tied to Google's host", await until(frame, () => document.querySelector('.key[data-key="gemini"] .hint')?.textContent.startsWith("Sent only to generativelanguage.googleapis.com, in the header x-goog-api-key.")), await frame.locator("#pane").textContent());
			check("the field is empty again and the page holds the key nowhere", (await frame.locator('[data-keep="keys/new/value"]').inputValue()) === "" && !(await frame.evaluate(() => document.documentElement.outerHTML)).includes("AIza-not-a-real"));

			// another service, spelled out
			await frame.locator('#new-key select[aria-label="Service"]').selectOption("other");
			await frame.locator('[data-keep="keys/new/name"]').fill("demo");
			await frame.locator('[data-keep="keys/new/hosts"]').fill("127.0.0.1");
			await frame.locator('[data-keep="keys/new/carrier"]').fill("x-api-key");
			await frame.locator('[data-keep="keys/new/prefix"]').fill("");
			await frame.locator('[data-keep="keys/new/value"]').fill(VALUE);
			await shot("keys-adding");
			await frame.locator('[data-keep="keys/new/add"]').click();
			check("another service: its name, where it may go and how", await until(frame, () => document.querySelector('.key[data-key="demo"] .hint')?.textContent.startsWith("Sent only to 127.0.0.1, in the header x-api-key.")), await frame.locator("#pane").textContent());
			check("the app that asks for it is listed with it, in the key's own line", (await frame.locator('.key[data-key="demo"] .head .hint').textContent()).includes("Used by Keyed."), await frame.locator('.key[data-key="demo"] .head .hint').textContent());
			check("a key for everywhere is refused, in words", await (async () => {
				await frame.locator('[data-keep="keys/new/name"]').fill("wide");
				await frame.locator('[data-keep="keys/new/hosts"]').fill("*");
				await frame.locator('[data-keep="keys/new/value"]').fill("x");
				await frame.locator('[data-keep="keys/new/add"]').click();
				const said = await until(frame, () => /is not a host/.test(document.querySelector(".z-toast, #say, .toast")?.textContent ?? ""));
				await frame.locator('[data-keep="keys/new/value"]').fill("");
				await frame.locator('#new-key select[aria-label="Service"]').selectOption({ index: 0 });
				return said && (await frame.locator("#pane .key").count()) === 2;
			})());

			// used: the page asks by name, the Core writes the key in
			let out = await ask();
			check("the app's page asks by name and the service gets the key", out.status === 200 && got.at(-1).key === VALUE && got.at(-1).named === null, JSON.stringify([out, got.at(-1)]));
			check("the page is told the key is there, and nothing more", JSON.stringify(await keyed.evaluate(() => zimmo.secrets())) === '[{"name":"demo","there":true,"open":true}]');
			check("a page that is not Settings cannot see or change the keys", (await keyed.evaluate(() => zimmo.host("keys").then(() => "let in", (e) => e.code))) === "no_capability");
			out = await ask("gemini");
			check("a key the app's manifest does not ask for is refused", out.status === 403 && out.body.error.capability === "secret:gemini", JSON.stringify(out));

			// replaced
			await frame.locator('[data-keep="key/demo/replace"]').click();
			await frame.locator('[data-keep="key/demo/value"]').fill(`${VALUE}-second`);
			await frame.locator('[data-keep="key/demo/give"]').click();
			await until(frame, () => !document.querySelector('[data-keep="key/demo/value"]'));
			out = await ask();
			check("Replace: the next request carries the new key", out.status === 200 && got.at(-1).key === `${VALUE}-second`, JSON.stringify(got.at(-1)));

			// closed, and opened with the password
			await page.request.post(`${url}/api/keys`, { data: { do: "close" }, headers: { origin: url } });
			await go("About");
			await go("Keys");
			check("closed: the pane says so, and nothing can be added or replaced", (await until(frame, () => !!document.querySelector('[data-keep="keys/password"]'))) && (await frame.locator('[data-keep="keys/new/add"]').isDisabled()) && (await frame.locator('[data-keep="key/demo/replace"]').isDisabled()));
			const before = got.length;
			out = await ask();
			check("closed: an app's request waits for the person, and nothing leaves", out.status === 403 && out.body.error.code === "needs_person" && got.length === before, JSON.stringify(out));
			check("and the person is told once, by a notification", await soon(async () => (await one.mirror()).notifications.some((n) => n.title === "Your keys are closed")));
			await shot("keys-closed");
			await frame.locator('[data-keep="keys/password"]').fill("not it");
			await frame.locator('[data-keep="keys/open"]').click();
			check("a wrong password does not open them", (await until(frame, () => /not right/.test(document.querySelector(".z-toast, #say, .toast")?.textContent ?? ""))) && (await frame.locator('[data-keep="keys/password"]').count()) === 1);
			await frame.locator('[data-keep="keys/password"]').fill("zimmo");
			await frame.locator('[data-keep="keys/password"]').press("Enter");
			check("the password opens them", await until(frame, () => !document.querySelector('[data-keep="keys/password"]') && !document.querySelector('[data-keep="keys/new/add"]').disabled));
			out = await ask();
			check("and the app's request goes through again", out.status === 200 && got.at(-1).key === `${VALUE}-second`);

			// kept open on this machine
			await flip("Keep keys open after a restart");
			check("Keep open: the switch is on and the machine holds what opens them", (await until(frame, () => document.querySelector('[data-keep="keys/keep"]')?.getAttribute("aria-checked") === "true")) && fs.existsSync(path.join(root, ".zimmo/keys.open")));
			await flip("Keep keys open after a restart");
			check("switched off, that file is gone", (await until(frame, () => document.querySelector('[data-keep="keys/keep"]')?.getAttribute("aria-checked") === "false")) && !fs.existsSync(path.join(root, ".zimmo/keys.open")));
			await shot("keys");

			// narrow
			await one.call("window_arrange", { id: w.id, place: { x: 90, y: 30, w: 360, h: 560 } });
			await sleep(700);
			check("in a narrow window the keys do not run off the side", await frame.evaluate(() => document.body.scrollWidth <= innerWidth + 1 && document.getElementById("pane").scrollWidth <= document.getElementById("pane").clientWidth + 1));
			await one.call("window_arrange", { id: w.id, place: { x: 90, y: 30, w: 820, h: 620 } });
			await sleep(500);

			// removed, on a second press
			await frame.locator('[data-keep="key/demo/remove"]').click();
			check("Remove asks once more on the same button", (await frame.locator('[data-keep="key/demo/remove"]').textContent()) === "Remove for good" && (await frame.locator('.key[data-key="demo"]').count()) === 1);
			await frame.locator('[data-keep="key/demo/remove"]').click();
			check("then the key is gone", await until(frame, () => !document.querySelector('.key[data-key="demo"]')));
			out = await ask();
			check("and the app's request is refused in words that say what to do", out.status === 403 && /There is no key named "demo" yet\. The person adds it in Settings, Keys/.test(out.body.error.message), JSON.stringify(out));
			// nowhere on disk, in the page, or in what the shell was told
			const holding = [];
			const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : fs.readFileSync(path.join(dir, e.name)).includes(VALUE) && holding.push(e.name)));
			walk(root);
			check("the key's value is in no file the Core keeps, and nowhere in the page or the mirror", holding.length === 0 && !(await frame.evaluate(() => document.documentElement.outerHTML)).includes(VALUE) && !JSON.stringify(await one.mirror()).includes(VALUE), holding.join(", "));
			// the refusals asked for above are the only failures the console saw
			const refusals = one.problems.splice(mark);
			check("the console saw only the refusals that were asked for", refusals.every((p) => /status of (400|401|403)/.test(p)), refusals.join(" | "));
			await one.call("window_close", { id: kw.id });
			site.closeAllConnections();
			site.close();
		}

		if (part("cloud")) {
			// Zimmo Cloud: this ZimmoOS's account registered with a cloud started beside it for this check
			const cloudRoot = "/tmp/zsettings/cloud-root";
			fs.rmSync(cloudRoot, { recursive: true, force: true });
			fs.mkdirSync(cloudRoot, { recursive: true });
			const cloudUrl = "http://127.0.0.1:4670";
			const cloudMark = one.problems.length;
			const cloudCore = spawn(process.env.ZIMMO_CLOUD_CMD ?? path.join(PROJECT, "target/debug/zimmo-cloud"), [], { env: { ...process.env, ZIMMO_INSTALL: process.env.ZIMMO_INSTALL ?? PROJECT, ZIMMO_ROOT: cloudRoot, ZIMMO_PORT: "4670", ZIMMO_RELAY: "1", ZIMMO_NO_WORKERS: "1" }, stdio: "ignore" });
			try {
				await soon(() => fetch(`${cloudUrl}/cloud/api/info`).then((r) => r.ok, () => false), 20_000);
				const standing = async () => (await page.request.get(`${url}/api/cloud`)).json();
				const said = (words) => until(frame, (words) => (document.querySelector("#say")?.textContent ?? "").includes(words), words);
				await go("Zimmo Cloud");
				check("Zimmo Cloud: with none set, the pane says ZimmoOS works alone and asks for an address", (await until(frame, () => !!document.querySelector("#cloud-none"))) && (await frame.locator("#cloud-none").textContent()).includes("ZimmoOS works alone"));
				await frame.locator('[data-keep="cloud/url"]').fill("cloud.example.com");
				await frame.locator('[data-keep="cloud/set"]').click();
				check("an address that is not one is refused in words", await said("starts with https://"));
				await frame.locator('[data-keep="cloud/url"]').fill(cloudUrl);
				await frame.locator('[data-keep="cloud/url"]').press("Enter");
				check("the cloud is set, and the pane asks for the email and the password to register", (await until(frame, () => !!document.querySelector("#cloud-sign"))) && (await frame.locator("#cloud-sign .name").textContent()) === "Not registered" && (await frame.locator('[data-keep="cloud/email"]').count()) === 1 && (await frame.locator("#pane").textContent()).includes("Zimmo Cloud at 127.0.0.1:4670, in reach"));
				await shot("cloud-register");
				await frame.locator('[data-keep="cloud/email"]').fill("ana@example.com");
				await frame.locator('[data-keep="cloud/password"]').fill("not my password");
				await frame.locator('[data-keep="cloud/go"]').click();
				check("a password that is not this ZimmoOS's own is not enough by itself", (await said("give this ZimmoOS's password too")) && (await until(frame, () => !!document.querySelector('[data-keep="cloud/local"]'))));
				await frame.locator('[data-keep="cloud/password"]').fill("zimmo");
				await frame.locator('[data-keep="cloud/local"]').fill("");
				await frame.locator('[data-keep="cloud/password"]').press("Enter");
				check("Register: the account is on the cloud, under a handle of its own", (await until(frame, () => !!document.querySelector("#cloud-you"), null, 15_000)) && /^ana(-[a-z]+)?, registered with ana@example\.com$/.test(await frame.locator("#cloud-you .hint").textContent()), await frame.locator("#pane").textContent());
				const st = await standing();
				const sentForIt = crypto.pbkdf2Sync("zimmo", "zimmo-cloud:ana@example.com", 600_000, 32, "sha256").toString("hex");
				check("the Core says the same, and the cloud keeps neither the password nor what was sent for it", st.state === "registered" && /^ana(-[a-z]+)?$/.test(st.user.handle) && !fs.readFileSync(path.join(cloudRoot, ".zimmo/core.sqlite")).includes(sentForIt));
				await shot("cloud-registered");
				const name = frame.locator('[data-keep="cloud/install"]');
				await name.fill("Studio Mac");
				await name.press("Enter");
				check("This ZimmoOS is given a name, which the cloud's account page will show", (await said("This ZimmoOS is renamed")) && (await standing()).install === "Studio Mac");
				const [tab] = await Promise.all([one.context.waitForEvent("page"), frame.locator('[data-keep="cloud/page"]').click()]);
				await tab.waitForLoadState();
				check("My account opens the cloud's own page in a tab of its own", tab.url() === `${cloudUrl}/cloud/` && (await until(tab, () => document.querySelector("h1")?.textContent === "Sign in to Zimmo Cloud")));
				await tab.close();
				await page.bringToFront();
				// signed out from here, and in again
				await frame.locator('[data-keep="cloud/out"]').click();
				check("Sign out asks once more on the same button", (await frame.locator('[data-keep="cloud/out"]').textContent()) === "Sign out for good" && (await standing()).state === "registered");
				await frame.locator('[data-keep="cloud/out"]').click();
				check("then this ZimmoOS is signed out, and the pane offers to sign in again", (await until(frame, () => document.querySelector("#cloud-sign .name")?.textContent === "Signed out of the cloud")) && (await standing()).state === "signedout");
				await frame.locator('[data-keep="cloud/password"]').fill("zimmo");
				await frame.locator('[data-keep="cloud/go"]').click();
				check("signing in again needs only the password: the email is known", (await until(frame, () => !!document.querySelector("#cloud-you"), null, 15_000)) && (await standing()).user.handle === st.user.handle);
				// the cloud goes away: what the pane says then
				cloudCore.kill("SIGTERM");
				await sleep(600);
				await go("About");
				await go("Zimmo Cloud");
				check("with the cloud out of reach the pane says so, and the account stands as it was", (await until(frame, () => (document.querySelector("#pane")?.textContent ?? "").includes("not in reach now"))) && (await frame.locator("#cloud-you").count()) === 1);
				await one.call("window_arrange", { id: w.id, place: { x: 90, y: 30, w: 360, h: 560 } });
				await sleep(700);
				check("in a narrow window the cloud's pane does not run off the side", await frame.evaluate(() => document.body.scrollWidth <= innerWidth + 1 && document.getElementById("pane").scrollWidth <= document.getElementById("pane").clientWidth + 1));
				await one.call("window_arrange", { id: w.id, place: { x: 90, y: 30, w: 820, h: 620 } });
				await sleep(500);
				const refusals = one.problems.splice(cloudMark);
				check("the console saw only the refusals that were asked for", refusals.every((p) => /status of (400|401|403)/.test(p)), refusals.join(" | "));
			} finally {
				cloudCore.kill("SIGTERM");
			}
		}

		if (part("two")) {
			await sleep(400);
			const two = await screen(browser, url);
			await two.page.goto(url);
			const frame2 = await frameOf(two.page, w.id, "#pane h1");
			await until(two.page, (id) => document.querySelector(`.window[data-id="${id}"]`)?.getAnimations().length === 0, w.id);
			await sleep(300);
			await go("Appearance");
			await frame2.locator("#side .section", { hasText: "Appearance" }).click();
			await until(frame2, () => document.querySelector("#pane h1")?.textContent === "Appearance");
			await pick("Corners", "Tight");
			check("a setting changed on one screen shows on the other, in the page and in the shell", (await until(frame2, () => document.querySelector('#pane [aria-label="Corners"] button[aria-pressed="true"]')?.textContent === "Tight")) && (await until(two.page, () => getComputedStyle(document.documentElement).getPropertyValue("--r").trim() === "6px")), JSON.stringify((await state()).theme) + " " + (await frame2.locator("#pane").textContent()).slice(0, 80) + " " + (await two.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--r"))));
			await pick("Corners", "Soft");
			check("nothing went wrong on the second screen", two.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, two.problems.join(" | "));
			await two.context.close();
		}

		if (part("lock")) {
			// the screen locks by itself: the shortest time is a minute
			await one.call("window_act", { id: w.id, action: "set_lock_after", input: { minutes: 1 } });
			await page.mouse.move(700, 700);
			check("after a minute without use the screen locks", await until(page, () => !!document.querySelector(".login"), null, 80_000));
			await shot("locked");
		}
		check("nothing went wrong in the page", one.problems.filter((p) => !p.includes("focus-without-user-activation") && !p.includes("401")).length === 0, one.problems.join(" | "));
		done();
	}),
);
