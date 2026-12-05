// The Claude accounts: who is signed in, which one new agents use, and signing another in
// (spec §6.3). Signing in shows Claude's own address to open; the code it ends with is pasted
// back here. The sheet follows the sign-in as it lands.

import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { call } from "../core/client.ts";
import { plain, S } from "../core/store.ts";
import type { Accounts } from "../core/types.ts";
import { Icon } from "../ui/kit.tsx";
import { sheet, SheetBox } from "../ui/sheet.tsx";
import { accountWords } from "./menus.tsx";
import { fail, sheets } from "./talk.ts";

export function accountsSheet() {
	const now = S.m?.accounts ? plain(S.m.accounts) : NONE;
	sheet((close) => <AccountsSheet first={now} close={close} />);
}
sheets.accounts = accountsSheet;

const NONE: Accounts = { accounts: [], active: null, signingIn: null };

function AccountsSheet(props: { first: Accounts; close: () => void }) {
	// what the Core last said: its answer to this sheet's own asking, or the word every screen hears
	const [list, setList] = createSignal<Accounts>(props.first);
	const [starting, setStarting] = createSignal(false);
	createEffect(
		() => (S.m?.accounts ? JSON.stringify(S.m.accounts) : null),
		(text) => {
			if (text) setList(JSON.parse(text) as Accounts);
		},
	);
	const took = (next: Accounts) => (setStarting(false), setList(next));
	const refresh = () => call("account_list", { check: true }).then(took, fail);
	const begin = (method: string) => {
		setStarting(true);
		call("account_add", { method }).then(refresh, (err) => (fail(err), setStarting(false), refresh()));
	};
	onSettled(() => void refresh());
	const done = () => {
		call("account_code", { cancel: true }).catch(() => {});
		props.close();
	};

	return (
		<SheetBox label="Claude accounts" onDim={props.close}>
			<h2>Claude accounts</h2>
			<p class="lead">Agents ZimmoOS runs spend one of these. Each agent can have its own, chosen in its model menu.</p>
			<div class="accounts">
				<Show when={!starting()} fallback={<p class="lead">Starting the sign-in…</p>}>
					<div class="rows">
						<For each={list().accounts} keyed={(x) => x.id}>
							{(x) => (
								<div class="row">
									<div class="text">
										<span class="label">{x().email ?? "Claude account"}</span>
										<span class="detail">{[accountWords(x()), x().where].filter(Boolean).join(". ")}</span>
									</div>
									<Show
										when={x().id !== list().active}
										fallback={<span class="tag">New agents use this</span>}
									>
										<button class="small-btn" onClick={() => call("account_use", { account: x().id }).then(refresh, fail)}>
											Use for new agents
										</button>
									</Show>
									<Show when={x().id !== "machine"}>
										<button class="small-btn danger" onClick={() => call("account_use", { account: x().id, forget: true }).then(refresh, fail)}>
											Sign out
										</button>
									</Show>
								</div>
							)}
						</For>
						<Show when={!list().accounts.length}>
							<div class="row">
								<div class="text">
									<span class="label">Nobody is signed in</span>
									<span class="detail">{list().installed === false ? "Claude Code is not installed here. Run npm install in the ZimmoOS folder." : "Sign in below, and agents can work."}</span>
								</div>
							</div>
						</Show>
					</div>
					<Show
						when={list().signingIn}
						fallback={
							<Show when={list().installed !== false}>
								<div class="buttons start">
									<button onClick={() => begin("subscription")}>Sign in with a subscription</button>
									<button onClick={() => begin("api")}>Sign in with an API key</button>
								</div>
							</Show>
						}
					>
						{(flow) => <SigningIn url={flow().url} refresh={refresh} />}
					</Show>
				</Show>
			</div>
			<div class="buttons">
				<button class="primary" onClick={done}>
					Done
				</button>
			</div>
		</SheetBox>
	);
}

/** The two steps of a sign-in. It stays as it is while the list above it changes, so a pasted code is not lost. */
function SigningIn(props: { url: string; refresh: () => void }) {
	let code: HTMLInputElement | undefined;
	const finish = () => call("account_code", { code: code?.value ?? "" }).then(props.refresh, fail);
	onSettled(() => {
		const timer = setTimeout(() => code?.focus(), 50);
		return () => clearTimeout(timer);
	});
	return (
		<div class="signin">
			<p>1. Open the sign-in page and sign in.</p>
			<a class="link-btn" href={props.url} target="_blank" rel="noopener noreferrer">
				Open the sign-in page
				<Icon name="external-link" size={12} />
			</a>
			<p>2. If it ends by showing a code, paste it here. If it says you are signed in, this closes by itself.</p>
			<div class="line">
				<input ref={code} type="text" placeholder="Paste the code here" aria-label="The code from the sign-in page" autocomplete="off" onKeyDown={(e) => e.key === "Enter" && finish()} />
				<button class="primary" onClick={finish}>
					Finish
				</button>
				<button onClick={() => call("account_code", { cancel: true }).then(props.refresh, fail)}>Cancel</button>
			</div>
		</div>
	);
}
