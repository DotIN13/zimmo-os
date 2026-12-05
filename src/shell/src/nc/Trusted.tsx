// The sheets of trusted chrome (spec §6.6): an agent's sign-in, several asks answered together,
// the standing grants. Drawn by the shell, above every frame, each with the person's security
// image; a frame that draws something like them is not ZimmoOS. The menu bar dims while one is
// open.

import { createSignal, For, onSettled, Show } from "solid-js";
import { call } from "../core/client.ts";
import { actorOf, change, S } from "../core/store.ts";
import type { Notice } from "../core/types.ts";
import { svg } from "../ui/icons.ts";
import { Avatar, kindWords } from "../ui/kit.tsx";
import { lingering } from "../ui/presence.tsx";
import { sheet, SheetBox, Switch } from "../ui/sheet.tsx";
import { answer, subject, unanswered } from "./asks.ts";
import { fail } from "./banners.tsx";

/** The sign-in ask whose sheet the person put aside, to answer later from the bell. */
const [aside, setAside] = createSignal<string | null>(null);
/** The task whose asks are open as one sheet. */
const [batchTask, setBatchTask] = createSignal<string | null>(null);

export const reviewSignIn = () => setAside(null);
export const openBatch = (task: string) => setBatchTask(task);

const signIn = () => unanswered().find((n) => n.kind === "sign-in" && n.id !== aside());
const batch = () => {
	const task = batchTask();
	return task ? unanswered().filter((n) => n.task === task && n.kind !== "sign-in") : [];
};
/** Which sheet is open: a sign-in comes before a batch. */
const current = (): { key: string; kind: "sign-in" | "batch" }[] => {
	const s = signIn();
	if (s) return [{ key: s.id, kind: "sign-in" as const }];
	if (batchTask() && batch().length) return [{ key: `batch ${batchTask()}`, kind: "batch" as const }];
	return [];
};

/** Is a sheet of trusted chrome open? The menu bar dims while one is. */
export const trustedOpen = () => current().length > 0;

function Trust() {
	return (
		<div class="trust">
			<span class="leaf small" innerHTML={svg(S.m?.person.securityImage ?? "leaf", 9)} />
			Shown only by ZimmoOS
		</div>
	);
}

/** "Scout wants to sign in": who, where it really runs, what it wants as switches, the code. */
function SignInSheet(props: { id: string }) {
	let box: HTMLDivElement | undefined;
	// the ask as it is now; once answered it is still in the list, so the sheet keeps its words while it leaves
	const n = () => S.m?.notifications.find((x) => x.id === props.id);
	const r = () => n()?.data?.request;
	const [off, setOff] = createSignal<string[]>([]);
	const on = () => (r()?.capabilities ?? []).flatMap((c) => c.caps).filter((cap) => !off().includes(cap));
	const where = () => {
		const p = r()?.from?.program;
		if (p) return `${p.executable.split("/").pop()}${p.parent ? `, started by ${p.parent.split("/").pop()}` : ""}, on this machine (process ${p.pid}).`;
		return r()?.from?.address === "core" ? "Started by ZimmoOS itself." : `A program at ${r()?.from?.address ?? "an unknown address"}; ZimmoOS could not see which.`;
	};
	onSettled(() => box?.querySelector<HTMLElement>("button.primary")?.focus({ preventScroll: true }));
	return (
		<div class="sheet glass" role="alertdialog" aria-label={n()?.title} ref={box}>
			<Avatar actor={{ avatar: r()?.avatar, name: r()?.name }} size={60} />
			<h2>{n()?.title}</h2>
			<p class="lead">
				{where()}
				{r()?.purpose ? ` It says: “${r()?.purpose}”` : ""}
				{r()?.known ? "" : " This is a new agent."}
			</p>
			<Show when={r()?.capabilities.length} fallback={<p class="lead">It asks for nothing beyond its own folder.</p>}>
				<div class="rows">
					<For each={r()?.capabilities ?? []}>
						{(c) => (
							<div class="row">
								<div class="text">
									<span class="label">{c.label}</span>
									<span class="detail">{c.detail}</span>
								</div>
								<Switch label={c.label} on={!c.caps.some((cap) => off().includes(cap))} onChange={(now) => setOff((list) => (now ? list.filter((cap) => !c.caps.includes(cap)) : [...list, ...c.caps]))} />
							</div>
						)}
					</For>
				</div>
			</Show>
			<Show when={r()?.dropped?.length}>
				<p class="lead">{`Left out, because ZimmoOS does not know them: ${r()?.dropped?.join(", ")}`}</p>
			</Show>
			<div class="code">
				Code<b>{r()?.code}</b>
			</div>
			<div class="buttons">
				<button onClick={() => answer({ id: props.id }, "deny").catch(fail)}>Deny</button>
				<button class="primary" onClick={() => answer({ id: props.id }, "approve", { capabilities: on(), days: 7, remember: true }).catch(fail)}>
					Approve for 7 days
				</button>
			</div>
			<button class="link" onClick={() => setAside(props.id)}>
				Decide later
			</button>
			<Trust />
		</div>
	);
}

