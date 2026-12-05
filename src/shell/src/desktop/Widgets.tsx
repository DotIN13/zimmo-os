// Widgets: stickers on the desktop, glances in the menu bar (spec §5.1). Each is a small page in
// its own sandboxed frame, as a window's is, without a window's chrome. A widget is made once and
// stays the same element; only its place follows the mirror.

import { createSignal, For, onCleanup, untrack } from "solid-js";
import { call, tell, windowState } from "../core/client.ts";
import { actorOf, appOf, change, S, windowById } from "../core/store.ts";
import type { Win } from "../core/types.ts";
import { mountFrame, unmountFrame } from "../frames/frames.ts";
import { svg } from "../ui/icons.ts";
import { lingering, type Lingering } from "../ui/presence.tsx";
import { closeWindow, fail } from "./actions.tsx";

export const slotOf = (w: Win) => appOf(w)?.window?.slot ?? "desktop";
const byId = (a: Win, b: Win) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const widgets = (slot: "desktop" | "menubar") => () => (S.m?.desktop.widgets ?? []).filter((w) => (slotOf(w) === "menubar") === (slot === "menubar")).sort(byId);

/** The stickers, on the wallpaper. */
export function Stickers() {
	const rows = lingering(widgets("desktop"), (w) => w.id, 280);
	return (
		<div class="layer">
			<For each={rows()}>{(row) => <Sticker row={row} />}</For>
		</div>
	);
}

function Sticker(props: { row: Lingering<Win> }) {
	const row = props.row;
	const id = row.key;
	const w = row.item;
	let node: HTMLDivElement | undefined;
	let sizeTimer: ReturnType<typeof setTimeout> | undefined;
	const [dragging, setDragging] = createSignal(false);
	/** The tilt its page asked for; null is the tilt the window was given when it was put down. */
	const [tilt, setTilt] = createSignal<number | null>(null);

	// The sticker's page says how large its frame is and how far it is tilted: both are in its state,
	// which only the page reads. The frame is sized to that here, since nothing can draw outside it.
	// The size is kept with the window's place too, so the frame starts right the next time it is drawn.
	const sized = ({ w: wide, h: tall, tilt: asked }: { w?: number; h?: number; tilt?: number | null }) => {
		const live = windowById(id);
		if (!live) return;
		if (Number.isFinite(wide) && Number.isFinite(tall)) {
			const size = { w: Math.max(120, Math.min(640, Math.round(wide as number))), h: Math.max(100, Math.min(640, Math.round(tall as number))) };
			const place = live.place.desktop;
			if (place.w !== size.w || place.h !== size.h) {
				change((m) => {
					const mine = m.desktop.widgets.find((x) => x.id === id);
					if (mine) Object.assign(mine.place.desktop, size);
				});
				clearTimeout(sizeTimer);
				sizeTimer = setTimeout(() => tell("window_arrange", { id, place: size }), 500);
			}
		}
		if (asked === null || Number.isFinite(asked)) setTilt(asked === null || asked === undefined ? null : Math.max(-12, Math.min(12, asked)));
	};
	const frame = untrack(() => mountFrame({ id, title: w().title, frame: w().frame }, { onResize: sized }));
	onCleanup(() => {
		clearTimeout(sizeTimer);
		unmountFrame(id);
	});

	const grip = (handle: HTMLElement) =>
		handle.addEventListener("pointerdown", (e) => {
			const live = windowById(id);
			if (!live) return;
			handle.setPointerCapture(e.pointerId);
			setDragging(true);
			const start = { x: e.clientX, y: e.clientY, px: live.place.desktop.x, py: live.place.desktop.y };
			let at = { x: start.px, y: start.py };
			const move = (ev: PointerEvent) => {
				at = { x: Math.round(start.px + ev.clientX - start.x), y: Math.round(start.py + ev.clientY - start.y) };
				change((m) => {
					const mine = m.desktop.widgets.find((x) => x.id === id);
					if (mine) Object.assign(mine.place.desktop, at);
				});
			};
			const up = () => {
				setDragging(false);
				handle.removeEventListener("pointermove", move);
				handle.removeEventListener("pointerup", up);
				handle.removeEventListener("pointercancel", up);
				tell("window_arrange", { id, place: at });
			};
			handle.addEventListener("pointermove", move);
			handle.addEventListener("pointerup", up);
			handle.addEventListener("pointercancel", up);
		});

	const where = () => w().file.split("/").slice(-2, -1)[0] ?? "its folder";
	const away = () => `Put away: the sticker leaves the desktop and its file stays in ${where()}. Open the file to bring it back.`;
	const place = () => w().place.desktop;
	return (
		<div
			ref={node}
			class={["widget", { dragging: dragging(), leaving: row.leaving() }]}
			data-id={id}
			aria-label={`Sticker ${w().title}`}
			style={{ left: `${place().x}px`, top: `${place().y}px`, width: place().w && place().h ? `${place().w}px` : undefined, height: place().w && place().h ? `${place().h}px` : undefined, "--r": `${tilt() ?? w().rotation ?? 0}deg` }}
		>
			{frame}
			<div class="grip" title="Drag to move" ref={grip} />
			<button class="close" aria-label={away()} title={away()} innerHTML={svg("x", 11, 3)} onClick={() => closeWindow(id)} />
		</div>
	);
}

/** A copy of a sticker, as a file of its own beside it on the Desktop and a widget a little down and right. */
export async function duplicateSticker(w: Win) {
	try {
		const { state } = await windowState(w.id);
		const dir = `${S.m?.home}/Desktop`;
		const taken = new Set((await call("file_list", { path: dir })).items.map((i) => i.name.toLowerCase()));
		const stem = w.title.replace(/ copy( \d+)?$/, "");
		let name = `${stem} copy`;
		for (let n = 2; taken.has(`${name}.sticker`.toLowerCase()); n++) name = `${stem} copy ${n}`;
		const p = windowById(w.id)?.place.desktop ?? w.place.desktop;
		await call("window_create", { file: `${dir}/${name}.sticker`, app: "zimmo.sticker", state, place: { x: p.x + 28, y: p.y + 28, w: p.w, h: p.h } });
	} catch (err) {
		fail(err);
	}
}

/** The glances: a menu bar item is a tiny page in a frame 24 px high and at most 240 px wide. */
export function Glances() {
	return (
		<For each={widgets("menubar")()} keyed={(w) => w.id}>
			{(w) => <Glance w={w()} />}
		</For>
	);
}

function Glance(props: { w: Win }) {
	const id = untrack(() => props.w.id);
	const frame: HTMLIFrameElement = untrack(() =>
		mountFrame({ id, title: props.w.title, frame: props.w.frame }, { onResize: (size) => size.w && (frame.style.width = `${Math.min(240, Math.max(20, size.w))}px`) }),
	);
	onCleanup(() => unmountFrame(id));
	return (
		<span class="extra" title={`${props.w.title}, from ${actorOf(props.w.opener)?.name ?? props.w.opener}`}>
			{frame}
		</span>
	);
}
