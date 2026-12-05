// Windows (spec §5): one sandboxed frame each, with the lights, the strips it is moved by and the
// edges it is sized from. A window is made once and stays the same element for as long as it is
// open, whatever else changes: only its place, its order and its marks follow the mirror. Its
// frame is never made again by a change on screen.

import { createEffect, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { call, tell } from "../core/client.ts";
import { actorOf, appOf, change, S, windowById } from "../core/store.ts";
import type { Op, Win } from "../core/types.ts";
import { hasFrame, keepRoom, mountFrame, unmountFrame } from "../frames/frames.ts";
import { inShape, shapeOf, shapePath } from "../frames/regions.ts";
import { svg } from "../ui/icons.ts";
import { Avatar, isDark, reducedMotion } from "../ui/kit.tsx";
import { lingering, Presence, type Lingering } from "../ui/presence.tsx";
import { arrange, closeWindow, focus } from "./actions.tsx";
import { deskParts, deskSize, marks } from "./desk.ts";
import { isOut } from "../native.ts";
import { faceOf, shareOf } from "../share/shares.ts";

const byId = (a: Win, b: Win) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function Windows() {
	let layer: HTMLDivElement | undefined;
	// In the order of their ids, not of the list: a window's element is never moved in the page
	// (moving a frame makes its page load again), and what is in front is a matter of z-index.
	const rows = lingering(
		() => [...(S.m?.desktop.windows ?? [])].sort(byId),
		(w) => w.id,
		// a closed window is gone at once: nothing of it lingers
		0,
	);
	// which way the windows of a workspace come in from, when the person switches to it
	createEffect(
		() => S.m?.desktop.current,
		(now, before) => {
			if (!layer || !before || !now || now === before) return;
			const order = untrack(() => S.m?.desktop.workspaces.map((s) => s.id) ?? []);
			const way = order.indexOf(now) < order.indexOf(before) ? -1 : 1;
			const el = layer;
			el.style.setProperty("--from-x", `${way * 90}px`);
			el.style.setProperty("--from-y", "0px");
			el.style.setProperty("--from-scale", "1");
			setTimeout(() => ["--from-x", "--from-y", "--from-scale"].forEach((p) => el.style.removeProperty(p)), 500);
		},
	);
	return (
		<div class="layer windows" aria-label="Windows" ref={layer}>
			<For each={rows()}>{(row) => <WindowView row={row} />}</For>
		</div>
	);
}

function WindowView(props: { row: Lingering<Win> }) {
	// the row is this window for as long as the element lives
	const row = props.row;
	const id = row.key;
	const w = row.item;
	const [frame, setFrame] = createSignal<HTMLIFrameElement | null>(null);
	const [hidden, setHidden] = createSignal(true);
	const [minimizing, setMinimizing] = createSignal<{ x: number; y: number } | null>(null);
	const [settling, setSettling] = createSignal(false);
	let node: HTMLElement | undefined;
	let hideTimer: ReturnType<typeof setTimeout> | undefined;
	let unloadTimer: ReturnType<typeof setTimeout> | undefined;
	let settleTimer: ReturnType<typeof setTimeout> | undefined;

	const here = () => w().workspace === S.m?.desktop.current;
	// (a window taken out into a window of the system's own, in the native app, is not drawn here meanwhile)
	const visible = () => here() && !w().minimized && !isOut(id);

	// Shown: its frame is there (made if need be). Hidden: a minimised window flies down into the
	// dock first; the frame stays for ten minutes, then unloads, and its state stays in the Core.
	createEffect(
		() => ({ leaving: row.leaving(), visible: visible(), flies: here() && w().minimized, reload: marks.reload[id] ?? 0, src: w().frame, title: w().title }),
		(now, before) => {
			// a window that was closed leaves as it stood: shown, or already away
			if (now.leaving) return;
			if (before && now.reload !== before.reload && hasFrame(id)) {
				unmountFrame(id);
				setFrame(null);
			}
			if (now.visible) {
				clearTimeout(hideTimer);
				clearTimeout(unloadTimer);
				// (made once its address is known: a frame with no address would stay empty for good)
				if (!hasFrame(id) && now.src) setFrame(mountFrame({ id, title: now.title, frame: now.src }));
				setMinimizing(null);
				setHidden(false);
				return;
			}
			if (untrack(hidden) || untrack(minimizing)) return;
			const hide = () => {
				setHidden(true);
				setMinimizing(null);
				unloadTimer = setTimeout(() => {
					unmountFrame(id);
					setFrame(null);
				}, 600_000);
			};
			if (now.flies && !reducedMotion() && node && deskParts.dock) {
				const from = node.getBoundingClientRect();
				const dock = deskParts.dock.getBoundingClientRect();
				setMinimizing({ x: dock.left + dock.width - 110 - (from.left + from.width / 2), y: dock.top + 30 - (from.top + from.height / 2) });
				hideTimer = setTimeout(hide, 430);
			} else hide();
		},
	);
	// filling the desktop, or coming back from it, is a glide (a drag by hand is not: that follows the hand)
	createEffect(
		() => !!w().maximized,
		() => {
			clearTimeout(settleTimer);
			setSettling(true);
			settleTimer = setTimeout(() => setSettling(false), 450);
		},
		{ defer: true },
	);
	onCleanup(() => {
		clearTimeout(hideTimer);
		clearTimeout(unloadTimer);
		clearTimeout(settleTimer);
		unmountFrame(id);
	});

	const box = () => (w().maximized ? { x: 0, y: 0, w: deskSize().w, h: deskSize().h } : w().place.desktop);
	const light = (run: () => void) => (e: MouseEvent) => (e.stopPropagation(), run());
	// an app may ask for a plain title strip above its page, instead of drawing under the lights itself
	const barred = untrack(() => !!appOf(w())?.window?.bar);

	return (
		<section
			ref={node}
			class={["window", { focused: S.m?.desktop.focus === id, maximized: !!w().maximized, dark: isDark(S.m?.shell?.theme?.mode), barred, leaving: row.leaving(), minimizing: !!minimizing(), settle: settling() }]}
			data-id={id}
			role="dialog"
			aria-label={`${w().title}, ${w().appName}`}
			hidden={hidden()}
			style={{
				left: `${box().x}px`,
				top: `${box().y}px`,
				width: `${box().w}px`,
				height: `${box().h}px`,
				// its place in the pile, back to front (the pile is a layer of its own: styles/desktop.css)
				"z-index": Math.round(w().z),
				"--to-x": minimizing() ? `${minimizing()?.x}px` : undefined,
				"--to-y": minimizing() ? `${minimizing()?.y}px` : undefined,
			}}
		>
			{frame()}
			<div class="lights">
				<button class="close" aria-label="Close" innerHTML={svg("x", 9, 3)} onClick={light(() => closeWindow(id))} />
				<button class="min" aria-label="Minimise" innerHTML={svg("minus", 9, 3)} onClick={light(() => arrange(id, { minimized: true }))} />
				<button class="max" aria-label="Fill the desktop" innerHTML={svg("plus", 9, 3)} onClick={light(() => arrange(id, { maximized: !windowById(id)?.maximized }))} />
			</div>
			{/* The window is moved by the parts of its page the page says (its bar, less the bar's controls:
			    frames/regions.ts); a page that says nothing is moved by a plain strip along its top. */}
			<div class={["drag", { shaped: !!shapeOf(id) }]} style={{ "clip-path": shapeOf(id) ? `path("${shapePath(shapeOf(id) ?? [])}")` : undefined }} ref={moves(id)} />
			<Show when={!shapeOf(id)}>
				<div class="drag-left" ref={moves(id)} />
			</Show>
			<div class="catch" ref={moves(id, true)} />
			{/* a window is sized from its right, left and bottom edges and its two bottom corners */}
			<For each={["e", "w", "s", "se", "sw"]}>{(side) => <div class={`edge ${side}`} data-side={side} aria-hidden="true" ref={sizes(id, side)} />}</For>
			<Show when={barred}>
				<div class="titlebar">{w().title}</div>
			</Show>
			<HeldBar w={w()} />
			<Credit id={id} />
			<Here id={id} file={w().file} />
		</section>
	);
}

// ── moving and sizing ───────────────────────────────────────────────────────

/**
 * A window is moved by its top strip; a first press on a window behind brings it forward.
 *
 * While it is in the hand the window is only shifted (CSS `translate` on its own layer): nothing is
 * laid out or painted again, and the mirror is not touched, so a move costs the browser almost
 * nothing however much is on the desktop. Its place is written once, when it is let go.
 */
function moves(id: string, catches = false) {
	return (handle: HTMLElement) => {
		handle.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			const w = windowById(id);
			const node = handle.parentElement;
			if (!w || !node) return;
			focus(id);
			// the catch covers a window behind: only the parts it is dragged by move it
			if (catches) {
				const box = node.getBoundingClientRect();
				const shape = shapeOf(id);
				// (the page starts inside the window's 1 px edge)
				const [x, y] = [e.clientX - box.left - node.clientLeft, e.clientY - box.top - node.clientTop];
				if (shape ? !inShape(shape, x, y) : y > 40) return;
			}
			if (w.maximized) return;
			handle.setPointerCapture(e.pointerId);
			const start = { x: e.clientX, y: e.clientY, px: w.place.desktop.x, py: w.place.desktop.y };
			let at = { x: start.px, y: start.py };
			node.style.willChange = "translate";
			const move = (ev: PointerEvent) => {
				at = { x: Math.round(start.px + ev.clientX - start.x), y: Math.max(0, Math.round(start.py + ev.clientY - start.y)) };
				node.style.translate = `${at.x - start.px}px ${at.y - start.py}px`;
			};
			const up = () => {
				handle.removeEventListener("pointermove", move);
				handle.removeEventListener("pointerup", up);
				handle.removeEventListener("pointercancel", up);
				// its place is written and the shift taken off in one go: it does not jump
				if (at.x !== start.px || at.y !== start.py) {
					change((m) => {
						const live = m.desktop.windows.find((x) => x.id === id);
						if (live) Object.assign(live.place.desktop, at);
					});
					node.style.left = `${at.x}px`;
					node.style.top = `${at.y}px`;
					tell("window_arrange", { id, place: at });
				}
				node.style.translate = "";
				node.style.willChange = "";
			};
			handle.addEventListener("pointermove", move);
			handle.addEventListener("pointerup", up);
			handle.addEventListener("pointercancel", up);
		});
		handle.addEventListener("dblclick", () => arrange(id, { maximized: !windowById(id)?.maximized }));
	};
}

