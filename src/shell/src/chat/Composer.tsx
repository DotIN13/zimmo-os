// The composer: where the person talks to an agent. It names who (a chip that lists the agents
// and makes new ones) and how that agent works: its mode (how much it asks before acting) and
// its model, with how hard it thinks and which account it spends. Above it the conversation
// opens (Conversation.tsx); talk.ts holds how it stands and what it does.
//
// The field is the browser's own: nothing here writes to it while the person types, so the
// caret, the selection and half a word are never taken away by something else changing.

import { createSignal, For, onSettled, Show } from "solid-js";
import { S } from "../core/store.ts";
import type { Agent, Command } from "../core/types.ts";
import { svg } from "../ui/icons.ts";
import { Avatar, Icon } from "../ui/kit.tsx";
import { popover } from "../ui/popover.tsx";
import { stateWords } from "./conversations.ts";
import { Conversation } from "./Conversation.tsx";
import { ModelMenu, ModeMenu, WhoMenu } from "./menus.tsx";
import { MODES, agent, agents, ask, boxOpen, busy, chat, closeChat, openChat, toggleChat, dropFile, effortWord, fail, files, grow, modelLabel, parts, send, setBoxOpen, setField, shown, stop, text, typed, upload, wake } from "./talk.ts";
import { FRAME_PRESS } from "../frames/frames.ts";

type Offer = { kind: "command"; item: Command } | { kind: "agent"; item: Agent };

interface SpeechLike {
	continuous: boolean;
	interimResults: boolean;
	lang: string;
	onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
	onerror: ((e: { error: string }) => void) | null;
	onend: (() => void) | null;
	start(): void;
	stop(): void;
}
const Recognition = (): (new () => SpeechLike) | undefined => {
	const w = window as unknown as { SpeechRecognition?: new () => SpeechLike; webkitSpeechRecognition?: new () => SpeechLike };
	return w.SpeechRecognition ?? w.webkitSpeechRecognition;
};

