// Agent work: the task feed and the files agents made or changed (spec §6.5, §4.1).
//
// The feed is the tasks with their steps, logs and what waits on the person, one card each, newest
// first, to scroll like a social feed. Each task can be undone as a whole, and "what did Scout do?"
// lists its calls from the call log (spec §11.2). A card is one element for as long as its task is
// listed: a step arriving adds a line to it and leaves the rest, and the feed's scroll, alone.

import { createSignal, For, Show } from "solid-js";
import { call, tell } from "../core/client.ts";
import { actorOf, S } from "../core/store.ts";
import type { Task } from "../core/types.ts";
import { fail } from "../nc/banners.tsx";
import { isAsk } from "../nc/asks.ts";
import { svg } from "../ui/icons.ts";
import { ago, Avatar, clockNow } from "../ui/kit.tsx";
import { Presence } from "../ui/presence.tsx";

/** How an undone task is told, and how a file is opened: the desktop puts these in. */
export const feedDoes: { undone: (result: never) => void; open: (path: string) => void } = { undone: () => {}, open: () => {} };

const [panel, setPanel] = createSignal(false);
const [tab, setTab] = createSignal<"tasks" | "files">("tasks");

/** Opens Agent work on a tab; pressed again for the tab that is open, it closes. */
export function togglePanel(which: "tasks" | "files" = "tasks") {
	if (panel() && tab() === which) return void setPanel(false);
	setTab(which);
	setPanel(true);
}
export const closePanel = () => setPanel(false);

export const taskProgress = (t: Task) => {
	const total = t.steps.length;
	const done = t.steps.filter((s) => s.status === "done").length;
	return { total, done, ratio: t.status === "done" ? 1 : total ? Math.max(0.08, done / total) : 0.08 };
};

const ACTIVE = ["working", "asked", "waiting"];

export function Panel() {
	return (
		<Presence when={panel()} ms={240}>
			{(leaving, done) => (
				<section class={["panel glass", { leaving: leaving() }]} role="dialog" aria-label="Agent work" onAnimationEnd={done}>
					<header>
						<h2>Agent work</h2>
						<div class="tabs" role="tablist">
							<button role="tab" aria-selected={tab() === "tasks" ? "true" : "false"} onClick={() => setTab("tasks")}>
								Tasks
							</button>
							<button role="tab" aria-selected={tab() === "files" ? "true" : "false"} onClick={() => setTab("files")}>
								Files
							</button>
						</div>
						<button class="round" aria-label="Close" innerHTML={svg("x", 14)} onClick={closePanel} />
					</header>
					<Show when={tab() === "tasks"} fallback={<FilesView />}>
						<TasksView />
					</Show>
				</section>
			)}
		</Presence>
	);
}

function TasksView() {
	const tasks = () => (S.m?.tasks.filter((t) => !t.standing) ?? []).reverse();
	return (
		<div class="feed">
			<For each={tasks()} keyed={(t) => t.id} fallback={<p class="task">No tasks yet. Ask for something in the composer.</p>}>
				{(t) => <TaskCard t={t()} />}
			</For>
		</div>
	);
}

