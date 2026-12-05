// The build of Preview. It lands in system/apps/preview.app, the folder a Core serves into the
// window's sandboxed frame: index.html, app.js, app.css, the PDF engine's worker (pdf.worker.mjs)
// and, beside them, what public/ holds: manifest.json, schema.json, actions.json and the engine's
// own data (character maps, the standard fonts, decoders), copied there by tools/engine-data.mjs.
// The frame loads everything by relative address under /frame/<window>.<token>/, so nothing here
// is absolute, and the names stay the same from build to build.
//
//   npm run build     once
//   npm run dev       again on every save (a frame is served by a Core, so there is no dev server)

import { defineConfig } from "vitest/config";

export default defineConfig({
	base: "./",
	build: {
		outDir: "../../../system/apps/preview.app",
		// the folder is never emptied: a Core may be reading it. Every file in it is written by this build.
		emptyOutDir: false,
		target: "es2023",
		modulePreload: false,
		cssCodeSplit: false,
		minify: false,
		cssMinify: false,
		assetsInlineLimit: 0,
		rollupOptions: { output: { entryFileNames: "app.js", chunkFileNames: "[name].js", assetFileNames: (a) => (a.names?.[0]?.endsWith(".css") ? "app.css" : "[name][extname]") } },
	},
	test: { include: ["test/**/*.test.ts"] },
});
