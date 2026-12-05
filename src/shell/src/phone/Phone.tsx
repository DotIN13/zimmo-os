// Phone mode (spec §5.3): one column, with what waits on the person and the task feed first, so
// approving and answering work from the phone. One window at a time, opened over the feed.

import { createSignal, For, onSettled, Show } from "solid-js";
import { call, tell } from "../core/client.ts";
import { actorOf, onEvent, S, windowById } from "../core/store.ts";
import type { Notice, Task, Win } from "../core/types.ts";
import { taskProgress } from "../feed/Feed.tsx";
import { mountFrame, unmountFrame } from "../frames/frames.ts";
import { unanswered } from "../nc/asks.ts";
import { failuresTo } from "../nc/banners.tsx";
import { TrustedSheets } from "../nc/Trusted.tsx";
import { allStopped } from "../roster/Roster.tsx";
import { svg } from "../ui/icons.ts";
import { Avatar, clock, clockNow, Icon, kindWords } from "../ui/kit.tsx";
import { Presence } from "../ui/presence.tsx";
import { SheetHost } from "../ui/sheet.tsx";

const ACTIVE = ["asked", "working", "waiting"];

interface Shown {
	id: string;
	title: string;
	/** The window's frame, or null when its app does not run on phones: then its summary stands in. */
	frame: HTMLIFrameElement | null;
	summary: string | null;
	appName: string;
}

export function Phone() {
	const [notes, setNotes] = createSignal<{ key: number; text: string }[]>([]);
	// the window open over the feed, and whether it is on screen (it slides out before it goes)
	const [shown, setShown] = createSignal<Shown | null>(null);
	const [open, setOpen] = createSignal(false);
	let count = 0;

	const fail = (err: unknown) => {
		const key = ++count;
		const text = typeof err === "string" ? err : ((err as { message?: string })?.message ?? String(err));
		setNotes((list) => [{ key, text }, ...list]);
		setTimeout(() => setNotes((list) => list.filter((n) => n.key !== key)), 6000);
	};

	// one window at a time: it slides back out to the right, and its frame goes with it
	const closeWindow = () => {
		const was = shown();
		setOpen(false);
		if (was) setTimeout(() => (unmountFrame(was.id), setShown((now) => (now === was ? null : now))), 300);
	};
	const openWindow = async (path: string) => {
		try {
			const made = await call("window_create", { file: path });
			const w: Win = windowById(made.id) ?? made;
			const app = S.m?.apps.find((a) => a.id === w.appId);
			const before = shown();
			if (before) unmountFrame(before.id);
			// an app that does not run on phones shows as its summary, with where to open it (spec §5.3)
			const runs = app?.runsOn?.devices?.includes("phone") !== false;
			setShown({ id: w.id, title: w.title, summary: w.summary, appName: app?.name ?? "This app", frame: runs ? mountFrame({ id: w.id, title: w.title, frame: made.frame ?? w.frame }) : null });
			setOpen(true);
		} catch (err) {
			fail(err);
		}
	};

	onSettled(() => {
		failuresTo(fail);
		const stop = onEvent((e) => e.type === "window.closed" && shown()?.id === e.window && closeWindow());
		return () => {
			stop();
			failuresTo(null);
			const was = shown();
			if (was) unmountFrame(was.id);
		};
	});

	const asks = () => unanswered().filter((n) => n.kind !== "sign-in");
	const tasks = () => (S.m?.tasks.filter((t) => !t.standing && !t.undoOf) ?? []).reverse();
	const going = () => tasks().filter((t) => [...ACTIVE, "stopped"].includes(t.status));
	const finished = () =>
		tasks()
			.filter((t) => ["done", "failed"].includes(t.status))
			.slice(0, 6);

	return (
		<>
			<main class="phone">
				<div class="phone-status">
					<span>{clock(new Date(clockNow()))}</span>
					<span class="spacer" />
					<Icon name="battery-full" size={20} />
				</div>
				<div class="phone-content">
					<For each={notes()} keyed={(n) => n.key}>
						{(n) => (
							<div class="pcard glass" role="alert">
								<div class="title">{n().text}</div>
							</div>
						)}
					</For>
					<div class="phone-head">
						<h1>For you</h1>
						<button class={["phone-stop glass", { resume: allStopped() }]} onClick={() => call("agent_manage", { do: allStopped() ? "resume" : "stop" }).catch(fail)}>
							<Icon name={allStopped() ? "circle-play" : "octagon-x"} size={14} />
							{allStopped() ? "Resume" : "Stop"}
						</button>
					</div>
					<For each={asks()} keyed={(n) => n.id}>
						{(n) => <AskCard n={n()} fail={fail} />}
					</For>
					<For each={going()} keyed={(t) => t.id}>
						{(t) => <TaskCard t={t()} open={openWindow} fail={fail} />}
					</For>
					<Show when={!asks().length && !going().length}>
						<div class="pcard glass">
							<div class="title">Nothing is waiting on you.</div>
							<div class="sub">Ask for something below.</div>
						</div>
					</Show>
					<For each={finished()} keyed={(t) => t.id}>
						{(t) => <TaskCard t={t()} open={openWindow} fail={fail} />}
					</For>
				</div>
				<PhoneComposer fail={fail} />
			</main>
			<div class="layer" style={{ "z-index": 70 }}>
				<Presence when={open() && !!shown()} ms={300}>
					{(leaving) => (
						<section class={["phone-window", { leaving: leaving() }]}>
							<header>
								<button class="round" aria-label="Back to For you" innerHTML={svg("chevron-left", 16)} onClick={() => tell("window_close", { id: shown()?.id }).then(closeWindow)} />
								<span>{shown()?.title}</span>
							</header>
							<Show
								when={shown()?.frame}
								fallback={
									<div class="pcard" style={{ margin: "60px 18px" }}>
										<div class="title">{shown()?.summary}</div>
										<div class="sub">{`${shown()?.appName} does not run on phones. Open it on the desktop.`}</div>
									</div>
								}
							>
								{(frame) => frame()}
							</Show>
						</section>
					)}
				</Presence>
			</div>
			<div class="layer" style={{ "z-index": 80 }}>
				<SheetHost />
				<TrustedSheets />
			</div>
		</>
	);
}

