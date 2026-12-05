// The keeper for "nothing is rebuilt". The shell is a live view of a stream of changes; a change
// to one thing must not make anything else again. So: the person is half way through a sentence
// in the composer, has a menu open, has scrolled the transcript and the task feed, has
// Notification Center open. Then the Core changes many things at once, from another screen. What
// the person held must still be held: the focus, the caret, the selection, each scroll position,
// and the very same elements, with no frame loaded again.
//
//   node check/keeper.mjs        starts a Core with stand-in agents on 4652, and stops it

import { call, check, done, login, mirror, openPage, shot, sleep, withBrowser, withCore } from "./lib.mjs";

const field = ".composer textarea";
const until = async (page, read, arg, ms = 10_000) => {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) if (await page.evaluate(read, arg)) return true;
	return false;
};
const idle = (page) => until(page, () => !document.querySelector(".who-chip .doing") && !document.querySelector(".chat .item.streaming"), null, 30_000);

/** Marks what is on screen, and starts counting frames that load. */
const mark = (page) =>
	page.evaluate(() => {
		const kinds = {
			windows: ".window",
			frames: "iframe",
			stickers: ".widget",
			icons: ".desk-icon",
			dock: ".dock button",
			menubar: ".menubar button, .menubar .extra, .menubar .clock",
			composer: ".composer, .composer textarea, .composer .who-chip, .composer .chip, .composer .send",
			conversation: ".chat, .chat header, .chat .items, .chat .item",
			center: ".nc, .nc .card",
			feed: ".panel, .panel .feed, .panel .task",
		};
		const kept = (window.__kept = {});
		for (const [kind, selector] of Object.entries(kinds)) kept[kind] = [...document.querySelectorAll(selector)];
		window.__ready = [];
		window.__listening ??= addEventListener("message", (e) => {
			if (!e.data?.zimmo || e.data.type !== "ready") return;
			const frame = [...document.querySelectorAll("iframe")].find((f) => f.contentWindow === e.source);
			window.__ready.push(frame?.closest("[data-id]")?.dataset.id ?? frame?.title ?? "?");
		}) ?? true;
		return Object.fromEntries(Object.entries(kept).map(([kind, list]) => [kind, list.length]));
	});

/** What became of what was marked. */
const kept = (page) =>
	page.evaluate(() => ({
		gone: Object.fromEntries(Object.entries(window.__kept).map(([kind, list]) => [kind, list.filter((el) => !el.isConnected).length])),
		ready: window.__ready,
	}));

/** What the person holds: where focus is, the field's words, caret and selection, each scroll position. */
const held = (page) =>
	page.evaluate(() => {
		const input = document.querySelector(".composer textarea");
		const active = document.activeElement;
		return {
			focus: active === input ? "the field" : active?.closest(".popover:not(.leaving)") ? `menu: ${active.textContent}` : (active?.tagName ?? null),
			words: input.value,
			caret: [input.selectionStart, input.selectionEnd],
			transcript: Math.round(document.querySelector(".chat .items")?.scrollTop ?? -1),
			// the feed is newest first: a task that arrives goes in above. What must hold is what the
			// reader sees, so it is the place on screen of the card they were at that is kept.
			feed: Math.round((window.__card ??= [...document.querySelectorAll(".panel .task")].find((c) => c.getBoundingClientRect().top >= (document.querySelector(".panel .feed")?.getBoundingClientRect().top ?? 0)))?.getBoundingClientRect().top ?? -1),
			feedScroll: Math.round(document.querySelector(".panel .feed")?.scrollTop ?? -1),
			center: Math.round(document.querySelector(".nc")?.scrollTop ?? -1),
			menu: document.querySelector(".popover:not(.leaving)")?.textContent.slice(0, 40) ?? null,
		};
	});