/**
 * A window is sized from its edges. Its box is set straight on its element, once a frame at most,
 * and written to the mirror when the edge is let go: only the window and its page are laid out
 * again as it grows, not everything that reads the desktop.
 */
function sizes(id: string, side: string) {
	return (handle: HTMLElement) => {
		handle.addEventListener("pointerdown", (e) => {
			const w = windowById(id);
			if (!w || w.maximized || e.button !== 0) return;
			focus(id);
			handle.setPointerCapture(e.pointerId);
			const p = w.place.desktop;
			const start = { x: e.clientX, y: e.clientY, px: p.x, w: p.w, h: p.h };
			let at = { x: p.x, w: p.w, h: p.h };
			const node = handle.parentElement as HTMLElement;
			let due = 0;
			const draw = () => {
				due = 0;
				node.style.left = `${at.x}px`;
				node.style.width = `${at.w}px`;
				node.style.height = `${at.h}px`;
			};
			const move = (ev: PointerEvent) => {
				const dx = ev.clientX - start.x;
				const next = { ...at };
				if (side.includes("e")) next.w = Math.max(220, Math.round(start.w + dx));
				if (side.includes("w")) {
					// the left edge moves the window's side and keeps its right side where it was
					next.w = Math.max(220, Math.round(start.w - dx));
					next.x = start.px + start.w - next.w;
				}
				if (side.includes("s")) next.h = Math.max(140, Math.round(start.h + ev.clientY - start.y));
				at = next;
				due ||= requestAnimationFrame(draw);
			};
			const up = () => {
				handle.removeEventListener("pointermove", move);
				handle.removeEventListener("pointerup", up);
				handle.removeEventListener("pointercancel", up);
				cancelAnimationFrame(due);
				draw();
				if (at.x === p.x && at.w === p.w && at.h === p.h) return;
				change((m) => {
					const live = m.desktop.windows.find((x) => x.id === id);
					if (live) Object.assign(live.place.desktop, at);
				});
				tell("window_arrange", { id, place: at });
			};
			handle.addEventListener("pointermove", move);
			handle.addEventListener("pointerup", up);
			handle.addEventListener("pointercancel", up);
		});
	};
}