function AskCard(props: { n: Notice; fail: (err: unknown) => void }) {
	const who = () => actorOf(props.n.about ?? props.n.from);
	const actions = () => props.n.actions ?? [];
	// two buttons sit side by side at full width; more become chips
	const wide = () => actions().length <= 2 && actions().every((a) => a.label.length > 5 || props.n.kind === "confirm");
	return (
		<article class="pcard glass">
			<div class="head">
				<Avatar actor={who()} size={22} />
				{`${who()?.name} ${kindWords(props.n)}`}
			</div>
			<div class="title">{props.n.title}</div>
			<Show when={props.n.body}>
				<div class="sub">{props.n.body}</div>
			</Show>
			<div class={["buttons", { wide: wide() }]}>
				<For each={actions()} keyed={(a) => a.id}>
					{(a) => (
						<button class={{ primary: a().style === "primary" }} onClick={() => call("notify_answer", { id: props.n.id, action: a().id }).catch(props.fail)}>
							{a().label}
						</button>
					)}
				</For>
			</div>
		</article>
	);
}

function TaskCard(props: { t: Task; open: (path: string) => void; fail: (err: unknown) => void }) {
	const progress = () => taskProgress(props.t);
	const active = () => ACTIVE.includes(props.t.status);
	const step = () => props.t.steps.at(-1);
	const files = () => Object.values(props.t.changes).filter((c) => !c.path.includes("/Trash/"));
	return (
		<article class="pcard glass">
			<div class="task-head">
				<span>{props.t.title}</span>
				<span>{active() && progress().total ? `${Math.min(progress().done + 1, progress().total)} of ${progress().total}` : props.t.undone ? "undone" : props.t.status}</span>
			</div>
			<Show when={active()}>
				<div class="bar">
					<i style={{ width: `${progress().ratio * 100}%` }} />
				</div>
			</Show>
			<div class="sub">{`${actorOf(props.t.worker)?.name}${step() ? `: ${step()?.title}` : ""}${props.t.result && !active() && props.t.result !== step()?.title ? `. ${props.t.result}` : ""}`}</div>
			<Show when={files().length}>
				<div class="buttons">
					<For each={files().slice(0, 2)} keyed={(c) => c.path}>
						{(c) => (
							<button onClick={() => props.open(c().path)}>
								{c()
									.path.split("/")
									.pop()
									?.replace(/\.[^.]+$/, "")}
							</button>
						)}
					</For>
					<Show when={!props.t.undone}>
						<button onClick={() => call("task_undo", { id: props.t.id }).catch(props.fail)}>Undo task</button>
					</Show>
				</div>
			</Show>
		</article>
	);
}

function PhoneComposer(props: { fail: (err: unknown) => void }) {
	let input: HTMLInputElement | undefined;
	const ask = () => {
		const text = input?.value.trim();
		if (!text || !input) return;
		input.value = "";
		call("task_create", { text }).catch(props.fail);
	};
	return (
		<div class="phone-composer">
			<div class="composer glass" role="search">
				<div class="line">
					<input ref={input} type="text" placeholder="Ask Zimmo" aria-label="Ask Zimmo" autocomplete="off" onKeyDown={(e) => e.key === "Enter" && ask()} />
					<button class="send" aria-label="Send" innerHTML={svg("arrow-up", 16, 2.4)} onClick={ask} />
				</div>
			</div>
		</div>
	);
}
