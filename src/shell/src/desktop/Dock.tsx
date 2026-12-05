// The dock: places, apps, Agent work, minimised windows and the Trash (spec §5). What is in it is
// in the shell's state (dock.items), so an agent can change it; each tile is one element that
// stays while the others come and go.

import { createSignal, For, Show } from "solid-js";
import { appIconUrl, fileUrl, iconUrl, tell } from "../core/client.ts";
import { S } from "../core/store.ts";
import type { Win } from "../core/types.ts";
import { togglePanel } from "../feed/Feed.tsx";
import { focus, open } from "./actions.tsx";
import { deskParts } from "./desk.ts";
import { launch } from "./launch.ts";
import { appsOpen, toggleApps } from "./Launchpad.tsx";

interface Tile {
	key: string;
	/** a system icon's name, or the address of a picture (an app's own icon) */
	art: string;
	label: string;
	run: () => unknown;
	running?: boolean;
	count?: number;
}

function tiles(): Tile[] {
	const m = S.m;
	if (!m) return [];
	const d = m.desktop;
	const home = m.home;
	const full = (p: string) => (p === "~" ? home : p.startsWith("~/") ? home + p.slice(1) : p);
	const out: Tile[] = [];
	for (const item of m.shell?.dock?.items ?? ["~"]) {
		if (item === "zimmo.agent-work") {
			const going = m.tasks.filter((t) => !t.standing && ["asked", "working", "waiting"].includes(t.status)).length;
			out.push({ key: item, art: "icon-agents", label: "Agent work", run: () => togglePanel("tasks"), count: going });
			continue;
		}
		const path = full(item);
		if (path.endsWith(".app")) {
			const app = m.apps.find((a) => a.folder.toLowerCase() === path.toLowerCase());
			if (!app) continue;
			const mine = d.windows.filter((w) => w.appId === app.id);
			out.push({ key: item, art: appIconUrl(app, "icon-notes"), label: app.name, run: () => launch(app, S.m?.desktop.windows.filter((w) => w.appId === app.id) ?? []), running: mine.length > 0 });
			continue;
		}
		out.push({ key: item, art: "icon-folders", label: path === home ? "Folders" : (path.split("/").pop() ?? path), run: () => open(path), running: d.windows.some((w) => w.appId === "zimmo.folders") && path === home });
	}
	// every app, one press away: the second tile, whatever else the person keeps in the dock
	out.splice(Math.min(1, out.length), 0, { key: "apps", art: "icon-apps", label: "Apps", run: toggleApps, running: appsOpen() });
	return out;
}

function TileButton(props: { tile: Tile }) {
	// a pressed tile hops; it is the same element whatever the dock hears meanwhile, so the hop is not cut short
	const [hop, setHop] = createSignal(false);
	return (
		<button
			class={{ running: !!props.tile.running, hop: hop() }}
			aria-label={props.tile.label}
			onClick={() => {
				setHop(true);
				setTimeout(() => setHop(false), 750);
				props.tile.run();
			}}
		>
			<span class="tile" style={{ display: "block", "background-image": `url("${props.tile.art.startsWith("/") ? props.tile.art : iconUrl(props.tile.art)}")` }} />
			<Show when={props.tile.count}>
				<span class="count">{String(props.tile.count)}</span>
			</Show>
			<span class="tip">{props.tile.label}</span>
		</button>
	);
}

export function Dock() {
	const minimised = () => S.m?.desktop.windows.filter((w) => w.minimized) ?? [];
	const restore = (w: Win) => tell("window_arrange", { id: w.id, minimized: false, workspace: S.m?.desktop.current }).then(() => focus(w.id));
	return (
		<nav class="dock glass" aria-label="Dock" ref={(el) => (deskParts.dock = el)}>
			<For each={tiles()} keyed={(t) => t.key}>
				{(t) => <TileButton tile={t()} />}
			</For>
			<Show when={minimised().length}>
				<span class="sep" />
			</Show>
			<For each={minimised()} keyed={(w) => w.id}>
				{(w) => {
					// a picture shows itself; any other window wears its app's icon, with its name on hover
					const picture = () => w().appId === "zimmo.image";
					const art = () => appIconUrl(S.m?.apps.find((a) => a.id === w().appId), "icon-notes");
					return (
						<button class={["mini", { picture: picture() }]} aria-label={`${w().title}, minimised`} onClick={() => restore(w())}>
							<span class="tile" style={{ display: "block", "background-image": `url("${picture() ? fileUrl(w().file) : art()}")` }} />
							<Show when={picture()}>
								<span class="badge" style={{ "background-image": `url("${art()}")` }} />
							</Show>
							<span class="tip">{w().title}</span>
						</button>
					);
				}}
			</For>
			<span class="sep" />
			<TileButton tile={{ key: "trash", art: "icon-trash", label: "Trash", run: () => open(`${S.m?.home}/Trash`) }} />
		</nav>
	);
}
