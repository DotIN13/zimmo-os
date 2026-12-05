# ZimmoOS

A desktop that people and agents share as equals. Every window is an app holding state an agent
can read, so an agent knows what a window is doing without looking at pixels, and changes it with
exact calls over MCP. People use the same windows by hand. Every change, from either side, lands in
one place, shows live, and carries the name of whoever made it.

This is the **browser build** of the spec in [docs/SPEC.md](docs/SPEC.md) (v0.5): the shell, the
Zimmo Core, the built-in apps and the MCP door. Plain Node 22+ and plain browser modules, no build
step, and one dependency: the Claude Agent SDK, which runs the agents you make here
(`npm install`; without it everything else works, and agents come in from outside over MCP).

In the spec's words this repository is the **reference build** (§11.6): what the designs were
proved on, and the bar a rewrite must pass. The stack planned for that rewrite (a Rust Core on Loro
and SQLite, a Solid 2.0 shell in Tauri) is in §11.5, and its order in §12.1.

## Run it

```sh
npm run demo        # the example desktop, on http://localhost:4610: log in as Ana, password "zimmo"
npm run scout       # in a second terminal: an example agent signs in and works; approve it in the sheet
npm start           # your own desktop, kept in ~/Zimmo (first run asks for a name and a password)
npm run dev         # the same, restarting itself when the Core's code changes
npm test            # 181 checks: the permission table, the merge rules, the Core over its real doors, agents with a stand-in model
```

`ZIMMO_ROOT` is where the files live, `ZIMMO_PORT` the port (4610). The demo keeps its files in
`./.demo-root`; delete that folder to start the example again.

### Bring an agent

Any MCP client comes in through the relay, which holds the agent's keypair and signs its calls:

```sh
claude mcp add zimmo -- node /path/to/zimmoos/bin/zimmo-mcp.mjs     # ZIMMO_ROOT=… for the demo's root
```

The agent calls `session_login` with a name, a purpose and the capabilities it wants; a sheet opens
on the desktop with where the program really runs and a four-letter code; `session_wait` returns
its key once you approve. The same keypair is remembered, so it signs in again without a sheet as
long as it asks for no more than before.

An agent you make here needs no outside program: it is a Claude Code session the Core keeps and
talks to. Pick it in the composer (the chip at the left, which also has New agent), set how it
works (ask first, edit freely, plan only, auto) and what it runs on (model, effort, account), and
type. The conversation opens above the composer. While it works, Enter steers it and ⌘Enter queues
a message for after. [docs/AGENTS.md](docs/AGENTS.md) has the whole of it, and how it compares with
Decks.

Agents spend a Claude account: the one `claude` is signed in with on this computer, or one you sign
in from the composer's model menu (Accounts…). Every message is a real model call.

## How it is put together

```
 person ──► shell (trusted chrome) + one sandboxed frame per window ──┐
                                                                       ├──► Zimmo Core ──► real files · a log per file
 agents ──► MCP: zimmo-mcp relay (stdio) or loopback HTTP, signed ─────┘      ├─ can(): one permission table
                                                                              ├─ tasks, Stop, Undo
                                                                              ├─ asks, tells, standing grants
                                                                              ├─ events with durable cursors
                                                                              └─ the call log
```

