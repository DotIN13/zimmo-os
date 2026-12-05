// The login window (spec §6.1). Drawn by the shell itself, with the person's security image: a
// page inside a frame that asks for a password is not ZimmoOS.

import { createSignal, onSettled, Show } from "solid-js";
import { device, login } from "../core/client.ts";
import type { Boot } from "../core/types.ts";
import { svg } from "../ui/icons.ts";
import { Avatar, clock, clockNow, longDate, reducedMotion } from "../ui/kit.tsx";

export function Login(props: { boot: Boot; enter: () => void }) {
	let input: HTMLInputElement | undefined;
	let field: HTMLDivElement | undefined;
	const [hint, setHint] = createSignal("Enter Password");
	const [leaving, setLeaving] = createSignal(false);

	const go = async () => {
		if (!input || !field) return;
		const out = await login(input.value, device());
		if (out.ok) {
			// the window lifts away, then the desktop arrives
			if (reducedMotion()) return props.enter();
			setLeaving(true);
			return void setTimeout(props.enter, 360);
		}
		// the field shakes again for each wrong try
		field.classList.remove("wrong");
		void field.offsetWidth;
		field.classList.add("wrong");
		setHint(out.error?.message ?? "That did not work");
		input.select();
	};
	onSettled(() => input?.focus());

	const away = () => {
		const a = props.boot.away;
		return a && (a.done || a.waiting) ? `While you were away: ${a.done} done, ${a.waiting} waiting on you` : null;
	};

	return (
		<main class={["login", { leaving: leaving() }]} aria-label="Login window">
			<div class="login-date">{longDate(new Date(clockNow()))}</div>
			<div class="login-time">{clock(new Date(clockNow()))}</div>
			<div class="login-spacer" />
			<div class="login-account">
				<Avatar actor={props.boot.person} size={72} />
				<div class="login-name">{props.boot.person?.name}</div>
				<div class="login-field glass" ref={field}>
					<input ref={input} type="password" placeholder="Enter Password" aria-label="Password" autocomplete="current-password" onKeyDown={(e) => e.key === "Enter" && go()} />
					<button class="login-go" aria-label="Log in" innerHTML={svg("arrow-right", 14)} onClick={go} />
				</div>
				<div class="login-hint">{hint()}</div>
			</div>
			<div class="login-footer">
				{/* the monitor's report: agents kept working while the screen was locked */}
				<Show when={away()}>
					<div class="pill glass" role="status">
						<span class="dot" />
						{away()}
					</div>
				</Show>
				<span style={{ flex: 1 }} />
				<div class="pill security glass" title="You chose this picture at first run. ZimmoOS shows it wherever it asks you something.">
					<span class="leaf" innerHTML={svg(props.boot.person?.securityImage ?? "leaf", 12)} />
					Your security image
				</div>
			</div>
		</main>
	);
}
