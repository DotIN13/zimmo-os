// The menu bar: the menus on the left; on the right the workspace's name, the glances, and the
// trusted chrome that keeps its place (the roster, the bell, Stop), then the clock (spec §5.1).
// Each part reads what it shows from the mirror, so the clock ticking or an agent starting work
// changes that one word and nothing beside it.

import { Show } from "solid-js";
import { call, tell } from "../core/client.ts";
import { focused, S } from "../core/store.ts";
import { togglePanel } from "../feed/Feed.tsx";
import { unanswered } from "../nc/asks.ts";
import { clearBanners } from "../nc/banners.tsx";
import { toggleNC } from "../nc/Center.tsx";
import { trustedOpen } from "../nc/Trusted.tsx";
import { toggleOverview } from "../overview/Overview.tsx";
import { allStopped, Roster, toggleStop } from "../roster/Roster.tsx";
import { clockNow, clockSecond, Icon, menuClock } from "../ui/kit.tsx";
import { MenuItem, popover } from "../ui/popover.tsx";
import { isNative, takeOut } from "../native.ts";
import { shareSheet } from "../share/ShareSheet.tsx";
import type { Win } from "../core/types.ts";
import { closeWindow, fail, flash, info, newFile, open, shortcutSheet, undone } from "./actions.tsx";
import { anyPlaced, tidyIcons } from "./Icons.tsx";
import { Glances } from "./Widgets.tsx";
import { toggleApps } from "./Launchpad.tsx";

function ZimmoMenu(props: { lock: () => void }) {
	return (
		<>
			<MenuItem label="About ZimmoOS" run={() => flash("ZimmoOS 0.1, the browser build. One Core owns every change.")} />
			<MenuItem label="Apps" run={toggleApps} />
			<MenuItem label="Settings…" run={() => open(`${S.m?.home}/Settings/Shell.shell`)} />
			<hr />
			<MenuItem label="Lock Screen" run={() => call("agent_manage", { do: "lock" }).then(props.lock)} />
		</>
	);
}

function FileMenu() {
	return (
		<>
			<MenuItem label="New Sticker" run={() => newFile("zimmo.sticker", "Sticker")} />
			<MenuItem label="New Note" run={() => newFile("zimmo.doc", "Note")} />
			<MenuItem label="New Page" run={() => newFile("zimmo.page", "Page")} />
			<MenuItem label="New Canvas" run={() => newFile("zimmo.canvas", "Canvas")} />
			<MenuItem label="New Web Page" run={() => newFile("zimmo.html", "Web page")} />
			<hr />
			<MenuItem label="Open Home Folder" run={() => open(S.m?.home ?? "~")} />
			<MenuItem label="Get Info" run={() => info(focused())} disabled={!focused()} />
			<MenuItem label="Share…" run={() => focused() && shareSheet({ path: (focused() as Win).file, name: (focused() as Win).title })} disabled={!focused() || !!focused()?.widget} />
			<MenuItem label="Take Up an Invitation…" run={() => shareSheet()} />
			<MenuItem label="Close Window" run={() => closeWindow(focused()?.id)} disabled={!focused()} />
		</>
	);
}

function EditMenu() {
	const last = () => S.m?.tasks.findLast((t) => !t.standing && !t.undone && !t.undoOf && Object.keys(t.changes).length);
	return (
		<>
			<MenuItem label={last() ? `Undo “${last()?.title.slice(0, 36)}”` : "Undo Task"} run={() => call("task_undo", { id: last()?.id }).then(undone, fail)} disabled={!last()} />
			<MenuItem label="All Tasks…" run={() => togglePanel("tasks")} />
		</>
	);
}

function ViewMenu() {
	return (
		<>
			<MenuItem label="Workspaces Overview" run={toggleOverview} key="⌃⌥↑" />
			<MenuItem label="Notification Center" run={toggleNC} />
			<MenuItem label="Agent Work" run={() => togglePanel("tasks")} />
			<MenuItem label="Tidy Desktop Icons" run={tidyIcons} disabled={!anyPlaced()} />
			{isNative() ? <MenuItem label="Move Window to a Window of Its Own" run={() => focused() && takeOut(focused() as Win)} disabled={!focused()} /> : null}
			<hr />
			<MenuItem label={S.m?.dnd ? "Turn Off Do Not Disturb" : "Do Not Disturb"} run={() => tell("notify_answer", { dnd: !S.m?.dnd })} />
			<MenuItem label="Keyboard Shortcuts" run={shortcutSheet} key="⌃⌥/" />
		</>
	);
}