await withCore({ port: 4652, fake: true }, (url) =>
	withBrowser(async (browser) => {
		const { page, context, problems } = await openPage(browser, url);
		// a second screen of the same person: the changes come from there, not from this page
		const other = await openPage(browser, url);
		await login(page);
		await login(other.page);

		// a conversation long enough to scroll, and more tasks than the feed shows at once
		for (const words of ["stream one", "stream two", "tool please", "stream three"]) {
			await page.locator(field).fill(words);
			await page.locator(field).press("Enter");
			await sleep(300);
			await idle(page);
		}
		await page.locator('.dock button[aria-label="Agent work"]').click();
		await page.locator(".menubar .bell").click();
		await sleep(1200);
		await page.evaluate(() => {
			document.querySelector(".chat .items").scrollTop = 180;
			document.querySelector(".panel .feed").scrollTop = 130;
			document.querySelector(".nc").scrollTop = 40;
		});
		// half a sentence, with the caret in the middle of it and two letters selected
		await page.keyboard.press("Control+Alt+Space"); // the composer, by its shortcut
		await page.locator(field).pressSequentially("Could you move the tram ti");
		await page.evaluate(() => document.querySelector(".composer textarea").setSelectionRange(10, 12));
		await sleep(300);

		const m = await mirror(page);
		const sticker = m.desktop.widgets.find((w) => w.appId === "zimmo.sticker");
		const win = m.desktop.windows.find((w) => w.workspace === m.desktop.current && !w.minimized);

		/** Everything the Core can be made to change from the other screen, in one burst. */
		const burst = async (tag) => {
			const o = other.page;
			const made = await call(o, "window_create", { app: "zimmo.doc", title: `Keeper ${tag}` }); // a window opens
			const state = await o.evaluate(async (id) => (await fetch(`/api/state?window=${id}`)).json(), sticker.id);
			await call(o, "window_change", { id: sticker.id, baseRev: state.rev, ops: [{ op: "replace", path: "/text", value: `Changed ${tag}` }] }); // a sticker changes
			await call(o, "notify_send", { kind: "info", title: `Told ${tag}` }); // a notification
			await call(o, "window_arrange", { id: win.id, place: { x: win.place.desktop.x + 14, y: win.place.desktop.y + 9 } }); // a window moves
			await call(o, "agent_manage", { do: "update", id: "echo", role: `Keeps things, ${tag}` }); // the roster changes
			await call(o, "file_write", { path: `${m.home}/Desktop/Keeper ${tag}.md`, content: "# A new file\n" }); // an icon arrives
			await call(o, "workspace_rename", { id: m.desktop.workspaces[1].id, name: `Thesis ${tag}` }); // a workspace is renamed
			await call(o, "file_replace", { path: `${m.home}/Settings/Shell.shell`, old: '"accent": "#007aff"', new: '"accent": "#007afe"' }).then(() => call(o, "file_replace", { path: `${m.home}/Settings/Shell.shell`, old: '"accent": "#007afe"', new: '"accent": "#007aff"' })); // the look changes
			await call(o, "task_create", { text: `say ${tag}`, to: "scout" }); // another agent takes a task: the feed and the roster follow
			await sleep(1500);
			return made.result.id;
		};

		// ── first: the field has the focus ──
		const counts = await mark(page);
		const before = await held(page);
		check("there is something of everything to keep", Object.values(counts).every((n) => n > 0), JSON.stringify(counts));
		check("the person is in the field, in the middle of a sentence", before.focus === "the field" && before.words === "Could you move the tram ti" && before.caret.join() === "10,12", JSON.stringify(before));
		check("the transcript, the feed and Notification Center are scrolled", before.transcript > 0 && before.feedScroll > 0 && before.center > 0, JSON.stringify(before));
		await shot(page, "keeper-before");
		const opened = await burst("one");
		await shot(page, "keeper-after");
		const after = await held(page);
		const what = await kept(page);
		check("the focus is still in the field", after.focus === "the field", String(after.focus));
		check("the words, the caret and the selection are as they were", after.words === before.words && after.caret.join() === before.caret.join(), JSON.stringify(after));
		check("the transcript is where it was scrolled to", after.transcript === before.transcript, `${before.transcript} then ${after.transcript}`);
		check("the card being read in the task feed is where it was on screen", Math.abs(after.feed - before.feed) <= 1, `${before.feed} then ${after.feed}`);
		check("Notification Center is where it was scrolled to", after.center === before.center, `${before.center} then ${after.center}`);
		check("every element that was on screen is the same element", Object.values(what.gone).every((n) => n === 0), JSON.stringify(what.gone));
		check("no frame loaded again: only the new window's did", what.ready.length === 1 && what.ready[0] === opened, JSON.stringify(what.ready));
		// and the changes did land
		const landed = await page.evaluate(
			([opened, title]) => ({
				window: !!document.querySelector(`.window[data-id="${opened}"]`),
				icon: [...document.querySelectorAll(".desk-icon")].some((i) => i.textContent === title),
				told: [...document.querySelectorAll(".nc .card .title")].some((t) => t.textContent === "Told one"),
				task: [...document.querySelectorAll(".panel .task .title")].some((t) => t.textContent === "say one"),
			}),
			[opened, "Keeper one"],
		);
		check("and each change shows: the window, the icon, the notification, the task", Object.values(landed).every(Boolean), JSON.stringify(landed));
		const moved = await page.evaluate((id) => document.querySelector(`.window[data-id="${id}"]`).style.left, win.id);
		check("the window that was moved has moved", moved === `${win.place.desktop.x + 14}px`, moved);

		// the person goes on typing where the caret was
		await page.keyboard.type("XY");
		check("typing goes on at the caret", (await page.locator(field).inputValue()) === "Could you XYve the tram ti");

		// ── second: a menu is open, with the focus in it ──
		await page.locator('.panel .round[aria-label="Close"]').click(); // Agent work lies over the composer
		await sleep(400);
		await page.locator(".composer .tools .chip >> nth=0").click();
		await sleep(300);
		await page.keyboard.press("Tab");
		const menuBefore = await held(page);
		await page.evaluate(() => (window.__menu = document.querySelector(".popover:not(.leaving)")));
		check("a menu is open with the focus in it", !!menuBefore.menu && menuBefore.focus?.startsWith("menu:"), JSON.stringify(menuBefore));
		await mark(page);
		const openedTwo = await burst("two");
		const menuAfter = await held(page);
		const whatTwo = await kept(page);
		check("the menu is still open, the same element", await page.evaluate(() => window.__menu.isConnected && !window.__menu.classList.contains("leaving")));
		check("the focus is on the same line of the menu", menuAfter.focus === menuBefore.focus, `${menuBefore.focus} then ${menuAfter.focus}`);
		check("the words in the field wait as they were", menuAfter.words === "Could you XYve the tram ti");
		check("again every element is the same element", Object.values(whatTwo.gone).every((n) => n === 0), JSON.stringify(whatTwo.gone));
		check("again no frame loaded but the new window's", whatTwo.ready.length === 1 && whatTwo.ready[0] === openedTwo, JSON.stringify(whatTwo.ready));
		await shot(page, "keeper-menu");
		await page.keyboard.press("Escape");

		// ── third: words arriving in the conversation do not move a reader who scrolled up ──
		await page.locator(field).fill("");
		await page.locator(field).fill("stream four");
		await page.locator(field).press("Enter");
		await sleep(600);
		await page.evaluate(() => (document.querySelector(".chat .items").scrollTop = 150));
		await mark(page);
		await idle(page);
		const reader = await held(page);
		check("a reader who scrolled up stays there while an answer arrives", reader.transcript === 150, String(reader.transcript));
		check("and the items they read are the same elements", (await kept(page)).gone.conversation === 0);

		check("nothing wrong in the console", problems.length === 0, problems.slice(0, 4).join(" | "));
		await context.close();
		await other.context.close();
	}),
);
done();
