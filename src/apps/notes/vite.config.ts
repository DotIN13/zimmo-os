// Notes is built into the app's folder as a Core serves it: system/apps/doc.app. The Core hands a
// window's frame the bridge and the frame's own stylesheet under "@lib/", beside the app's files,
// so the page names them as they are served and Vite leaves those two addresses alone.
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/** Puts the two things the Core serves into the built page, the bridge before the app's own module. */
const served = (): Plugin => ({
	name: "zimmo-served",
	transformIndexHtml: {
		order: "post",
		handler: (html) => html.replace("</title>", '</title>\n\t\t<link rel="stylesheet" href="@lib/frame.css" />\n\t\t<script src="@lib/zimmo.js"></script>\n\t\t<script src="@lib/regions.js"></script>'),
	},
});

export default defineConfig({
	base: "./",
	plugins: [served()],
	build: {
		outDir: "../../../system/apps/doc.app",
		emptyOutDir: true,
		target: "es2022",
		chunkSizeWarningLimit: 1200,
	},
	test: { include: ["test/**/*.test.ts"] },
});
