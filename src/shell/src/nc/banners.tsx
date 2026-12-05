// Banners: a notification shown for a few seconds at the top right, and the shell's own short
// lines ("Task undone"). At most three at a time; they wait while the person is typing (spec §7,
// Calm).

import { createSignal, For, Show } from "solid-js";
import { call } from "../core/client.ts";
import { actorOf, plain } from "../core/store.ts";
import type { Notice } from "../core/types.ts";
import { onFailure, typing } from "../chat/talk.ts";
import { bannersShow } from "../desktop/settings.ts";
import { ago, Avatar } from "../ui/kit.tsx";
import { lingering } from "../ui/presence.tsx";
import { isAsk } from "./asks.ts";

interface Row {
	key: number;
	n: Notice;
}

const [rows, setRows] = createSignal<Row[]>([]);
let count = 0;
const waiting: Notice[] = [];
let poll: ReturnType<typeof setInterval> | undefined;
/** What a press on an ask's banner opens: the Notification Center puts itself here. */
export const bannerOpens: { asks: () => void } = { asks: () => {} };

const drop = (key: number) => setRows((list) => list.filter((r) => r.key !== key));
export const clearBanners = () => setRows([]);

/** Shows a notification as a banner; it waits while the person is typing. */
export function banner(given: Notice) {
	const n = plain(given);
	// with banners switched off, or nothing to interrupt, a notification waits in the Notification Center;
	// what the shell itself says of something the person just did still shows
	if (!bannersShow() && !String(n.id).startsWith("local-")) return;
	if (typing()) {
		waiting.push(n);
		poll ??= setInterval(() => {
			if (typing()) return;
			clearInterval(poll);
			poll = undefined;
			for (const held of waiting.splice(0)) banner(held);
		}, 800);
		return;
	}
	const key = ++count;
	// the newest on top, and no more than three
	setRows((list) => [{ key, n }, ...list].slice(0, 3));
	// what an agent says at the end of a task is its answer: shown whole, and a little longer
	setTimeout(() => drop(key), isAsk(n) || ["done", "error", "question"].includes(n.kind) ? 12_000 : 8000);
}

/** A short line from the shell itself, shown where banners show. */
export function flash(text: string) {
	banner({ id: `local-${Date.now()}`, from: "zimmo.core", kind: "info", title: text, created: Date.now(), actions: [], priority: "normal", read: true });
}

let sink: ((text: string) => void) | null = null;
/** Where failures are said when there is no desktop to show a banner on (the phone's column). Null: as banners. */
export const failuresTo = (fn: ((text: string) => void) | null) => (sink = fn);

/** A failure, said plainly. */
export const fail = (err: unknown) => (sink ?? flash)((err as { message?: string })?.message ?? String(err));
onFailure(fail);

function Banner(props: { row: Row; leaving: boolean }) {
	// a banner is the notification as it was when it showed
	const n = props.row.n;
	const who = () => actorOf(n.about ?? n.from);
	const asks = isAsk(n);
	const reply = ["done", "error", "question"].includes(n.kind);
	const [undone, setUndone] = createSignal(false);
	return (
		<div
			class={["banner glass", { leaving: props.leaving }]}
			role={asks ? "alert" : "status"}
			tabindex="0"
			onClick={(e) => {
				if ((e.target as HTMLElement).tagName === "BUTTON") return;
				drop(props.row.key);
				if (asks) bannerOpens.asks();
			}}
		>
			<Avatar actor={who()} size={30} />
			<div class="text">
				<span class="title">{who()?.id === "zimmo.core" ? "ZimmoOS" : (who()?.name ?? "")}</span>
				<span class="body">
					{n.title}
					<Show when={n.data?.undo && !n.answer && !undone()}>
						<button
							class="link"
							onClick={() => {
								setUndone(true);
								drop(props.row.key);
								call("notify_answer", { id: n.id, action: "undo" }).catch(fail);
							}}
						>
							Undo
						</button>
					</Show>
				</span>
				<Show when={reply && n.body}>
					<span class="more">{n.body}</span>
				</Show>
			</div>
			<span class="time">{ago(n.created)}</span>
		</div>
	);
}

export function Banners() {
	const list = lingering(rows, (r) => String(r.key), 280);
	return (
		<div class="banners" role="status">
			<For each={list()}>{(row) => <Banner row={row.first} leaving={row.leaving()} />}</For>
		</div>
	);
}
