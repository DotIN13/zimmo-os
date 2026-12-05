# Building the rewrite

This project is the rewrite of ZimmoOS on the stack of the spec (`docs/SPEC.md`, §11.5, §11.6,
§12.1). The person's instruction: **"build to the finish of the spec"**, production grade, not a
demo. Everyone who builds a part of it reads this file first.

## The two builds

- **The reference build** is `/Users/dotin13/Documents/DotGit/dotty-project/zimmo-reference` (plain Node,
  plain browser modules). It works, its 225 tests pass, and it is the definition of behaviour until
  this project passes the same suites. Read it; do not change it unless your brief says so.
- **The rewrite** is this folder. It changes materials, not the design: one Core that owns every
  change, one permission table, sandboxed frames, state an agent can read, actions as data, a task on
  every change, the monitor.

## Layout, and who owns what

```
contracts/          JSON Schema for tools, events, manifests, state; rules.json (the permission table)   integrator
crates/zimmo-doc    a file as a Loro document: JSON state, patches, merging                                integrator
crates/zimmo-core   the Core (store, permission, tasks, desk, notices, tools, doors)                       integrator, then Core builders
crates/zimmod       the Core as a program                                                                  integrator
crates/zimmo-pen    the pen engine (Rust, built to WebAssembly for the Canvas app)                         Canvas builder
src/shell           the shell: Solid 2.0, TypeScript, Vite. Builds into /shell                             Shell builder
src/apps/<name>     a built-in app's source (TypeScript, Vite). Builds into system/apps/<name>.app         its app builder
src/sidecar         the agent sidecar: the Claude Agent SDK driven for the Core                            Agents builder
suite/              the suites that drive a Core through its doors                                         Suite builder
system/             what a Core serves as /System: lib/ (the bridge), art/, apps/*.app
shell/              the built shell (not in git)
src-tauri/          the native app                                                                         later
trials/             the two trials of §11.5 (done: Loro; the system web view)
```

Stay inside what you own. If you need a change in someone else's part, write it in your report
(what, where, why) instead of making it. Each package under `src/` and `suite/` has its own
`package.json` and its own `node_modules`: never run `npm install` at the project root, and never in
another builder's package.

## One install tree for every Core