| Folder | What is in it |
|---|---|
| `core/` | The Core, one Node process. `core.mjs` is its spine: `commit`, the one way any change reaches a file. `store.mjs` the files and their logs, `patch.mjs` and `schema.mjs` operations and merge rules, `can.mjs` with `rules.json` the permission table, `sessions.mjs` people, agents and keys, `desk.mjs` windows and holds, `tasks.mjs` Stop and Undo, `notices.mjs` asks and grants, `tools.mjs` every call, `mcp.mjs` and `server.mjs` the doors, `net.mjs` the egress proxy, `parts.mjs`, `publish.mjs` (git), `backends.mjs`, `seed.mjs` the example. Agents the Core runs: `claude.mjs` (the program, accounts), `models.mjs` (what an account may run: the session's list, the API's own for an API key, and the name each model is asked for with), `session.mjs` (one Claude Code process per agent: its reach, its asks), `chats.mjs` (the conversation: transcript, turns, queue, Stop), `monitor.mjs` (one Haiku process that writes each task's progress) |
| `shell/` | The person's page: login, menu bar, windows, sticker widgets, dock, the composer and the conversation above it (`js/chat.js`), Notification Center, the sign-in and batch sheets, the roster, Agent work, the workspaces overview, phone mode. The glass is one material in `shell.css` (`.glass`: tint, rim light, lift) with refraction added by `js/glass.js` where the browser can; motion is spring curves and "leaving" animations (`leave()` in `js/ui.js`) |
| `system/apps/` | The built-in apps, each a package (manifest, schema with merge rules, actions, page): Sticker, Page (`.jui` stateful pages), Notes, Photos, Canvas (`.pen`), Web page (`.html`), Folders, Settings |
| `system/lib/` | `zimmo.js`, the bridge every frame uses (`zimmo.expose`, `change`, `onChange`, `action`, `onAction`; it also sends `fetch` through the proxy); `page.js`, the catalog `zimmo/basic@1`; `backend.mjs`, for an app's backend; fonts and icons |
| `bin/zimmo-mcp.mjs` | The relay: MCP over stdio to the agent, signed calls to the Core |
| `tools/icons.mjs` | Draws the app icons (`system/art/icon-*.png`): each a small scene of glass pieces composed in Chrome and saved with a clear background. Edit a scene and run it again |
| `scripts/` | `scout.mjs`, the example agent; `agent-client.mjs`, a small MCP client |
| `test/` | `can.cases.json` is the conformance suite for the permission table; `log.test.mjs` the merge rules; `core.test.mjs` and `relay.test.mjs` run a real Core and come in through MCP; `agents.test.mjs` runs whole conversations against `fake-claude.mjs`, a stand-in for the SDK, so no model is called; `monitor.test.mjs` does the same for the monitor |

Things worth knowing before changing it:

- **The Core is the only store.** A frame keeps nothing: it asks for changes and mirrors what comes
  back, so a closed or unloaded window still takes changes.
- **A file's revision is its place in its log** (`<root>/.zimmo/log/<id>.jsonl`). The file on disk
  is the latest state written out; an edit made outside becomes an operation credited to "disk".
- **Every field declares its merge rule** in the app's schema (`"x-merge": "path" | "last" | "text" |
  "reject"`). A change on an old revision is rebased by those rules; only a true clash is
  `stale_rev`.
- **Every call goes through `can(actor, verb, resource)`**, which reads only `rules.json`.
- **Actions are data.** An app's `actions.json` lists each action as operations with holes for the
  input (`{name}`, `{$find:id}` for an item by id in a tree, `each` to repeat per key), so the Core
  can run `window_act` and `app_call` on a window whose page is not loaded. An action marked `page`
  is carried out by the window's page instead, and the Core commits its answer as the caller.
- **Agents made here are Claude Code sessions with a fence.** Zimmo (and Scout and Echo in the
  example) run on Sonnet from the start. An agent's own file tools are checked against the
  permission table by a hook, its shell runs in the system sandbox and writes only where the agent
  may, and a file it writes is taken into the log as its change (`core.takeIn`), so Undo on the task
  takes it back. Its mode decides how much it asks first (`can.mjs`, `inMode`).
- **A message is a task, and a task belongs to the turn that read its message.** The process says
  when it has read each message (`replay-user-messages`); that is how a message sent mid-turn ends
  with the turn it steered, and one sent as the turn was ending gets a turn of its own.
- **The monitor narrates.** One Haiku process with no tools is shown each agent's calls and writes
  the steps in the task feed. It is let go after three idle minutes.
- **Desktop icons can be moved.** Drag one and it stays there: its place is kept in `Shell.shell` under
  `desktop.places`, by the file's name, set with the `desktop_arrange` tool (spec §5.1). An agent
  with "Change the desktop's look" can arrange icons too; View → Tidy Desktop Icons puts them back in
  the grid. A renamed file keeps its place; one moved off the Desktop or trashed gives it up.
- **Corners are one number.** `--r` in `shell.css` is a window's corner radius; sheets, cards, menus,
  the dock and buttons derive theirs from it, and the apps' pages get it as `--z-r`. Settings has
  Corners: tight (8 px), soft (12, the default) and round (22, with pill buttons).
- **The top 40 px of a window is the drag strip**, except its last 130 px: an app's control there
  cannot be pressed. [docs/APPS-QA.md](docs/APPS-QA.md) has this rule and what each app does and
  does not offer, from a pass through every main function by hand.
- **Look at it in real Chrome.** Playwright's default headless browser draws glass over frames
  wrongly; use `chromium.launch({ channel: "chrome" })` when checking the shell's look.
- **To put it on other devices**, run it behind a proxy you trust (`tailscale serve`) with
  `ZIMMO_ALLOW_HOSTS=<that host>`. The MCP door stays local: it refuses anything that came through a proxy.

## What is built, and what is not yet

Built, by the spec's roadmap:

| | |
|---|---|
| **M1 core** | The log with revisions and merge rules; a task on every change; Stop and Undo task (and undo of one change); capabilities and `can()` with its conformance cases; sticker and stateful-page apps; login; agent keys bound to keypairs, signed calls; the call log |
| **M2 asks and events** | Notification Center, trusted-chrome sheets with the security image, standing grants ("allow for this task"), the batch sheet, Do Not Disturb; `ui.action`; the focus hold ("Scout has 3 changes · Show · Apply", "let Scout edit live here"); events with durable cursors |
| **M3 pages, images, proxy** | The egress proxy (`core/net.mjs`): a frame reaches the web only through its own `@net/` address, where the Core checks the window's switch, the app's `net:` capability and that the address is public, asks on first contact when an agent wrote the code, and logs every request. Plain `.html` pages with click, fill and select carried out by the page. Picture editing (crop, resize, rotate, draw, text, filters) by hand and by action, with versions. Snapshots as text and as a picture the page draws of itself |
| **M4 canvas** | The pen canvas app: `.pen` documents drawn with the browser's own layout; insert, update, move and delete by id, at any depth |
| **M5 composer, agents, monitor** | The composer with its agent, mode and model chips, commands, files sent along and voice; conversations with agents the Core runs (Claude Code sessions: steer, queue, Stop, asks, questions, plans, go back, fork, accounts, limits); agent to agent; the monitor, a model that writes the task feed; New agent and the roster; workspaces and the overview; phone mode; the shell as state (`Shell.shell`) with menu bar and desktop slots |
| **M6 apps from git, backends** | Every commit of an installed app kept side by side; files bound to a commit, "Update app", rollback; parts agents write for stateful pages; `app_publish` (secret scan, the person's press, a commit that says who wrote it) and `app_fetch` by commit, through git; backends as the app's own actor with its own key, in a macOS sandbox, started by `fetch("backend/…")`; jobs with a wall-time budget |
| Also | Notes with merging text, the folder browser with "made by agents", `app_write` with capabilities cut to the author's, drafts, the Trash, search |

Not built yet, and said so by the Core itself (`session_capabilities` marks each `supported: false`
with its milestone; calling one answers `not_supported`):

| | |
|---|---|
| **M7 to M9** | Sharing and the web Core (`share_*`), roles, annotations, presence and guests; the native Rust shell and Core; end-to-end encryption |
| Left in M3 | A backend's own web access (backends have no network but this machine); secrets granted by name (`secret:`); a picture snapshot needs a screen with the window's page loaded |
| Left in M6 | WebAssembly migrations; catalogs for finding apps; promoting a part to a shared catalog; CPU and memory budgets (wall time only); "verified" for signed commits. **Publishing to GitHub itself has never been run**: the code calls `gh repo create --public` and `git push`, and was tested only against local git repositories (`ZIMMO_GIT_BASE`) |
| Smaller | One account per machine; password login only (no passkey or Touch ID); shortcuts are fixed, not rebindable; log thinning after 30 days; on the phone the composer sends to an agent but has no conversation panel; `desktop.widgets` in `Shell.shell` is not kept (widgets are windows); the text merge is splice transformation, standing in for a CRDT; where an agent runs is found from its loopback port (`lsof`), not a Unix socket; built-in apps are not bound by commit, they move with the system |

Two asks in the example desktop are samples: "Post the itinerary to Mastodon?" (posting through the
Core is not a thing yet) and the seeded "first contact with api.carris.pt". Answering them records
the answer and does nothing else. Real first-contact asks come from the proxy.

## Credits

Inter and Caveat (SIL Open Font Licence) and Lucide icons (ISC) are included in `system/lib/`.
