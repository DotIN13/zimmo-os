// What the person does on the desktop that more than one part offers: opening a file, making a
// new one, bringing a window forward, undoing a task. And the plain sheets that go with them.

import { createSignal, For, Show } from "solid-js";
import { call, fileUrl, tell } from "../core/client.ts";
import { change, closing, loadMirror, S, windowById } from "../core/store.ts";
import type { UndoResult, Win } from "../core/types.ts";
import { fail, flash } from "../nc/banners.tsx";
import { sheet, SheetBox } from "../ui/sheet.tsx";

export { fail, flash };

/** Opens a file or a folder as the person. A file no app opens gets the can't-open card (spec §4.2). */
export function open(path: string) {
	return call("window_create", { file: path }).catch((err: { code?: string; message: string; type?: string }) => (err.code === "cannot_open" ? cannotOpen(path, err) : fail(err)));
}

export const newFile = (app: string, title: string) => call("window_create", { app, title }).catch(fail);

/**
 * Closes a window. It is gone from the screen at the press itself: the Core is told after, and
 * only if it refuses (it has no reason to, for the person) is the desktop read again and the
 * window back. A press never waits for a line to another machine.
 */
export function closeWindow(id: string | null | undefined) {
	if (!id) return;
	closing.add(id);
	// (should the Core never say it closed, the mark is not kept for good)
	setTimeout(() => closing.delete(id), 15_000);
	change((m) => {
		for (const list of [m.desktop.windows, m.desktop.widgets]) {
			const at = list.findIndex((w) => w.id === id);
			if (at >= 0) list.splice(at, 1);
		}
		if (m.desktop.focus === id) m.desktop.focus = null;
	});
	call("window_close", { id }).catch((err: { code?: string; message: string }) => {
		closing.delete(id);
		// (closed from elsewhere in the same moment: there is nothing to put back)
		if (err.code === "not_found") return;
		fail(err);
		void loadMirror();
	});
}

/** Sends a window to the dock, or lets it fill the desktop (or the reverse): shown at once, told after. */
export function arrange(id: string, how: { minimized?: boolean; maximized?: boolean }) {
	change((m) => {
		const w = m.desktop.windows.find((x) => x.id === id);
		if (!w) return;
		Object.assign(w, how);
		if (how.minimized && m.desktop.focus === id) m.desktop.focus = null;
	});
	call("window_arrange", { id, ...how }).catch((err: { message: string }) => {
		fail(err);
		void loadMirror();
	});
}

/** Brings a window forward and tells the Core. Shown at once: the person's own press does not wait for the answer. */
export function focus(id: string | null) {
	const d = S.m?.desktop;
	if (!d) return;
	const top = Math.max(0, ...d.windows.map((w) => w.z));
	if (d.focus === id && (!id || windowById(id)?.z === top)) return;
	change((m) => {
		m.desktop.focus = id;
		const w = id ? m.desktop.windows.find((x) => x.id === id) : undefined;
		if (w) w.z = top + 1;
	});
	tell("window_focus", { id });
}

function cannotOpen(path: string, err: { message: string; type?: string }) {
	const name = path.split("/").pop() ?? path;
	sheet((close) => (
		<SheetBox label={`Cannot open ${name}`} onDim={close}>
			<h2>{`“${name}” cannot open here`}</h2>
			<p class="lead">{err.message + (err.type ? ` Its type is ${err.type}.` : "")}</p>
			<div class="rows">
				<For each={S.m?.apps.filter((a) => !a.disabled && !a.window?.widget && a.id !== "zimmo.folders" && a.id !== "zimmo.shell") ?? []}>
					{(a) => (
						<div class="row">
							<div class="text">
								<span class="label">{`Open with ${a.name}`}</span>
								<span class="detail">{a.ref}</span>
							</div>
							<button class="chip primary" onClick={() => (close(), call("window_create", { file: path, app: a.id }).catch(fail))}>
								Open
							</button>
						</div>
					)}
				</For>
			</div>
			<div class="buttons">
				<button onClick={close}>Cancel</button>
				<a class="chip" href={fileUrl(path)} download={name} style={{ display: "none" }} />
			</div>
		</SheetBox>
	));
}

