// The PDF engine: Mozilla's pdf.js, the one inside Firefox. It reads the PDF in a worker of its
// own, so a heavy file never holds the page, and draws pages, hands out their text, their
// outline and their annotations.
//
// A window's frame has no origin of its own. So the worker is started from the text of its
// script (tools/engine-data.mjs makes it a plain script), and everything the engine fetches at
// run time (character maps, the standard fonts, decoders) is fetched by this page and named by
// its whole address.

import { getDocument, GlobalWorkerOptions, PasswordResponses, type PDFDocumentProxy, type PDFPageProxy } from "pdfjs-dist";

export type Pdf = PDFDocumentProxy;
export type Page = PDFPageProxy;

const here = (name: string) => new URL(name, document.baseURI).href;

let started: Promise<void> | null = null;
/** Starts the engine's worker, once. */
export function start(): Promise<void> {
	return (started ??= (async () => {
		const code = await (await fetch(here("pdf.worker.js"))).blob();
		GlobalWorkerOptions.workerPort = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
	})());
}

/**
 * Opens a PDF from its bytes. A locked PDF asks for its password through `password`, which is
 * told whether the last one was wrong and answers null to give up.
 */
export async function open(data: Uint8Array, password: (wrong: boolean) => Promise<string | null>): Promise<Pdf> {
	await start();
	const task = getDocument({
		data,
		useWorkerFetch: false,
		cMapUrl: here("cmaps/"),
		cMapPacked: true,
		standardFontDataUrl: here("standard_fonts/"),
		wasmUrl: here("wasm/"),
		iccUrl: here("iccs/"),
		// forms are drawn and filled by this app's own fields, never by scripts inside the PDF
		enableXfa: false,
	});
	return new Promise((resolve, reject) => {
		task.onPassword = (update: (password: string) => void, reason: number) => {
			void password(reason === PasswordResponses.INCORRECT_PASSWORD).then((given) => {
				if (given !== null) return update(given);
				// given up on: the engine is told to stop, and the caller that it was the lock
				reject(Object.assign(new Error("No password was given"), { name: "PasswordException" }));
				void task.destroy();
			});
		};
		task.promise.then(resolve, reject);
	});
}
