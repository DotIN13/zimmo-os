// The build of Settings. It lands in system/apps/shell.app, the folder a Core serves into the
// window's sandboxed frame: index.html, app.js, app.css, and beside them what public/ holds
// (manifest.json, schema.json, actions.json). The frame loads everything by relative address
// under /frame/<window>.<token>/, so nothing here is absolute, and the names stay the same from
// build to build: a Core that is running keeps serving the folder while it is written.
//
//   npm run build     once
//   npm run dev       again on every save (a frame is served by a Core, so there is no dev server)

import { defineConfig } from "vitest/config";

export default defineConfig({
	base: "./",
	build: {
		outDir: "../../../system/apps/shell.app",
		// the folder is never emptied: a Core may be reading it. Every file in it is written by this build.
		emptyOutDir: false,
		target: "es2023",
		modulePreload: false,
		cssCodeSplit: false,
		minify: false,
		// the sheet goes out as it is written: its values were tuned by eye
		cssMinify: false,
		assetsInlineLimit: 0,
		rollupOptions: { output: { entryFileNames: "app.js", chunkFileNames: "[name].js", assetFileNames: "app[extname]" } },
	},
	test: { include: ["test/**/*.test.ts"] },
});