// ── held changes: "Scout has 3 changes", Show, Apply (U2) ───────────────────

/** One operation in plain words. */
export function opWords(op: Op) {
	const where =
		op.path
			.replace(/^\/data/, "")
			.split("/")
			.filter(Boolean)
			.map((s) => (/^\d+$/.test(s) ? `item ${Number(s) + 1}` : s === "-" ? "the end" : s))
			.join(" › ") || "everything";
	const short = (v: unknown) => (typeof v === "object" && v !== null ? ((v as { label?: string; title?: string }).label ?? (v as { title?: string }).title ?? JSON.stringify(v).slice(0, 60)) : String(v));
	if (op.op === "replace") return `Set ${where} to ${short(op.value)}`;
	if (op.op === "add") return op.path.endsWith("/-") || /\/\d+$/.test(op.path) ? `Add “${short(op.value)}” to ${where.replace(/ › (the end|item \d+)$/, "")}` : `Set ${where} to ${short(op.value)}`;
	if (op.op === "remove") return `Remove ${where}`;
	if (op.op === "text") return `Type “${(op.ins ?? "").slice(0, 40)}” into ${where}`;
	return `${op.op} ${where}`;
}

export function HeldBar(props: { w: Win }) {
	const [shown, setShown] = createSignal<{ actor: ReturnType<typeof actorOf>; op: Op }[] | null>(null);
	// the bar is made once; after that only its words change, so it does not arrive again at every change
	let last = "";
	const words = () => {
		const held = props.w.held;
		if (!held) return last;
		const names = held.by.map((id) => actorOf(id)?.name ?? id).join(" and ");
		return (last = `${names} ${held.by.length > 1 ? "have" : "has"} ${held.count} change${held.count === 1 ? "" : "s"}`);
	};
	const agent = () => actorOf(props.w.held?.by[0]);
	const held = (what: string, extra: Record<string, unknown> = {}) => (setShown(null), tell("window_held", { id: props.w.id, do: what, ...extra }));
	const show = async () => {
		if (shown()) return void setShown(null);
		const { changes } = await call("window_held", { id: props.w.id, do: "show" });
		setShown(changes);
	};
	return (
		<>
			<Presence when={!!props.w.held} ms={200}>
				{(leaving, done) => (
					<div class={["held glass", { leaving: leaving() }]} role="status" onAnimationEnd={done}>
						<span class="dot" />
						<span class="words">{words()}</span>
						<button class="show" onClick={show}>
							Show
						</button>
						<button class="apply" onClick={() => held("apply")}>
							Apply
						</button>
					</div>
				)}
			</Presence>
			<Show when={props.w.held && shown()}>
				{(changes) => (
					<div class="held-list glass" role="list">
						<For each={changes()}>
							{(c) => (
								<div class="row" role="listitem">
									<Avatar actor={c.actor} size={18} />
									<span>{opWords(c.op)}</span>
								</div>
							)}
						</For>
						<div class="live">
							<span style={{ flex: 1 }}>{`Let ${agent()?.name} edit live here`}</span>
							<button class="switch" role="switch" aria-checked="false" aria-label={`Let ${agent()?.name} edit live here`} onClick={() => held("live", { agent: agent()?.id, on: true })} />
							<button class="small-btn danger" onClick={() => held("discard")}>
								Discard
							</button>
						</div>
					</div>
				)}
			</Show>
		</>
	);
}

