// A shared file opened by its link, in any browser (spec §8.1). The page is the same shell on the
// web Core, with a guest's line behind it (core/guest.ts): it draws the one file in its app, with
// a bar over it that says whose file it is, what the guest may do, and who else is there.
//
// A file of one's own home on Zimmo Cloud is shown by the same page (spec §8.5): the bar then
// says where the file is kept, and leads back to the files.

import { createEffect, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { S, windowById } from "../core/store.ts";
import type { Link, Opened } from "../core/guest.ts";
import { mountFrame, unmountFrame } from "../frames/frames.ts";
import { Banners } from "../nc/banners.tsx";
import { shareSheet } from "../share/ShareSheet.tsx";
import { faceOf, shareOf } from "../share/shares.ts";
import { svg } from "../ui/icons.ts";
import { Avatar, isDark } from "../ui/kit.tsx";
import { SheetHost } from "../ui/sheet.tsx";
import { followLook } from "./look.ts";

const MAY: Record<string, string> = { viewer: "You can look", commenter: "You can look and leave notes", editor: "You can change this file", owner: "This is your file" };

/** What the bar says of a file of one's home, or one shared with one's account. */
const homeSays = (home: Opened) => (home.role === "owner" ? "On your Zimmo Cloud. What you change here reaches your machines." : `Shared by ${home.owner || "its owner"}. ${home.role === "editor" ? "What you change here reaches them." : "You can look."}`);

/** The shared file, once the link is taken up. `over` is true when the share ended or the guest was taken out. */
export function Guest(props: { id: string; over: boolean; home?: Opened }) {
	const id = props.id;
	const w = () => windowById(id);
	const share = () => shareOf(w()?.file);
	const me = () => S.m?.person.id;
	const others = () => (share()?.here ?? []).filter((h) => h.who.account !== me());
	let host: HTMLElement | undefined;
	followLook();
	onSettled(() => {
		const now = w();
		if (now && host) host.append(mountFrame({ id, title: now.title, frame: now.frame }));
	});
	onCleanup(() => unmountFrame(id));
	createEffect(
		() => w()?.title,
		(title) => {
			if (title) document.title = props.home ? `${title}, on Zimmo Cloud` : `${title}, shared through ZimmoOS`;
		},
	);
	return (
		<main class={["guest", { dark: isDark(S.m?.shell?.theme?.mode) }]} aria-label={w()?.title ?? "Shared file"}>
			<header class="guest-bar">
				<img src="/art/icon-zimmo.png" alt="" width="22" height="22" />
				<div class="guest-what">
					<strong>{w()?.title ?? share()?.name ?? "Shared file"}</strong>
					<Show when={share()}>{(s) => <span>{`Shared by ${s().owner.name}. ${MAY[s().role] ?? ""}.`}</span>}</Show>
					<Show when={props.home}>{(home) => <span>{homeSays(home())}</span>}</Show>
				</div>
				<div class="guest-here" role="group" aria-label={others().length ? `Here now: ${others().map((h) => h.who.name).join(", ")}` : "Nobody else is here now"}>
					<For each={others()}>{(h) => <Avatar actor={faceOf(h.who.account, h.who.name)} size={24} />}</For>
				</div>
				<Show when={w() && share()}>
					<button class="chip" onClick={() => shareSheet({ path: w()?.file ?? "", name: w()?.title ?? "" })}>
						<span innerHTML={svg("users", 14)} />
						People and notes
					</button>
				</Show>
				<Show when={props.home}>
					<a class="chip" href={props.home?.role === "owner" ? "/cloud/files" : "/cloud/shared"}>
						<span innerHTML={svg("folder", 14)} />
						Files
					</a>
				</Show>
			</header>
			<section class="guest-page" ref={host}>
				<Show when={props.over || (S.m && !w())}>
					<p class="solo-gone">{props.home ? "This file is no longer here to open. It was deleted, or you signed out." : "This file is no longer shared with you."}</p>
				</Show>
			</section>
			<Banners />
			<div class="layer" style={{ "z-index": 58 }}>
				<SheetHost />
			</div>
		</main>
	);
}

/** Before the file: who is coming? The name is what the others in the file see. */
export function GuestName(props: { link: Link; enter: (name: string) => Promise<void> }) {
	let input: HTMLInputElement | undefined;
	const [hint, setHint] = createSignal("The others in the file see this name");
	const [busy, setBusy] = createSignal(false);
	const go = () => {
		const name = input?.value.trim() ?? "";
		if (!name || busy()) return;
		setBusy(true);
		props.enter(name).catch((err: Error) => (setHint(err.message), setBusy(false)));
	};
	onSettled(() => input?.focus());
	const may = () => (props.link.role === "editor" ? "work on it with them" : props.link.role === "commenter" ? "read it and leave notes" : "read it");
	return (
		<main class="login guest-name" aria-label="A shared file">
			<div class="login-spacer" />
			<div class="login-account">
				<img src="/art/icon-zimmo.png" alt="" width="72" height="72" />
				{/* the file's name as a window shows it: without its ending */}
				<div class="login-name">{`${props.link.owner} shared ${props.link.name.replace(/\.[^./]+$/, "")} with you`}</div>
				<div class="login-hint">{`With this link you can ${may()}. What should they call you?`}</div>
				<div class="login-field glass">
					<input ref={input} type="text" placeholder="Your name" aria-label="Your name" autocomplete="name" maxlength={60} onKeyDown={(e) => e.key === "Enter" && go()} />
					<button class="login-go" aria-label="Open the file" innerHTML={svg("arrow-right", 14)} onClick={go} />
				</div>
				<div class="login-hint">{hint()}</div>
			</div>
			<div class="login-spacer" />
		</main>
	);
}

/** A link that leads nowhere any more. */
export function GuestGone(props: { message: string; home?: boolean }) {
	return (
		<main class="login guest-name" aria-label="A shared file">
			<div class="login-spacer" />
			<div class="login-account">
				<img src="/art/icon-zimmo.png" alt="" width="72" height="72" />
				<div class="login-name">{props.home ? "This file cannot be opened here" : "This link does not open a file"}</div>
				<div class="login-hint">{props.message}</div>
				<Show when={props.home}>
					<a class="chip" href="/cloud/files">
						To your files
					</a>
				</Show>
			</div>
			<div class="login-spacer" />
		</main>
	);
}
