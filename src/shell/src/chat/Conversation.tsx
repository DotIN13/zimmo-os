// The conversation with the agent in the composer, opened above it: what was said, what the
// agent thought and did, what it asks, and what waits in the queue. The Core keeps it; this
// follows it live. Each item is one row that stays while its words arrive, so what the person
// opened in it (a tool's output, a half-written answer to a question) stays as they left it.

import { createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { call } from "../core/client.ts";
import { S } from "../core/store.ts";
import type { Agent, AskItem, AssistantItem, ChatItem, NoticeAction, ToolItem, UserItem } from "../core/types.ts";
import { svg } from "../ui/icons.ts";
import { Avatar, Icon } from "../ui/kit.tsx";
import { BUSY, followChat, loadChat, stateWords } from "./conversations.ts";
import { Markdown } from "./Markdown.tsx";
import { agent, chat, closeChat, fail, panelLeaving, panelMade, parts, pick, restore, shown } from "./talk.ts";
import { agentSheet } from "./AgentSheet.tsx";

/** The panel. It is made when the conversation first opens and kept after: closing only hides it. */
export function Conversation() {
	return (
		<section class={["chat glass", { leaving: panelLeaving() }]} aria-label="Conversation" hidden={!shown() && !panelLeaving()}>
			<Show when={panelMade() && agent()}>{(a) => <Panel agent={a()} />}</Show>
		</section>
	);
}

function Panel(props: { agent: Agent }) {
	return (
		<>
			<Head agent={props.agent} />
			<Show when={props.agent.id} keyed>
				{(id) => <Items agentId={id} />}
			</Show>
			<Queue agent={props.agent} />
		</>
	);
}

function Head(props: { agent: Agent }) {
	const working = () => BUSY.includes(chat().state);
	const doing = () => (props.agent.stopped ? "Stopped" : working() ? stateWords[chat().state] : props.agent.model ? "" : props.agent.signedIn ? "Signed in from outside" : "Nothing runs it yet: give it a model");
	return (
		<header>
			<Avatar actor={props.agent} size={24} />
			<span class="name">{props.agent.name}</span>
			<span class={["doing", { busy: working() }]}>{doing()}</span>
			<span class="spacer" />
			<button class="tool" aria-label={`About ${props.agent.name}`} title={`About ${props.agent.name}`} innerHTML={svg("info", 15)} onClick={() => agentSheet(props.agent.id)} />
			<button class="tool" aria-label="New conversation" title="New conversation" innerHTML={svg("message-square-plus", 15)} onClick={() => call("chat_new", { agent: props.agent.id }).catch(fail)} />
			<button class="tool" aria-label="Close the conversation" title="Close (Escape)" innerHTML={svg("chevron-down", 16, 2.4)} onClick={closeChat} />
		</header>
	);
}

// ── the items ───────────────────────────────────────────────────────────────

function Items(props: { agentId: string }) {
	let list: HTMLDivElement | undefined;
	let loadingEarlier = false;

	// The list holds its place across a change: at its foot it stays at its foot (new words push
	// it down); when earlier items arrive above, what the person was reading stays where it was.
	const stop = followChat((agentId, kind) => {
		if (agentId !== props.agentId || !list) return;
		const el = list;
		if (kind === "earlier") {
			const from = el.scrollHeight - el.scrollTop;
			return () => (el.scrollTop = el.scrollHeight - from);
		}
		const atFoot = kind === "view" || el.scrollHeight - el.scrollTop - el.clientHeight < 80;
		return () => atFoot && (el.scrollTop = el.scrollHeight);
	});
	onSettled(() => {
		parts.list = list;
		if (list) list.scrollTop = list.scrollHeight;
		return () => {
			stop();
			if (parts.list === list) parts.list = undefined;
		};
	});

	const onScroll = () => {
		const c = chat();
		const first = c.items[0];
		if (!list || list.scrollTop >= 40 || !c.more || loadingEarlier || !first) return;
		loadingEarlier = true;
		loadChat(props.agentId, first.n).finally(() => (loadingEarlier = false));
	};

	return (
		<div class="items" role="log" aria-live="polite" tabindex="0" ref={list} onScroll={onScroll}>
			<Show when={chat().more}>
				<div class="more">Earlier messages load as you scroll up</div>
			</Show>
			<Show when={!chat().items.length}>
				<div class="empty">{chat().loaded ? `Say something to ${agent()?.name}.` : ""}</div>
			</Show>
			<For each={chat().items} keyed={(item) => item.n}>
				{(item) => <Item item={item()} agentId={props.agentId} />}
			</For>
		</div>
	);
}

/** One item of the conversation. Its kind never changes, so the row is made once. */
function Item(props: { item: ChatItem; agentId: string }) {
	return (
		<Switch fallback={<div class="item" data-n={props.item.n} />}>
			<Match when={props.item.kind === "user" && (props.item as UserItem)}>{(item) => <User item={item()} agentId={props.agentId} />}</Match>
			<Match when={props.item.kind === "assistant" && (props.item as AssistantItem)}>{(item) => <Assistant item={item()} />}</Match>
			<Match when={props.item.kind === "tool" && (props.item as ToolItem)}>{(item) => <Tool item={item()} agentId={props.agentId} />}</Match>
			<Match when={props.item.kind === "notice" && props.item}>{(item) => <div class={["item notice", (item() as { level: string }).level]} data-n={item().n}>{(item() as { text: string }).text}</div>}</Match>
			<Match when={props.item.kind === "ask" && (props.item as AskItem)}>{(item) => <Ask item={item()} />}</Match>
		</Switch>
	);
}

function User(props: { item: UserItem; agentId: string }) {
	const from = () => (props.item.from ? S.m?.agents.find((x) => x.id === props.item.from?.id) : null);
	const rewind = () => call("chat_rewind", { agent: props.agentId, item: props.item.n }).then((back) => restore(back.text ?? "", back.files ?? []), fail);
	const fork = () => call("chat_fork", { agent: props.agentId, item: props.item.n }).then((out) => pick(out.agent), fail);
	return (
		<div class={["item user", { command: !!props.item.command, "from-agent": !!from() }]} data-n={props.item.n}>
			<Show when={from()}>
				{(a) => (
					<span class="by">
						<Avatar actor={a()} size={16} />
						{a().name}
					</span>
				)}
			</Show>
			<Show when={props.item.text}>
				<div class="bubble">{props.item.text}</div>
			</Show>
			<Show when={props.item.files?.length}>
				<div class="sent">
					<For each={props.item.files}>
						{(f) => (
							<span class="file">
								<Icon name="file" size={12} />
								{f.name}
							</span>
						)}
					</For>
				</div>
			</Show>
			<Show when={props.item.steer}>
				<span class="mark">Sent while it was working</span>
			</Show>
			<Show when={!props.item.command && !from()}>
				<span class="acts">
					<button title="Go back to before this message" aria-label="Go back to before this message" innerHTML={svg("corner-up-left", 12)} onClick={rewind} />
					<button title="A new agent from here" aria-label="A new agent from here" innerHTML={svg("git-fork", 12)} onClick={fork} />
				</span>
			</Show>
		</div>
	);
}

function Assistant(props: { item: AssistantItem }) {
	const [open, setOpen] = createSignal(false);
	return (
		<div class={["item assistant", { streaming: !!props.item.streaming, plan: !!props.item.plan }]} data-n={props.item.n}>
			<Show when={props.item.thinking}>
				<div class="thought">
					<button aria-expanded={open() ? "true" : "false"} onClick={() => setOpen(!open())}>
						<Icon name="sparkles" size={11} />
						Thought about it
						<Icon name="chevron-right" size={11} stroke={2.4} />
					</button>
					<div class="thinking" hidden={!open()}>
						{props.item.thinking}
					</div>
				</div>
			</Show>
			{/* while the words arrive they are plain text; settled, they are given their form */}
			<div class="words">
				<Show when={!props.item.streaming} fallback={props.item.text}>
					<Markdown text={props.item.text} />
				</Show>
			</div>
		</div>
	);
}

/** A tool call opens to show what it was given and what came back; long output is fetched whole on request. */
function Tool(props: { item: ToolItem; agentId: string }) {
	const [open, setOpen] = createSignal(false);
	const [whole, setWhole] = createSignal<string | null>(null);
	const showAll = () => call("chat_tool", { agent: props.agentId, item: props.item.n }).then((full) => setWhole(full.output), fail);
	return (
		<>
			<button class={["item tool", props.item.state]} data-n={props.item.n} aria-expanded={open() ? "true" : "false"} onClick={() => setOpen(!open())}>
				<span class="tick">
					<Show when={props.item.state === "running"} fallback={<Icon name={props.item.state === "error" ? "triangle-alert" : "check"} size={12} stroke={2.6} />}>
						<i class="spin" />
					</Show>
				</span>
				<span class="title">{props.item.title}</span>
				<Icon name="chevron-right" size={12} stroke={2.4} />
			</button>
			<Show when={open()}>
				<div class="tool-detail">
					<Show when={props.item.detail}>
						<pre class="given">{props.item.detail}</pre>
					</Show>
					<pre>{whole() ?? props.item.result ?? (props.item.state === "running" ? "Still running…" : "")}</pre>
					<Show when={props.item.full && whole() === null}>
						<button class="small-btn" onClick={showAll}>
							Show all of it
						</button>
					</Show>
				</div>
			</Show>
		</>
	);
}

/** An ask: a permission, a question or a plan, with its buttons. Once answered it shows what was chosen. */
function Ask(props: { item: AskItem }) {
	let own: HTMLInputElement | undefined;
	const [picked, setPicked] = createSignal<string[]>([]);
	const answer = (fields: Record<string, unknown>) => call("notify_answer", { id: props.item.notice, ...fields }).catch(fail);
	const plain = () => props.item.actions.filter((a) => !a.input);
	const other = () => props.item.actions.find((a) => a.input);
	const sendOwn = () => {
		const words = own?.value.trim();
		const o = other();
		if (words && o) answer({ action: o.id, text: words, ...(props.item.multiple && picked().length ? { picked: picked() } : {}) });
	};
	const press = (a: NoticeAction) => {
		if (!props.item.multiple) return void answer({ action: a.id });
		setPicked((list) => (list.includes(a.id) ? list.filter((id) => id !== a.id) : [...list, a.id]));
	};
	return (
		<div class={["item ask", { answered: !!props.item.answer }]} data-n={props.item.n}>
			<div class="title">{props.item.title}</div>
			<Show
				when={!props.item.answer}
				fallback={<div class="chosen">{props.item.answer?.closed ? "Closed without an answer" : `You chose: ${props.item.answer?.label}`}</div>}
			>
				<Show when={props.item.body}>
					<div class="body">{props.item.body}</div>
				</Show>
				<div class={["choices", { tall: plain().some((a) => a.detail) }]}>
					<For each={plain()}>
						{(a) => (
							<button class={["choice", { primary: a.style === "primary", on: picked().includes(a.id) }]} aria-pressed={props.item.multiple ? (picked().includes(a.id) ? "true" : "false") : undefined} onClick={() => press(a)}>
								<b>{a.label}</b>
								<Show when={a.detail}>
									<span>{a.detail}</span>
								</Show>
							</button>
						)}
					</For>
				</div>
				<Show when={props.item.multiple}>
					<button class="choice primary send-picked" onClick={() => picked().length && answer({ action: picked()[0], picked: picked() })}>
						Send
					</button>
				</Show>
				<Show when={other()}>
					{(o) => (
						<div class="own">
							<input ref={own} type="text" placeholder="Your own words" aria-label="Your own words" onKeyDown={(e) => e.key === "Enter" && sendOwn()} />
							<button class="small-btn" onClick={sendOwn}>
								{o().label === "Something else" ? "Send" : o().label}
							</button>
						</div>
					)}
				</Show>
			</Show>
		</div>
	);
}

// ── the queue: what waits for the turn to end ───────────────────────────────

function Queue(props: { agent: Agent }) {
	const queue = (action: string, item?: string) => call("chat_queue", { agent: props.agent.id, action, ...(item ? { item } : {}) }).catch(fail);
	return (
		<div class="queue" hidden={!chat().queue.length}>
			<Show when={chat().queue.length}>
				<div class="label">
					{chat().held ? "Held since you pressed Stop" : `Waiting for ${props.agent.name} to finish`}
					<Show when={chat().held}>
						<button class="small-btn" onClick={() => queue("release")}>
							Send them
						</button>
					</Show>
				</div>
				<For each={chat().queue} keyed={(q) => q.id}>
					{(q) => (
						<div class="queued">
							<span class="text">{q().text || q().files.map((f) => f.name).join(", ")}</span>
							<button title="Send it now" aria-label="Send it now" innerHTML={svg("arrow-up", 12, 2.6)} onClick={() => queue("send", q().id)} />
							<button title="Take it out of the queue" aria-label="Take it out of the queue" innerHTML={svg("x", 12, 2.6)} onClick={() => queue("remove", q().id)} />
						</div>
					)}
				</For>
			</Show>
		</div>
	);
}
