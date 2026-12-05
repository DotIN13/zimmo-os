// The desktop: menu bar, desktop icons, stickers, windows, banners, composer and dock, drawn from
// the mirror and kept current by events (spec §5).
//
// Every part reads what it shows from the mirror, so an event changes only what shows the thing
// that changed. This file puts the parts in their layers and does what an event asks beyond the
// mirror: a banner for a new notification, an agent's name on the window it changed, the Desktop
// listed again when a file on it changed.

import { createEffect, onCleanup, onSettled } from "solid-js";
import { tell, upload } from "../core/client.ts";
import { actorOf, onEvent, S, windowById } from "../core/store.ts";
import type { CoreEvent, EventOf } from "../core/types.ts";
import { accountsSheet } from "../chat/AccountsSheet.tsx";
import { Composer } from "../chat/Composer.tsx";
import { hearChat, loadChat } from "../chat/conversations.ts";
import { focusComposer, watching } from "../chat/talk.ts";
import { feedDoes, Panel, togglePanel } from "../feed/Feed.tsx";
import { frameOf } from "../frames/frames.ts";
import { kept, warm } from "../frames/pack.ts";
import { banner, Banners } from "../nc/banners.tsx";
import { ncDoes, ncOpen, NotificationCenter, toggleNC } from "../nc/Center.tsx";
import { TrustedSheets } from "../nc/Trusted.tsx";
import { Overview, toggleOverview } from "../overview/Overview.tsx";
import { Launchpad, toggleApps } from "./Launchpad.tsx";
import { toggleStop } from "../roster/Roster.tsx";
import { announce } from "../ui/kit.tsx";
import { SheetHost } from "../ui/sheet.tsx";
import { closeWindow, fail, focus, open, shortcutSheet, undone } from "./actions.tsx";
import { creditWindow, reloadWindow, watchDesk } from "./desk.ts";
import { Dock, edgeLeft, edgeReached } from "./Dock.tsx";
import { Icons, loadIcons } from "./Icons.tsx";
import { followLook } from "./look.ts";
import { followSettings } from "./settings.ts";
import { loadShares } from "../share/shares.ts";
import { Menubar } from "./Menubar.tsx";
import { duplicateSticker, Stickers } from "./Widgets.tsx";
import { Windows } from "./Windows.tsx";
import { isOut } from "../native.ts";

void accountsSheet; // the composer opens it through talk.ts
ncDoes.undone = feedDoes.undone = undone as (result: unknown) => void;
ncDoes.open = feedDoes.open = open;

// these avoid macOS's Spaces keys and the browser's tab keys (U4)
function shortcuts(e: KeyboardEvent) {
	const d = S.m?.desktop;
	if (!(e.ctrlKey && e.altKey) || !d) return;
	const at = d.workspaces.findIndex((s) => s.id === d.current);
	const go = (i: number) => {
		const to = d.workspaces[i];
		if (to && to.id !== d.current) tell("workspace_switch", { id: to.id });
	};
	const key = e.code;
	if (key === "ArrowRight") go(at + 1);
	else if (key === "ArrowLeft") go(at - 1);
	else if (key === "ArrowUp") toggleOverview();
	else if (/^Digit[1-9]$/.test(key)) go(Number(key.slice(5)) - 1);
	else if (key === "Escape") toggleStop();
	else if (key === "KeyN") toggleNC();
	else if (key === "Space") focusComposer();
	else if (key === "KeyA") toggleApps();
	else if (key === "Slash") shortcutSheet();
	else return;
	e.preventDefault();
}

// an agent's change to a window shows its name on that window, and is announced, batched (U5)
const told = new Map<string, { count: number; timer?: ReturnType<typeof setTimeout> }>();
function credit(e: EventOf<"state.changed">) {
	const actor = actorOf(e.actor);
	// someone else's change to a shared file is credited on its window too, and not announced: they are seen there
	const met = !!actor && actor.id.startsWith("share.");
	if (actor?.kind !== "agent" && !met) return;
	for (const id of e.windows ?? []) {
		const w = windowById(id);
		if (!w || w.widget) continue;
		creditWindow(id, actor.id);
		if (met) continue;
		const key = `${actor.id}:${id}`;
		const entry = told.get(key) ?? { count: 0 };
		entry.count += e.ops.length;
		clearTimeout(entry.timer);
		const title = w.title;
		entry.timer = setTimeout(() => {
			announce(`${actor.name} changed ${entry.count} item${entry.count === 1 ? "" : "s"} in ${title}`);
			told.delete(key);
		}, 1500);
		told.set(key, entry);
	}
}

/**
 * What a built-in page asks of the desktop itself, for what its own file cannot hold: a sticker's
 * copy and putting it away. Only ZimmoOS's own apps are heard (their ids are reserved), and only
 * on the screen where the person pressed: the event reaches every screen.
 */
function asked(e: EventOf<"ui.action">) {
	const w = windowById(e.window);
	const frame = w && frameOf(w.id);
	if (!w || !frame || !document.hasFocus() || document.activeElement !== frame) return;
	if (w.appId === "zimmo.sticker" && e.action === "duplicate") duplicateSticker(w);
	else if (w.appId === "zimmo.sticker" && e.action === "put-away") closeWindow(w.id);
}

