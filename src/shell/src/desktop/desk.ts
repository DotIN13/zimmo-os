// The desk itself, as the parts drawn on it need to know it: how large it is, where the dock
// stands, and the passing marks on windows that are not the Core's state (who just changed one,
// that its page must load again).

import { createSignal, createStore } from "solid-js";

/** The desk's size in px, kept current as the browser's window changes. */
const [deskSize, setDeskSize] = createSignal({ w: typeof innerWidth === "number" ? innerWidth : 1440, h: typeof innerHeight === "number" ? innerHeight - 30 : 870 });
export { deskSize };

/** The desk and the dock on screen, once they are there. */
export const deskParts: { desk?: HTMLElement; dock?: HTMLElement } = {};

let sizes: ResizeObserver | undefined;
/** Follows the desk's size from when it is on screen. The answer stops it. */
export function watchDesk(el: HTMLElement) {
	deskParts.desk = el;
	const measure = () => setDeskSize({ w: el.clientWidth, h: el.clientHeight });
	measure();
	sizes = new ResizeObserver(measure);
	sizes.observe(el);
	return () => {
		sizes?.disconnect();
		if (deskParts.desk === el) deskParts.desk = undefined;
	};
}

const [marks, setMarks] = createStore<{ credit: Record<string, { actor: string; n: number }>; reload: Record<string, number> }>({ credit: {}, reload: {} });
export { marks };

let credits = 0;
/** An agent just changed this window: its name shows on it for a moment. */
export const creditWindow = (id: string, actor: string) =>
	setMarks((m) => {
		m.credit[id] = { actor, n: ++credits };
	});
/** A window was bound to another app or commit: its page loads again from that one. */
export const reloadWindow = (id: string) =>
	setMarks((m) => {
		m.reload[id] = (m.reload[id] ?? 0) + 1;
	});
