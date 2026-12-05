// Small things every part of the shell draws with: an icon, an avatar, the time in words, the
// look (light or dark), and a line for screen readers.

import { createSignal } from "solid-js";
import type { Face, Notice } from "../core/types.ts";
import { svg } from "./icons.ts";

/** An icon in a small inline box, as text flows. For an icon that is a button's whole content, give the button `innerHTML={svg(…)}`. */
export function Icon(props: { name: string; size?: number; stroke?: number }) {
	return <span style={{ display: "inline-flex" }} innerHTML={svg(props.name, props.size ?? 14, props.stroke ?? 2)} />;
}

/** An actor's round avatar: its letter on its two colours. Authorship is never colour alone (U5). */
export function Avatar(props: { actor: { name?: string; avatar?: Face } | null | undefined; size?: number }) {
	const size = () => props.size ?? 22;
	const colors = () => props.actor?.avatar?.colors ?? ["#b9bcc4", "#8a8e97"];
	return (
		<span
			class="avatar"
			title={props.actor?.name ?? ""}
			style={{
				width: `${size()}px`,
				height: `${size()}px`,
				"font-size": `${Math.max(6, Math.round(size() * 0.44))}px`,
				background: props.actor?.avatar?.image ? `center / cover no-repeat url("${props.actor.avatar.image}")` : `linear-gradient(180deg, ${colors()[0]}, ${colors()[1]})`,
			}}
		>
			{props.actor?.avatar?.image ? "" : (props.actor?.avatar?.letter ?? "?")}
		</span>
	);
}

// ── time ────────────────────────────────────────────────────────────────────

const [now, setNow] = createSignal(Date.now());
// one clock for the whole shell: what reads it (the menu bar, "3m" on a card) is current to ten seconds
if (typeof window !== "undefined") setInterval(() => setNow(Date.now()), 10_000);
/** The time, read so that what shows it follows the clock. */
export const clockNow = now;
const [second, setSecond] = createSignal(Date.now());
if (typeof window !== "undefined") setInterval(() => setSecond(Date.now()), 1000);
/** The time to the second, for a clock that shows seconds. */
export const clockSecond = second;

export function ago(ms: number, at = Date.now()) {
	const s = (at - ms) / 1000;
	if (s < 60) return "now";
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	if (s < 86400) return `${Math.floor(s / 3600)}h`;
	return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export const clock = (d = new Date()) => `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")}`;
export const menuDate = (d = new Date()) => `${d.toLocaleDateString("en-GB", { weekday: "short" })} ${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "short" })}  ${clock(d)}`;
/** The menu bar's clock in the form Settings keeps: 24 or 12 hours, with or without the date and the seconds. */
export function menuClock(d: Date, form: { format?: "24h" | "12h"; date?: boolean; seconds?: boolean } | undefined): string {
	// with no form kept, the clock reads as it always has
	if (!form) return menuDate(d);
	const two = (n: number) => String(n).padStart(2, "0");
	const twelve = form.format === "12h";
	const time = `${twelve ? d.getHours() % 12 || 12 : two(d.getHours())}:${two(d.getMinutes())}${form.seconds ? `:${two(d.getSeconds())}` : ""}${twelve ? (d.getHours() < 12 ? " am" : " pm") : ""}`;
	return form.date === false ? time : `${d.toLocaleDateString("en-GB", { weekday: "short" })} ${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "short" })}  ${time}`;
}
export const longDate = (d = new Date()) => `${d.toLocaleDateString("en-GB", { weekday: "long" })}, ${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "long" })}`;

// ── the look ────────────────────────────────────────────────────────────────

const systemDark = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
const [systemIsDark, setSystemIsDark] = createSignal(!!systemDark?.matches);
systemDark?.addEventListener("change", () => setSystemIsDark(systemDark.matches));

/** Is the look dark, for a mode of light, dark or auto? Auto follows the system, live. */
export const isDark = (mode: string | undefined) => mode === "dark" || (mode === "auto" && systemIsDark());
/** Runs `fn` when the system changes between light and dark (which matters while the mode is auto). */
export const onSystemLook = (fn: () => void) => {
	systemDark?.addEventListener("change", fn);
	return () => systemDark?.removeEventListener("change", fn);
};

export const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

// ── words ───────────────────────────────────────────────────────────────────

const KIND_WORDS: Record<string, string> = { confirm: "wants your OK", "sign-in": "wants to sign in", reach: "wants more reach", publish: "wants to publish", "first-contact": "first contact", question: "asks", done: "done", progress: "working", error: "problem", info: "" };

/** What an ask or a tell is, said after the name: "Scout asks". */
export const kindWords = (n: Pick<Notice, "kind" | "data">) => n.data?.verb ?? KIND_WORDS[n.kind] ?? "";

/** Says a line to screen readers (agent changes, batched: spec §5.4). */
export function announce(text: string) {
	const live = document.getElementById("announce");
	if (!live) return;
	live.textContent = "";
	requestAnimationFrame(() => (live.textContent = text));
}