export function Composer() {
	let wrap: HTMLDivElement | undefined;
	let input: HTMLTextAreaElement | undefined;
	let box: HTMLDivElement | undefined;
	let picker: HTMLInputElement | undefined;
	let who: HTMLButtonElement | undefined;
	let mode: HTMLButtonElement | undefined;
	let model: HTMLButtonElement | undefined;
	let menuEl: HTMLDivElement | undefined;
	let listening: SpeechLike | null = null;

	const [dropping, setDropping] = createSignal(false);
	const [suggesting, setSuggesting] = createSignal(false);
	const [speaking, setSpeaking] = createSignal(false);
	// the list above the field: commands (/) and agents (@)
	const [offers, setOffers] = createSignal<Offer[]>([]);
	const [at, setAt] = createSignal(0);

	onSettled(() => {
		parts.input = input;
		parts.box = box;
		wake();
		// the composer folds back to one line when the person turns to something else, unless a conversation is open
		const fold = (e: PointerEvent) => {
			const target = e.target as Element | null;
			if (wrap && target && !wrap.contains(target) && !target.closest?.(".popover, .sheet") && !shown() && !input?.value && !files().length) setBoxOpen(false);
		};
		// (a press inside an app's page is such a turn too: the shell is told of it, frames.ts)
		const turned = () => {
			if (!shown() && !input?.value && !files().length) setBoxOpen(false);
		};
		addEventListener("pointerdown", fold, true);
		addEventListener(FRAME_PRESS, turned);
		return () => {
			removeEventListener("pointerdown", fold, true);
			removeEventListener(FRAME_PRESS, turned);
			listening?.stop();
			if (parts.input === input) parts.input = parts.box = undefined;
		};
	});

	// ── the field ──

	const offer = () => {
		const value = input?.value ?? "";
		const slash = /^\/([\w:-]*)$/.exec(value);
		const name = /^@([\w-]*)$/.exec(value);
		setAt(0);
		if (slash) {
			const typed = slash[1] ?? "";
			return setOffers(
				chat()
					.commands.filter((c) => c.name.startsWith(typed) || c.aliases?.some((x) => x.startsWith(typed)))
					.slice(0, 8)
					.map((item) => ({ kind: "command", item })),
			);
		}
		if (name) {
			const typed = (name[1] ?? "").toLowerCase();
			return setOffers(
				agents()
					.filter((a) => a.id !== agent()?.id && (a.id.startsWith(typed) || a.name.toLowerCase().startsWith(typed)))
					.map((item) => ({ kind: "agent", item })),
			);
		}
		setOffers([]);
	};
	const choose = (o: Offer | undefined) => {
		if (!o) return;
		const value = o.kind === "command" ? `/${o.item.name} ` : `@${o.item.id} `;
		setField(value);
		typed(value);
		setOffers([]);
	};
	const move = (by: number) => {
		const n = offers().length;
		const next = (at() + by + n) % n;
		setAt(next);
		menuEl?.children[next]?.scrollIntoView({ block: "nearest" });
	};

	const suggestions = () => S.m?.shell?.composer?.suggestions ?? [];
	const suggest = () => setSuggesting(!input?.value && suggestions().length > 0 && !shown() && !chat().items.length);

	const onInput = () => {
		grow();
		typed(input?.value ?? "");
		offer();
		setSuggesting(false);
	};

	const keys = (e: KeyboardEvent) => {
		if (offers().length) {
			if (e.key === "ArrowDown" || e.key === "ArrowUp") return e.preventDefault(), move(e.key === "ArrowDown" ? 1 : -1);
			if (e.key === "Enter" || e.key === "Tab") return e.preventDefault(), choose(offers()[at()]);
			if (e.key === "Escape") return e.stopPropagation(), void setOffers([]);
		}
		if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			setOffers([]);
			send({ queue: (e.metaKey || e.ctrlKey) && busy() });
		} else if (e.key === "Escape") {
			if (shown()) closeChat();
			else input?.blur();
		}
	};

	// ── speech: taken down into the field, to be read over before sending ──

	const speak = () => {
		if (listening) return listening.stop();
		const Make = Recognition();
		if (!Make || !input) return;
		const start = input.value ? input.value.replace(/\s*$/, " ") : "";
		const r = (listening = new Make());
		r.continuous = true;
		r.interimResults = true;
		r.lang = navigator.language || "en-US";
		r.onresult = (e) => {
			const said = start + Array.from(e.results, (x) => x[0]?.transcript ?? "").join("");
			setField(said);
			typed(said);
		};
		r.onerror = (e) => e.error !== "aborted" && e.error !== "no-speech" && fail(new Error(e.error === "not-allowed" ? "The microphone is not allowed for this page." : "Speech could not be taken down here."));
		r.onend = () => {
			listening = null;
			setSpeaking(false);
			input?.focus();
		};
		setSpeaking(true);
		setBoxOpen(true);
		r.start();
	};

	// ── what the chips say ──

	const stops = () => busy() && !text().trim() && !files().length;
	const currentMode = () => MODES.find((m) => m.id === (agent()?.mode ?? "edit")) ?? MODES[1];
	// how full the conversation's window is: a ring that fills, amber past 70%, red past 85%
	const used = () => {
		const u = chat().usage;
		return u?.used && u.max ? Math.min(1, u.used / u.max) : null;
	};
	const dialTitle = () => `The conversation fills ${Math.round((used() ?? 0) * 100)}% of the model's window. Press for more.`;
	const placeholder = () => {
		const a = agent();
		if (!a) return "";
		return a.stopped ? `${a.name} is stopped` : busy() ? `Tell ${a.name} something more` : `Ask ${a.name}`;
	};

	return (
		<div class="composer-wrap" ref={wrap}>
			<Conversation />
			<div class="chat-menu glass" role="listbox" hidden={!offers().length} ref={menuEl}>
				<For each={offers()}>
					{(o, i) => (
						<button role="option" class={{ on: i() === at() }} onPointerDown={(e) => (e.preventDefault(), choose(o))}>
							<Show
								when={o.kind === "command" && o.item}
								fallback={
									<>
										<Avatar actor={(o as Offer & { kind: "agent" }).item} size={18} />
										<b>{(o as Offer & { kind: "agent" }).item.name}</b>
										<span>{(o as Offer & { kind: "agent" }).item.role ?? ""}</span>
									</>
								}
							>
								{(c) => (
									<>
										<b>{`/${c().name}`}</b>
										<Show when={c().arg}>
											<i>{` ${c().arg}`}</i>
										</Show>
										<span>{c().hint ?? ""}</span>
									</>
								)}
							</Show>
						</button>
					)}
				</For>
			</div>
			<div class="suggestions" hidden={!suggesting()}>
				<For each={suggestions()}>
					{(s) => (
						<button
							class="glass"
							onPointerDown={(e) => {
								e.preventDefault();
								setField(s);
								send();
							}}
						>
							{s}
						</button>
					)}
				</For>
			</div>
			<div
				class={["composer glass", { open: boxOpen(), drop: dropping() }]}
				role="group"
				aria-label="Composer"
				ref={box}
				onClick={() => setBoxOpen(true)}
				onDragEnter={(e) => e.dataTransfer?.types.includes("Files") && (e.preventDefault(), setDropping(true))}
				onDragOver={(e) => e.dataTransfer?.types.includes("Files") && (e.preventDefault(), setDropping(true))}
				onDragLeave={() => setDropping(false)}
				onDrop={(e) => {
					e.preventDefault();
					setDropping(false);
					upload([...(e.dataTransfer?.files ?? [])]);
				}}
			>
				<div class="sending" hidden={!files().length}>
					<For each={files()} keyed={(f) => f.path}>
						{(f) => (
							<span class="file">
								<Icon name="file" size={12} />
								{f().name}
								<button aria-label={`Do not send ${f().name}`} innerHTML={svg("x", 10, 3)} onClick={() => dropFile(f())} />
							</span>
						)}
					</For>
				</div>
				<div class="line">
					<button class="who-chip" aria-haspopup="menu" ref={who} aria-label={agent() ? `Talking to ${agent()?.name}. Choose an agent` : undefined} onClick={() => who && popover(who, () => <WhoMenu />, { up: true, class: "chat-pop" })}>
						<Show when={agent()} fallback="No agent">
							{(a) => (
								<>
									<Avatar actor={a()} size={22} />
									<span class="name">{a().name}</span>
									<Show when={busy()}>
										<span class="doing">{stateWords[chat().state]}</span>
									</Show>
									<Icon name="chevron-down" size={12} stroke={2.4} />
								</>
							)}
						</Show>
					</button>
					<button
						class={["log-btn", { on: shown() }]}
						aria-label={shown() ? "Hide the conversation" : "Show the conversation"}
						aria-expanded={shown() ? "true" : "false"}
						title={shown() ? "Hide the conversation (Escape)" : "Show the conversation"}
						innerHTML={svg(shown() ? "chevron-down" : "history", 16)}
						onClick={toggleChat}
					/>
					<textarea
						ref={input}
						rows="1"
						aria-label="Message"
						autocomplete="off"
						spellcheck={false}
						placeholder={placeholder()}
						onInput={onInput}
						onFocus={() => (setBoxOpen(true), suggest())}
						onPointerDown={() => !shown() && chat().items.length && openChat()}
						onBlur={() => setTimeout(() => setSuggesting(false), 150)}
						onKeyDown={keys}
						onPaste={(e) => {
							const pasted = e.clipboardData?.files;
							if (pasted?.length) (e.preventDefault(), upload([...pasted]));
						}}
					/>
					<button
						class={["send", { stop: stops() }]}
						aria-label={stops() ? `Stop ${agent()?.name ?? "the agent"}` : busy() ? "Send, to steer" : "Send"}
						title={stops() ? "Stop" : busy() ? "Enter steers it now. ⌘Enter queues the message for after." : "Send"}
						innerHTML={svg(stops() ? "square" : "arrow-up", stops() ? 13 : 16, 2.4)}
						onClick={() => (stops() ? stop() : send())}
					/>
				</div>
				<div class="tools">
					<button class="tool" aria-label="Send a file along" title="Send a file along" innerHTML={svg("paperclip", 15)} onClick={() => picker?.click()} />
					<button class="chip" aria-haspopup="menu" ref={mode} title={currentMode().note} onClick={() => mode && agent() && popover(mode, () => <ModeMenu />, { up: true, class: "chat-pop wide" })}>
						<Icon name={currentMode().icon} size={13} />
						<span>{currentMode().label}</span>
						<Icon name="chevron-down" size={11} stroke={2.4} />
					</button>
					<button
						class={["chip", { warn: !!agent() && (!agent()?.model || !S.m?.accounts?.accounts?.length) }]}
						aria-haspopup="menu"
						ref={model}
						onClick={() => model && agent() && popover(model, () => <ModelMenu />, { up: true, class: "chat-pop" })}
					>
						<Icon name="sparkles" size={13} />
						<span>{agent() ? modelLabel(agent() as Agent) : ""}</span>
						<Show when={agent()?.model && agent()?.effort}>
							<span class="sub">{effortWord(agent()?.effort)}</span>
						</Show>
						<Icon name="chevron-down" size={11} stroke={2.4} />
					</button>
					<span class="spacer" />
					<button class={["dial", { high: (used() ?? 0) > 0.7, full: (used() ?? 0) > 0.85 }]} hidden={used() === null} style={{ "--fill": `${Math.round((used() ?? 0) * 100)}%` }} title={dialTitle()} aria-label={dialTitle()} onClick={() => ask("/cost")} />
					<button class={["tool", { on: speaking() }]} aria-label="Speak" title="Speak" innerHTML={svg("mic", 15)} hidden={!Recognition()} onClick={speak} />
				</div>
				<input
					type="file"
					multiple
					hidden
					ref={picker}
					onChange={() => {
						if (!picker) return;
						upload([...(picker.files ?? [])]);
						picker.value = "";
					}}
				/>
			</div>
		</div>
	);
}
