// The Web page app is plain files in system/apps/html.app, but for its source editor, which is
// CodeMirror: this build writes that one module, editor.js, beside them. The app's own icons
// stay the file they are (./icons.js), loaded next to the editor when the page runs.
import { defineConfig } from "vitest/config";

export default defineConfig({
	build: {
		outDir: "../../../system/apps/html.app",
		emptyOutDir: false,
		target: "es2022",
		minify: true,
		lib: { entry: "src/editor.ts", formats: ["es"], fileName: () => "editor.js" },
		rollupOptions: { external: ["./icons.js"] },
	},
	test: { include: ["test/**/*.test.ts"] },
});
