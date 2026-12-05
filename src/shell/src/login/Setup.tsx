// First run (spec §6.1): the person makes their account, chooses the security image ZimmoOS will
// show on everything it asks, and what Zimmo, the first agent, thinks with. The account is theirs
// on Zimmo Cloud too (spec §8.5): with a cloud set it is registered there, at once when the cloud
// is in reach and later when it is not. First run never waits for a cloud.

import { createSignal, For, onSettled, Show } from "solid-js";
import { device, setup } from "../core/client.ts";
import type { Provider } from "../core/types.ts";
import { svg } from "../ui/icons.ts";
import { reducedMotion } from "../ui/kit.tsx";

const IMAGES = ["leaf", "anchor", "mountain", "feather", "shell", "moon"];

/** What the cloud this ZimmoOS is set to says of itself, when it answers. */
interface Reach {
	url: string | null;
	reach: boolean;
	name?: string;
	signup?: "open" | "invite" | "closed";
}

export function Setup(props: { providers: Provider[]; cloud: string | null; enter: () => void }) {
	let name: HTMLInputElement | undefined;
	let email: HTMLInputElement | undefined;
	let invite: HTMLInputElement | undefined;
	let password: HTMLInputElement | undefined;
	const [reach, setReach] = createSignal<Reach | null>(null);
	const host = () => (props.cloud ?? "").replace(/^https?:\/\//, "");
	let welcome: HTMLInputElement | undefined;
	let model: HTMLSelectElement | undefined;
	const [image, setImage] = createSignal("leaf");
	const [error, setError] = createSignal("");
	const [leaving, setLeaving] = createSignal(false);
	// Zimmo, the default agent, can think with a model found on this machine; the person chooses
	const models = () => props.providers.flatMap((p) => p.models);
	// Claude's own default comes first and is the one offered: the person may pick another
	const isDefault = (m: string) => m.split("/").pop() === "default";
	const wordsFor = (m: string) => (isDefault(m) ? "Claude's default model" : (m.split("/").pop() ?? m));

	const go = async () => {
		const address = email?.value.trim() ?? "";
		if (props.cloud && !address.includes("@")) return void setError("Type your email: your account is registered with Zimmo Cloud under it");
		if (address && !address.includes("@")) return void setError("That is not an email address");
		const out = await setup({ name: name?.value || "Ana", email: address || undefined, invite: invite?.value.trim() || undefined, password: password?.value ?? "", securityImage: image(), welcome: !!welcome?.checked, model: model?.value || null, device: device() });
		if (!out.ok) return void setError(out.error?.message ?? "That did not work");
		if (reducedMotion()) return props.enter();
		setLeaving(true);
		setTimeout(props.enter, 300);
	};
	onSettled(() => {
		name?.focus();
		// is the cloud there? Said beside the email; first run goes on either way
		if (props.cloud)
			void fetch("/api/cloud")
				.then((r) => r.json() as Promise<Reach>)
				.then(setReach, () => setReach({ url: props.cloud, reach: false }));
	});

	return (
		<main class={["setup glass", { leaving: leaving() }]} aria-label="First run">
			<h1>Welcome to ZimmoOS</h1>
			<p>A desktop you share with agents. Make your account; everything stays in plain folders on this machine.</p>
			<label>
				Your name
				<input ref={name} type="text" placeholder="Ana" aria-label="Your name" autocomplete="name" />
			</label>
			<label>
				Email
				<input ref={email} type="text" inputmode="email" placeholder={props.cloud ? "you@example.com" : "Optional: for Zimmo Cloud, later"} aria-label="Email" autocomplete="email" />
			</label>
			<label>
				Password
				<input ref={password} type="password" placeholder="At least 4 characters" aria-label="Password" autocomplete="new-password" onKeyDown={(e) => e.key === "Enter" && go()} />
			</label>
			<Show when={props.cloud}>
				<p class="cloudline" data-reach={reach() ? String(reach()!.reach) : "asking"}>
					<span>
						{reach()?.name ?? "Zimmo Cloud"} at {host()}
					</span>
					<span class="reach">{reach() === null ? "Looking for it" : reach()!.reach ? "In reach" : "Not in reach"}</span>
				</p>
				<p class="cloudnote">
					{reach()?.reach === false
						? "ZimmoOS starts all the same. Your account is registered with the cloud when it can be reached."
						: reach()?.signup === "closed"
							? "This cloud takes no new accounts. If you have one, use its email and password."
							: "Your account is registered there. If you have one already, use its email and password."}
				</p>
				<Show when={reach()?.signup === "invite"}>
					<label>
						Invitation code
						<input ref={invite} type="text" placeholder="For a new account on this cloud" aria-label="Invitation code" autocomplete="off" />
					</label>
				</Show>
			</Show>
			<label>
				Your security image: ZimmoOS shows it whenever it asks you something
				<div class="images" role="group" aria-label="Security image">
					<For each={IMAGES}>{(i) => <button aria-pressed={i === image() ? "true" : "false"} aria-label={i} innerHTML={svg(i, 18)} onClick={() => setImage(i)} />}</For>
				</div>
			</label>
			<Show
				when={models().length}
				fallback={<p style={{ "font-size": "12px" }}>No model was found on this machine, so Zimmo, your first agent, waits. Agents can also sign in from outside, over MCP.</p>}
			>
				<label>
					Zimmo, your first agent, thinks with
					<select ref={model} aria-label="Zimmo's model">
						<For each={models()}>
							{(m) => (
								<option value={m} selected={isDefault(m)}>
									{`${wordsFor(m)}, through ${props.providers[0]?.via}`}
								</option>
							)}
						</For>
						<option value="">None for now</option>
					</select>
				</label>
			</Show>
			<label class="check">
				<input ref={welcome} type="checkbox" checked />
				Start with two sticky notes on the desktop
			</label>
			<div class="error" role="alert">
				{error()}
			</div>
			<button class="go" onClick={go}>
				Create account
			</button>
		</main>
	);
}