A Core serves an **install tree**: `<install>/shell/` (the shell, at `/` and `/shell/…`) and
`<install>/system/` (`/System/…`, `/lib/…`, `/art/…`, and each window's frame). This project's root
is such a tree. The reference Core serves it when told to:

```
cd /Users/dotin13/Documents/DotGit/dotty-project/zimmo-reference
ZIMMO_INSTALL=/Users/dotin13/Documents/DotGit/dotty-project/zimmo-os \
ZIMMO_ROOT=/tmp/<yours>/root ZIMMO_PORT=<yours> ZIMMO_NO_WORKERS=1 node core/server.mjs --demo
```

`--demo` on an empty root makes the example desktop: log in as Ana, password `zimmo`.
`ZIMMO_NO_WORKERS=1` keeps the agents from starting real models (every message to an agent is a
real model call on the person's account: never send one unless your brief is about agents, and then
only on Haiku). So the new shell and the new apps run on the reference Core today, and on the Rust
Core when it is ready, without changing: **the doors do not change**.

## The doors (unchanged from the reference)

- `/api/boot`, `/api/setup`, `/api/login`, `/api/logout`, `/api/mirror`, `/api/state`, `/api/file`,
  `/api/upload`, `/api/call` (`{ tool, input }` → `{ ok, result } | { ok: false, error }`),
  `/api/events` (server-sent events), `/api/art`: the person, behind the login cookie.
  Read `core/server.mjs` in the reference for each.
- `/frame/<window>.<token>/…`: one window's app in its sandboxed frame, with `@file`, `@lib/…`,
  `@art/…`, `@part/…`, `@net/…` (the egress proxy) and `backend/…`.
- `/mcp`: agents, JSON-RPC signed with an Ed25519 key (`bin/zimmo-mcp.mjs` is the stdio relay).
- The bridge an app speaks is `system/lib/zimmo.js`; the shell's side of it is
  `shell/js/frames.js` and `shell/js/host-calls.js` in the reference.
- New in the rewrite, added by the integrator: `/api/live`, a WebSocket carrying events, tool
  calls as requests and the document sync protocol. Until it exists, use the doors above.

## Rules for everything that is built

- **Production grade.** Every main function works, is tested, and is checked in a real browser.
  No stubs, no "TODO later" behind a button that shows.
- **ZimmoOS stands alone.** Where Decks has solved the same thing, borrow the code: take it in,
  move it to this stack, own it here. Decks's source is
  `/Users/dotin13/Documents/DotGit/dotty-programs/decks` (read only). No dependency on Decks.
- **Words on screen**: plain and short. No middle dots (" · "), no ALL CAPS, no em dashes.
- **Look**: the latest macOS (Liquid Glass), minimal. Windows have a 12 px corner; no large radii,
  no pills. Not the "Claude look" (no cream, terracotta or serif). Keep what the reference draws:
  it was tuned with the person over many rounds.
- **Code files are stories**: one subject per file, functions ordered by meaning, a comment at
  the head saying what the file is. Up to about 1,000 lines a file is fine.
- **Git**: this folder is a git repository with nothing committed. Do not commit, do not push, do
  not make branches or worktrees. Commits are made only when the person asks.
- **Never** `sed -i` or rename-save a file another program may be watching; edit in place.

## Checking your work

- Unit tests where logic can be tested alone (`node --test`, `cargo test`).
- A real browser for anything on screen: Playwright from `$DECKS_APP_DIR` with
  `chromium.launch({ channel: "chrome" })` (write your script into that folder as a dot file, run
  it there, delete it). Look at the screenshots you take: a script that passes says less than a
  picture that is wrong.
- Scratch servers only on your own ports with a root under `/tmp/<yours>/`. **Never** port 4610
  and never the reference's `.demo-root`: the person is using those. Stop every server you start
  before you report.
- Rust: `export PATH="$HOME/.cargo/bin:$PATH"`. One shared `target/` at the project root; a build
  may wait on another's lock, that is fine. Watch the disk: it has about 18 GB free. Do not start
  a second target folder.
- The machine is shared by several builders: no more than one heavy job (a release build, a
  browser run) at a time each.

## Reporting

End with a report the integrator can act on: what is built and where; how each main function was
checked (test names, what you saw in the browser); what is not done or not checked, plainly; what
you need changed in a part you do not own. A report is read as a claim to verify, so say only what
you ran.

## The Rust Core: how its code is laid out (for anyone porting a part of it)

`crates/zimmo-core` is a port of the reference build's `core/*.mjs`, part for part, onto Loro
(`crates/zimmo-doc`) and SQLite. The spine is written and answers on the doors; read these before
writing a line: `src/core.rs`, `src/tasks.rs`, `src/notices.rs`, `src/sessions.rs`,
`src/tools/mod.rs`, `src/tools/files.rs`. They show every pattern below.

- **One state, one lock.** `Core` holds `Inner` behind one mutex. Every part of the Core is more
  methods on the same `Inner`, in its own file, named with the part's prefix: `tasks_create`,
  `notices_send`, `sessions_verify`, `desk_windows_of`. A part's own data is a struct that is a
  field of `Inner` (`inner.desk`, `inner.agents`, `inner.packages`, `inner.backends`, `inner.net`:
  these are declared, empty, for you to fill). This mirrors the reference, where every part reaches
  the others through `this.core`.
- **Nothing waits inside the lock.** A sync tool runs start to finish inside it. Anything that
  waits (the person, an event, a child process, the network) is a `Waits` tool or a deferred job:
  it takes the lock with `core.with(|inner| …)` only for the moments it reads or changes state.
  `core.wait_for(ms, |inner| …)` waits for a condition and is woken by `inner.wake.notify_waiters()`;
  `inner.defer(|core| Box::pin(async move { … }))` starts work that is not waited for.
- **Records are JSON, in the shape the doors return them.** A task, a notification, an agent, a
  key, a window is a `serde_json::Value` object, read with the `Rec` helpers in `util.rs`
  (`v.s("id")`, `v.i("rev")`, `v.b("stopped")`, `v.list("steps")`) and kept one row each through
  `db::Table` (`put`, `save`, `remove`). A field the reference leaves out when it is undefined is
  left out here too; one it sets to `null` is `null` here. Small single values go in `db.put(name,
  value)`. Never write a whole list to one file on each change (spec §4.3).
- **Tools.** What a tool is (its words, verb, input schema) comes from `contracts/tools.json`.
  A part binds each of its tools to code in a `pub fn bind(r: &mut Registry)` in its own file
  (already called from `tools/mod.rs` for `desk`, `agents`, `packages`, `backends`), and takes the
  tool's name out of `src/tools/missing.txt` (a test checks the list). Sync tools:
  `fn(&mut Inner, &Actor, &Value, &Ctx) -> ZResult<Value>`; tools that wait:
  `fn(Arc<Core>, Option<Actor>, Value, Ctx) -> Waiting`.
- **Every change to a file goes through `inner.commit(…)`**, every new file through
  `inner.create_file(…)`, every read of a file's state through `inner.open(…)` or
  `inner.read_state(…)`; permission through `inner.must(actor, verb, &Resource::…)`. Events are
  `inner.emit("type", json!({ … }))`, with the same fields the reference emits
  (`contracts/events.json`).
- **Errors** are `ZError::new(code, message)` with the reference's code and its words
  (`contracts/errors.json`), `.with("key", value)` for what the code carries.
- **Same behaviour, same words.** Port each function with its comment. Keep messages, field names
  and their order as the reference has them: the shell and the suites read them. Where the
  reference is wrong or racy, fix it and say so in your report; do not port a bug on purpose.
- **Compiling together.** Several people work in this crate at once. Add a dependency with
  `cargo add -p zimmo-core <crate>` (never hand-edit another's lines in Cargo.toml). If `cargo
  check` fails in a file you do not own, someone is mid-edit: wait a minute and run it again; do not
  touch their file. Keep your own files compiling at every save you can. Do not change the spine
  files named above, `http.rs`, `mcp.rs`, `store.rs`, `apps.rs`, `db.rs`, `events.rs`, `can.rs`:
  if you need something there, a small `pub fn` added at the end of the right file is fine when it
  cannot wait (say so in your report); a change to what is there is asked for in your report.
- **The bar.** `cd suite && ZIMMO_CORE_CMD=<project>/target/debug/zimmod npm test` runs the door
  suite against this Core (and with no `ZIMMO_CORE_CMD`, against the reference). Your part is done
  when its suite tests pass on both, `cargo test -p zimmo-core` passes, and `cargo build -p zimmod`
  has no warnings from your files.
