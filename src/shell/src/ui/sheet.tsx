// Sheets: a panel over a dimmed desktop, for something to read or decide before going on. Any
// part of the shell opens one with sheet(); <SheetHost> draws them where the desktop (or the
// phone) puts its top layer.

import { createSignal, For, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import { lingering } from "./presence.tsx";

interface Open {
	id: number;
	render: () => JSX.Element;
}

const [sheets, setSheets] = createSignal<Open[]>([]);
let count = 0;

/** Opens a sheet. `render` gets what closes it and gives the layer's content (a <SheetBox>). The answer closes it too. */
export function sheet(render: (close: () => void) => JSX.Element): () => void {
	const id = ++count;
	const close = () => setSheets((list) => list.filter((s) => s.id !== id));
	setSheets((list) => [...list, { id, render: () => render(close) }]);
	return close;
}

export const closeSheets = () => setSheets([]);

export function SheetHost() {
	const rows = lingering(sheets, (s) => String(s.id), 260);
	return <For each={rows()}>{(row) => <div class={["layer", { leaving: row.leaving() }]}>{/* built once */ untrack(() => row.first.render())}</div>}</For>;
}

/** The dim and the panel of a sheet. `onDim` runs when the person presses beside the panel. */
export function SheetBox(props: { label: string; role?: "dialog" | "alertdialog"; onDim?: () => void; children: JSX.Element }) {
	return (
		<>
			<div class="dim" onClick={() => props.onDim?.()} />
			<div class="sheet glass" role={props.role ?? "dialog"} aria-label={props.label}>
				{props.children}
			</div>
		</>
	);
}

/** A switch that keeps its own state until the sheet is saved. */
export function Switch(props: { label: string; on: boolean; onChange: (on: boolean) => void }) {
	return <button class="switch" role="switch" aria-checked={props.on ? "true" : "false"} aria-label={props.label} onClick={() => props.onChange(!props.on)} />;
}