/** What an event asks of the desktop beyond the mirror, which has already taken it in. */
function onChange(e: CoreEvent) {
	switch (e.type) {
		case "window.arranged":
			// bound to another app or commit: the window's page loads again from that one
			if (e.reload && e.window?.id) reloadWindow(e.window.id);
			break;
		case "ui.action":
			asked(e);
			break;
		case "state.changed":
			credit(e);
			break;
		case "share.changed":
		case "share.presence":
		case "share.line":
			void loadShares();
			break;
		case "shell.notification": {
			// no banner for what the open conversation is already showing
			const n = e.notification;
			if (e.banner && n && !n.answer && n.kind !== "sign-in" && !ncOpen() && !(n.data?.chat && watching(n.data.chat))) banner(n);
			break;
		}
		case "shell.chat":
			hearChat(e);
			// A conversation cut back (Go back) or begun again: the Core says only that it was, so
			// what it still holds is asked for. (The reference shell showed it empty until a reload.)
			if (e.reset) loadChat(e.agent);
			break;
		case "file.changed": {
			const desk = `${S.m?.home}/Desktop`;
			if (e.path?.startsWith(desk) || e.from?.startsWith(desk)) loadIcons();
			break;
		}
	}
}

export function Desktop(props: { lock: () => void }) {
	let desk: HTMLElement | undefined;
	followLook();
	onCleanup(followSettings(props.lock));
	// The window in front fills the desktop: the dock and the composer step out of its way, and come
	// back when the pointer reaches the screen's edge or the composer is in use (styles/settings.css).
	createEffect(
		() => {
			const d = S.m?.desktop;
			if (!d) return false;
			let front: { z: number; maximized: boolean } | undefined;
			for (const w of d.windows) if (w.workspace === d.current && !w.minimized && !isOut(w.id) && (!front || w.z > front.z)) front = w;
			return !!front?.maximized;
		},
		(full) => {
			if (full) document.documentElement.setAttribute("data-full", "yes");
			else document.documentElement.removeAttribute("data-full");
		},
	);
	onCleanup(() => document.documentElement.removeAttribute("data-full"));
	void loadShares();
	// what the apps start with is fetched ahead, once the desktop has settled (frames/pack.ts)
	const ahead = setTimeout(() => warm((S.m?.apps ?? []).filter((a) => a.builtIn && !a.disabled).map((a) => ({ ref: kept(a.ref, a.stamp), ahead: a.ahead }))), 2500);
	onCleanup(() => clearTimeout(ahead));

	onSettled(() => {
		const stopSizes = desk ? watchDesk(desk) : () => {};
		const stop = onEvent(onChange);
		loadIcons();
		addEventListener("keydown", shortcuts);
		// a recent tell that was not yet seen shows once as a banner, as on a desktop you come back to
		const fresh = S.m?.notifications.findLast((n) => !n.read && !n.answer && ["info", "done"].includes(n.kind) && Date.now() - n.created < 600_000);
		if (fresh) banner(fresh);
		return () => {
			stop();
			stopSizes();
			removeEventListener("keydown", shortcuts);
		};
	});

	// a press on the bare desk takes focus from the window that had it
	const pressed = (e: PointerEvent) => {
		const target = e.target as HTMLElement;
		if ((target === desk || target.classList.contains("layer")) && S.m?.desktop.focus) focus(null);
	};
	// a file dropped on the desk from this computer goes to the Desktop folder, and shows as an icon
	const overDesk = (e: DragEvent) => e.dataTransfer?.types.includes("Files") && !(e.target as Element).closest?.(".composer") && e.preventDefault();
	const dropped = (e: DragEvent) => {
		if (!e.dataTransfer?.types.includes("Files") || (e.target as Element).closest?.(".composer")) return;
		e.preventDefault();
		for (const file of [...e.dataTransfer.files].slice(0, 10)) upload("~/Desktop", file.name, file).catch(fail);
	};

	return (
		<>
			<Menubar lock={props.lock} />
			<main class="desk" aria-label="Desktop" ref={desk} onPointerDown={pressed} onDragOver={overDesk} onDrop={dropped}>
				<Icons />
				<Stickers />
				<Windows />
				<Composer />
				<Dock />
				{/* where the pointer finds the dock and the composer again while a window fills the desktop */}
				<div class="full-edge bottom" aria-hidden="true" onPointerEnter={edgeReached} onPointerLeave={edgeLeft} onDragEnter={edgeReached} onDragLeave={edgeLeft} onDrop={edgeLeft} />
				<div class="full-edge side" aria-hidden="true" onPointerEnter={edgeReached} onPointerLeave={edgeLeft} onDragEnter={edgeReached} onDragLeave={edgeLeft} onDrop={edgeLeft} />
				<Banners />
				<NotificationCenter />
				<div class="layer" style={{ "z-index": 58 }}>
					<Launchpad />
					<Panel />
					<Overview />
					<SheetHost />
					<TrustedSheets />
				</div>
			</main>
		</>
	);
}

export { togglePanel };