/** Several waiting asks from one task as one sheet, each with its own choice. */
function BatchSheet(props: { task: string }) {
	let box: HTMLDivElement | undefined;
	const task = () => S.m?.tasks.find((t) => t.id === props.task);
	const [chosen, setChosen] = createSignal<Record<string, string>>({});
	const asks = (): Notice[] => unanswered().filter((n) => n.task === props.task && n.kind !== "sign-in");
	const close = () => setBatchTask(null);
	const send = async () => {
		for (const n of asks()) {
			const action = chosen()[n.id];
			if (action) await answer(n, action).catch(fail);
		}
		close();
	};
	onSettled(() => box?.querySelector<HTMLElement>("button.primary")?.focus({ preventScroll: true }));
	return (
		<div class="sheet glass" role="dialog" aria-label="Answer together" ref={box}>
			<h2>{`${asks().length} asks from “${task()?.title ?? "one task"}”`}</h2>
			<div class="rows">
				<For each={asks()} keyed={(n) => n.id}>
					{(n) => (
						<div class="row">
							<Avatar actor={subject(n())} size={22} />
							<div class="text">
								<span class="label">{n().title}</span>
								<span class="detail">{`${subject(n())?.name} ${kindWords(n())}`}</span>
							</div>
							<div class="seg" role="group" aria-label={n().title}>
								<For each={n().actions ?? []}>
									{(a) => (
										<button class="chip" aria-pressed={chosen()[n().id] === a.id ? "true" : "false"} onClick={() => setChosen((was) => ({ ...was, [n().id]: a.id }))}>
											{a.label}
										</button>
									)}
								</For>
							</div>
						</div>
					)}
				</For>
			</div>
			<div class="buttons">
				<button onClick={close}>Not now</button>
				<button class="primary" onClick={send}>
					Answer
				</button>
			</div>
			<Trust />
		</div>
	);
}

/** Where the sheets of trusted chrome are drawn: in the top layer of the desktop, or of the phone. */
export function TrustedSheets() {
	const rows = lingering(current, (c) => c.key, 220);
	return (
		<For each={rows()}>
			{(row) => (
				<div class={["layer trusted", { leaving: row.leaving() }]} data-key={row.key}>
					<div class="dim" />
					<Show when={row.first.kind === "sign-in"} fallback={<BatchSheet task={row.key.slice(6)} />}>
						<SignInSheet id={row.key} />
					</Show>
				</div>
			)}
		</For>
	);
}

/** The standing grants in force, each with a way to end it. */
export function grantsSheet() {
	sheet((close) => {
		const end = (id: string) =>
			call("notify_answer", { removeGrant: id }).then(() => {
				change((m) => {
					m.grants = m.grants.filter((g) => g.id !== id);
				});
				if (!S.m?.grants.length) close();
			}, fail);
		return (
			<SheetBox label="Standing grants" onDim={close}>
				<h2>Standing grants</h2>
				<p class="lead">What you allowed ahead of time, so it does not ask again.</p>
				<div class="rows">
					<For each={S.m?.grants ?? []} keyed={(g) => g.id}>
						{(g) => {
							const task = () => (g().task ? S.m?.tasks.find((t) => t.id === g().task) : undefined);
							return (
								<div class="row">
									<Avatar actor={actorOf(g().actor)} size={22} />
									<div class="text">
										<span class="label">{`${actorOf(g().actor)?.name} may ${g().allow}`}</span>
										<span class="detail">{task() ? `until “${task()?.title}” ends` : g().until ? `until ${new Date(g().until as number).toLocaleString()}` : "until you end it"}</span>
									</div>
									<button class="small-btn danger" onClick={() => end(g().id)}>
										End
									</button>
								</div>
							);
						}}
					</For>
				</div>
				<div class="buttons">
					<button class="primary" onClick={close}>
						Done
					</button>
				</div>
				<Trust />
			</SheetBox>
		);
	});
}
