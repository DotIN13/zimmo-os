# ZimmoOS, the rewrite

A desktop that people and agents share as equals (spec: `docs/SPEC.md`). This is the stack of
spec §11.5: one Core in Rust on Loro and SQLite, a Solid 2.0 shell, the built-in apps on their
engines, a Tauri app round the same shell, and sharing through the same Core run as a relay.
The first build in plain Node, which this one was ported from and judged against, is retired.

## Run it

```sh
export PATH="$HOME/.cargo/bin:$PATH"
cargo build                                          # the Core (zimmod), the MCP relay (zimmo-mcp)
(cd src/shell && npm install && npx vite build)      # the shell, into shell/
ZIMMO_INSTALL=$PWD ZIMMO_ROOT=/tmp/zimmo-root ZIMMO_PORT=4620 target/debug/zimmod --demo
# open http://127.0.0.1:4620  (Ana, password zimmo: a new desktop with the base apps and two sticky notes)
# `--example` instead of `--demo` gives the example desktop the checks drive (a trip plan, two more
# agents, two small apps); it is a fixture, not part of what a person is given
```

- The native app: `cargo build -p ZimmoOS`, then `ZIMMO_INSTALL=$PWD target/debug/ZimmoOS --demo`
  (`docs/NATIVE.md`).
- A web Core, for sharing: `ZIMMO_RELAY=1 ZIMMO_PORT=4630 target/debug/zimmod` (`docs/SHARING.md`).
- An agent from outside: `claude mcp add zimmo -- target/debug/zimmo-mcp`, then sign in. It is
  told to read the skill `desktop` first (`skill_read`); workers get the same eight skills as the
  plugin `system/plugin` (`docs/SPEC.md` §10.5).

## Check it

| What | How | Holds |
|---|---|---|
| The Core through its doors | `cd suite && npm test` (the Core in `target/debug/`) | 298 tests: 285 pass, 13 skipped (permission cases no door can show) |
| The Core's own tests | `cargo test --workspace --exclude ZimmoOS` | all pass |
| The shell in Chrome | `cd src/shell && ZIMMO_CORE_CMD=$PWD/../../target/debug/zimmod node check/<desktop, keeper, chat, native, share, pile, firstrun, sync, shareaccount>.mjs` | 95, 22, 65, 12, 69, 26, 13, 19, 24 checks |
| Each app in Chrome | `cd src/apps/<app> && node check/<app>.mjs` | Notes 53, Canvas 93, Folders 96, Settings 115, Sticker 30, Page 37, Web page 27, Photos 11, Preview 149, starter 20 |
| Zimmo Cloud's pages in Chrome | `cd src/cloud && node check/<cloud, files>.mjs` | 40, 23 checks |

The browser checks drive real Chrome through Playwright, taken from the Decks app's folder
(`DECKS_APP_DIR`). Run them one at a time.

## Where things are

```
contracts/          tools, events, errors, the permission table and its cases: data, read by the Core and the suite
crates/zimmo-doc    a file as a Loro document: JSON state, patches, the four merge rules
crates/zimmo-core   the Core: store, permission, tasks, desk, notices, agents, proxy, backends, sharing, doors
crates/zimmod       the Core as a program
crates/zimmo-mcp    the local MCP relay
crates/zimmo-pen    the Canvas engine (Rust, built to WebAssembly)
src/shell           the shell (Solid 2.0)
src/apps/<name>     the built-in apps' sources; each builds into system/apps/<name>.app
src/sidecar         the agent sidecar (the Claude Agent SDK, driven for the Core)
src-tauri           the native app
suite/              the suites that drive any Core through its doors
docs/               SPEC, BUILD (the builders' brief), SIDECAR, NATIVE, SHARING, PREVIEW
trials/             the two trials of spec §11.5
```

## Licence

Apache License 2.0: see `LICENSE` and `NOTICE`. Copyright 2026 DotIN13. Third-party code
keeps its own licence (pdf.js, Lucide icons, the Inter and Caveat fonts, and the packages in
each lock file).