/** Says what an undo did. Files the person edited since are left alone, and offered for a choice (U1). */
export function undone(result: UndoResult) {
	const parts: string[] = [];
	if (result.restored.length) parts.push(`${result.restored.length} restored`);
	if (result.trashed.length) parts.push(`${result.trashed.length} to the Trash`);
	flash(parts.length ? `Task undone: ${parts.join(", ")}.` : result.left.length ? "Nothing was changed yet: your choice is needed." : "Task undone.");
	if (!result.left.length) return;
	sheet((close) => <LeftSheet result={result} close={close} />);
}

/** The files an undo left alone, each with a way to restore it anyway. */
function LeftSheet(props: { result: UndoResult; close: () => void }) {
	const [left, setLeft] = createSignal(props.result.left);
	const restore = (path: string) =>
		call("task_undo", { id: props.result.task, force: [path] }).then(() => {
			const rest = left().filter((item) => item.path !== path);
			setLeft(rest);
			if (!rest.length) props.close();
		}, fail);
	return (
		<SheetBox label="Files you edited since">
			<h2>You edited these since the task</h2>
			<p class="lead">Undo did not touch them. Restoring one puts it back to how it was before the task, and your own edits go with it; that too can be undone.</p>
			<div class="rows">
				<For each={left()} keyed={(item) => item.path}>
					{(item) => (
						<div class="row">
							<div class="text">
								<span class="label">{item().path.split("/").pop()}</span>
								<span class="detail">{`Left as it is: ${item().reason}`}</span>
							</div>
							<button class="small-btn danger" onClick={() => restore(item().path)}>
								Restore anyway
							</button>
						</div>
					)}
				</For>
			</div>
			<div class="buttons">
				<button class="primary" onClick={props.close}>
					Keep them as they are
				</button>
			</div>
		</SheetBox>
	);
}

/** Get Info: where a window's file is, what opens it, and its last versions. */
export function info(w: Win | undefined) {
	if (!w) return;
	const { file, title, appId } = w;
	Promise.all([call("file_history", { path: file }), call("file_meta", { path: file })]).then(([{ history }, meta]) => {
		sheet((close) => (
			<SheetBox label="Info" onDim={close}>
				<h2>{title}</h2>
				<p class="lead">{meta.path.replace(S.m?.home ?? "", "~")}</p>
				<div class="rows">
					<div class="row">
						<div class="text">
							<span class="label">{`Opens in ${meta.appName ?? "nothing"}`}</span>
							<span class="detail">{`${meta.app ?? ""}, to ${meta.role ?? "edit"}${meta.update ? `. A newer commit, ${meta.update.to}, is installed` : ""}`}</span>
						</div>
						{/* a file stays on the commit that made it until the person updates it (spec §4.2) */}
						<Show when={meta.update}>
							<button class="chip primary" onClick={() => call("file_bind", { path: file, app: appId }).then(close, fail)}>
								Update app
							</button>
						</Show>
					</div>
				</div>
				<div class="rows">
					<For each={history.slice(-6).reverse()}>
						{(entry) => (
							<div class="row">
								<div class="text">
									<span class="label">{`Version ${entry.version}, ${entry.by}`}</span>
									<span class="detail">{`${new Date(entry.at).toLocaleString()}, ${entry.summary}`}</span>
								</div>
							</div>
						)}
					</For>
				</div>
				<div class="buttons">
					<button class="primary" onClick={close}>
						Done
					</button>
				</div>
			</SheetBox>
		));
	}, fail);
}

const KEYS: [string, string][] = [
	["Ctrl ⌥ ← / →", "Next and previous workspace"],
	["Ctrl ⌥ 1–9", "A given workspace"],
	["Ctrl ⌥ ↑", "Workspaces overview"],
	["Ctrl ⌥ Esc", "Stop every agent, or resume"],
	["Ctrl ⌥ N", "Notification Center"],
	["Ctrl ⌥ Space", "The composer"],
	["Ctrl ⌥ A", "Apps: every app, to open by name"],
	["Ctrl ⌥ /", "This sheet"],
];

export function shortcutSheet() {
	sheet((close) => (
		<SheetBox label="Keyboard shortcuts" onDim={close}>
			<h2>Keyboard shortcuts</h2>
			<div class="rows">
				<For each={KEYS}>
					{([k, what]) => (
						<div class="row">
							<div class="text">
								<span class="label">{what}</span>
							</div>
							<span class="detail">{k}</span>
						</div>
					)}
				</For>
			</div>
			<div class="buttons">
				<button class="primary" onClick={close}>
					Done
				</button>
			</div>
		</SheetBox>
	));
}
