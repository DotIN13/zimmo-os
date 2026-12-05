// Desktop icons: the files in ~/Desktop. Each can be moved and keeps its place in the shell's
// state (icon-grid.ts lays them out); dropped on the composer, a file is sent along with the next
// message. An icon is one element for as long as its file is there.

import { createMemo, createSignal, For } from "solid-js";
import { fileIconUrl, folderIconUrl } from "../../../../system/lib/file-icons.js";
import { call } from "../core/client.ts";
import { actorOf, change, S } from "../core/store.ts";
import type { FileItem } from "../core/types.ts";
import { attachFile, composerBox } from "../chat/talk.ts";
import { fail, open } from "./actions.tsx";
import { deskSize } from "./desk.ts";
import { layIcons, onDesk, type Point } from "./icon-grid.ts";
import { snapped } from "./settings.ts";

const [deskItems, setDeskItems] = createSignal<FileItem[]>([]); // the files in ~/Desktop, as last listed
let loadTimer: ReturnType<typeof setTimeout> | undefined;

/** Lists ~/Desktop again, a moment after the last change to it. */
export function loadIcons() {
	clearTimeout(loadTimer);
	loadTimer = setTimeout(async () => {
		const home = S.m?.home;
		if (!home) return;
		const { items } = await call("file_list", { path: `${home}/Desktop` }).catch(() => ({ items: [] as FileItem[] }));
		setDeskItems(items);
	}, 80);
}

const places = () => S.m?.shell?.desktop?.places ?? {};
// a sticker on the desktop is its widget, not an icon; one that was put away is a file like any other
const fileItems = () => deskItems().filter((i) => !(i.name.endsWith(".sticker") && S.m?.desktop.widgets.some((w) => w.file === i.path)));
/** The places Settings keeps on the desktop besides the files in ~/Desktop: each a way into its folder. They sit in the grid. */
const placeItems = (): FileItem[] => {
	const home = S.m?.home ?? "";
	const full = (p: string) => (p === "~" ? home : p.startsWith("~/") ? home + p.slice(1) : p);
	const taken = new Set(fileItems().map((i) => i.name));
	return (S.m?.shell?.desktop?.icons ?? [])
		.map(full)
		.filter((p, n, all) => p.startsWith("/") && all.indexOf(p) === n && !taken.has(p.split("/").pop() ?? ""))
		.map((path) => ({ name: path === home ? "Home" : (path.split("/").pop() ?? path), path, kind: "folder", type: null, size: null, changed: 0, madeBy: null, changedBy: null, app: null, role: null, place: true }) as FileItem & { place: true });
};
const iconItems = () => [...fileItems(), ...placeItems()];
/** Has any icon a place of its own? (Tidy has something to do then.) */
export const anyPlaced = () => iconItems().some((i) => places()[i.name]);

/**
 * The picture of a file or a folder on the desktop: the file's own, by its ending (a sheet of
 * paper that says what it is), never the icon of the app that opens it. It is a drawing, so it
 * is sharp at every icon size; and a picture, so the word on the sheet is no part of the icon's name.
 */
const iconFor = (item: FileItem) => (item.kind === "folder" ? folderIconUrl(64) : fileIconUrl(item.name, 64));

/** Keeps an icon's new place (null: back in the grid). Shown at once; taken back if the Core says no. */
function placeIcon(item: Pick<FileItem, "name" | "path">, place: Point | null) {
	const before = places()[item.name];
	const set = (to: Point | null | undefined) =>
		change((m) => {
			const shell = (m.shell ??= {});
			const kept = ((shell.desktop ??= {}).places ??= {});
			if (to) kept[item.name] = { x: to.x, y: to.y };
			else delete kept[item.name];
		});
	set(place);
	return call("desktop_arrange", { path: item.path, place }).catch((err) => {
		set(before ? { x: before.x, y: before.y } : null);
		fail(err);
	});
}

