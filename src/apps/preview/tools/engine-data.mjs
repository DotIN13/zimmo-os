// Copies what the PDF engine reads at run time out of its package into public/, so the build
// puts it beside the app: character maps for East Asian fonts, the fonts that stand in for the
// standard ones a PDF may name without carrying, the decoders built as WebAssembly, colour
// profiles, and the engine's worker. Run by `npm run build` before Vite.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const from = path.resolve(import.meta.dirname, "../node_modules/pdfjs-dist");
const to = path.resolve(import.meta.dirname, "../public");
for (const dir of ["cmaps", "standard_fonts", "wasm", "iccs"]) {
	fs.rmSync(path.join(to, dir), { recursive: true, force: true });
	fs.cpSync(path.join(from, dir), path.join(to, dir), { recursive: true });
}
// The worker. A window's frame has no origin of its own, and there a worker can only be started
// from the text of a plain script, not from a module. The engine ships its worker as a module
// whose only module features are one export at the end and two readings of its own address
// (which it does not need: every address it fetches from is given to it). Both are taken out.
let worker = fs.readFileSync(path.join(from, "build/pdf.worker.min.mjs"), "utf8");
const count = (text, what) => text.split(what).length - 1;
if (count(worker, "export{WorkerMessageHandler}") !== 1) throw new Error("The engine's worker is no longer shaped as this tool expects: read tools/engine-data.mjs");
worker = worker.replace("export{WorkerMessageHandler}", "").replaceAll("import.meta.url", "self.location.href");
// what is left must read as a plain script: an import or export still in it would not
new vm.Script(worker, { filename: "pdf.worker.js" });
fs.rmSync(path.join(to, "pdf.worker.mjs"), { force: true });
fs.writeFileSync(path.join(to, "pdf.worker.js"), worker);
console.log("engine data copied");
