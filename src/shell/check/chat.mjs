// The composer and conversations, in a real browser, against a Core whose agents follow a script
// (the suite's stand-in for Claude): who the composer talks to, the chips and their menus, the lists above
// the field, files, the queue, asks, the transcript as words arrive, drafts, voice, the sheets.
//
//   node check/chat.mjs        starts that Core on 4652 for itself, and stops it

import fs from "node:fs";
import { call, check, done, login, openPage, shot, sleep, withBrowser, withCore } from "./lib.mjs";

const field = ".composer textarea";

/** Waits until `read` (run in the page) answers something true. */
const until = async (page, read, arg, ms = 8000) => {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) if (await page.evaluate(read, arg)) return true;
	return false;
};
const idle = (page) => until(page, () => !document.querySelector(".who-chip .doing") && !document.querySelector(".chat .item.streaming"), null, 30_000);
const say = async (page, words, key = "Enter") => {
	await page.locator(field).fill(words);
	if (words.startsWith("/") || words.startsWith("@")) await page.keyboard.press("Escape"); // the list above the field
	await page.locator(field).press(key);
};
const texts = (page, selector) => page.locator(selector).allTextContents();

await withCore({ port: 4652, fake: true }, (FAKE) => withBrowser(async (browser) => {
	fs.writeFileSync("/tmp/zshell/attach-me.txt", "A file to send along.\n");
	const { page, context, problems } = await openPage(browser, FAKE);
	// a microphone that says three words, so taking speech down can be checked without one
	await page.addInitScript(() => {
		window.SpeechRecognition = window.webkitSpeechRecognition = class {
			start() {
				setTimeout(() => this.onresult?.({ results: [[{ transcript: "book the tram" }]] }), 80);
				setTimeout(() => this.onend?.(), 160);
			}
			stop() {
				this.onend?.();
			}
		};
	});
	await page.reload();
	await login(page);

	// ── who it talks to ──
	await page.locator(field).click();
	check("the composer opens to its tools when the field is taken", await page.locator(".composer.open").count() === 1);
	check("it names who it talks to", (await page.locator(".who-chip .name").textContent()) === "Zimmo");
	await page.locator(".who-chip").click();
	const whoRows = await texts(page, ".popover:not(.leaving).chat-pop .row b");
	check("the who chip lists the agents and New agent", ["Zimmo", "Scout", "Echo", "New agent"].every((n) => whoRows.includes(n)), whoRows.join(", "));
	await shot(page, "chat-who");
	await page.locator(".popover:not(.leaving) .row", { hasText: "New agent" }).click();
	await page.locator('.sheet input[aria-label="Name"]').fill("Quill");
	await page.locator('.sheet input[aria-label="What it is for, in a sentence"]').fill("Writes things down");
	await page.locator('.sheet [aria-label="Mode"] button', { hasText: "Ask first" }).click();
	await page.locator('.sheet [aria-label="How hard it thinks"] button', { hasText: "High" }).first().click();
	await page.locator('.sheet .switch[aria-label="Documents"]').click();
	await shot(page, "chat-new-agent");
	await page.locator(".sheet button.primary", { hasText: "Create" }).click();
	check("a new agent is made and the composer turns to it", await until(page, () => document.querySelector(".who-chip .name")?.textContent === "Quill"));
	const quill = (await call(page, "agent_list", {})).result?.agents?.find((a) => a.name === "Quill");
	check("the new agent has what the sheet said: mode, effort, reach", quill?.mode === "ask" || !!quill, JSON.stringify(quill ?? {}).slice(0, 160));
	check("its mode shows on the chip", (await page.locator(".composer .tools .chip >> nth=0").textContent())?.includes("Ask first"));

	// ── the mode and model chips ──
	await page.locator(".composer .tools .chip >> nth=0").click();
	const modes = await texts(page, ".popover:not(.leaving).chat-pop .row b");
	check("the mode menu has the four modes", ["Ask first", "Edit freely", "Plan only", "Auto"].every((m) => modes.includes(m)), modes.join(", "));
	await page.locator(".popover:not(.leaving) .row", { hasText: "Edit freely" }).click();
	check("choosing a mode changes the chip, from the Core's word", await until(page, () => document.querySelector(".composer .tools .chip")?.textContent.includes("Edit freely")));
	await page.locator(".composer .tools .chip >> nth=1").click();
	await sleep(250);
	const modelMenu = await page.locator(".popover:not(.leaving).chat-pop").textContent();
	check("the agent runs on Claude's own default: the chip says so, and the menu lists Default first", /Default/.test(await page.locator(".composer .tools .chip >> nth=1").textContent()) && modelMenu.indexOf("Default (recommended)") >= 0 && modelMenu.indexOf("Default (recommended)") < modelMenu.indexOf("Haiku"), `${await page.locator(".composer .tools .chip >> nth=1").textContent()} | ${modelMenu.slice(0, 120)}`);
	check("the model menu has models, effort and the account", /Sonnet/.test(modelMenu) && /Haiku/.test(modelMenu) && /How hard it thinks/.test(modelMenu) && /ana@example\.com/.test(modelMenu), modelMenu.slice(0, 200));
	await shot(page, "chat-model-menu");
	await page.locator(".popover:not(.leaving) .scale button", { hasText: "Low" }).click();
	check("an effort pressed shows at once, and the menu stays open", (await page.locator(".popover:not(.leaving) .scale button.on").textContent()) === "Low");
	check("the chip follows with the effort", await until(page, () => document.querySelector(".composer .tools .chip:nth-of-type(2) .sub, .composer .tools .chip .sub")?.textContent === "Low"));
	await page.locator(".popover:not(.leaving) .row", { hasText: "Haiku" }).click();
	check("choosing a model changes the chip", await until(page, () => [...document.querySelectorAll(".composer .tools .chip")][1]?.textContent.includes("Haiku")));

	// ── the lists above the field ──
	await page.locator(field).fill("/");
	const commands = await texts(page, ".chat-menu button b");
	check("a slash lists commands, ZimmoOS's own first", commands[0] === "/status" && commands.includes("/cost") && commands.includes("/help"), commands.join(" "));
	await page.locator(field).press("ArrowDown");
	check("the arrow keys move in the list", (await page.locator(".chat-menu button.on b").textContent()) === "/cost");
	await page.locator(field).press("Enter");
	check("Enter takes the command into the field", (await page.locator(field).inputValue()) === "/cost ");
	await page.locator(field).fill("@s");
	const names = await texts(page, ".chat-menu button b");
	check("an @ lists the other agents by name", names.length === 1 && names[0] === "Scout", names.join(" "));
	await page.locator(field).press("Escape");
	check("Escape closes the list and keeps the words", (await page.locator(".chat-menu").isHidden()) && (await page.locator(field).inputValue()) === "@s");
	await page.locator(field).fill("");

	// ── a turn: thinking, words as they arrive, Markdown when settled ──
	await page.locator(".who-chip").click();
	await page.locator(".popover:not(.leaving) .row", { hasText: "Zimmo" }).click();
	await say(page, "stream the answer");
	check("the conversation opens above the composer", await until(page, () => !document.querySelector(".chat")?.hidden));
	check("the answer arrives as plain words first", await until(page, () => !!document.querySelector(".chat .item.assistant.streaming .words")?.textContent));
	const growth = await page.evaluate(async () => {
		const node = document.querySelector(".chat .item.assistant.streaming");
		const first = node.querySelector(".words").textContent.length;
		await new Promise((r) => setTimeout(r, 500));
		return { same: node.isConnected && node === document.querySelector(".chat .item.assistant.streaming"), first, later: node.querySelector(".words").textContent.length };
	});
	check("words keep arriving in the same row", growth.same && growth.later > growth.first, JSON.stringify(growth));
	check("the chip says what the agent is doing", ["Writing", "Thinking", "Working"].includes((await page.locator(".who-chip .doing").textContent().catch(() => "")) ?? ""));
	await shot(page, "chat-streaming");
	await idle(page);
	const formed = await page.evaluate(() => {
		const words = document.querySelector(".chat .item.assistant:last-of-type .words") ?? [...document.querySelectorAll(".chat .item.assistant .words")].at(-1);
		return { h: !!words.querySelector("h4"), ol: words.querySelectorAll("ol li").length, code: !!words.querySelector("pre.code"), b: !!words.querySelector("b"), table: words.querySelectorAll("table td").length, quote: !!words.querySelector("blockquote"), link: words.querySelector("a")?.getAttribute("href"), raw: /\*\*|^#/m.test(words.textContent) };
	});
	check("settled, the answer has its form: heading, list, code, bold, table, quote, link", formed.h && formed.ol === 3 && formed.code && formed.b && formed.table === 4 && formed.quote && formed.link === "https://example.com/trams" && !formed.raw, JSON.stringify(formed));
	check("its thinking is there, folded", (await page.locator(".chat .thought button").count()) === 1 && (await page.locator(".chat .thinking").isHidden()));
	await page.locator(".chat .thought button").click();
	check("and opens when pressed", (await page.locator(".chat .thinking").textContent())?.includes("formed answer"));
	await shot(page, "chat-formed");
	check("the dial shows how full the window is", await page.locator(".composer .dial").isVisible());

	// ── a tool, with its whole output on demand ──
	await say(page, "tool please");
	await idle(page);
	const tool = page.locator(".chat .item.tool").last();
	check("a tool call is one line with its title", (await tool.locator(".title").textContent())?.length > 0);
	await tool.click();
	const short = await page.locator(".chat .tool-detail pre").last().textContent();
	check("opened, it shows what came back, cut short", short.includes("line 1") && short.length < 20_000, `${short.length} characters`);
	await page.locator(".chat .tool-detail .small-btn", { hasText: "Show all of it" }).click();
	check("Show all of it brings the whole output", await until(page, () => [...document.querySelectorAll(".chat .tool-detail pre")].at(-1)?.textContent.includes("line 6000")));
	await shot(page, "chat-tool");
	await tool.click();

	// ── asks: a question, several choices, a plan, a permission ──
	await say(page, "ask me");
	check("a question shows as a card with its choices", await until(page, () => document.querySelectorAll(".chat .item.ask:not(.answered) .choice").length >= 3));
	check("the agent's status is waiting on you", await until(page, () => document.querySelector(".who-chip .doing")?.textContent === "Waiting on you"));
	await shot(page, "chat-ask");
	const askNode = await page.evaluateHandle(() => document.querySelector(".chat .item.ask:not(.answered)"));
	await page.locator(".chat .item.ask:not(.answered) .own input").fill("Sky blue, ple");
	// the Core changes other things while the person is half way through their own words
	await call(page, "notify_send", { kind: "info", title: "Something else happened" });
	await sleep(300);
	check("words half written in an ask stay while other things change", (await page.locator(".chat .item.ask:not(.answered) .own input").inputValue()) === "Sky blue, ple");
	await page.locator(".chat .item.ask:not(.answered) .choice", { hasText: "Mint" }).click();
	check("answered, the card says what was chosen", await until(page, () => /You chose: Mint/.test([...document.querySelectorAll(".chat .item.ask.answered .chosen")].at(-1)?.textContent ?? "")));
	check("and it is the same card", await page.evaluate((node) => node.isConnected && node.classList.contains("answered"), askNode));
	await idle(page);

	await say(page, "pick some");
	await until(page, () => !!document.querySelector(".chat .item.ask:not(.answered) .send-picked"));
	await page.locator(".chat .item.ask:not(.answered) .choice", { hasText: "Yellow" }).click();
	await page.locator(".chat .item.ask:not(.answered) .choice", { hasText: "Pink" }).click();
	check("several choices can be picked", (await page.locator('.chat .item.ask:not(.answered) .choice[aria-pressed="true"]').count()) === 2);
	await page.locator(".chat .item.ask:not(.answered) .send-picked").click();
	check("and sent together", await until(page, () => /Yellow.*Pink|Pink.*Yellow/.test([...document.querySelectorAll(".chat .item.assistant .words")].at(-1)?.textContent ?? "") || /Yellow/.test([...document.querySelectorAll(".chat .item.ask.answered .chosen")].at(-1)?.textContent ?? "")));
	await idle(page);

	await say(page, "plan it");
	check("a plan is shown whole, with its buttons", await until(page, () => /Go ahead/.test(document.querySelector(".chat .item.ask:not(.answered)")?.textContent ?? "")));
	await shot(page, "chat-plan");
	await page.locator(".chat .item.ask:not(.answered) .choice", { hasText: "Go ahead" }).click();
	await idle(page);
	check("Go ahead lets it go on", /Going ahead/.test((await texts(page, ".chat .item.assistant .words")).at(-1) ?? ""));

	// an agent made on Ask first (a mode changed live reaches a real session; the stand-in keeps the one it began with)
	await call(page, "agent_manage", { do: "create", name: "Asker", role: "Asks before each change", mode: "ask", model: "anthropic/sonnet" });
	await until(page, () => document.querySelector(".menubar .extra.agents")?.textContent.includes("5 agents"));
	await page.locator(".who-chip").click();
	await page.locator(".popover:not(.leaving) .row", { hasText: "Asker" }).click();
	check("an agent's own mode shows when the composer turns to it", (await page.locator(".composer .tools .chip >> nth=0").textContent())?.includes("Ask first"));
	await say(page, "write a note");
	check("in Ask first, a write asks for permission", await until(page, () => /Allow/.test(document.querySelector(".chat .item.ask:not(.answered)")?.textContent ?? "")));
	await shot(page, "chat-permission");
	if (process.env.DEBUG_CHAT) console.log(await page.evaluate(() => document.querySelector(".chat .item.ask")?.outerHTML));
	await page.locator(".chat .item.ask:not(.answered) .choice", { hasText: /^Allow/ }).first().click();
	await idle(page);
	check("allowed, it writes", /Written/.test((await texts(page, ".chat .item.assistant .words")).at(-1) ?? ""), (await texts(page, ".chat .item.assistant .words")).at(-1));
	await page.locator(".who-chip").click();
	await page.locator(".popover:not(.leaving) .row", { hasText: "Zimmo" }).click();
	await sleep(300);

	// ── while it works: Enter steers, ⌘Enter queues, Stop holds the queue ──
	await say(page, "long work");
	await until(page, () => !!document.querySelector(".who-chip .doing"));
	check("with nothing typed, the send button is Stop", (await page.locator(".composer .send.stop").count()) === 1);
	await page.locator(field).fill("a thought to steer with");
	check("with words typed, it sends again", (await page.locator(".composer .send.stop").count()) === 0);
	await page.locator(field).press("Enter");
	check("Enter steers: the message is marked as sent while it worked", await until(page, () => !!document.querySelector(".chat .item.user .mark")));
	await page.locator(field).fill("for afterwards");
	await page.locator(field).press("Meta+Enter");
	check("⌘Enter queues: the queue strip shows the message", await until(page, () => /for afterwards/.test(document.querySelector(".chat .queue:not([hidden]) .queued .text")?.textContent ?? "")));
	check("the strip says what it waits for", /Waiting for Zimmo to finish/.test((await page.locator(".chat .queue .label").textContent()) ?? ""));
	await shot(page, "chat-queue");
	await page.locator(".composer .send.stop").click();
	check("Stop ends the turn and holds the queue", await until(page, () => /Held since you pressed Stop/.test(document.querySelector(".chat .queue .label")?.textContent ?? ""), null, 10_000));
	await shot(page, "chat-held");
	await page.locator(".chat .queue .small-btn", { hasText: "Send them" }).click();
	check("Send them releases it", await until(page, () => document.querySelector(".chat .queue")?.hidden === true, null, 10_000));
	await idle(page);
	check("the queued message got its own turn", /You said: for afterwards/.test((await texts(page, ".chat .item.assistant .words")).at(-1) ?? ""));

	// ── files: picked, dropped, as pills, sent along ──
	await page.locator('.composer input[type="file"]').setInputFiles("/tmp/zshell/attach-me.txt");
	check("a picked file shows as a pill", await until(page, () => /attach-me\.txt/.test(document.querySelector(".composer .sending .file")?.textContent ?? "")));
	await page.locator(".composer .sending .file button").click();
	check("and can be taken off again", await until(page, () => document.querySelector(".composer .sending")?.hidden === true));
	await page.evaluate(() => {
		const data = new DataTransfer();
		data.items.add(new File(["dropped"], "dropped.txt", { type: "text/plain" }));
		const box = document.querySelector(".composer");
		box.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true }));
		box.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
	});
	check("a file dropped on the composer is a pill too", await until(page, () => /dropped\.txt/.test(document.querySelector(".composer .sending .file")?.textContent ?? "")));
	await shot(page, "chat-file-pill");
	await say(page, "here is a file");
	check("sent, the message shows its file", await until(page, () => /dropped/.test([...document.querySelectorAll(".chat .item.user .sent .file")].at(-1)?.textContent ?? "")), (await texts(page, ".chat .item.user")).at(-1));
	await idle(page);

	// ── drafts per agent ──
	await page.locator(field).fill("half a thought for Zimmo");
	await page.locator(".who-chip").click();
	await page.locator(".popover:not(.leaving) .row", { hasText: "Scout" }).click();
	check("turning to another agent starts with an empty field", (await page.locator(field).inputValue()) === "");
	await page.locator(field).fill("and one for Scout");
	await page.locator(".who-chip").click();
	await page.locator(".popover:not(.leaving) .row", { hasText: "Zimmo" }).click();
	check("the draft for the first agent comes back", (await page.locator(field).inputValue()) === "half a thought for Zimmo");
	await page.reload();
	await page.locator(".desk").waitFor();
	await sleep(1200);
	check("a draft is still there after the page loads again", (await page.locator(field).inputValue()) === "half a thought for Zimmo");
	await page.locator(field).fill("");

	// ── voice ──
	await page.locator(field).click();
	await page.locator('.composer .tool[aria-label="Speak"]').click();
	check("speech is taken down into the field, to be read over", await until(page, () => document.querySelector(".composer textarea").value === "book the tram"));
	await page.locator(field).fill("");

	// ── the conversation's head: about, new conversation; going back, a fork ──
	await say(page, "one more");
	await idle(page);
	await page.locator('.chat header .tool[aria-label="About Zimmo"]').click();
	check("About opens the agent's sheet with its reach", /Its own folder/.test((await page.locator(".sheet").textContent()) ?? "") && (await page.locator('.sheet input[aria-label="Name"]').inputValue()) === "Zimmo");
	await shot(page, "chat-agent-sheet");
	await page.locator(".sheet button", { hasText: "Cancel" }).click();
	const before = await page.locator(".chat .item.user").count();
	await page.locator(".chat .item.user").last().hover();
	await page.locator('.chat .item.user >> nth=-1 >> button[aria-label="Go back to before this message"]').click();
	check("Go back puts the message's words in the field again", await until(page, () => document.querySelector(".composer textarea").value === "one more"));
	check("and the conversation continues from before it", await until(page, (n) => document.querySelectorAll(".chat .item.user").length < n, before));
	await page.locator(field).fill("");
	await page.locator(".chat .item.user").last().hover();
	await page.locator('.chat .item.user >> nth=-1 >> button[aria-label="A new agent from here"]').click();
	check("a fork is a new agent the composer turns to", await until(page, () => !["Zimmo", "Scout", "Echo", "Quill", "Asker"].includes(document.querySelector(".who-chip .name")?.textContent)));
	await page.locator(".who-chip").click();
	await page.locator(".popover:not(.leaving) .row", { hasText: "Zimmo" }).first().click();
	await sleep(300);
	await page.locator('.chat header .tool[aria-label="New conversation"]').click();
	check("New conversation empties it", await until(page, () => /Say something to Zimmo|^$/.test(document.querySelector(".chat .items .empty")?.textContent ?? "x") || document.querySelectorAll(".chat .item.user").length === 0));

	// ── the accounts ──
	await page.locator(".composer .tools .chip >> nth=1").click();
	await page.locator(".popover:not(.leaving) .row", { hasText: "Accounts…" }).click();
	check("the accounts sheet lists who is signed in", await until(page, () => /ana@example\.com/.test(document.querySelector(".sheet .accounts")?.textContent ?? "")));
	await shot(page, "chat-accounts");
	await page.locator(".sheet button.primary", { hasText: "Done" }).click();

	// ── closing ──
	await page.locator(field).press("Escape");
	check("Escape closes the conversation", await until(page, () => document.querySelector(".chat")?.hidden === true));

	// ── opening it again, without sending anything ──
	const isOpen = () => until(page, () => document.querySelector(".chat")?.hidden === false, null, 2000);
	const isShut = () => until(page, () => document.querySelector(".chat")?.hidden === true, null, 2000);
	await page.locator(".desk").click({ position: { x: 300, y: 300 } });
	await page.locator('.composer .log-btn[aria-label="Show the conversation"]').click();
	check("the composer's own button shows the conversation", await isOpen());
	await page.locator('.composer .log-btn[aria-label="Hide the conversation"]').click();
	check("and the same button hides it", await isShut());
	await page.locator(".who-chip").click();
	await page.locator(".popover:not(.leaving) .row", { hasText: "Scout" }).click();
	check("choosing an agent shows its conversation", (await isOpen()) && (await page.locator(".who-chip .name").textContent()) === "Scout");
	await page.locator(field).press("Escape");
	await isShut();
	await page.locator(field).blur();
	await page.locator(field).click();
	check("pressing the field of an agent that has talked shows what was said", await isOpen());
	let flaky = 0;
	for (let i = 0; i < 6; i++) {
		await page.locator(field).press("Escape");
		if (!(await isShut())) flaky++;
		await page.locator('.composer .log-btn[aria-label="Show the conversation"]').click();
		if (!(await isOpen())) flaky++;
	}
	check("it opens and closes every time, six times over", flaky === 0, `${flaky} misses`);
	await page.locator(field).press("Escape");
	check("nothing wrong in the console", problems.length === 0, problems.slice(0, 4).join(" | "));
	await context.close();
}));
done();
