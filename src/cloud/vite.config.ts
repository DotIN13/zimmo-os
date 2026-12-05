// The build of Zimmo Cloud's pages. It lands in cloud/ at the project's root, the folder a Core
// run as the cloud serves under /cloud/: index.html for every page's address, and assets/ with
// each file named after its content, so a browser keeps it for good.
//
//   npm run build     once
//   npm run dev       again on every save (the pages are served by a Core, so there is no dev server)

import { defineConfig } from "vite";

export default defineConfig({
	base: "/cloud/",
	build: {
		outDir: "../../cloud",
		emptyOutDir: true,
		target: "es2023",
		modulePreload: false,
		cssCodeSplit: false,
		assetsInlineLimit: 0,
	},
});
