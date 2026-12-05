// The dev build's own word: Solid's development build reports reads and writes in the wrong
// place ([STRICT_READ_UNTRACKED] and its kin). This walks the main screens on the Vite dev server
// (npm run dev, proxied to a Core) and prints every such report, to be put right at its cause.
//
//   ZIMMO_CORE=http://127.0.0.1:4650 npm run dev      in another terminal
//   node check/dev.mjs

import { call, check, done, login, mirror, openPage, sleep, withBrowser } from "./lib.mjs";

const DEV = process.env.ZIMMO_DEV ?? "http://localhost:5180/shell/";

await withBrowser(async (browser) => {
	const { page, said, problems } = await openPage(browser, DEV);
	try {
	await login(page);
	const m = await mirror(page);
	// the menus
	for (const name of ["File", "Edit", "View"]) {
		await page.locator(".menubar .menu", { hasText: name }).click();
		await sleep(200);
		await page.keyboard.press("Escape");
	}
	await page.locator(".menubar .mark").click();
	await sleep(200);
	await page.keyboard.press("Escape");
	// Notification Center, roster, agent work, overview
	await page.locator(".menubar .bell").click();
	await sleep(1000);
	await page.locator(".menubar .bell").click();
	await page.locator(".menubar .extra.agents").click();
	await sleep(200);
	await page.locator(".popover:not(.leaving) .round").first().click(); // an agent's sheet
	await sleep(400);
	await page.locator(".sheet button", { hasText: "Cancel" }).click();
	await sleep(300);
	await page.locator('.dock button[aria-label="Agent work"]').click();
	await sleep(400);
	await page.locator('.panel [role="tab"]', { hasText: "Files" }).click();
	await sleep(200);
	await page.locator(".panel .round").click();
	await page.keyboard.press("Control+Alt+ArrowUp");
	await sleep(600);
	await page.keyboard.press("Escape");
	await sleep(400);
	// the composer: menus, a conversation, the lists above the field
	await page.locator(".composer textarea").click();
	for (const chip of [".who-chip", ".tools .chip >> nth=0", ".tools .chip >> nth=1"]) {
		await page.locator(`.composer ${chip}`).click();
		await sleep(250);
		await page.keyboard.press("Escape");
	}
	await page.locator(".composer textarea").fill("/");
	await sleep(200);
	await page.locator(".composer textarea").fill("@");
	await sleep(200);
	await page.locator(".composer textarea").fill("/help");
	await page.locator(".composer textarea").press("Enter"); // takes the command from the list
	await page.locator(".composer textarea").press("Enter"); // sends it
	await sleep(900);
	await page.locator(".chat header .tool >> nth=0").click();
	await sleep(300);
	await page.keyboard.press("Escape");
	await page.locator(".sheet button", { hasText: "Cancel" }).click().catch(() => {});
	// the Core changes things: a window, a sticker, a notification, a workspace, minimise and back
	const made = await call(page, "window_create", { app: "zimmo.doc", title: "Dev note" });
	await sleep(500);
	await call(page, "window_arrange", { id: made.result.id, maximized: true });
	await sleep(600);
	await call(page, "window_arrange", { id: made.result.id, maximized: false, minimized: true });
	await sleep(700);
	await call(page, "window_arrange", { id: made.result.id, minimized: false });
	await sleep(400);
	await call(page, "window_close", { id: made.result.id });
	await sleep(500);
	const other = m.desktop.workspaces[1].id;
	await call(page, "workspace_switch", { id: other });
	await sleep(700);
	await call(page, "workspace_switch", { id: m.desktop.current });
	await sleep(700);
	await page.locator(".menubar .mark").click();
	await page.locator(".popover:not(.leaving) .item", { hasText: "About ZimmoOS" }).click();
	await sleep(500);
	} catch (err) {
		check("the walk went through", false, String(err.message).split("\n")[0]);
		await page.screenshot({ path: "/tmp/zshell/shots/dev-stuck.png" });
	}

	const reports = said.filter((line) => /\[[A-Z_]{6,}\]/.test(line));
	const codes = [...new Set(reports.map((line) => /\[([A-Z_]{6,})\]/.exec(line)?.[1]))];
	for (const line of reports.slice(0, 40)) console.log(line.slice(0, 600), "\n");
	check("Solid's dev build reports nothing", reports.length === 0, codes.join(", "));
	check("no errors in the console", problems.filter((p) => !/\[[A-Z_]{6,}\]/.test(p)).length === 0, problems.slice(0, 3).join(" | "));
});
done();
