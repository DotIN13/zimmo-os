// The agent sheet: New agent, or one agent's details. Its name, what it is for, how it works,
// what it runs on, and what it may reach (spec §6.4). Only the person makes agents.

import { createSignal, For, onSettled, Show } from "solid-js";
import { call } from "../core/client.ts";
import { plain, S } from "../core/store.ts";
import type { Agent } from "../core/types.ts";
import { Avatar } from "../ui/kit.tsx";
import { sheet, SheetBox, Switch } from "../ui/sheet.tsx";
import { EFFORTS, MODES, agent, effortWord, fail, modelsFor, pick, type EffortChoice } from "./talk.ts";

/** One choice out of a few, side by side. */
export function Segments<T>(props: { options: readonly (readonly [T, string, string?])[]; value: T; label: string; onChange: (value: T) => void }) {
	return (
		<div class="scale" role="radiogroup" aria-label={props.label}>
			<For each={props.options}>
				{([id, words, title]) => (
					<button role="radio" title={title} aria-checked={id === props.value ? "true" : "false"} class={{ on: id === props.value }} onClick={() => props.onChange(id)}>
						{words}
					</button>
				)}
			</For>
		</div>
	);
}

/** Opens the sheet for a new agent, or for the agent with this id as it is now. */
export function agentSheet(id?: string) {
	const found = id ? S.m?.agents.find((x) => x.id === id) : undefined;
	const a = found ? plain(found) : null;
	const home = S.m?.home ?? "";
	sheet((close) => <AgentSheet agent={a} home={home} close={close} />);
}

function AgentSheet(props: { agent: Agent | null; home: string; close: () => void }) {
	// the sheet is about the agent as it was when opened: a form, not a live view
	const a = props.agent;
	const home = props.home;
	const has = (cap: string) => !!a?.capabilities.some((c) => c.cap === cap);
	const reach: [string, string, string[], boolean][] = [
		["Desktop", "Read and write the files on your Desktop", [`fs.read:${home}/Desktop`, `fs.write:${home}/Desktop`], a ? has(`fs.write:${home}/Desktop`) : true],
		["Documents", "Read and write your Documents", [`fs.read:${home}/Documents`, `fs.write:${home}/Documents`], a ? has(`fs.write:${home}/Documents`) : false],
		["Pictures", "Read and write your Pictures", [`fs.read:${home}/Pictures`, `fs.write:${home}/Pictures`], a ? has(`fs.write:${home}/Pictures`) : false],
		["The desktop's look", "Wallpaper, dock, menu bar, where icons sit", ["shell.customize"], a ? has("shell.customize") : false],
	];
	const known = new Set(reach.flatMap((r) => r[2]));
	const others = (a?.capabilities ?? []).filter((c) => !known.has(c.cap));

	let name: HTMLInputElement | undefined;
	let role: HTMLInputElement | undefined;
	let model: HTMLSelectElement | undefined;
	const [mode, setMode] = createSignal<string>(a?.mode ?? "edit");
	const [effort, setEffort] = createSignal<EffortChoice>((a?.effort as EffortChoice) ?? null);
	const [switches, setSwitches] = createSignal(reach.map((r) => r[3]));
	const models = () => modelsFor(a);
	const listed = () => [...(a?.model && !models().some((m) => m.id === a.model) ? [{ id: a.model, label: a.model.split("/").pop() ?? a.model }] : []), ...models()];

	const save = () => {
		const capabilities = [...reach.flatMap(([, , caps], i) => (switches()[i] ? caps : [])), ...others.map((c) => c.cap)];
		const fields = { name: name?.value.trim() ?? "", role: role?.value.trim() ?? "", model: model?.value || null, mode: mode(), effort: effort(), capabilities };
		return call("agent_manage", a ? { do: "update", id: a.id, ...fields } : { do: "create", ...fields }).then((made) => {
			props.close();
			if (!a && made?.id) pick(made.id);
		}, fail);
	};
	const retire = () =>
		a &&
		call("agent_manage", { do: "retire", id: a.id }).then(() => {
			props.close();
			if (a.id === agent()?.id) pick("zimmo");
		}, fail);
	onSettled(() => {
		if (!a) name?.focus();
	});

	return (
		<SheetBox label={a ? a.name : "New agent"} onDim={props.close}>
			<Show when={a}>
				<Avatar actor={a} size={56} />
			</Show>
			<h2>{a ? a.name : "New agent"}</h2>
			<label class="field">
				Name
				<input ref={name} type="text" placeholder="Echo" aria-label="Name" value={a?.name ?? ""} onKeyDown={(e) => e.key === "Enter" && save()} />
			</label>
			<label class="field">
				What it is for, in a sentence
				<input ref={role} type="text" placeholder="Keeps my notes in order" aria-label="What it is for, in a sentence" value={a?.role ?? ""} />
			</label>
			<label class="field">
				Model
				<select ref={model} aria-label="Model">
					<For each={listed()}>
						{(m) => (
							<option value={m.id} selected={a ? a.model === m.id : undefined}>
								{m.label}
							</option>
						)}
					</For>
					<option value="" selected={a ? !a.model : !models().length}>
						None: an outside agent signs in as this one
					</option>
				</select>
			</label>
			<div class="field">
				How it works
				<Segments options={MODES.map((m) => [m.id as string, m.label, m.note] as const)} value={mode()} label="Mode" onChange={setMode} />
			</div>
			<div class="field">
				How hard it thinks
				<Segments options={EFFORTS.map((e) => [e, effortWord(e)] as const)} value={effort()} label="How hard it thinks" onChange={setEffort} />
			</div>
			<div class="rows">
				<div class="row">
					<div class="text">
						<span class="label">Its own folder</span>
						<span class="detail">{a ? `Agents/${a.id}, always` : "Always"}</span>
					</div>
				</div>
				<For each={reach}>
					{([label, detail], i) => (
						<div class="row">
							<div class="text">
								<span class="label">{label}</span>
								<span class="detail">{detail}</span>
							</div>
							<Switch label={label} on={!!switches()[i()]} onChange={(on) => setSwitches((list) => list.map((was, at) => (at === i() ? on : was)))} />
						</div>
					)}
				</For>
				<For each={others}>
					{(c) => (
						<div class="row">
							<div class="text">
								<span class="label">{c.label}</span>
								<span class="detail">{c.detail || c.cap}</span>
							</div>
						</div>
					)}
				</For>
			</div>
			<Show when={a?.keys?.length}>
				<p class="lead">{`An outside agent is signed in as ${a?.name} with ${a?.keys.length} key${a?.keys.length === 1 ? "" : "s"}.`}</p>
			</Show>
			<div class="buttons">
				<Show when={a && !a.builtIn}>
					<button style={{ color: "var(--red)", "margin-right": "auto" }} onClick={retire}>
						Retire
					</button>
				</Show>
				<button onClick={props.close}>Cancel</button>
				<button class="primary" onClick={save}>
					{a ? "Save" : "Create"}
				</button>
			</div>
		</SheetBox>
	);
}
