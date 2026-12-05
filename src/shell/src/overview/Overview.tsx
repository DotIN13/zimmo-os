// The workspaces overview, as Mission Control (spec §5.2): workspaces along the top, the current
// one's windows below. Press a workspace to go there, drag a window onto one to move it, add and
// remove workspaces. It follows the desktop while it is open; a name being typed is left alone.

import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { artUrl, call, fileUrl, tell } from "../core/client.ts";
import { S } from "../core/store.ts";
import type { Win, Workspace } from "../core/types.ts";
import { wallpaper } from "../desktop/look.ts";
import { fail } from "../nc/banners.tsx";
import { svg } from "../ui/icons.ts";
import { reducedMotion } from "../ui/kit.tsx";
import { Presence } from "../ui/presence.tsx";

const [open, setOpen] = createSignal(false);
let view: HTMLElement | undefined;

export const overviewOpen = open;

export function toggleOverview() {
	if (open()) return close();
	setOpen(true);
}

function close() {
	if (!open()) return;
	// the windows fly back to where they really are while the overview fades over them
	if (view) fly(false, view);
	setOpen(false);
}

/**
 * Each window in the spread starts from (or returns to) the place of the real window behind the
 * overview: its picture is given the transform that puts it exactly there, then let go.
 */
function fly(arriving: boolean, host: HTMLElement) {
	if (reducedMotion()) return;
	for (const item of host.querySelectorAll<HTMLElement>(".spread-item")) {
		const real = document.querySelector<HTMLElement>(`.window[data-id="${item.dataset.id}"]:not([hidden])`);
		const mini = item.querySelector<HTMLElement>(".spread-win");
		if (!real || !mini) {
			if (arriving) item.animate([{ opacity: 0, transform: "scale(0.9)" }, {}], { duration: 350, easing: "ease-out" });
			else item.style.opacity = "0";
			continue;
		}
		const a = real.getBoundingClientRect();
		const b = mini.getBoundingClientRect();
		const there = `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width}, ${a.height / b.height})`;
		if (arriving) {
			item.style.transition = "none";
			item.style.transform = there;
			item.getBoundingClientRect(); // the starting place is taken in before it is let go
			item.style.transition = "";
			item.style.transform = "";
		} else {
			item.style.transitionDuration = "0.3s";
			item.style.transform = there;
		}
	}
}