export function Menubar(props: { lock: () => void }) {
	const d = () => S.m?.desktop;
	const agents = () => S.m?.agents ?? [];
	const busy = () => agents().some((a) => a.status === "working" || a.status === "waiting on you");
	const asks = () => unanswered().length;
	const space = () => d()?.workspaces.find((s) => s.id === d()?.current);
	const menu = (content: () => ReturnType<typeof FileMenu>) => (e: MouseEvent) => popover(e.currentTarget as HTMLElement, content);
	// the items the menu bar is set to show (Settings); a bar that was never set shows them all
	const listed = (item: string) => {
		const bar = S.m?.shell?.menubar;
		const all = [...(bar?.left ?? []), ...(bar?.right ?? [])];
		return !all.some((i) => i.startsWith("zimmo.")) || all.includes(item);
	};
	const form = () => S.m?.shell?.menubar?.clock;
	const time = () => menuClock(new Date(form()?.seconds ? clockSecond() : clockNow()), form());
	return (
		<header class={["menubar adapts", { dimmed: trustedOpen() }]} role="menubar" aria-label="Menu bar">
			<div style={{ display: "contents" }}>
				<button class="mark" aria-label="Zimmo menu" onClick={menu(() => <ZimmoMenu lock={props.lock} />)} />
				<span class="app-name">{focused()?.appName ?? "Zimmo"}</span>
				<button class="menu" role="menuitem" aria-haspopup="menu" onClick={menu(() => <FileMenu />)}>
					File
				</button>
				<button class="menu" role="menuitem" aria-haspopup="menu" onClick={menu(() => <EditMenu />)}>
					Edit
				</button>
				<button class="menu" role="menuitem" aria-haspopup="menu" onClick={menu(() => <ViewMenu />)}>
					View
				</button>
			</div>
			<span class="spacer" />
			{/* the workspace's name sits before the menu bar items, when there is more than one workspace */}
			<div style={{ display: "contents" }}>
				<Show when={(d()?.workspaces.length ?? 0) > 1 && listed("zimmo.workspace-name")}>
					<button class="ws" title="Workspaces overview" onClick={toggleOverview}>
						{space()?.name ?? ""}
					</button>
				</Show>
			</div>
			<div style={{ display: "contents" }}>
				<Glances />
			</div>
			{/* the trusted chrome keeps its place: roster, bell, Stop (spec §5.1) */}
			<div style={{ display: "contents" }}>
				<button class="extra agents" aria-label={`${agents().length} agents, roster`} onClick={(e) => popover(e.currentTarget, () => <Roster />, { align: "right", class: "roster" })}>
					<span class="dot" style={{ background: busy() ? "var(--orange)" : "#8e8e93" }} />
					{`${agents().length} agent${agents().length === 1 ? "" : "s"}`}
				</button>
				<button class="bell" aria-label={`Notification Center, ${asks()} waiting`} onClick={() => (toggleNC(), clearBanners())}>
					<Icon name={S.m?.dnd ? "bell-off" : "bell"} size={14} />
					<Show when={asks()}>
						<span class="badge" />
					</Show>
				</button>
				<button class={["extra stop", { resume: allStopped() }]} title="Ctrl ⌥ Esc" onClick={toggleStop}>
					<Icon name={allStopped() ? "circle-play" : "octagon-x"} size={14} />
					{allStopped() ? "Resume" : "Stop"}
				</button>
				<Show when={listed("zimmo.battery")}>
					<Icon name="wifi" size={14} />
					<Icon name="battery-full" size={17} />
				</Show>
				<Show when={listed("zimmo.clock")}>
					<span class="clock">{time()}</span>
				</Show>
			</div>
		</header>
	);
}
