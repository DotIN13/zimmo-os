// The dock: places, apps, Agent work, minimised windows and the Trash (spec §5). What is in it is
// in the shell's state (dock.items), so an agent can change it; each tile is one element that
// stays while the others come and go.

import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { appIconUrl, fileUrl, iconUrl, tell } from "../core/client.ts";
import { S } from "../core/store.ts";
import type { Win } from "../core/types.ts";
import { togglePanel } from "../feed/Feed.tsx";
import { focus, open } from "./actions.tsx";
import { deskParts } from "./desk.ts";
import { launch } from "./launch.ts";
import { appsOpen, toggleApps } from "./Launchpad.tsx";
import { FRAME_ENTERED } from "../frames/frames.ts";

interface Tile {
	key: string;
	/** a system icon's name, or the address of a picture (an app's own icon) */
	art: string;
	label: string;
	run: () => unknown;
	running?: boolean;
	count?: number;
}

function tiles(): Tile[] {
	const m = S.m;
	if (!m) return [];
	const d = m.desktop;
	const home = m.home;
	const full = (p: string) => (p === "~" ? home : p.startsWith("~/") ? home + p.slice(1) : p);
	const out: Tile[] = [];
	for (const item of m.shell?.dock?.items ?? ["~"]) {
		if (item === "zimmo.agent-work") {
			const going = m.tasks.filter((t) => !t.standing && ["asked", "working", "waiting"].includes(t.status)).length;
			out.push({ key: item, art: "icon-agents", label: "Agent work", run: () => togglePanel("tasks"), count: going });
			continue;
		}
		const path = full(item);
		if (path.endsWith(".app")) {
			const app = m.apps.find((a) => a.folder.toLowerCase() === path.toLowerCase());
			if (!app) continue;
			const mine = d.windows.filter((w) => w.appId === app.id);
			out.push({ key: item, art: appIconUrl(app, "icon-notes"), label: app.name, run: () => launch(app, S.m?.desktop.windows.filter((w) => w.appId === app.id) ?? []), running: mine.length > 0 });
			continue;
		}
		out.push({ key: item, art: "icon-folders", label: path === home ? "Folders" : (path.split("/").pop() ?? path), run: () => open(path), running: d.windows.some((w) => w.appId === "zimmo.folders") && path === home });
	}
	// every app, one press away: the second tile, whatever else the person keeps in the dock
	out.splice(Math.min(1, out.length), 0, { key: "apps", art: "icon-apps", label: "Apps", run: toggleApps, running: appsOpen() });
	return out;
}

function TileButton(props: { tile: Tile }) {
	// a pressed tile hops; it is the same element whatever the dock hears meanwhile, so the hop is not cut short
	const [hop, setHop] = createSignal(false);
	return (
		<button
			class={{ running: !!props.tile.running, hop: hop() }}
			aria-label={props.tile.label}
			onClick={() => {
				setHop(true);
				setTimeout(() => setHop(false), 750);
				props.tile.run();
			}}
		>
			<span class="tile" style={{ display: "block", "background-image": `url("${props.tile.art.startsWith("/") ? props.tile.art : iconUrl(props.tile.art)}")` }} />
			<Show when={props.tile.count}>
				<span class="count">{String(props.tile.count)}</span>
			</Show>
			<span class="tip">{props.tile.label}</span>
		</button>
	);
}

// ── a dock that hides: when it comes up and when it goes (spec §5) ──────────
//
// As the Mac's hidden Dock does: it comes up when the pointer reaches its edge and rests there a
// moment, and stays up while it is in use: the pointer on it, a press or a drag that began on it,
// the keys in it (reached by Tab, not the focus a click leaves behind), or something it opened (Apps). When nothing holds it any more it waits before it
// goes, so a slip of the hand off it does not send it away. A file dragged to the edge brings it up
// too, to be dropped on. `data-dock-up` on the root is what the styles read (settings.css).