interface Box {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Lays the windows out in rows, each scaled to fit, keeping their shapes. */
export function layout(windows: Pick<Win, "id" | "place">[], W: number, fullHeight: number): Map<string, Box> {
	const out = new Map<string, Box>();
	if (!windows.length) return out;
	const H = fullHeight - 230;
	const rows = windows.length <= 2 ? 1 : 2;
	const perRow = Math.ceil(windows.length / rows);
	const cellW = Math.min(520, (W - 120) / perRow);
	const cellH = Math.min(380, (H - 40) / rows);
	windows.forEach((w, i) => {
		const row = Math.floor(i / perRow);
		const inRow = Math.min(perRow, windows.length - row * perRow);
		const scale = Math.min((cellW - 50) / w.place.desktop.w, (cellH - 50) / w.place.desktop.h, 0.7);
		const width = w.place.desktop.w * scale;
		const height = w.place.desktop.h * scale;
		const x = W / 2 - (inRow * cellW) / 2 + (i % perRow) * cellW + (cellW - width) / 2;
		const y = 30 + row * cellH + (cellH - height - 26) / 2 + (i % 2 ? 24 : 0);
		out.set(w.id, { x, y, width, height });
	});
	return out;
}

export function Overview() {
	return (
		<Presence when={open()} ms={320}>
			{(leaving) => <View leaving={leaving()} />}
		</Presence>
	);
}

function View(props: { leaving: boolean }) {
	const d = () => S.m?.desktop;
	const paper = (ws: Workspace) => `url("${artUrl(S.m?.shell?.workspaces?.[ws.id]?.wallpaper?.image ?? S.m?.shell?.wallpaper?.image ?? "/System/Art/wallpaper.jpg")}")`;
	const here = () => (d()?.windows.filter((w) => w.workspace === d()?.current) ?? []).sort((a, b) => b.z - a.z);
	const boxes = () => layout(here(), innerWidth, innerHeight);
	let el: HTMLElement | undefined;

	onSettled(() => {
		view = el;
		if (el) fly(true, el);
		const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
		addEventListener("keydown", onKey);
		return () => {
			removeEventListener("keydown", onKey);
			if (view === el) view = undefined;
		};
	});

	return (
		<section
			ref={el}
			class={["overview", { leaving: props.leaving }]}
			role="dialog"
			aria-label="Workspaces overview"
			style={{ "background-image": wallpaper(), "background-size": "cover" }}
		>
			<div class="overview-bar">
				<For each={d()?.workspaces ?? []} keyed={(ws) => ws.id}>
					{(ws) => (
						<div class={["space", { current: ws().id === d()?.current }]} data-id={ws().id}>
							<button class="thumb" aria-label={`Go to ${ws().name}`} style={{ "background-image": paper(ws()) }} onClick={() => (ws().id === d()?.current ? close() : call("workspace_switch", { id: ws().id }).then(close, fail))}>
								{/* each window as a small block where it sits */}
								<For each={d()?.windows.filter((w) => w.workspace === ws().id && !w.minimized) ?? []} keyed={(w) => w.id}>
									{(w) => (
										<i
											style={{
												left: `${(w().place.desktop.x / 1440) * 100}%`,
												top: `${(w().place.desktop.y / 870) * 100}%`,
												width: `${(w().place.desktop.w / 1440) * 100}%`,
												height: `${(w().place.desktop.h / 870) * 100}%`,
											}}
										/>
									)}
								</For>
							</button>
							<SpaceName id={ws().id} name={ws().name} />
							<Show when={(d()?.workspaces.length ?? 0) > 1}>
								<button class="remove" aria-label={`Remove ${ws().name}`} innerHTML={svg("x", 12, 3)} onClick={() => call("workspace_remove", { id: ws().id }).catch(fail)} />
							</Show>
						</div>
					)}
				</For>
				<button class="space-add glass" aria-label="Add a workspace" innerHTML={svg("plus", 20)} onClick={() => call("workspace_create", { name: `Workspace ${(d()?.workspaces.length ?? 0) + 1}` }).catch(fail)} />
			</div>
			<div class="spread" onClick={(e) => (e.target as HTMLElement).classList.contains("spread") && close()}>
				<For each={here()} keyed={(w) => w.id}>
					{(w) => <SpreadItem w={w()} box={boxes().get(w().id)} host={() => el} />}
				</For>
			</div>
		</section>
	);
}

/** A workspace's name, to be changed. What the person is typing is not written over by a change from elsewhere. */
function SpaceName(props: { id: string; name: string }) {
	let input: HTMLInputElement | undefined;
	createEffect(
		() => props.name,
		(name) => {
			if (input && document.activeElement !== input) input.value = name;
		},
	);
	return <input ref={input} class="name" aria-label="Workspace name" onChange={(e) => tell("workspace_rename", { id: props.id, name: e.currentTarget.value })} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />;
}

function SpreadItem(props: { w: Win; box: Box | undefined; host: () => HTMLElement | undefined }) {
	const picture = () => props.w.appId === "zimmo.image";
	const front = () => S.m?.desktop.focus === props.w.id;
	const box = () => props.box ?? { x: 0, y: 0, width: 0, height: 0 };
	const lines = () => [0, 0, 1, 0, 0, 1].slice(0, Math.max(2, Math.floor((box().height - 90) / 19)));

	// press to bring it forward; drag onto a workspace to move it there
	const press = (e: PointerEvent) => {
		const item = e.currentTarget as HTMLElement;
		const host = props.host();
		if (!host) return;
		const { id, workspace } = props.w;
		const start = { x: e.clientX, y: e.clientY };
		let moved = false;
		item.setPointerCapture(e.pointerId);
		const spaces = () => [...host.querySelectorAll<HTMLElement>(".space")];
		const over = (ev: PointerEvent) =>
			spaces().find((s) => {
				const r = s.getBoundingClientRect();
				return ev.clientX > r.left && ev.clientX < r.right && ev.clientY > r.top && ev.clientY < r.bottom;
			});
		const move = (ev: PointerEvent) => {
			if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 6) moved = true;
			if (!moved) return;
			item.classList.add("dragging");
			item.style.transform = `translate(${ev.clientX - start.x}px, ${ev.clientY - start.y}px) scale(0.6)`;
			item.style.transition = "none";
			for (const s of spaces()) s.classList.toggle("drop", s === over(ev));
		};
		const up = (ev: PointerEvent) => {
			item.classList.remove("dragging");
			item.removeEventListener("pointermove", move);
			item.removeEventListener("pointerup", up);
			for (const s of spaces()) s.classList.remove("drop");
			const target = over(ev);
			if (moved && target && target.dataset.id !== workspace) return void tell("window_arrange", { id, workspace: target.dataset.id });
			item.style.transition = "";
			item.style.transform = "";
			if (!moved)
				tell("window_arrange", { id, minimized: false })
					.then(() => tell("window_focus", { id }))
					.then(close);
		};
		item.addEventListener("pointermove", move);
		item.addEventListener("pointerup", up);
	};

	return (
		<button class="spread-item" data-id={props.w.id} style={{ left: `${box().x}px`, top: `${box().y}px` }} aria-label={`${props.w.title}${props.w.minimized ? ", minimised" : ""}`} title={props.w.summary ?? undefined} onPointerDown={press}>
			<div class={["spread-win", { front: front() }]} style={{ width: `${box().width}px`, height: `${box().height}px`, "background-image": picture() ? `url("${fileUrl(props.w.file)}")` : undefined }}>
				<Show when={!picture()}>
					<div class="lights">
						<i />
						<i />
						<i />
					</div>
					<b>{props.w.title}</b>
					<For each={lines()}>{(short) => <div class={["line", { short: !!short }]} />}</For>
				</Show>
			</div>
			<span>{props.w.title}</span>
		</button>
	);
}
