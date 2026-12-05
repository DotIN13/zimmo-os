// The shell starts here: first run, the login window, then the desktop, or the phone's one column
// when the screen is narrow.

import { createSignal, Match, onSettled, Switch } from "solid-js";
import { artUrl, boot, useLive, useTransport } from "./core/client.ts";
import { forgetAccount, guestCode, guestTransport, homeFile, join, keptAccount, open as openLink, openHome, readLink, type Link, type Opened } from "./core/guest.ts";
import { connect, disconnect, loadMirror, S, setPhone } from "./core/store.ts";
import type { Boot } from "./core/types.ts";
import { clearChats } from "./chat/conversations.ts";
import { Desktop } from "./desktop/Desktop.tsx";
import { Guest, GuestGone, GuestName } from "./desktop/Guest.tsx";
import { loadShares } from "./share/shares.ts";
import { onEvent } from "./core/store.ts";
import { Solo } from "./desktop/Solo.tsx";
import { Login } from "./login/Login.tsx";
import { Setup } from "./login/Setup.tsx";
import { clearBanners } from "./nc/banners.tsx";
import { Phone } from "./phone/Phone.tsx";
import { closePopover, PopoverHost } from "./ui/popover.tsx";
import { backdrop } from "./ui/glass.ts";
import { closeSheets } from "./ui/sheet.tsx";

type Stage =
	| { at: "starting" }
	| { at: "setup"; boot: Boot }
	| { at: "login"; boot: Boot }
	| { at: "desktop" }
	| { at: "phone" }
	| { at: "solo"; id: string }
	| { at: "guest-name"; link: Link }
	| { at: "guest"; id: string; over: boolean; home?: Opened }
	| { at: "guest-gone"; message: string };

/** The one window this page was asked for (the native app's own windows, native.ts); null for the whole desktop. */
const soloWindow = () => new URLSearchParams(location.search).get("window");

export function App() {
	const [stage, setStage] = createSignal<Stage>({ at: "starting" });
	const screen = document.getElementById("screen") as HTMLElement;
	let run = 0;
	let unhear: (() => void) | undefined;

	/** A share's link was opened (spec §8.1): who is coming, then the one file, on a guest's line. */
	async function startGuest(code: string, name?: string): Promise<void> {
		const mine = ++run;
		disconnect();
		screen.style.backgroundImage = 'url("/art/wallpaper.jpg")';
		backdrop("/art/wallpaper.jpg");
		try {
			const link = await readLink(code);
			let me = keptAccount();
			if (!me && name) me = await join(name);
			if (mine !== run) return;
			if (!me) return void setStage({ at: "guest-name", link });
			const opened = await openLink(code, me).catch((err: { code?: string }) => {
				// an account this web Core no longer knows: the guest says who they are again
				if (err.code === "no_key") return forgetAccount(), null;
				throw err;
			});
			if (mine !== run) return;
			if (!opened) return void setStage({ at: "guest-name", link });
			useTransport(guestTransport(opened.session));
			await loadMirror();
			await loadShares();
			if (mine !== run) return;
			const ended = () => mine === run && setStage({ at: "guest", id: opened.window, over: true });
			connect(ended);
			unhear?.();
			unhear = onEvent((e) => {
				if (e.type === "share.changed" || e.type === "share.presence") void loadShares();
				if (e.type === "share.changed" && (e as { ended?: boolean }).ended) ended();
			});
			setStage({ at: "guest", id: opened.window, over: false });
		} catch (err) {
			if (mine === run) setStage({ at: "guest-gone", message: (err as Error).message });
			if (name) throw err;
		}
	}

	/** A file of one's home on Zimmo Cloud, opened in a browser (spec §8.5): the one file, on a guest's line. */
	async function startHome(id: string): Promise<void> {
		const mine = ++run;
		disconnect();
		screen.style.backgroundImage = 'url("/art/wallpaper.jpg")';
		backdrop("/art/wallpaper.jpg");
		try {
			const opened = await openHome(id);
			if (mine !== run) return;
			useTransport(guestTransport(opened.session));
			await loadMirror();
			if (mine !== run) return;
			connect(() => mine === run && setStage({ at: "guest", id: opened.window, over: true, home: opened }));
			setStage({ at: "guest", id: opened.window, over: false, home: opened });
		} catch (err) {
			// nobody is signed in here: the cloud's own page asks, and comes back
			if ((err as { code?: string }).code === "no_key") return void location.replace(`/cloud/?next=${encodeURIComponent(location.pathname)}`);
			if (mine === run) setStage({ at: "guest-gone", message: (err as Error).message });
		}
	}

	async function start() {
		const code = guestCode();
		if (code) return startGuest(code);
		const file = homeFile();
		if (file) return startHome(file);
		const mine = ++run;
		// whatever was on screen goes: the session it showed may be over
		setStage({ at: "starting" });
		closePopover();
		closeSheets();
		clearBanners();
		disconnect();
		const b = await boot();
		if (mine !== run) return;
		screen.style.backgroundImage = `url("${artUrl(b.wallpaper)}")`;
		backdrop(artUrl(b.wallpaper));
		if (b.setup) return void setStage({ at: "setup", boot: b });
		if (!b.signedIn) return void setStage({ at: "login", boot: b });
		clearChats();
		useLive(!!b.core?.features?.includes("live"));
		await loadMirror();
		if (mine !== run) return;
		connect(start);
		const solo = soloWindow();
		if (solo) return void setStage({ at: "solo", id: solo });
		const phone = innerWidth < 700;
		setPhone(phone);
		setStage({ at: phone ? "phone" : "desktop" });
		// the desktop arrives: for a moment its parts play their entrance (styles/motion.css, .entering)
		screen.classList.add("entering");
		setTimeout(() => screen.classList.remove("entering"), 1400);
	}

	onSettled(() => {
		void start();
		// crossing between a phone's width and a desktop's draws the other shell
		const crossed = () => {
			const at = stage().at;
			if ((at === "desktop" || at === "phone") && S.phone !== innerWidth < 700) void start();
		};
		addEventListener("resize", crossed);
		return () => removeEventListener("resize", crossed);
	});

	return (
		<>
			<Switch>
				<Match when={stage().at === "setup" && (stage() as Stage & { at: "setup" })}>{(s) => <Setup providers={s().boot.providers ?? []} cloud={s().boot.cloud ?? null} enter={start} />}</Match>
				<Match when={stage().at === "login" && (stage() as Stage & { at: "login" })}>{(s) => <Login boot={s().boot} enter={start} />}</Match>
				<Match when={stage().at === "desktop"}>
					<Desktop lock={start} />
				</Match>
				<Match when={stage().at === "phone"}>
					<Phone />
				</Match>
				<Match when={stage().at === "solo" && (stage() as Stage & { at: "solo" })}>{(s) => <Solo id={s().id} />}</Match>
				<Match when={stage().at === "guest-name" && (stage() as Stage & { at: "guest-name" })}>{(s) => <GuestName link={s().link} enter={(name) => startGuest(guestCode() ?? "", name)} />}</Match>
				<Match when={stage().at === "guest" && (stage() as Stage & { at: "guest" })}>{(s) => <Guest id={s().id} over={s().over} home={s().home} />}</Match>
				<Match when={stage().at === "guest-gone" && (stage() as Stage & { at: "guest-gone" })}>{(s) => <GuestGone message={s().message} home={!!homeFile()} />}</Match>
			</Switch>
			<PopoverHost />
		</>
	);
}
