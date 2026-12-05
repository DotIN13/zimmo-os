// The launchpad: every app, one press from the dock. A glass panel with a field to type a name
// into and the apps as a grid of icons; an app is opened the way the dock opens it. It is where
// the apps that are not in the dock are found (the dock is the person's to fill).

import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { appIconUrl } from "../core/client.ts";
import { S } from "../core/store.ts";
import type { App } from "../core/types.ts";
import { FRAME_PRESS } from "../frames/frames.ts";
import { svg } from "../ui/icons.ts";
import { launch } from "./launch.ts";

const [shown, setShown] = createSignal(false);
export const appsOpen = shown;
export const toggleApps = () => setShown(!shown());
export const closeApps = () => setShown(false);

/** The apps a person can open: not switched off, and not the small pages apps put in the menu bar. */
const openable = (): App[] => (S.m?.apps ?? []).filter((a) => !a.disabled && a.window?.slot !== "menubar").sort((a, b) => a.name.localeCompare(b.name));

export function Launchpad() {
	const [query, setQuery] = createSignal("");
	const [at, setAt] = createSignal(0);
	// the app Enter would open is marked once the keyboard has said something: a name typed, or an arrow
	const [marked, setMarked] = createSignal(false);
	let panel: HTMLElement | undefined;
	let field: HTMLInputElement | undefined;

	const found = () => {
		const q = query().trim().toLowerCase();
		const all = openable();
		if (!q) return all;
		// names that start with what was typed come first, then names that hold it
		return [...all.filter((a) => a.name.toLowerCase().startsWith(q)), ...all.filter((a) => !a.name.toLowerCase().startsWith(q) && a.name.toLowerCase().includes(q))];
	};
	/** With nothing typed: the apps ZimmoOS comes with, then those made or installed here. Typed: one list. */
	const groups = (): { title: string; apps: App[] }[] => {
		const list = found();
		if (query().trim()) return [{ title: "", apps: list }];
		const [own, made] = [list.filter((a) => a.builtIn), list.filter((a) => !a.builtIn)];
		return made.length ? [{ title: "", apps: own }, { title: "Made here", apps: made }] : [{ title: "", apps: own }];
	};
	/** The apps in the order they are shown, which is the order the arrow keys walk. */
	const order = () => groups().flatMap((g) => g.apps);

	const run = (app: App | undefined) => {
		if (!app) return;
		closeApps();
		void launch(app, S.m?.desktop.windows.filter((w) => w.appId === app.id) ?? []);
	};
	// The keys are the panel's wherever the keyboard happens to be: Escape works in the instant
	// before the field has it, and after a press on the panel's own glass.
	const keys = (e: KeyboardEvent) => {
		if (!shown()) return;
		const n = order().length;
		// how many tiles a row holds, read off where they are drawn
		const tiles = [...(panel?.querySelectorAll<HTMLElement>(".app") ?? [])];
		const row = Math.max(1, tiles.findIndex((t) => t.offsetTop !== tiles[0]?.offsetTop) < 0 ? tiles.length : tiles.findIndex((t) => t.offsetTop !== tiles[0]?.offsetTop));
		const step = ({ ArrowRight: 1, ArrowLeft: -1, ArrowDown: row, ArrowUp: -row } as Record<string, number>)[e.key];
		if (e.key === "Escape") closeApps();
		else if (e.key === "Enter") run(order()[at()]);
		else if (step && n) {
			setAt(marked() ? Math.max(0, Math.min(n - 1, at() + step)) : 0);
			setMarked(true);
			tiles[at()]?.scrollIntoView({ block: "nearest" });
		} else {
			// a letter typed while the keyboard is elsewhere goes into the field
			if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && document.activeElement !== field) field?.focus();
			return;
		}
		e.preventDefault();
		e.stopPropagation();
	};

	// opened: it starts empty, with the keyboard in its field
	createEffect(shown, (on) => {
		if (!on) return;
		setQuery("");
		setAt(0);
		setMarked(false);
		field?.focus();
		requestAnimationFrame(() => field?.focus());
	});
	// a press anywhere else puts it away (the dock's own Apps tile opens and closes it itself)
	onSettled(() => {
		const away = (e: Event) => {
			const target = e.target as HTMLElement | null;
			if (shown() && !target?.closest?.('.apps, .dock button[aria-label="Apps"]')) closeApps();
		};
		addEventListener("pointerdown", away, true);
		addEventListener("keydown", keys, true);
		addEventListener(FRAME_PRESS, closeApps);
		return () => {
			removeEventListener("pointerdown", away, true);
			removeEventListener("keydown", keys, true);
			removeEventListener(FRAME_PRESS, closeApps);
		};
	});

	return (
		<Show when={shown()}>
			<section class="apps glass" role="dialog" aria-label="Applications" ref={panel}>
				<header>
					<span class="glyph" innerHTML={svg("search", 18, 2)} />
					<input
						ref={field}
						type="text"
						placeholder="Applications"
						aria-label="Find an app"
						autocomplete="off"
						spellcheck={false}
						value={query()}
						onInput={(e) => {
							setQuery(e.currentTarget.value);
							setAt(0);
							setMarked(!!e.currentTarget.value.trim());
						}}
					/>
				</header>
				<div class="apps-list">
					<For each={groups()}>
						{(group) => (
							<>
								<Show when={group.title}>
									<h3>{group.title}</h3>
								</Show>
								<div class="apps-grid" role="listbox" aria-label={group.title || "Apps"}>
									<For each={group.apps} keyed={(a) => a.id}>
										{(app) => (
											<button class="app" role="option" aria-selected={marked() && order()[at()]?.id === app().id ? "true" : "false"} aria-label={app().name} onClick={() => run(app())}>
												<span class="art" style={{ "background-image": `url("${appIconUrl(app())}")` }} />
												<span class="name">{app().name}</span>
											</button>
										)}
									</For>
								</div>
							</>
						)}
					</For>
					<Show when={!order().length}>
						<p class="none">No app is called that.</p>
					</Show>
				</div>
			</section>
		</Show>
	);
}
