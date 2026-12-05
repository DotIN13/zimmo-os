// Leaving. Nothing vanishes in one frame: what leaves gets the class "leaving", whose animation
// is in styles/motion.css, and is taken away when that ends (or after `ms`, whichever is first).
//
// Solid takes an element out the moment its condition is false, so these keep it a little longer:
// <Presence> for one thing that comes and goes, lingering() for rows of a list.

import { createEffect, createMemo, createSignal, onCleanup, Show, untrack, type Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";
import { reducedMotion } from "./kit.tsx";

/**
 * Shows its child while `when` is true, and for `ms` after it stops being true, when the child
 * is told it is leaving. The child takes `leaving` and puts the class on its own element; give
 * that element `onAnimationEnd={done}` to go as soon as its animation has ended.
 */
export function Presence(props: { when: boolean; ms?: number; children: (leaving: Accessor<boolean>, done: (e?: AnimationEvent) => void) => JSX.Element }) {
	const [state, setState] = createSignal<"in" | "leaving" | "out">(untrack(() => props.when) ? "in" : "out");
	let timer: ReturnType<typeof setTimeout> | undefined;
	const gone = () => {
		clearTimeout(timer);
		setState((s) => (s === "leaving" ? "out" : s));
	};
	createEffect(
		() => props.when,
		(on) => {
			clearTimeout(timer);
			if (on) return void setState("in");
			if (untrack(state) === "out") return;
			if (reducedMotion()) return void setState("out");
			setState("leaving");
			timer = setTimeout(gone, props.ms ?? 260);
		},
	);
	onCleanup(() => clearTimeout(timer));
	// only the element's own animation ends it, not one of something inside it
	const done = (e?: AnimationEvent) => (!e || e.target === e.currentTarget) && gone();
	return <Show when={state() !== "out"}>{props.children(() => state() === "leaving", done)}</Show>;
}

export interface Lingering<T> {
	key: string;
	/** The row as it was when it came: for rows that never change (a sheet, a banner). */
	first: T;
	/** The row as it is now, or as it last was once it has left the source. */
	item: Accessor<T>;
	leaving: Accessor<boolean>;
}

/**
 * A list whose rows stay for `ms` after they leave `source`, marked as leaving. Rows keep the
 * order of the source; one that has left stays where it was. Each key has one entry for as long
 * as it is in the list, so a row's element is made once and stays while it leaves.
 *
 * It is one memo, not an effect that follows the source: the row must still be in the list in
 * the same pass in which the source lost it, or its element would be taken out and made again.
 */
export function lingering<T>(source: Accessor<readonly T[]>, key: (item: T) => string, ms: number): Accessor<Lingering<T>[]> {
	const [tick, setTick] = createSignal(0);
	const late = new Map<string, { last: T; until: number; after: string | null }>();
	const entries = new Map<string, Lingering<T>>();
	let known: { key: string; last: T; after: string | null }[] = [];

	const keys = createMemo(() => {
		tick();
		const live = source();
		const now = Date.now();
		const here = live.map(key);
		for (const row of known) {
			if (ms <= 0 || here.includes(row.key) || late.has(row.key) || reducedMotion()) continue;
			late.set(row.key, { last: row.last, until: now + ms, after: row.after });
			setTimeout(() => setTick((t) => t + 1), ms + 30);
		}
		for (const [k, l] of late) if (here.includes(k) || l.until <= now) late.delete(k);
		known = live.map((item, i) => ({ key: here[i] as string, last: item, after: i > 0 ? (here[i - 1] as string) : null }));
		const out = [...here];
		for (const [k, l] of late) out.splice((l.after === null ? -1 : out.indexOf(l.after)) + 1, 0, k);
		return out;
	});

	return createMemo(() => {
		const list = keys();
		for (const k of entries.keys()) if (!list.includes(k)) entries.delete(k);
		return list.map((k) => {
			let entry = entries.get(k);
			if (!entry) {
				let last: T | undefined;
				entry = {
					key: k,
					first: untrack(() => source().find((item) => key(item) === k)) as T,
					item: () => {
						const now = source().find((item) => key(item) === k);
						if (now !== undefined) return (last = now);
						return (late.get(k)?.last ?? last) as T;
					},
					leaving: () => (keys(), late.has(k)),
				};
				entries.set(k, entry);
			}
			return entry;
		});
	});
}