export function TaskCard(props: { t: Task }) {
	const t = () => props.t;
	const worker = () => actorOf(t().worker);
	const progress = () => taskProgress(t());
	const waits = () => S.m?.notifications.filter((n) => n.task === t().id && isAsk(n)).length ?? 0;
	const files = () => Object.values(t().changes);
	const active = () => ACTIVE.includes(t().status);
	const [calls, setCalls] = createSignal<string | null>(null);
	const showCalls = async () => {
		if (calls() !== null) return void setCalls(null);
		setCalls("");
		const { calls: list } = await call("log_query", { task: t().id, limit: 60 });
		setCalls(list.length ? list.map((c) => `${new Date(c.at).toLocaleTimeString()}  ${c.tool}${c.ok ? "" : `  ✕ ${c.code}`}  ${c.preview}`).join("\n") : "No calls are logged for this task.");
	};
	const when = () => {
		const a = ago(t().created, clockNow());
		return a === "now" ? "just now" : `${a} ago`;
	};
	return (
		<article class="task" aria-label={t().title}>
			<div class="top">
				<Avatar actor={worker()} size={22} />
				<span class="title">{t().title}</span>
				<span class={["state", t().status]}>{t().undone ? "undone" : t().status}</span>
			</div>
			<div class="meta">{`${worker()?.name}, ${when()}${progress().total ? `, step ${Math.min(progress().done + 1, progress().total)} of ${progress().total}` : ""}${files().length ? `, ${files().length} file${files().length === 1 ? "" : "s"}` : ""}`}</div>
			<Show when={active()}>
				<div class="bar">
					<i style={{ width: `${progress().ratio * 100}%` }} />
				</div>
			</Show>
			<Show when={t().result}>
				<div>{t().result}</div>
			</Show>
			<Show when={t().steps.length}>
				<div class="steps">
					<For each={t().steps.slice(-5)} keyed={(s) => s.id}>
						{(s) => (
							<div class={["step", s().status]}>
								<span class="mark" innerHTML={svg(s().status === "done" ? "check" : s().status === "active" ? "play" : "x", 12, 3)} />
								<div>
									<div>{s().title}</div>
									<Show when={s().logs.length}>
										<div class="logs">
											{s()
												.logs.slice(-3)
												.map((l) => `${l.text}${l.times ? ` ×${l.times}` : ""}`)
												.join(", ")}
										</div>
									</Show>
								</div>
							</div>
						)}
					</For>
				</div>
			</Show>
			<Show when={waits()}>
				<div class="meta">{`${waits()} decision${waits() === 1 ? "" : "s"} waiting on you, in the bell.`}</div>
			</Show>
			<div class="actions">
				<For each={files().slice(0, 3)} keyed={(c) => c.path}>
					{(c) => (
						<button class="small-btn" onClick={() => feedDoes.open(c().path)}>
							{c()
								.path.split("/")
								.pop()
								?.replace(/\.[^.]+$/, "")}
						</button>
					)}
				</For>
				<Show when={!t().undone && !t().undoOf && files().length}>
					<button class="small-btn" onClick={() => call("task_undo", { id: t().id }).then(feedDoes.undone as (r: unknown) => void, fail)}>
						Undo task
					</button>
				</Show>
				<Show when={active()}>
					<button class="small-btn danger" onClick={() => tell("agent_manage", { do: "stop", id: t().worker })}>
						{`Stop ${worker()?.name}`}
					</button>
				</Show>
				<button class="small-btn" onClick={showCalls}>{`What did ${worker()?.name} do?`}</button>
			</div>
			<pre class="calls" hidden={calls() === null}>
				{calls()}
			</pre>
		</article>
	);
}

// everything agents made or changed this week (U6)
function FilesView() {
	const files = () => {
		const week = Date.now() - 7 * 86_400_000;
		const seen = new Map<string, { path: string; by: string; made: boolean; at: number }>();
		for (const t of S.m?.tasks ?? []) {
			if (actorOf(t.worker)?.kind !== "agent" || t.updated < week) continue;
			for (const c of Object.values(t.changes)) if (!c.path.includes("/Trash/")) seen.set(c.path, { path: c.path, by: t.worker, made: c.created, at: t.updated });
		}
		return [...seen.values()].sort((a, b) => b.at - a.at);
	};
	return (
		<div class={["feed", { "files-list": files().length > 0 }]}>
			<For each={files()} keyed={(f) => f.path} fallback={<p class="task">Agents have not made or changed any files this week.</p>}>
				{(f) => (
					<button onClick={() => feedDoes.open(f().path)}>
						<Avatar actor={actorOf(f().by)} size={22} />
						<span>{f().path.split("/").pop()}</span>
						<span class="dimmed">{`${f().made ? "made" : "changed"} by ${actorOf(f().by)?.name}, in ${f()
							.path.replace(S.m?.home ?? "", "~")
							.split("/")
							.slice(0, -1)
							.join("/")}`}</span>
					</button>
				)}
			</For>
		</div>
	);
}
