// The shell's build. It lands in <install>/shell, which every Core serves: index.html at "/" and
// the rest under "/shell/…". The Core's Content-Security-Policy allows scripts and styles from
// itself only, so nothing is inlined into the page.
//
//   npm run build     into ../../shell
//   npm run dev       on 5180, with the Core's doors proxied to ZIMMO_CORE (default localhost:4650)

import { defineConfig } from "vitest/config";
import solid from "@solidjs/vite-plugin";

const core = process.env.ZIMMO_CORE ?? "http://127.0.0.1:4650";
const doors = Object.fromEntries(["/api", "/frame", "/art", "/lib", "/System"].map((door) => [door, { target: core, changeOrigin: false }]));

export default defineConfig({
	base: "/shell/",
	plugins: [solid()],
	build: {
		outDir: "../../shell",
		emptyOutDir: true,
		target: "es2023",
		// one script and one sheet: the page is small, and a Core serves plain files
		modulePreload: false,
		cssCodeSplit: false,
		// the sheet goes out as it is written: its values were tuned by eye and are not to be rewritten
		cssMinify: false,
		assetsInlineLimit: 0,
		sourcemap: true,
	},
	server: { port: 5180, strictPort: true, proxy: doors, fs: { allow: ["../.."] } },
	// no environment is named: the plugin then gives tests the browser build of Solid, with real stores
	test: { include: ["src/**/*.test.ts"] },
});
