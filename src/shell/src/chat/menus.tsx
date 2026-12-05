// The menus of the composer's three chips: who it talks to, how that agent works (its mode), and
// what it runs on (its model, how hard it thinks, the account it spends). Each follows the roster
// and the accounts while it is open.

import { createSignal, For, Show } from "solid-js";
import { call } from "../core/client.ts";
import { S } from "../core/store.ts";
import type { Account } from "../core/types.ts";
import { Avatar, Icon } from "../ui/kit.tsx";
import { closePopover } from "../ui/popover.tsx";
import { BUSY, stateWords } from "./conversations.ts";
import { agentSheet } from "./AgentSheet.tsx";
import { EFFORTS, MODES, agent, agents, effortWord, fail, modelsFor, openChat, parts, pick, sheets, update, type EffortChoice } from "./talk.ts";

export function WhoMenu() {
	return (
		<>
			<div class="menu-title">Talk to</div>
			<For each={agents()} keyed={(a) => a.id}>
				{(a) => (
					<button
						class={["row", { on: a().id === agent()?.id }]}
						role="menuitemradio"
						aria-checked={a().id === agent()?.id ? "true" : "false"}
						onClick={() => {
							closePopover();
							pick(a().id);
							// turning to an agent shows what was said with it
							openChat(a().id);
							parts.input?.focus();
						}}
					>
						<Avatar actor={a()} size={26} />
						<span class="text">
							<b>{a().name}</b>
							<span>{a().stopped ? "Stopped" : BUSY.includes(a().state) ? stateWords[a().state] : a().model ? a().role || "Ready" : a().signedIn ? "Signed in from outside" : "Nothing runs it yet"}</span>
						</span>
						<Show when={a().id === agent()?.id}>
							<Icon name="check" size={14} stroke={2.6} />
						</Show>
					</button>
				)}
			</For>
			<hr />
			<button class="row" onClick={() => (closePopover(), agentSheet())}>
				<span class="plus">
					<Icon name="plus" size={14} stroke={2.4} />
				</span>
				<span class="text">
					<b>New agent</b>
				</span>
			</button>
		</>
	);
}

export function ModeMenu() {
	const current = () => agent()?.mode ?? "edit";
	return (
		<>
			<div class="menu-title">{`How ${agent()?.name} works`}</div>
			<For each={MODES}>
				{(m) => (
					<button class={["row", { on: m.id === current() }]} role="menuitemradio" aria-checked={m.id === current() ? "true" : "false"} onClick={() => (closePopover(), update({ mode: m.id }))}>
						<span class="plus">
							<Icon name={m.icon} size={15} />
						</span>
						<span class="text">
							<b>{m.label}</b>
							<span>{m.note}</span>
						</span>
						<Show when={m.id === current()}>
							<Icon name="check" size={14} stroke={2.6} />
						</Show>
					</button>
				)}
			</For>
		</>
	);
}

/** What an account is, and how near its limit: "Max plan, 80% of its 5-hour limit used". */
export const accountWords = (x: Account) =>
	[
		x.kind === "api" ? "API key" : x.plan ? `${x.plan[0]?.toUpperCase()}${x.plan.slice(1)} plan` : "Subscription",
		x.limit?.status === "rejected" ? "at its limit" : x.limit?.percent != null && x.limit.percent >= 70 ? `${x.limit.percent}% of its ${x.limit.window === "five_hour" ? "5-hour" : "weekly"} limit used` : null,
	]
		.filter(Boolean)
		.join(", ");

export function ModelMenu() {
	const accounts = () => S.m?.accounts ?? { accounts: [], active: null, signingIn: null };
	const mine = () => accounts().accounts.find((x) => x.id === agent()?.account) ?? accounts().accounts.find((x) => x.id === accounts().active) ?? accounts().accounts[0];
	const models = () => modelsFor(agent());
	const current = () => models().find((m) => m.id === agent()?.model);
	// a model the account no longer lists still shows, so the agent's own choice can be read
	const listed = () => {
		const id = agent()?.model;
		return id && !current() ? [{ id, label: id.split("/").pop() ?? id, effort: true }, ...models()] : models();
	};
	const levels = (): EffortChoice[] => {
		const now = current();
		const all: EffortChoice[] = now?.levels?.length ? [null, ...EFFORTS.filter((e) => e && now.levels?.includes(e))] : [...EFFORTS];
		return all.filter((e) => e === null || !now || now.effort !== false);
	};
	// the level pressed shows at once; the roster's word follows
	const [pressed, setPressed] = createSignal<EffortChoice | undefined>(undefined);
	const effort = () => (pressed() !== undefined ? pressed() : (agent()?.effort ?? null));
	const use = (x: Account) => {
		const a = agent();
		closePopover();
		if (a) call("account_use", { account: x.id, agent: a.id }).catch(fail);
	};
	return (
		<>
			<div class="menu-title">Model</div>
			<div class="scroll">
				<For each={listed()} keyed={(m) => m.id}>
					{(m) => (
						<button class={["row slim", { on: m().id === agent()?.model }]} role="menuitemradio" aria-checked={m().id === agent()?.model ? "true" : "false"} title={m().note || undefined} onClick={() => (closePopover(), update({ model: m().id }))}>
							<span class="text">
								<b>{m().label}</b>
							</span>
							<Show when={m().id === agent()?.model}>
								<Icon name="check" size={14} stroke={2.6} />
							</Show>
						</button>
					)}
				</For>
				<button class={["row slim", { on: !agent()?.model }]} role="menuitemradio" aria-checked={!agent()?.model ? "true" : "false"} onClick={() => (closePopover(), update({ model: null }))}>
					<span class="text">
						<b>None</b>
						<span>An outside agent signs in as this one</span>
					</span>
					<Show when={!agent()?.model}>
						<Icon name="check" size={14} stroke={2.6} />
					</Show>
				</button>
			</div>
			<Show when={agent()?.model && levels().length > 1}>
				<div class="menu-title">How hard it thinks</div>
				<div class="scale" role="radiogroup" aria-label="Effort">
					<For each={levels()}>
						{(e) => (
							<button role="radio" aria-checked={effort() === e ? "true" : "false"} class={{ on: effort() === e }} onClick={() => (setPressed(e), update({ effort: e }))}>
								{effortWord(e)}
							</button>
						)}
					</For>
				</div>
			</Show>
			<hr />
			<div class="menu-title">Account</div>
			<For each={accounts().accounts} keyed={(x) => x.id}>
				{(x) => (
					<button class={["row slim", { on: x().id === mine()?.id }]} role="menuitemradio" aria-checked={x().id === mine()?.id ? "true" : "false"} onClick={() => use(x())}>
						<span class="text">
							<b>{x().email ?? "Claude account"}</b>
							<span>{accountWords(x())}</span>
						</span>
						<Show when={x().id === mine()?.id}>
							<Icon name="check" size={14} stroke={2.6} />
						</Show>
					</button>
				)}
			</For>
			<Show when={!accounts().accounts.length}>
				<p class="menu-note">{accounts().installed === false ? "Claude Code is not installed here, so ZimmoOS cannot run agents itself. Run npm install in the ZimmoOS folder." : "No Claude account is signed in yet."}</p>
			</Show>
			<button class="row slim" onClick={() => (closePopover(), sheets.accounts())}>
				<span class="text">
					<b>{accounts().accounts.length ? "Accounts…" : "Sign in to Claude…"}</b>
				</span>
			</button>
		</>
	);
}
