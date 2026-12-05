#!/usr/bin/env node
// The fake sidecar: the agent sidecar with a stand-in for the SDK, so a Core's agents can be
// tested without a model (docs/SIDECAR.md, "Testing without a model").
//
// It is the real sidecar's own program (src/sidecar/main.ts), so the protocol a Core is tested
// against is the one the real sidecar speaks; only the SDK behind it is the stand-in of
// suite/fake/sdk.mjs, which follows the script named by ZIMMO_FAKE_SCRIPT. A Core is given this
// program in ZIMMO_SIDECAR_CMD:
//
//   ZIMMO_SIDECAR_CMD="node <project>/suite/fake/sidecar.mjs" ZIMMO_FAKE_SCRIPT=<file> zimmod

if (!process.env.ZIMMO_FAKE_SCRIPT) {
	console.error("The fake sidecar needs ZIMMO_FAKE_SCRIPT: the JSON file its sessions follow.");
	process.exit(2);
}
process.env.ZIMMO_SIDECAR_SDK = new URL("./sdk.mjs", import.meta.url).href;
await import("../../src/sidecar/main.ts");
