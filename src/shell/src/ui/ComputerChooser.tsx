// Choosing a folder or a file of the computer ZimmoOS runs on (spec §6.8), as an open panel does:
// places and disks at the side, a path bar, the folder's list, and Choose. The shell draws it over
// the Core's own door (/api/dirs), so it is the same from a phone on the tailnet as at the
// computer itself, where a native dialog would open on a screen the person may not be at.
//
//   const paths = await chooseOnComputer({ pick: "folder", multiple: true, title: "…" });   // null: cancelled
//
// It answers paths as the person reads them (`~/Code`), the form the Core takes everywhere else.

import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { fileIconUrl, folderIconUrl } from "../../../../system/lib/file-icons.js";
import { Icon } from "./kit.tsx";
import { sheet, SheetBox } from "./sheet.tsx";

export interface ChooseOptions {
	/** what may be chosen: a folder, a file, or either */
	pick?: "folder" | "file" | "any";
	multiple?: boolean;
	title?: string;
	/** a line under the title saying what the choice is for */
	lead?: string;
	/** the folder to open at; else where the person last was */
	start?: string;
	/** the word on the button that chooses */
	button?: string;
}

interface Entry {
	name: string;
	path: string;
	dir: boolean;
	bundle: boolean;
	link: boolean;
	size: number | null;
	modified: number | null;
	hidden: boolean;
}
interface Listing {
	path: string;
	parent: string | null;
	crumbs: { name: string; path: string }[];
	entries: Entry[];
	more: boolean;
}
interface Place {
	name: string;
	path: string;
	kind: string;
}

const LAST = "zimmo.computer.last";