/** How long the pointer rests at the edge before the dock comes, and how long it waits before going. */
export const DOCK_COMES_MS = 120;
export const DOCK_GOES_MS = 700;
/** A page's word that the pointer is in it ends a hover hold only this long after the hold began. */
const HOVER_SETTLES_MS = 600;

const holds = new Set<string>();
/** when each hold began, by the clock a page's word is dated with */
const since = new Map<string, number>();
const clock = () => performance.timeOrigin + performance.now();
let coming = 0;
let going = 0;
const up = (on: boolean) => document.documentElement.toggleAttribute("data-dock-up", on);

function decide() {
	clearTimeout(going);
	// what holds it, for a check or a person looking at the page to read
	document.documentElement.dataset.dockHolds = [...holds].join(" ");
	// the composer on hover brings the dock with it only while a window fills the desktop
	const counted = [...holds].filter((h) => h !== "composer" || document.documentElement.hasAttribute("data-full"));
	if (counted.length) {
		clearTimeout(coming);
		up(true);
	} else going = window.setTimeout(() => up(false), DOCK_GOES_MS);
}
function hold(why: string, on: boolean) {
	const had = holds.has(why);
	if (on === had) return;
	if (on) (holds.add(why), since.set(why, clock()));
	else holds.delete(why);
	decide();
}

/** Whether the dock hides now: set to, or out of the way of a window that fills the desktop. */
const hides = () => document.documentElement.hasAttribute("data-dock-hides") || document.documentElement.hasAttribute("data-full");
/** Whether a point of the shell's page is at the edge the dock is on. */
function atEdge(p: { x: number; y: number }) {
	const side = document.documentElement.getAttribute("data-dock");
	return side === "left" ? p.x <= 4 : side === "right" ? p.x >= innerWidth - 5 : p.y >= innerHeight - 5;
}

/** The pointer reached the dock's edge (an edge strip, drawn over any window that fills the desktop). */
export function edgeReached(e: PointerEvent | DragEvent) {
	// a window being dragged to the bottom does not bring the dock up; a file being dragged does
	if (e instanceof PointerEvent && e.buttons) return;
	clearTimeout(coming);
	// (already up, or a file to drop: at once)
	if (e.type.startsWith("drag") || document.documentElement.hasAttribute("data-dock-up")) return hold("edge", true);
	coming = window.setTimeout(() => hold("edge", true), DOCK_COMES_MS);
}
export function edgeLeft(e?: PointerEvent | DragEvent) {
	// off the edge onto the dock itself (it rose over the pointer): the dock holds itself now
	const onto = e?.relatedTarget as Element | null | undefined;
	if (onto?.closest?.(".dock")) {
		clearTimeout(coming);
		hold("pointer", true);
		return hold("edge", false);
	}
	clearTimeout(coming);
	hold("edge", false);
}

/** A press on the dock holds it until it ends. The tile keeps the pointer, so the end is heard even
 *  over an app's window (whose page would take it); let go off the tile, it is no click. */
let pressedOn: Element | null = null;
function pressed(e: PointerEvent) {
	if (e.button !== 0) return;
	hold("press", true);
	// app pages run apart and would take the release for themselves; while the press lasts they let it by
	document.documentElement.toggleAttribute("data-dock-pressed", true);
	pressedOn = (e.target as Element).closest("button");
	try {
		pressedOn?.setPointerCapture(e.pointerId);
	} catch {}
}
function released(e: PointerEvent) {
	if (!holds.has("press")) return;
	const on = pressedOn;
	pressedOn = null;
	document.documentElement.toggleAttribute("data-dock-pressed", false);
	hold("press", false);
	if (!on || e.type !== "pointerup") return;
	const r = on.getBoundingClientRect();
	const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
	if (!inside) {
		const stop = (c: Event) => (c.stopPropagation(), c.preventDefault());
		addEventListener("click", stop, { capture: true, once: true });
		setTimeout(() => removeEventListener("click", stop, true), 0);
	}
}

