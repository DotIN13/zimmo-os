// The shell's calls to the Core, typed. One module, over one transport (transport.ts): the rest
// of the shell calls these and never fetches by itself.

import { httpTransport, liveTransport, type Transport } from "./transport.ts";
import type { AnswerOf, CoreError } from "./types.ts";

let line: Transport = httpTransport();
/** The transport in use. */
export const transport = () => line;
/** Puts another transport in (a test's stand-in, a guest's line). */
export const useTransport = (next: Transport) => (line = next);

let live: Transport | null = null;
/**
 * Takes the live link when this Core has one (spec §10.1): the WebSocket that carries calls and
 * events both. A Core without it (the reference build) keeps the plain doors.
 */
export function useLive(has: boolean) {
	if (has) line = live ??= liveTransport();
}

/** What a refused call throws: the Core's message, with its code and whatever else it said. */
export type CallError = Error & CoreError;

export const boot = () => line.boot();
export const setup = (body: Record<string, unknown>) => line.setup(body);
export const login = (password: string, device: string) => line.login(password, device);
export const logout = () => line.logout();

/** One call to the Core as the person. Resolves with the result; rejects with the Core's error. */
export async function call<T extends string>(tool: T, input: Record<string, unknown> = {}): Promise<AnswerOf<T>> {
	const out = await line.call(tool, input);
	if (out.ok) return out.result as AnswerOf<T>;
	throw Object.assign(new Error(out.error?.message ?? "That did not work"), out.error ?? {}) as CallError;
}

/** The same, for things done in passing: a failure is logged, not thrown. */
export const tell = <T extends string>(tool: T, input?: Record<string, unknown>): Promise<AnswerOf<T> | void> => call(tool, input).catch((err: Error) => console.warn(`[zimmo] ${tool}: ${err.message}`));

export const fileUrl = (path: string) => `/api/file?path=${encodeURIComponent(path)}`;
export const artUrl = (path: string) => `/api/art?path=${encodeURIComponent(path)}`;
/** Where an icon is. The "?2" steps past copies a browser kept from when art was kept for an hour. */
export const iconUrl = (name: string) => `/art/${name}.png?2`;
/**
 * An app's icon. A name is one of the system's (`icon-notes`); a file name (`icon.png`) is a picture
 * in the app's own folder, so an app someone installed can bring its own.
 */
export const appIconUrl = (app: { icon?: string | null; folder?: string } | undefined, fallback = "icon-page") => {
	const icon = app?.icon ?? fallback;
	return app?.folder && /^[\w-]+\.(png|svg|webp|jpe?g)$/i.test(icon) ? artUrl(`${app.folder}/${icon}`) : iconUrl(icon);
};

export const windowState = (id: string) => line.state(id);
export const upload = (dir: string, name: string, blob: Blob, progress?: (loaded: number, total: number) => void) => line.upload(dir, name, blob, progress);

/**
 * Hands the Core bytes to keep for a file whose content is kept apart from its state (a PDF as
 * it came). The Core answers with the name the bytes have there; the file changes when its state
 * is changed to name them.
 */
/** Hands the Core the password of the locked PDF a file holds, as the person just typed it. Answers whether it opens the PDF. */
export async function unlockPdf(path: string, password: string): Promise<{ ok: boolean }> {
	const res = await fetch("/api/pdfkey", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, password }) });
	const out = (await res.json().catch(() => null)) as { ok?: boolean } | null;
	return { ok: !!out?.ok };
}

export async function keepBytes(path: string, blob: Blob): Promise<{ blob: string; size: number; type: string }> {
	const res = await fetch(`/api/blob?path=${encodeURIComponent(path)}`, { method: "POST", body: blob });
	const out = (await res.json().catch(() => null)) as { blob?: string; size?: number; type?: string; error?: { code?: string; message?: string } } | null;
	if (!res.ok || !out?.blob) throw Object.assign(new Error(out?.error?.message ?? "Those bytes could not be kept"), { code: out?.error?.code ?? "internal" });
	return { blob: out.blob, size: out.size ?? blob.size, type: out.type ?? "" };
}

/** Which kind of screen this is, as the Core keeps places per device class (spec §5.3). */
export const device = () => (innerWidth < 700 ? "phone" : innerWidth < 1100 ? "tablet" : "desktop");
