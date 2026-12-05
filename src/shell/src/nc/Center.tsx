// Notification Center (spec §7): what waits on the person first, then what was told earlier.
// Asks stay until answered; tells need nothing. Each notification is one card that stays while
// others come and go, so a card the person is reading does not jump.

import { createSignal, For, Show } from "solid-js";
import { call, tell } from "../core/client.ts";
import { S } from "../core/store.ts";
import type { Notice, Task } from "../core/types.ts";
import { showChat } from "../chat/talk.ts";
import { svg } from "../ui/icons.ts";
import { ago, Avatar, clockNow, kindWords, reducedMotion } from "../ui/kit.tsx";
import { answer, isAsk, subject, unanswered } from "./asks.ts";
import { bannerOpens, fail } from "./banners.tsx";
import { grantsSheet, openBatch, reviewSignIn } from "./Trusted.tsx";

/** How an undone task is told, and how a file is opened: the desktop puts these in. */
export const ncDoes: { undone: (result: unknown) => void; open: (path: string) => void } = { undone: () => {}, open: () => {} };

// ── open and closed ─────────────────────────────────────────────────────────

const [state, setState] = createSignal<"closed" | "opening" | "open" | "leaving">("closed");
let timer: ReturnType<typeof setTimeout> | undefined;

export const ncOpen = () => state() === "opening" || state() === "open";

export function toggleNC() {
	clearTimeout(timer);
	if (ncOpen()) {
		// closing: the column slides away, then is hidden (it stays in the page, to open again)
		if (reducedMotion()) return void setState("closed");
		setState("leaving");
		timer = setTimeout(() => setState("closed"), 170);
		return;
	}
	setState("opening");
	timer = setTimeout(() => setState((s) => (s === "opening" ? "open" : s)), 900);
	// opening it is reading it
	tell("notify_answer", { read: true });
}
bannerOpens.asks = () => !ncOpen() && toggleNC();

// ── the cards ───────────────────────────────────────────────────────────────

const shortTitle = (task: Task | undefined) => {
	const t = task?.title ?? "one task";
	return t.length > 20 ? t.slice(0, 18) + "…" : t;
};

function Buttons(props: { n: Notice }) {
	// a button that takes the person's own words is answered in the conversation, where there is a field for them
	return (
		<For each={props.n.actions ?? []} keyed={(a) => a.id}>
			{(a) => (
				<button
					class={["chip", { primary: a().style === "primary", danger: a().style === "danger" }]}
					title={a().detail}
					onClick={() => (a().input || props.n.data?.multiple ? showChat(props.n.data?.chat ?? props.n.from) : answer(props.n, a().id).catch(fail))}
				>
					{a().label}
				</button>
			)}
		</For>
	);
}

function Card(props: { n: Notice; old?: boolean }) {
	const n = () => props.n;
	const who = () => subject(n());
	const task = () => (n().task ? S.m?.tasks.find((t) => t.id === n().task) : undefined);
	const answered = () => n().answer && n().actions?.find((a) => a.id === n().answer?.action);
	const ask = () => isAsk(n());
	return (
		<article class={["card glass", { old: !!props.old }]} aria-label={`${who()?.name}: ${n().title}`}>
			<div class="head">
				<Avatar actor={who()} size={22} />
				<span class="who">{who()?.name ?? ""}</span>
				<span class="kind">{kindWords(n())}</span>
				<span class="when">{ago(n().created, clockNow())}</span>
				<Show when={props.old}>
					<button class="x" aria-label="Clear" innerHTML={svg("x", 12)} onClick={() => tell("notify_answer", { id: n().id, clear: true })} />
				</Show>
			</div>
			<div class="title">{n().title}</div>
			<Show when={n().body}>
				<div class="body">{n().body}</div>
			</Show>
			<Show when={ask() && n().kind !== "sign-in"}>
				<div class="chips">
					<Buttons n={n()} />
				</div>
			</Show>
			<Show when={ask() && n().kind === "sign-in"}>
				<div class="chips">
					<button class="chip primary" onClick={() => reviewSignIn()}>
						Review
					</button>
				</div>
			</Show>
			{/* "Allow posts for this task": the same answer, kept as a standing grant until the task ends */}
			<Show when={ask() && n().data?.allow && n().data?.allow !== "changes" && n().task && n().kind === "confirm"}>
				<button class="link" style={{ "align-self": "flex-start" }} onClick={() => answer(n(), "yes", { grant: "task" }).catch(fail)}>
					{n().data?.grantLabel ?? "Allow for this task"}
				</button>
			</Show>
			<Show when={answered()}>{(a) => <div class="answered">{`You chose ${a().label}`}</div>}</Show>
			<Show when={n().expired}>
				<div class="answered">Expired</div>
			</Show>
			<Show when={!n().answer && n().data?.undo}>
				<button class="link" style={{ "align-self": "flex-start" }} onClick={() => answer(n(), "undo").catch(fail)}>
					Undo
				</button>
			</Show>
			<Show when={props.old && n().kind === "done" && task() && !task()?.undone}>
				<button class="link" style={{ "align-self": "flex-start" }} onClick={() => call("task_undo", { id: task()?.id }).then(ncDoes.undone, fail)}>
					Undo task
				</button>
			</Show>
			<Show when={props.old && n().link?.file}>
				<button class="link" style={{ "align-self": "flex-start" }} onClick={() => ncDoes.open(n().link?.file as string)}>
					Open
				</button>
			</Show>
		</article>
	);
}

export function NotificationCenter() {
	const asks = unanswered;
	const rest = () => (S.m?.notifications.filter((n) => !isAsk(n)) ?? []).reverse().slice(0, 14);
	// several asks from one task open as one sheet (spec §7, batch sheet)
	const batch = () => {
		const byTask = new Map<string, Notice[]>();
		for (const n of asks()) if (n.task && n.kind !== "sign-in") byTask.set(n.task, [...(byTask.get(n.task) ?? []), n]);
		const found = [...byTask].find(([, list]) => list.length > 1);
		return found ? { task: found[0], count: found[1].length } : null;
	};
	const grants = () => S.m?.grants.length ?? 0;
	return (
		<aside class={["nc", { opening: state() === "opening", leaving: state() === "leaving" }]} aria-label="Notification Center" hidden={state() === "closed"}>
			<Show when={state() !== "closed"}>
				<Show when={batch()}>
					{(b) => (
						<div class="nc-batch glass">
							<span>{`${b().count} asks from “${shortTitle(S.m?.tasks.find((t) => t.id === b().task))}”`}</span>
							<button class="chip primary" onClick={() => openBatch(b().task)}>
								Answer together
							</button>
						</div>
					)}
				</Show>
				<For each={asks()} keyed={(n) => n.id}>
					{(n) => <Card n={n()} />}
				</For>
				<Show when={!asks().length && !rest().length}>
					<div class="nc-empty glass">Nothing is waiting on you.</div>
				</Show>
				<Show when={rest().length}>
					<div class="nc-label adapts">
						Earlier
						<Show when={grants()}>
							<button class="link" onClick={grantsSheet}>{`${grants()} standing grant${grants() === 1 ? "" : "s"}`}</button>
						</Show>
					</div>
				</Show>
				<For each={rest()} keyed={(n) => n.id}>
					{(n) => <Card n={n()} old />}
				</For>
			</Show>
		</aside>
	);
}
