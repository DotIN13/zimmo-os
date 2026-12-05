// Sharing as the person meets it, in a real browser (spec §8): a web Core and two people's own
// Cores. Ana shares a note from the File menu; Ben takes the invitation up; each sees the other
// in the window, what the other types, and whose change it was; Ana changes what Ben may do, reads
// his note, makes a link, takes him out and stops sharing.
//
//   node check/share.mjs

import { bare, check, done, frameOf, sleep, soon, until, withBrowser, withCore, screen } from "../../apps/check-lib/lib.mjs";

const NOTE = "/Users/ana/Documents/Trip.md";
const scratch = "/tmp/zshare";
const SHOTS = process.env.ZSHELL_OUT ?? "/tmp/zshare/shots";
import fs from "node:fs";
fs.mkdirSync(SHOTS, { recursive: true });

/** Opens a menu of the menu bar and presses one of its items, once the menu has arrived. */
async function menu(page, name, item) {
	await page.locator(".menubar .menu", { hasText: name }).first().click();
	const it = page.locator(".popover:not(.leaving) .item", { hasText: item });
	await until(page, () => document.querySelector(".popover:not(.leaving)")?.getAnimations().length === 0);
	await it.click();
}
const settled = (page, sel) => until(page, (s) => !!document.querySelector(s) && document.querySelector(s).getAnimations().length === 0, sel);
const sheetText = (page) => page.locator(".sheet").innerText().catch(() => "");