export function Dock() {
	const minimised = () => S.m?.desktop.windows.filter((w) => w.minimized) ?? [];
	// a press that began on the dock holds it until it ends, wherever the pointer is then (released)
	onSettled(() => {
		const ended = released;
		addEventListener("pointerup", ended, true);
		addEventListener("pointercancel", ended, true);
		addEventListener("dragend", () => hold("drag", false), true);
		// the pointer went into an app's page: it is on neither the dock, its edge, nor the composer
		// The pointer moved in an app's page: what it held by hovering (the dock, its edge, the composer)
		// it holds no more. A backstop for a leave the browser did not report: only a hold that began well
		// before that move ends (the page and the shell run apart and come to their moves in either
		// order; the page says it again as the pointer goes on moving there).
		const left = (e: Event) => {
			const { at = 0, point } = ((e as CustomEvent).detail ?? {}) as { at?: number; point?: { x: number; y: number } | null };
			// a move at the screen's edge, taken by a page that reaches it (a window that fills the desktop): the edge
			if (point && hides() && atEdge(point)) {
				if (!holds.has("edge")) {
					clearTimeout(coming);
					coming = window.setTimeout(() => hold("edge", true), DOCK_COMES_MS);
				}
				return;
			}
			for (const why of ["pointer", "edge", "composer"]) if (holds.has(why) && at > (since.get(why) ?? 0) + HOVER_SETTLES_MS) hold(why, false);
		};
		addEventListener(FRAME_ENTERED, left);
		const wrap = document.querySelector(".composer-wrap");
		const composerIn = () => hold("composer", true);
		const composerOut = () => hold("composer", false);
		wrap?.addEventListener("pointerenter", composerIn);
		wrap?.addEventListener("pointerleave", composerOut);
		return () => {
			removeEventListener("pointerup", ended, true);
			removeEventListener("pointercancel", ended, true);
			removeEventListener(FRAME_ENTERED, left);
			wrap?.removeEventListener("pointerenter", composerIn);
			wrap?.removeEventListener("pointerleave", composerOut);
			holds.clear();
			up(false);
		};
	});
	// what the dock opened keeps it up while it is open
	createEffect(
		() => appsOpen(),
		(open) => hold("apps", open),
	);
	const restore = (w: Win) => tell("window_arrange", { id: w.id, minimized: false, workspace: S.m?.desktop.current }).then(() => focus(w.id));
	return (
		<nav
			class="dock glass"
			aria-label="Dock"
			ref={(el) => (deskParts.dock = el)}
			onPointerEnter={() => (hold("pointer", true), hold("edge", false))}
			onPointerLeave={() => hold("pointer", false)}
			onPointerDown={pressed}
			onDragStart={() => hold("drag", true)}
			onDragEnter={() => hold("drag", true)}
			onDragLeave={(e) => !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null) && hold("drag", false)}
			onDrop={() => hold("drag", false)}
			onFocusIn={(e) => (e.target as Element).matches(":focus-visible") && hold("keys", true)}
			onFocusOut={(e) => !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null) && hold("keys", false)}
		>
			<For each={tiles()} keyed={(t) => t.key}>
				{(t) => <TileButton tile={t()} />}
			</For>
			<Show when={minimised().length}>
				<span class="sep" />
			</Show>
			<For each={minimised()} keyed={(w) => w.id}>
				{(w) => {
					// a picture shows itself; any other window wears its app's icon, with its name on hover
					const picture = () => w().appId === "zimmo.image";
					const art = () => appIconUrl(S.m?.apps.find((a) => a.id === w().appId), "icon-notes");
					return (
						<button class={["mini", { picture: picture() }]} aria-label={`${w().title}, minimised`} onClick={() => restore(w())}>
							<span class="tile" style={{ display: "block", "background-image": `url("${picture() ? fileUrl(w().file) : art()}")` }} />
							<Show when={picture()}>
								<span class="badge" style={{ "background-image": `url("${art()}")` }} />
							</Show>
							<span class="tip">{w().title}</span>
						</button>
					);
				}}
			</For>
			<span class="sep" />
			<TileButton tile={{ key: "trash", art: "icon-trash", label: "Trash", run: () => open(`${S.m?.home}/Trash`) }} />
		</nav>
	);
}
