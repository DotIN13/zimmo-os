// The Sticker in a real browser, on a Core started for this check: typing in place, the bar,
// bullets and tick boxes, the corner, an agent's actions, and two screens on one sticker.
//
//   node check/sticker.mjs        starts a Core on 4669, and stops it

import fs from "node:fs";
import path from "node:path";
import { check, done, frameOf, screen, sleep, soon, until, withBrowser, withCore } from "../../check-lib/lib.mjs";

const SHOTS = "/tmp/zsticker/shots";
fs.mkdirSync(SHOTS, { recursive: true });

await withCore({ port: 4669, scratch: "/tmp/zsticker" }, ({ url, root }) =>
	withBrowser(async (browser) => {
		const one = await screen(browser, url);
		for (const w of (await one.mirror()).desktop.windows) await one.call("window_close", { id: w.id });
		await one.page.goto(url);
		const page = one.page;
		const widgets = (await one.mirror()).desktop.widgets;
		const keep = widgets.find((w) => w.title === "Keep thinking");
		const adapter = widgets.find((w) => w.title === "Adapter");
		const frame = await frameOf(page, keep.id, "#lines .line");
		await until(page, (id) => document.querySelector(`.widget[data-id="${id}"]`)?.getAnimations().length === 0, keep.id);
		await sleep(400);
		const file = () => JSON.parse(fs.readFileSync(path.join(root, "ana/Desktop/Keep thinking.sticker"), "utf8"));
		const held = (test) => soon(() => test(file()), 5000);
		const shown = () => frame.locator("#lines .line").allTextContents();
		const bar = (label) => frame.locator(`#bar button[aria-label="${label}"]`);
		const hover = () => frame.locator("#note").hover({ position: { x: 100, y: 60 } });
		const box = () => page.locator(`.widget[data-id="${keep.id}"]`).evaluate((el) => ({ w: el.offsetWidth, h: el.offsetHeight, turn: getComputedStyle(el).getPropertyValue("--r").trim() }));

		check("the sticker shows its words, a line each", (await shown()).join("|") === "Keep thinking.|Book the tram.", (await shown()).join("|"));
		check("a sticker an agent made says who it is from", (await (await frameOf(page, adapter.id, "#by")).locator("#by").textContent()).endsWith("from Scout"));

		// The sticker lies a little tilted. A script's press is aimed by the frame's upright box, so it
		// misses small things in a tilted frame; the check works on the sticker laid straight.
		await one.call("window_act", { id: keep.id, action: "paper", input: { tilt: 0 } });
		check("an agent's paper lays the sticker straight", await soon(async () => (await box()).turn === "0deg"), JSON.stringify(await box()));
		await sleep(500);

		// typing in place
		await frame.locator("#lines .line").nth(1).click();
		check("a press on the words opens them to type in, the caret at the end of the line pressed", await until(frame, () => !document.getElementById("edit").hidden && document.activeElement?.id === "edit" && document.getElementById("edit").selectionStart === "Keep thinking.\nBook the tram.".length));
		await page.keyboard.type(" Today", { delay: 10 });
		check("what is typed reaches the file", await held((s) => s.text === "Keep thinking.\nBook the tram. Today"), JSON.stringify(file()));
		await page.keyboard.press("Escape");
		check("Escape puts the keyboard away and shows the words as they read", (await until(frame, () => document.getElementById("edit").hidden)) && (await shown()).join("|") === "Keep thinking.|Book the tram. Today");

		// the bar
		await hover();
		check("the bar is there while the pointer is on the sticker", await until(frame, () => getComputedStyle(document.getElementById("bar")).opacity === "1"));
		await bar("Mint paper").click();
		check("a paper colour pressed changes the paper", (await held((s) => s.color === "mint")) && (await until(frame, () => document.getElementById("note").style.backgroundImage.includes("sticker-mint"))));
		await bar("Handwriting or plain").click();
		check("handwriting or plain", (await held((s) => s.font === "plain")) && (await until(frame, () => getComputedStyle(document.getElementById("lines")).fontFamily.includes("Inter"))));
		await bar("Larger text").click();
		await bar("Larger text").click();
		check("larger text", await held((s) => s.size === 28));
		await bar("Smaller text").click();
		check("smaller text", await held((s) => s.size === 26));
		await bar("Bold").click();
		check("bold", (await held((s) => s.bold === true)) && (await until(frame, () => getComputedStyle(document.getElementById("lines")).fontWeight === "700")));
		await page.screenshot({ path: `${SHOTS}/bar.png` });
		await bar("Bold").click();
		await bar("Handwriting or plain").click();
		await bar("Yellow paper").click();
		await held((s) => s.color === "yellow" && s.font === "hand" && s.bold === false);

		// a check list
		await bar("Check list").click();
		check("the check list button makes tick boxes of the lines, in plain text", (await held((s) => s.text === "[] Keep thinking.\n[] Book the tram. Today")) && (await until(frame, () => document.querySelectorAll('#lines .line.todo [role="checkbox"]').length === 2)));
		check("the words show without their marks", (await shown()).join("|") === "Keep thinking.|Book the tram. Today");
		await frame.locator("#lines .line .box").first().click();
		check("a press on a box ticks it", (await held((s) => s.text.startsWith("[x] Keep thinking."))) && (await until(frame, () => document.querySelector("#lines .line").classList.contains("done") && document.querySelector("#lines .box").getAttribute("aria-checked") === "true")));
		await page.screenshot({ path: `${SHOTS}/list.png` });
		await frame.locator("#lines .line .box").first().click();
		check("and again unticks it", await held((s) => s.text.startsWith("[ ] Keep thinking.")), JSON.stringify(file().text));
		await frame.locator("#lines .line span").last().click();
		await until(frame, () => document.activeElement?.id === "edit");
		await page.keyboard.press("Enter");
		await page.keyboard.type("Pack socks", { delay: 10 });
		check("Return in a list goes on with the list", await held((s) => s.text === "[ ] Keep thinking.\n[] Book the tram. Today\n[] Pack socks"), JSON.stringify(file().text));
		await page.keyboard.press("Enter");
		await page.keyboard.press("Enter");
		await page.keyboard.type("- a bullet", { delay: 10 });
		await page.keyboard.press("Escape");
		check("Return on an empty item ends it; a line that starts with a dash is a bullet", (await held((s) => s.text === "[ ] Keep thinking.\n[] Book the tram. Today\n[] Pack socks\n- a bullet")) && (await until(frame, () => document.querySelector("#lines .line.bullet span")?.textContent === "a bullet")), JSON.stringify(file().text));
		await hover();
		await bar("Check list").click();
		await bar("Check list").click();
		check("the button on a full list makes plain lines again", await held((s) => s.text === "Keep thinking.\nBook the tram. Today\nPack socks\na bullet"), JSON.stringify(file().text));

		// words are words
		await one.call("window_act", { id: keep.id, action: "write", input: { text: "<b>bold</b> <img src=x onerror=document.title=1>\n[] <i>one</i>" } });
		check("an agent's write replaces the text; markup in it is shown as its letters", (await until(frame, () => document.querySelector("#lines .line span")?.textContent === "<b>bold</b> <img src=x onerror=document.title=1>" && !document.querySelector("#lines b, #lines img, #lines i"))) && (await frame.evaluate(() => document.title)) === "Sticker");
		await one.call("window_act", { id: keep.id, action: "tick", input: { line: 1 } });
		check("an agent's tick ticks a line", await held((s) => s.text.endsWith("[x] <i>one</i>")), JSON.stringify(file().text));
		await one.call("window_act", { id: keep.id, action: "style", input: { color: "pink", size: 20 } });
		check("an agent's style changes the look", (await held((s) => s.color === "pink" && s.size === 20)) && (await until(frame, () => document.getElementById("note").style.backgroundImage.includes("sticker-pink"))));
		await one.call("window_act", { id: keep.id, action: "write", input: { text: "Keep thinking.\nBook the tram." } });

		// the paper's size and tilt
		await one.call("window_act", { id: keep.id, action: "paper", input: { w: 260, h: 220, tilt: 6 } });
		check("an agent's paper sets the sticker's size and tilt", await soon(async () => { const b = await box(); return b.w === 260 && b.h === 220 && b.turn === "6deg"; }), JSON.stringify(await box()));
		check("and the Core keeps the size with the sticker's place", await soon(async () => { const p = (await one.mirror()).desktop.widgets.find((w) => w.id === keep.id).place.desktop; return p.w === 260 && p.h === 220; }));
		await one.call("window_act", { id: keep.id, action: "paper", input: { tilt: 0 } });
		await soon(async () => (await box()).turn === "0deg");
		await hover();
		const corner = await frame.locator("#corner").boundingBox();
		const from = { x: corner.x + corner.width / 2, y: corner.y + corner.height / 2 };
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await sleep(40);
		for (let i = 1; i <= 12; i++) (await page.mouse.move(from.x + 5 * i, from.y + 2.5 * i), await sleep(25));
		await page.mouse.up();
		check("the corner pulled makes the paper larger, and the state keeps it", (await held((s) => s.w === 320 && s.h === 250)) && (await soon(async () => { const b = await box(); return b.w === 320 && b.h === 250; })), `${JSON.stringify(file())} ${JSON.stringify(await box())}`);
		await page.screenshot({ path: `${SHOTS}/large.png` });
		const many = "word ".repeat(70).trim();
		await one.call("window_act", { id: keep.id, action: "write", input: { text: many } });
		check("words too many for the paper are drawn smaller until they fit", await until(frame, () => { const el = document.getElementById("lines"); return parseFloat(el.style.fontSize) < 20 && el.scrollHeight <= el.clientHeight + 1; }));
		const over = await one.call("window_act", { id: keep.id, action: "write", input: { text: "x".repeat(401) } }).catch((e) => e);
		check("a sticker holds 400 characters and refuses more", over?.code === "invalid_state", JSON.stringify(over?.message ?? over));
		await one.call("window_act", { id: keep.id, action: "write", input: { text: "One\nTwo" } });
		await until(frame, () => document.querySelectorAll("#lines .line").length === 2);

		// two screens on one sticker
		const two = await screen(browser, url);
		await two.page.goto(url);
		const frame2 = await frameOf(two.page, keep.id, "#lines .line");
		await until(two.page, (id) => document.querySelector(`.widget[data-id="${id}"]`)?.getAnimations().length === 0, keep.id);
		await sleep(400);
		await frame.locator("#lines .line").first().click();
		await frame2.locator("#lines .line").nth(1).click();
		await until(frame2, () => document.activeElement?.id === "edit");
		await Promise.all([page.keyboard.type(" and a half", { delay: 25 }), two.page.keyboard.type(" and three", { delay: 25 })]);
		check("two screens typing in two lines at once: both land", await held((s) => s.text === "One and a half\nTwo and three"), JSON.stringify(file().text));
		check("and each shows the other's words while it types", (await until(frame, () => document.getElementById("edit").value === "One and a half\nTwo and three")) && (await until(frame2, () => document.getElementById("edit").value === "One and a half\nTwo and three")), `${await frame.locator("#edit").inputValue()} / ${await frame2.locator("#edit").inputValue()}`);
		await page.keyboard.press("Escape");
		check("nothing went wrong on either screen", [...one.problems, ...two.problems].filter((p) => !p.includes("focus-without-user-activation")).length === 0, [...one.problems, ...two.problems].join(" | "));
		await two.context.close();
		done();
	}),
);