/** Every moved icon back in the grid. */
export const tidyIcons = () =>
	iconItems()
		.filter((i) => places()[i.name])
		.reduce((done, item) => done.then(() => placeIcon(item, null)), Promise.resolve() as Promise<unknown>);

export function Icons() {
	const layout = createMemo(() =>
		layIcons(
			iconItems().map((i) => i.name),
			places(),
			deskSize(),
		),
	);
	return (
		<div class="layer">
			<For each={iconItems()} keyed={(i) => i.path}>
				{(item) => <IconView item={item()} at={layout().get(item().name)} />}
			</For>
		</div>
	);
}

function IconView(props: { item: FileItem; at: (Point & { placed: boolean }) | undefined }) {
	let node: HTMLButtonElement | undefined;
	// while it is in the person's hand it is where the hand is
	const [held, setHeld] = createSignal<Point | null>(null);
	const at = () => held() ?? props.at ?? { x: 0, y: 0 };
	const maker = () => (props.item.madeBy ? actorOf(props.item.madeBy) : null);

	/** Opens what the icon stands for. A sticker that was put away comes back where its icon is. */
	const openIt = () => {
		const item = props.item;
		if (item.name.endsWith(".sticker") && node) return call("window_create", { file: item.path, place: { x: node.offsetLeft, y: node.offsetTop } }).catch(fail);
		return open(item.path);
	};

	// press and drag moves it; a press that does not travel is still a click
	const press = (e: PointerEvent) => {
		// a place kept by Settings stays in the grid: only a file on the desktop has a place of its own
		if (e.button !== 0 || !node || (props.item as { place?: boolean }).place) return;
		const el = node;
		// the icon holds the pointer from the press: a fast hand leaves the icon before it has moved
		el.setPointerCapture(e.pointerId);
		const start = { x: e.clientX, y: e.clientY, left: el.offsetLeft, top: el.offsetTop };
		let dragged = false;
		let now: Point = { x: start.left, y: start.top };
		const move = (ev: PointerEvent) => {
			const dx = ev.clientX - start.x;
			const dy = ev.clientY - start.y;
			if (!dragged && Math.hypot(dx, dy) < 4) return;
			dragged = true;
			now = onDesk({ x: start.left + dx, y: start.top + dy }, deskSize());
			setHeld(now);
		};
		const up = () => {
			el.removeEventListener("pointermove", move);
			el.removeEventListener("pointerup", up);
			el.removeEventListener("pointercancel", up);
			el.removeEventListener("lostpointercapture", up);
			if (!dragged) return;
			dragged = false;
			const item = props.item;
			// dropped on the composer, a file is sent along with the next message and its icon stays where it was
			const box = composerBox();
			const r = el.getBoundingClientRect();
			const [cx, cy] = [r.left + r.width / 2, r.top + r.height / 2];
			if (box && item.kind !== "folder" && cx > box.left && cx < box.right && cy > box.top - 20 && cy < box.bottom + 20) {
				setHeld(null);
				return attachFile(item.path);
			}
			// its place is in the mirror before the hand lets go of it, so it does not jump back for a moment
			placeIcon(item, snapped(now, deskSize()));
			setHeld(null);
		};
		el.addEventListener("pointermove", move);
		el.addEventListener("pointerup", up);
		el.addEventListener("pointercancel", up);
		el.addEventListener("lostpointercapture", up);
	};

	return (
		<button
			ref={node}
			class={["desk-icon adapts", { placed: !!props.at?.placed, dragging: !!held() }]}
			title={maker()?.kind === "agent" ? `Made by ${maker()?.name}` : props.item.name}
			style={{ left: `${at().x}px`, top: `${at().y}px` }}
			onDblClick={openIt}
			onKeyDown={(e) => e.key === "Enter" && openIt()}
			onPointerDown={press}
		>
			<span class="tile" style={{ "background-image": `url("${iconFor(props.item)}")` }} />
			<span>{props.item.name.replace(/\.[^.]+$/, "")}</span>
		</button>
	);
}
