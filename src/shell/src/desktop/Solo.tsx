// One ZimmoOS window in a window of the system's own (the native app, spec §11.1). The page is the
// same shell: the same mirror, the same line to the Core, the same carrying of the frame's
// messages. It draws that one window's frame and nothing around it: the system draws the window.

import { createEffect, onCleanup, onSettled, Show } from "solid-js";
import { tell } from "../core/client.ts";
import { S, windowById } from "../core/store.ts";
import { mountFrame, unmountFrame } from "../frames/frames.ts";
import { bringIn, sayIn, sayOut } from "../native.ts";
import { isDark } from "../ui/kit.tsx";
import { followLook } from "./look.ts";
import { HeldBar } from "./Windows.tsx";

export function Solo(props: { id: string }) {
	const id = props.id;
	const w = () => windowById(id);
	let host: HTMLElement | undefined;
	followLook();
	onSettled(() => {
		const now = w();
		if (!now || !host) return;
		host.prepend(mountFrame({ id, title: now.title, frame: now.frame }));
		sayOut(id);
		const beat = setInterval(() => sayOut(id), 2000);
		// the person is in this window when the system's window has the keyboard
		const here = () => void tell("window_focus", { id });
		const gone = () => sayIn(id);
		addEventListener("focus", here);
		addEventListener("pagehide", gone);
		if (document.hasFocus()) here();
		return () => {
			clearInterval(beat);
			removeEventListener("focus", here);
			removeEventListener("pagehide", gone);
			sayIn(id);
		};
	});
	onCleanup(() => unmountFrame(id));
	createEffect(
		() => w()?.title,
		(title) => {
			if (title) document.title = title;
		},
	);
	// closed in ZimmoOS (by the person in the desktop, by an agent): its window of the system's goes too
	createEffect(
		() => !!S.m && !w(),
		(closed) => {
			if (closed) void bringIn(id);
		},
	);
	return (
		<main ref={host} class={["solo", { dark: isDark(S.m?.shell?.theme?.mode) }]} aria-label={w()?.title ?? "Window"}>
			<Show when={w()} fallback={<p class="solo-gone">This window is closed.</p>}>
				{(win) => <HeldBar w={win()} />}
			</Show>
		</main>
	);
}