/** "Scout changed this": an agent's change to a window shows its name on it for a moment (U5). */
/** Who else is in a shared file now (spec §8.4): their faces, at the window's top right. */
function Here(props: { id: string; file: string }) {
	const here = () => shareOf(props.file)?.here ?? [];
	// The faces sit at the window's top right, on the line of its buttons. A page whose bar is the
	// window's top row is told how wide they are, and keeps that much of its bar's end clear.
	let seen: ResizeObserver | undefined;
	const measured = (el: HTMLElement) => {
		seen?.disconnect();
		seen = new ResizeObserver(() => keepRoom(props.id, el.offsetWidth ? el.offsetWidth + 10 : 0));
		seen.observe(el);
	};
	createEffect(
		() => !!shareOf(props.file),
		(shared) => {
			if (shared) return;
			seen?.disconnect();
			keepRoom(props.id, 0);
		},
	);
	onCleanup(() => {
		seen?.disconnect();
		keepRoom(props.id, 0);
	});
	return (
		<Show when={shareOf(props.file)}>
			<div class="here" ref={measured} role="group" aria-label={here().length ? `Here now: ${here().map((h) => h.who.actor?.name ?? h.who.name).join(", ")}` : "Shared"} title={here().length ? `Here now: ${here().map((h) => h.who.actor?.name ?? h.who.name).join(", ")}` : "This file is shared"}>
				<For each={here()}>{(h) => <Avatar actor={faceOf(h.who.account, h.who.name)} size={18} />}</For>
				<Show when={!here().length}>
					<span class="shared-mark">{`${shareOf(props.file)?.private ? "Private" : "Shared"}${shareOf(props.file)?.role === "viewer" || shareOf(props.file)?.role === "commenter" ? ", view only" : ""}`}</span>
				</Show>
			</div>
		</Show>
	);
}

function Credit(props: { id: string }) {
	return (
		<Show when={marks.credit[props.id]?.n} keyed>
			{(_n) => (
				<div class="by-tag">
					<Avatar actor={actorOf(marks.credit[props.id]?.actor)} size={14} />
					{`${actorOf(marks.credit[props.id]?.actor)?.name} changed this`}
				</div>
			)}
		</Show>
	);
}