await withCore({ port: 4674, scratch, env: { ZIMMO_RELAY: "1" } }, (web) =>
	withCore({ port: 4675, scratch }, (a) =>
		withCore({ port: 4676, scratch }, (b) =>
			withBrowser(async (browser) => {
				/** Is this phrase anywhere in what the web Core keeps on disk? */
				const onDisk = (phrase) => {
					const needle = Buffer.from(phrase, "utf8");
					const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).some((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : e.isFile() && fs.readFileSync(`${dir}/${e.name}`).includes(needle)));
					return walk(web.root);
				};
				const ana = await screen(browser, a.url, { height: 800 });
				const ben = await screen(browser, b.url, { height: 800 });
				await ben.page.request.post(`${b.url}/api/person`, { data: { name: "Ben" }, headers: { origin: b.url } });
				await bare(ana);
				await bare(ben);
				await ana.call("file_write", { path: NOTE, content: "# Trip\n\nFriday: arrive.\n" });
				const w = await ana.call("window_create", { file: NOTE, place: { x: 120, y: 60, w: 620, h: 460 } });
				await ana.page.goto(a.url);
				await ben.page.goto(b.url);
				await frameOf(ana.page, w.id, "#note");
				await settled(ana.page, `.window[data-id="${w.id}"]`);
				await ana.call("window_focus", { id: w.id });
				await sleep(300);

				// ── Ana shares the note ──
				await menu(ana.page, "File", "Share…");
				await settled(ana.page, ".sheet");
				check("the File menu's Share… opens a sheet for the focused window's file", (await sheetText(ana.page)).includes("Share Trip"), await sheetText(ana.page));
				check("not shared yet, the window carries no mark", (await ana.page.locator(".window .here").count()) === 0);
				check("the first time, the sheet asks for the person's web Core", (await ana.page.locator('.sheet input[type="url"]').count()) === 1);
				await ana.page.locator('.sheet input[type="url"]').fill(web.url);
				await ana.page.locator(".sheet .share-invites select").selectOption("editor");
				await ana.page.locator(".sheet button", { hasText: "Make an invitation" }).click();
				check("an invitation for an editor is made, and shown to copy", await until(ana.page, () => /For one editor, not taken up yet/.test(document.querySelector(".sheet .row.invite .detail")?.textContent ?? "")), await sheetText(ana.page));
				const code = await ana.page.locator(".sheet .row.invite code").first().innerText();
				check("the sheet now says the file is shared, and by whom", /Trip is shared/.test(await sheetText(ana.page)) && /You are the owner\. In step with the web Core\./.test(await sheetText(ana.page)), await sheetText(ana.page));
				check("the web Core's address is asked once", (await ana.page.locator('.sheet input[type="url"]').count()) === 0);
				await ana.page.locator(".sheet .row.invite").first().click();
				check("pressing the invitation copies it", await soon(async () => (await ana.page.evaluate(() => navigator.clipboard.readText()).catch(() => "")) === code));
				await ana.page.screenshot({ path: `${SHOTS}/share-sheet.png` });
				await ana.page.locator(".sheet button", { hasText: "Done" }).click();
				check("the shared window says so", await until(ana.page, (id) => document.querySelector(`.window[data-id="${id}"] .here .shared-mark`)?.textContent === "Shared", w.id));

				// ── Ben takes it up ──
				await menu(ben.page, "File", "Take Up an Invitation…");
				await settled(ben.page, ".sheet");
				await ben.page.locator('.sheet input[type="url"]').fill(web.url);
				await ben.page.locator('.sheet input[aria-label="Invitation code"]').fill(code);
				await ben.page.locator(".sheet button", { hasText: "Take it up" }).click();
				check("Ben takes the invitation up: the sheet closes", await until(ben.page, () => !document.querySelector(".sheet")));
				const benShares = await soon(async () => { const s = (await ben.call("share_list")).shares; return s.length ? s : null; });
				const benPath = benShares?.[0]?.path;
				check("the note is in Ben's Shared with me, as Ana has it", /Shared with me\/Ana\/Trip\.md$/.test(benPath ?? "") && (await ben.call("file_read", { path: benPath })).content === "# Trip\n\nFriday: arrive.\n", benPath);
				const bw = await ben.call("window_create", { file: benPath, place: { x: 120, y: 60, w: 620, h: 460 } });
				const bframe = await frameOf(ben.page, bw.id, "#note");
				await settled(ben.page, `.window[data-id="${bw.id}"]`);
				await ben.call("window_focus", { id: bw.id });

				// ── each sees the other ──
				check("Ana's window shows Ben is there", await until(ana.page, (id) => /Here now: Ben/.test(document.querySelector(`.window[data-id="${id}"] .here`)?.getAttribute("aria-label") ?? ""), w.id), await ana.page.locator(`.window[data-id="${w.id}"] .here`).getAttribute("aria-label").catch(() => "none"));
				await ana.call("window_focus", { id: w.id });
				check("Ben's window shows Ana is there", await until(ben.page, (id) => /Here now: Ana/.test(document.querySelector(`.window[data-id="${id}"] .here`)?.getAttribute("aria-label") ?? ""), bw.id), await ben.page.locator(`.window[data-id="${bw.id}"] .here`).getAttribute("aria-label").catch(() => "none"));
				check("each face is the person's initial", (await ana.page.locator(`.window[data-id="${w.id}"] .here .avatar`).first().innerText().catch(() => "")) === "B");

				// ── Ben types; Ana sees it, credited to Ben ──
				await ben.page.bringToFront();
				await bframe.locator("#note").click();
				await ben.page.keyboard.press("Meta+ArrowDown");
				await ben.page.keyboard.type("Saturday: the market.", { delay: 6 });
				check("what Ben types reaches Ana's file", await soon(async () => (await ana.call("file_read", { path: NOTE })).content.includes("Saturday: the market.")), (await ana.call("file_read", { path: NOTE })).content);
				const aframe = await frameOf(ana.page, w.id, "#note");
				check("and Ana's open window", await until(aframe, () => document.querySelector("#note").innerText.includes("Saturday: the market.")));
				check("an open share's words are on the web Core, which merges them", await soon(() => onDisk("Saturday: the market.")));
				check("the change is credited to Ben on Ana's window", await until(ana.page, (id) => /Ben changed this/.test(document.querySelector(`.window[data-id="${id}"] .by-tag`)?.textContent ?? ""), w.id), await ana.page.locator(`.window[data-id="${w.id}"] .by-tag`).innerText().catch(() => "none"));
				await ana.page.bringToFront();
				await ana.page.screenshot({ path: `${SHOTS}/share-window.png` });

				// ── who it is shared with, and what each may do ──
				await ana.call("window_focus", { id: w.id });
				await menu(ana.page, "File", "Share…");
				await settled(ana.page, ".sheet");
				check("the sheet lists Ana as owner and Ben as editor", await until(ana.page, () => { const rows = [...document.querySelectorAll(".sheet .member")]; return rows.length === 2 && rows.some((r) => r.querySelector(".who").textContent === "Ana" && r.querySelector(".role")?.textContent === "Owner") && rows.some((r) => r.querySelector(".who").textContent === "Ben" && r.querySelector("select")?.value === "editor"); }), await sheetText(ana.page));
				check("Ben's line says he is here now", await until(ana.page, () => [...document.querySelectorAll(".sheet .member")].some((r) => r.querySelector(".who").textContent === "Ben" && /Here now/.test(r.querySelector(".detail")?.textContent ?? ""))), await sheetText(ana.page));
				check("the invitation taken up is no longer offered", (await ana.page.locator(".sheet .row.invite").count()) === 0);
				await ana.page.locator('.sheet select[aria-label="What Ben may do"]').selectOption("commenter");
				check("Ana makes Ben a commenter: his Core hears it", await soon(async () => (await ben.call("share_list")).shares[0].role === "commenter"));
				check("and refuses his changes from then on", (await ben.call("file_write", { path: benPath, content: "mine now\n" }).then(() => null, (e) => e.code)) === "no_capability");

				// ── a note beside the file ──
				await ben.call("window_focus", { id: bw.id });
				await menu(ben.page, "File", "Share…");
				await settled(ben.page, ".sheet");
				check("Ben's sheet says whose it is and what he may do", /Ana shared it with you as commenter/.test(await sheetText(ben.page)), await sheetText(ben.page));
				check("only the owner invites: Ben has no invitation buttons", (await ben.page.locator(".sheet .share-invites").count()) === 0);
				await ben.page.locator('.sheet input[aria-label="Leave a note"]').fill("Is the market open on Saturday?");
				await ben.page.keyboard.press("Enter");
				check("Ben leaves a note: Ana's open sheet shows it, with his name", await until(ana.page, () => /Is the market open on Saturday\?\s*Ben/.test(document.querySelector(".sheet .share-notes .note")?.textContent ?? "")), await sheetText(ana.page));
				check("the note never changed the file", !(await ana.call("file_read", { path: NOTE })).content.includes("market open"));
				await ana.page.locator('.sheet .share-notes .note button[title="Resolve"]').click();
				check("Ana resolves it: Ben sees it struck", await until(ben.page, () => !!document.querySelector(".sheet .share-notes .note.resolved")));
				await ben.page.locator(".sheet button", { hasText: "Done" }).click();

				// ── a link, opened in a browser by someone with no Core of their own ──
				await ana.page.locator(".sheet .share-invites select").selectOption("editor");
				await ana.page.locator(".sheet button", { hasText: "Make a link" }).click();
				check("Ana makes a link for editors: it is shown to copy", await until(ana.page, (url) => [...document.querySelectorAll(".sheet .row.invite code")].some((c) => c.textContent.startsWith(`${url}/s/`)), web.url), await sheetText(ana.page));
				const link = await ana.page.locator(".sheet .row.invite code").first().innerText();
				await ana.page.screenshot({ path: `${SHOTS}/share-members.png` });
				const gctx = await browser.newContext({ viewport: { width: 1100, height: 720 }, deviceScaleFactor: 1 });
				const guest = await gctx.newPage();
				const gproblems = [];
				guest.on("console", (m) => m.type() === "error" && gproblems.push(`console: ${m.text().slice(0, 300)}`));
				guest.on("pageerror", (e) => gproblems.push(`pageerror: ${e.message.slice(0, 300)}`));
				let session = "";
				guest.on("request", (r) => (session = new URL(r.url()).searchParams.get("session") ?? session));
				guest.on("response", (r) => r.status() >= 400 && gproblems.push(`${r.status()} ${r.request().method()} ${r.url().replace(/session=\w+/, "session=…")}`));
				await guest.goto(link);
				check("the link's page says whose file it is and what the link allows", await until(guest, () => /Ana shared Trip with you/.test(document.querySelector(".guest-name .login-name")?.textContent ?? "") && /work on it with them/.test(document.querySelector(".guest-name")?.textContent ?? "")), await guest.locator("body").innerText().catch(() => ""));
				await settled(guest, ".guest-name .login-account");
				await guest.screenshot({ path: `${SHOTS}/guest-name.png` });
				await guest.locator('.guest-name input[aria-label="Your name"]').fill("Gia");
				await guest.keyboard.press("Enter");
				const gframe = async () => {
					for (const end = Date.now() + 15_000; Date.now() < end; await sleep(80)) {
						const f = guest.frames().find((x) => x.url().includes("/frame/"));
						if (f && (await f.locator("#note").count().catch(() => 0))) return f;
					}
					throw new Error("The guest's page did not load the file's app");
				};
				let gf = await gframe();
				check("named, the guest gets the file in its app, with what was written", await until(gf, () => document.querySelector("#note").innerText.includes("Saturday: the market.")));
				check("a bar says whose it is and what the guest may do", await until(guest, () => document.querySelector(".guest-bar strong")?.textContent === "Trip" && /Shared by Ana\. You can change this file\./.test(document.querySelector(".guest-what span")?.textContent ?? "")), await guest.locator(".guest-bar").innerText().catch(() => ""));
				check("the guest sees who else is there", await until(guest, () => { const l = document.querySelector(".guest-here")?.getAttribute("aria-label") ?? ""; return /Ana/.test(l) && /Ben/.test(l); }), await guest.locator(".guest-here").getAttribute("aria-label").catch(() => ""));
				check("Ana's window shows the guest is there", await until(ana.page, (id) => /Gia/.test(document.querySelector(`.window[data-id="${id}"] .here`)?.getAttribute("aria-label") ?? ""), w.id), await ana.page.locator(`.window[data-id="${w.id}"] .here`).getAttribute("aria-label").catch(() => ""));
				await guest.bringToFront();
				await gf.locator("#note").click();
				await guest.keyboard.press("Meta+ArrowDown");
				await guest.keyboard.type(" Sunday: the coast.", { delay: 6 });
				check("what the guest types reaches Ana's file", await soon(async () => (await ana.call("file_read", { path: NOTE })).content.includes("Sunday: the coast.")), (await ana.call("file_read", { path: NOTE })).content);
				check("and Ben's copy", await soon(async () => (await ben.call("file_read", { path: benPath })).content.includes("Sunday: the coast.")));
				check("the change is credited to the guest on Ana's window", await until(ana.page, (id) => /Gia changed this/.test(document.querySelector(`.window[data-id="${id}"] .by-tag`)?.textContent ?? ""), w.id));
				const before = (await ana.call("file_read", { path: NOTE })).content;
				await ana.call("file_write", { path: NOTE, content: `${before}\nMonday: home.\n` });
				check("what Ana writes shows in the guest's page", await until(gf, () => document.querySelector("#note").innerText.includes("Monday: home.")));
				await guest.screenshot({ path: `${SHOTS}/guest-page.png` });
				await guest.locator(".guest-bar .chip", { hasText: "People and notes" }).click();
				await settled(guest, ".sheet");
				check("the guest's sheet lists everyone in the share", await until(guest, () => ["Ana", "Ben", "Gia"].every((n) => [...document.querySelectorAll(".sheet .member .who")].some((r) => r.textContent === n))), await sheetText(guest));
				check("a guest invites nobody", (await guest.locator(".sheet .share-invites").count()) === 0);
				await guest.locator('.sheet input[aria-label="Leave a note"]').fill("The coast road is closed on Sunday.");
				await guest.keyboard.press("Enter");
				check("the guest leaves a note: Ana sees it, with the guest's name", await until(ana.page, () => [...document.querySelectorAll(".sheet .share-notes .note")].some((n) => /The coast road is closed on Sunday\.\s*Gia/.test(n.textContent))), await sheetText(ana.page));
				await guest.locator(".sheet button", { hasText: "Done" }).click();
				// lowered: the page says so, and its changes no longer land
				await ana.page.locator('.sheet select[aria-label="What Gia may do"]').selectOption("viewer");
				check("Ana makes the guest a viewer: the guest's bar says so", await until(guest, () => /You can look\./.test(document.querySelector(".guest-what span")?.textContent ?? "")), await guest.locator(".guest-what").innerText().catch(() => ""));
				await gf.locator("#note").click();
				await guest.keyboard.press("Meta+ArrowDown");
				await guest.keyboard.type(" Mine alone.", { delay: 6 });
				await sleep(900);
				check("a viewer's typing does not reach the file", !(await ana.call("file_read", { path: NOTE })).content.includes("Mine alone."));
				check("and the page goes back to the file as it is", await until(gf, () => !document.querySelector("#note").innerText.includes("Mine alone.")));
				// the browser remembers who the guest is
				await guest.reload();
				gf = await gframe();
				check("opened again, the link asks no name and shows the file", (await guest.locator(".guest-name").count()) === 0 && (await until(gf, () => document.querySelector("#note").innerText.includes("Monday: home."))));
				check("the guest is there once, not twice", await until(ana.page, (id) => (document.querySelector(`.window[data-id="${id}"] .here`)?.getAttribute("aria-label") ?? "").split("Gia").length === 2, w.id), await ana.page.locator(`.window[data-id="${w.id}"] .here`).getAttribute("aria-label").catch(() => ""));
				// (after this the page is refused on purpose: what went wrong is counted up to here)
				const gsofar = gproblems.filter((p) => !p.includes("focus-without-user-activation"));
				// taken out: the page says so
				await ana.page.locator('.sheet button[aria-label="Take Gia out of the share"]').click();
				check("Ana takes the guest out: the page says the file is no longer shared with them", await until(guest, () => /no longer shared with you/.test(document.querySelector(".guest-page")?.textContent ?? "")), await guest.locator(".guest").innerText().catch(() => ""));
				const gone = await soon(async () => { const out = await (await fetch(`${web.url}/relay/guest/mirror?session=${session}`)).json(); return out.error?.code === "no_key" ? out.error : null; });
				check("the web Core ends the session, and closes the window, of a guest who is gone", !!gone && !!session, JSON.stringify(gone));
				await guest.goto(`${web.url}/s/NOSUCHLINK`);
				check("a link that leads nowhere says so", await until(guest, () => /This link does not open a file/.test(document.body.textContent)), await guest.locator("body").innerText().catch(() => ""));
				check("nothing went wrong in the guest's page while it was in the share", gsofar.length === 0, gsofar.join(" | "));
				await gctx.close();

				// ── Ben is taken out ──
				await ana.page.locator('.sheet button[aria-label="Take Ben out of the share"]').click();
				check("Ana takes Ben out: the list is hers alone", await until(ana.page, () => document.querySelectorAll(".sheet .member").length === 1));
				check("Ben's window is no longer marked shared, and his copy stays", (await until(ben.page, (id) => !document.querySelector(`.window[data-id="${id}"] .here`), bw.id)) && (await ben.call("file_read", { path: benPath })).content.includes("Saturday: the market."));
				await ana.call("file_write", { path: NOTE, content: "# Trip\n\nOnly Ana's now.\n" });
				await sleep(700);
				check("and what Ana writes after no longer reaches him", !(await ben.call("file_read", { path: benPath })).content.includes("Only Ana's now."));

				// ── stop sharing ──
				await ana.page.locator(".sheet button", { hasText: "Stop sharing" }).click();
				check("Stop sharing closes the sheet and takes the mark off the window", (await until(ana.page, () => !document.querySelector(".sheet"))) && (await until(ana.page, (id) => !document.querySelector(`.window[data-id="${id}"] .here`), w.id)));
				check("the file stays where it was", (await ana.call("file_read", { path: NOTE })).content.includes("Only Ana's now."));
				// ── a private share: the web Core passes it on and cannot read it ──
				const SECRET = "/Users/ana/Documents/Surprise.md";
				await ana.call("file_write", { path: SECRET, content: "# Surprise\n\nThe cake is lemon.\n" });
				await ana.call("window_close", { id: w.id });
				const pw = await ana.call("window_create", { file: SECRET, place: { x: 120, y: 60, w: 620, h: 460 } });
				const pframe = await frameOf(ana.page, pw.id, "#note");
				await settled(ana.page, `.window[data-id="${pw.id}"]`);
				await ana.call("window_focus", { id: pw.id });
				await sleep(300);
				await menu(ana.page, "File", "Share…");
				await settled(ana.page, ".sheet");
				check("the web Core is not asked for again", (await ana.page.locator('.sheet input[type="url"]').count()) === 0);
				await ana.page.locator('.sheet .switch[aria-label="Share privately"]').click();
				check("switched to private, the sheet offers no link", (await ana.page.locator(".sheet button", { hasText: "Make a link" }).count()) === 0);
				await ana.page.locator(".sheet .share-invites select").selectOption("editor");
				await ana.page.locator(".sheet button", { hasText: "Make an invitation" }).click();
				check("the sheet says the share is private", await until(ana.page, () => /Surprise is shared/.test(document.querySelector(".sheet h2")?.textContent ?? "") && /Private: the web Core cannot read it\./.test(document.querySelector(".sheet .lead")?.textContent ?? "")), await sheetText(ana.page));
				await until(ana.page, () => !!document.querySelector(".sheet .row.invite code"));
				const whole = await ana.page.locator(".sheet .row.invite code").first().innerText();
				check("a private invitation carries a secret after its code", /^[A-Z0-9]{10}\.[A-Za-z0-9_-]{64}$/.test(whole), whole);
				await ana.page.screenshot({ path: `${SHOTS}/share-private.png` });
				await ana.page.locator(".sheet button", { hasText: "Done" }).click();
				check("the window is marked private", await until(ana.page, (id) => document.querySelector(`.window[data-id="${id}"] .here .shared-mark`)?.textContent === "Private", pw.id));
				// Ben takes it up: his ZimmoOS is let in by Ana's, which is on line
				await menu(ben.page, "File", "Take Up an Invitation…");
				await settled(ben.page, ".sheet");
				await ben.page.locator('.sheet input[aria-label="Invitation code"]').fill(whole);
				await ben.page.locator(".sheet button", { hasText: "Take it up" }).click();
				check("Ben takes it up: the sheet closes", await until(ben.page, () => !document.querySelector(".sheet")));
				const secretPath = await soon(async () => (await ben.call("share_list")).shares.find((x) => x.private && x.path)?.path, 15_000);
				check("let in by Ana's ZimmoOS, the file is in Ben's Shared with me", /Shared with me\/Ana\/Surprise\.md$/.test(secretPath || "") && (await ben.call("file_read", { path: secretPath })).content.includes("The cake is lemon."), String(secretPath));
				await ben.call("window_close", { id: bw.id });
				const bw2 = await ben.call("window_create", { file: secretPath, place: { x: 120, y: 60, w: 620, h: 460 } });
				const bframe2 = await frameOf(ben.page, bw2.id, "#note");
				await settled(ben.page, `.window[data-id="${bw2.id}"]`);
				await ben.call("window_focus", { id: bw2.id });
				await ben.page.bringToFront();
				await bframe2.locator("#note").click();
				await ben.page.keyboard.press("Meta+ArrowDown");
				await ben.page.keyboard.type(" Candles too.", { delay: 6 });
				check("what Ben types in the private file reaches Ana's window", await until(pframe, () => document.querySelector("#note").innerText.includes("Candles too.")));
				check("credited to Ben", await until(ana.page, (id) => /Ben changed this/.test(document.querySelector(`.window[data-id="${id}"] .by-tag`)?.textContent ?? ""), pw.id));
				check("and Ana sees Ben is there", await until(ana.page, (id) => /Here now: Ben/.test(document.querySelector(`.window[data-id="${id}"] .here`)?.getAttribute("aria-label") ?? ""), pw.id));
				check("nothing of it is readable on the web Core's disk: not its words, not its name", !onDisk("cake is lemon") && !onDisk("Candles too") && !onDisk("Surprise"));
				// ── a PDF shared by a link: its bytes go with it, and a guest reads it in Preview ──
				{
					const words = "The tram leaves at nine";
					const stream = `BT /F1 18 Tf 40 700 Td (${words}) Tj ET`;
					const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 760] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>", `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
					let out = "%PDF-1.4\n";
					const at = [];
					objects.forEach((body, i) => (at.push(out.length), (out += `${i + 1} 0 obj\n${body}\nendobj\n`)));
					const xref = out.length;
					out += `xref\n0 6\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
					const PAPER = `${(await ana.mirror()).home}/Documents/Timetable.pdf`;
					await ana.call("file_write", { path: PAPER, base64: Buffer.from(out, "latin1").toString("base64") });
					const shared = await ana.call("share_create", { path: PAPER, with: ["link"], role: "viewer" });
					check("a PDF is shared by a link", !!shared.link?.code, JSON.stringify(shared).slice(0, 200));
					const pctx = await browser.newContext({ viewport: { width: 1100, height: 720 }, deviceScaleFactor: 1 });
					const reader = await pctx.newPage();
					await reader.goto(`${web.url}/s/${shared.link.code}`);
					await reader.locator('.guest-name input[aria-label="Your name"]').fill("Pia");
					await reader.keyboard.press("Enter");
					const pframe2 = await soon(async () => {
						const f = reader.frames().find((x) => x.url().includes("/frame/"));
						return f && (await f.locator("#stack").count().catch(() => 0)) ? f : null;
					}, 15_000);
					check("a guest gets it in Preview, its page drawn from the PDF's own bytes", !!pframe2 && (await until(pframe2, () => !!document.querySelector('.page[data-n="1"].drawn') && /The tram leaves at nine/.test(document.querySelector(".textLayer")?.textContent ?? ""), null, 15_000)));
					const aw = await ana.call("window_create", { file: PAPER, place: { x: 140, y: 70, w: 640, h: 460 } });
					await ana.call("window_change", { id: aw.id, ops: [{ op: "add", path: "/marks", value: { m1: { p: 3, k: "highlight", c: "#ffd60a", q: [[40, 718, 250, 718, 40, 696, 250, 696]], text: words, as: "Ana", at: Date.now() } } }] });
					check("a highlight Ana makes shows on the guest's page", !!pframe2 && (await until(pframe2, () => document.querySelectorAll("svg.marks .highlight").length === 1, null, 10_000)));
					await reader.screenshot({ path: `${SHOTS}/guest-pdf.png` });
					await ana.call("window_close", { id: aw.id });
					await pctx.close();
				}
				const quiet = (p) => !p.includes("focus-without-user-activation");
				check("nothing went wrong in either page", [...ana.problems, ...ben.problems].filter(quiet).length === 0, [...ana.problems, ...ben.problems].filter(quiet).join(" | "));
				done();
			}),
		),
	),
);