async function door<T>(query: string, body?: unknown): Promise<T> {
	const res = await fetch(`/api/dirs${query}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
	const out = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; code?: string } };
	if (!res.ok || out.error) throw Object.assign(new Error(out.error?.message ?? "The computer could not be read"), { code: out.error?.code ?? "internal" });
	return out;
}

/** Opens the chooser; answers the chosen paths, or null when the person cancels. */
export function chooseOnComputer(opts: ChooseOptions = {}): Promise<string[] | null> {
	return new Promise((answer) => {
		let done = false;
		sheet((shut) => (
			<Chooser
				opts={opts}
				done={(paths) => {
					if (done) return;
					done = true;
					shut();
					answer(paths);
				}}
			/>
		));
	});
}

const PLACE_ICON: Record<string, string> = { home: "house", desktop: "monitor", documents: "file-text", downloads: "download", pictures: "image", music: "music", movies: "film", code: "code", disk: "hard-drive" };

function Chooser(props: { opts: ChooseOptions; done: (paths: string[] | null) => void }) {
	const pick = props.opts.pick ?? "folder";
	const [places, setPlaces] = createSignal<Place[]>([]);
	const [disks, setDisks] = createSignal<Place[]>([]);
	const [here, setHere] = createSignal<Listing | null>(null);
	const [chosen, setChosen] = createSignal<string[]>([]);
	const [anchor, setAnchor] = createSignal<string | null>(null);
	const [filter, setFilter] = createSignal("");
	const [hidden, setHidden] = createSignal(false);
	const [error, setError] = createSignal("");
	const [busy, setBusy] = createSignal(false);
	const [naming, setNaming] = createSignal(false);
	const [back, setBack] = createSignal<string[]>([]);
	let listEl: HTMLDivElement | undefined;
	let goField: HTMLInputElement | undefined;
	let crumbsEl: HTMLDivElement | undefined;

	const can = (e: Entry) => (pick === "any" ? true : pick === "folder" ? e.dir : !e.dir);
	const shown = createMemo(() => {
		const words = filter().trim().toLowerCase();
		const all = here()?.entries ?? [];
		return words ? all.filter((e) => e.name.toLowerCase().includes(words)) : all;
	});

	const open = async (path: string, remember = true) => {
		setBusy(true);
		setError("");
		try {
			const got = await door<Listing>(`?path=${encodeURIComponent(path)}&files=1${hidden() ? "&hidden=1" : ""}`);
			const was = here()?.path;
			if (remember && was && was !== got.path) setBack((b) => [...b.slice(-50), was]);
			setHere(got);
			setChosen([]);
			setAnchor(null);
			setFilter("");
			try {
				localStorage.setItem(LAST, got.path);
			} catch {}
			if (goField) goField.value = got.path;
			listEl?.scrollTo(0, 0);
			// the end of a long path stays in sight
			requestAnimationFrame(() => crumbsEl && (crumbsEl.scrollLeft = crumbsEl.scrollWidth));
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	};

	onSettled(() => {
		door<{ places: Place[]; disks: Place[] }>("?places=1")
			.then((got) => (setPlaces(got.places), setDisks(got.disks)))
			.catch(() => {});
		let start = props.opts.start;
		try {
			start ??= localStorage.getItem(LAST) ?? undefined;
		} catch {}
		void open(start ?? "~", false).then(() => {
			// a folder that has gone since: home instead
			if (!here()) void open("~", false);
		});
		setTimeout(() => listEl?.focus(), 80);
	});

	const press = (e: Entry, ev: MouseEvent) => {
		const list = shown();
		if ((props.opts.multiple && (ev.metaKey || ev.ctrlKey)) && can(e)) {
			setChosen((c) => (c.includes(e.path) ? c.filter((p) => p !== e.path) : [...c, e.path]));
			setAnchor(e.path);
		} else if (props.opts.multiple && ev.shiftKey && anchor()) {
			const [a, b] = [list.findIndex((x) => x.path === anchor()), list.findIndex((x) => x.path === e.path)];
			const [from, to] = a < b ? [a, b] : [b, a];
			setChosen(list.slice(from, to + 1).filter(can).map((x) => x.path));
		} else {
			setChosen([e.path]);
			setAnchor(e.path);
		}
	};
	const enter = (e: Entry) => {
		if (e.dir) void open(e.path);
		else if (can(e)) props.done([e.path]);
	};
	// what Choose takes: what is selected and may be chosen; with nothing, choosing a folder takes the one open
	const taking = createMemo(() => {
		const sel = chosen().filter((p) => {
			const e = here()?.entries.find((x) => x.path === p);
			return e && can(e);
		});
		if (sel.length) return sel;
		return pick !== "file" && here() ? [here()!.path] : [];
	});
	const takingWords = () => {
		const t = taking();
		if (!t.length) return pick === "file" ? "Choose a file" : "Choose";
		if (t.length > 1) return `${props.opts.button ?? "Choose"} ${t.length}`;
		const first = t[0]!;
		const name = first === here()?.path ? (here()!.crumbs.at(-1)?.name ?? first) : first.split(/[\\/]/).pop();
		return `${props.opts.button ?? "Choose"} “${name}”`;
	};

	const keys = (ev: KeyboardEvent) => {
		if (ev.target instanceof HTMLInputElement) return;
		const list = shown();
		const at = list.findIndex((x) => x.path === anchor());
		const go = (i: number) => {
			const e = list[Math.max(0, Math.min(list.length - 1, i))];
			if (!e) return;
			setChosen([e.path]);
			setAnchor(e.path);
			listEl?.querySelector(`[data-path="${CSS.escape(e.path)}"]`)?.scrollIntoView({ block: "nearest" });
		};
		if (ev.key === "ArrowDown") go(at + 1);
		else if (ev.key === "ArrowUp" && (ev.metaKey || ev.altKey)) here()?.parent && void open(here()!.parent!);
		else if (ev.key === "ArrowUp") go(at < 0 ? list.length - 1 : at - 1);
		else if (ev.key === "ArrowRight" || (ev.key === "ArrowDown" && ev.metaKey)) {
			const e = list[at];
			if (e?.dir) void open(e.path);
		} else if (ev.key === "ArrowLeft" || ev.key === "Backspace") here()?.parent && void open(here()!.parent!);
		else if (ev.key === "Enter") {
			const e = list[at];
			if (e && chosen().length === 1 && e.dir && pick === "file") void open(e.path);
			else if (taking().length) props.done(taking());
		} else if (ev.key === "Escape") props.done(null);
		else if (ev.key.length === 1 && !ev.metaKey && !ev.ctrlKey) {
			// typing a name jumps to it, as in a Finder list
			const start = ev.key.toLowerCase();
			const i = list.findIndex((x, n) => n > at && x.name.toLowerCase().startsWith(start));
			go(i >= 0 ? i : list.findIndex((x) => x.name.toLowerCase().startsWith(start)));
		} else return;
		ev.preventDefault();
		ev.stopPropagation();
	};

	const makeFolder = async (name: string) => {
		setNaming(false);
		if (!name.trim() || !here()) return;
		try {
			const made = await door<{ path: string }>("", { do: "folder", in: here()!.path, name });
			await open(here()!.path, false);
			setChosen([made.path]);
			setAnchor(made.path);
		} catch (err) {
			setError((err as Error).message);
		}
	};

	const when = (ms: number | null) => (ms ? new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: new Date(ms).getFullYear() === new Date().getFullYear() ? undefined : "numeric" }) : "");
	const size = (n: number | null) => (n === null ? "" : n < 1000 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1000)} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(1)} GB`);
	const title = props.opts.title ?? (pick === "file" ? "Choose a file on this computer" : pick === "any" ? "Choose on this computer" : "Choose a folder on this computer");

	return (
		<SheetBox label={title} onDim={() => props.done(null)}>
			<div class="chooser" onKeyDown={keys}>
				<header>
					<h2>{title}</h2>
					<Show when={props.opts.lead}>
						<p class="lead">{props.opts.lead}</p>
					</Show>
				</header>
				<div class="body">
					<nav class="side" aria-label="Places">
						<Show when={places().length}>
							<span class="group">Places</span>
							<For each={places()}>
								{(p) => (
									<button class="place" aria-current={here()?.path === p.path ? "true" : undefined} onClick={() => void open(p.path)}>
										<Icon name={PLACE_ICON[p.kind] ?? "folder"} size={15} />
										<span>{p.name}</span>
									</button>
								)}
							</For>
						</Show>
						<Show when={disks().length}>
							<span class="group">This computer</span>
							<For each={disks()}>
								{(p) => (
									<button class="place" aria-current={here()?.path === p.path ? "true" : undefined} onClick={() => void open(p.path)}>
										<Icon name="hard-drive" size={15} />
										<span>{p.name}</span>
									</button>
								)}
							</For>
						</Show>
					</nav>
					<div class="main">
						<div class="pathbar">
							<button class="icon-btn" aria-label="Back" disabled={!back().length} onClick={() => { const b = back(); if (!b.length) return; setBack(b.slice(0, -1)); void open(b[b.length - 1]!, false); }}>
								<Icon name="chevron-left" size={16} />
							</button>
							<button class="icon-btn" aria-label="Enclosing folder" disabled={!here()?.parent} onClick={() => here()?.parent && void open(here()!.parent!)}>
								<Icon name="chevron-up" size={16} />
							</button>
							<div class="crumbs" ref={(el) => (crumbsEl = el)} aria-label="Where you are">
								<For each={here()?.crumbs ?? []}>
									{(c) => (
										<button class="crumb" onClick={() => void open(c.path)} title={c.path}>
											{c.name}
										</button>
									)}
								</For>
							</div>
							<label class="find">
								<Icon name="search" size={13} />
								<input type="search" placeholder="Filter" aria-label="Filter this folder" value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} onKeyDown={(e) => e.key === "Escape" && (setFilter(""), listEl?.focus())} spellcheck={false} />
							</label>
						</div>
						<div class="list" ref={(el) => (listEl = el)} tabindex={0} role="listbox" aria-multiselectable={props.opts.multiple ? "true" : undefined} aria-label="What is in this folder" aria-busy={busy() ? "true" : undefined}>
							<Show when={naming()}>
								<div class="item naming">
									<img src={folderIconUrl(36)} alt="" />
									<input
										class="name-field"
										value="New folder"
										aria-label="The new folder's name"
										ref={(el) => setTimeout(() => (el.focus(), el.select()), 20)}
										onKeyDown={(e) => {
											e.stopPropagation();
											if (e.key === "Enter") void makeFolder(e.currentTarget.value);
											if (e.key === "Escape") setNaming(false);
										}}
										onBlur={(e) => naming() && void makeFolder(e.currentTarget.value)}
									/>
								</div>
							</Show>
							<For each={shown()}>
								{(e) => (
									<div
										class={["item", { off: !can(e) && !e.dir, chosen: chosen().includes(e.path), faint: e.hidden }]}
										role="option"
										aria-selected={chosen().includes(e.path) ? "true" : "false"}
										data-path={e.path}
										onClick={(ev) => press(e, ev)}
										onDblClick={() => enter(e)}
									>
										<img src={e.dir ? folderIconUrl(36) : fileIconUrl(e.name, 36)} alt="" />
										<span class="name">{e.name}</span>
										<span class="date">{when(e.modified)}</span>
										<span class="size">{e.dir ? "" : size(e.size)}</span>
										<span class="go">{e.dir ? <Icon name="chevron-right" size={13} /> : null}</span>
									</div>
								)}
							</For>
							<Show when={here() && !shown().length && !naming()}>
								<p class="empty">{filter() ? "Nothing here has that in its name" : "This folder is empty"}</p>
							</Show>
							<Show when={here()?.more}>
								<p class="empty">Only the first 3,000 are listed. Type to filter, or go to a folder below.</p>
							</Show>
						</div>
						<Show when={error()}>
							<p class="error" role="alert">
								{error()}
							</p>
						</Show>
					</div>
				</div>
				<footer>
					<label class="go-to">
						<span>Go to</span>
						<input
							ref={(el) => (goField = el)}
							type="text"
							spellcheck={false}
							aria-label="Go to a folder by its path"
							onKeyDown={(e) => {
								e.stopPropagation();
								if (e.key === "Enter") void open(e.currentTarget.value);
								if (e.key === "Escape") props.done(null);
							}}
						/>
					</label>
					<button class="small-btn" onClick={() => (setHidden(!hidden()), here() && void open(here()!.path, false))} aria-pressed={hidden() ? "true" : "false"}>
						<Icon name="eye" size={13} /> {hidden() ? "Hide hidden" : "Show hidden"}
					</button>
					<button class="small-btn" disabled={!here()} onClick={() => setNaming(true)}>
						<Icon name="folder-plus" size={13} /> New folder
					</button>
					<span class="grow" />
					<div class="buttons">
						<button onClick={() => props.done(null)}>Cancel</button>
						<button class="primary" disabled={!taking().length} onClick={() => props.done(taking())}>
							{takingWords()}
						</button>
					</div>
				</footer>
			</div>
		</SheetBox>
	);
}
