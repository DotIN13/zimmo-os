// The roster: every agent with its status, Stop and Resume, and New agent (spec §6.4). Only the
// person creates agents; an outside agent appears here once its sign-in is approved. It is live:
// an agent that starts working while the roster is open says so.

import { For } from "solid-js";
import { call, tell } from "../core/client.ts";
import { S } from "../core/store.ts";
import { agentSheet } from "../chat/AgentSheet.tsx";
import { togglePanel } from "../feed/Feed.tsx";
import { fail, flash } from "../nc/banners.tsx";
import { svg } from "../ui/icons.ts";
import { Avatar } from "../ui/kit.tsx";
import { closePopover } from "../ui/popover.tsx";

export const allStopped = () => (S.m?.agents.length ?? 0) > 0 && !!S.m?.agents.every((a) => a.stopped);

/** One Stop halts every agent; pressed again, it resumes them (spec §2.3). */
export function toggleStop() {
	const resume = allStopped();
	return call("agent_manage", { do: resume ? "resume" : "stop" }).then(() => flash(resume ? "Agents resumed." : "Every agent is stopped. Press Resume to let them go on."), fail);
}

export function Roster() {
	return (
		<>
			<For each={S.m?.agents ?? []} keyed={(a) => a.id}>
				{(a) => (
					<div class="agent">
						<Avatar actor={a()} size={30} />
						<div class="text">
							<span class="name">{a().name}</span>
							<span class="status">{`${a().status[0]?.toUpperCase()}${a().status.slice(1)}${a().model ? `, on ${a().model?.split("/").pop()}` : a().signedIn ? ", signed in from outside" : ", nothing runs it yet"}`}</span>
						</div>
						<button class={["small-btn", { danger: !a().stopped }]} onClick={() => (closePopover(), tell("agent_manage", { do: a().stopped ? "resume" : "stop", id: a().id }))}>
							{a().stopped ? "Resume" : "Stop"}
						</button>
						<button class="round" aria-label={`About ${a().name}`} innerHTML={svg("info", 14)} onClick={() => (closePopover(), agentSheet(a().id))} />
					</div>
				)}
			</For>
			<div class="foot">
				<button class="small-btn" onClick={() => (closePopover(), agentSheet())}>
					New agent…
				</button>
				<button class="small-btn" onClick={() => (closePopover(), togglePanel("tasks"))}>
					What are they doing?
				</button>
			</div>
		</>
	);
}
