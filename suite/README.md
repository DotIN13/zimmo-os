# The suite

The tests that judge a Zimmo Core (spec §11.4, §12.1 step R1). They start a Core as a program of its
own and reach it only through its doors and the files under its root: `/api/*` as the person with
the login cookie, `/mcp` as agents with signed JSON-RPC, `/frame/…`, the event stream, and the
person's real folders on disk. No test loads a Core's code. They were written to judge the first,
plain Node build and this Rust Core alike; that build is retired, and they run on the Zimmo Core.

Plain Node (22 or newer), `node --test`, no dependencies.

## Run it

Against this project's Core, `target/debug/zimmod` (the default; build it with `cargo build`):

```
cd suite
npm test
```

Against another Core, give the command line that starts it:

```
ZIMMO_CORE_CMD="/path/to/the/core --its --own --flags" npm test
```

One file, or one test by name:

```
node --test test/core.test.mjs
node --test --test-name-pattern="held" test/
```

| Setting | Means | Default |
|---|---|---|
| `ZIMMO_CORE_CMD` | the command line that starts the Core | `<project>/target/debug/zimmod` |
| `ZIMMO_CORE_CWD` | where that command runs | this project's root |
| `ZIMMO_RELAY_CMD` | the stdio relay (`zimmo-mcp`) that `relay.test.mjs` drives | `<project>/target/debug/zimmo-mcp` |
| `ZIMMO_SUITE_INSTALL` | the install tree a Core serves; the suite hands each run a copy of it | this project's root |
| `ZIMMO_SUITE_TMP` | where roots and other scratch folders are made | `/tmp/zsuite` |
| `ZIMMO_SUITE_VERBOSE` | print each Core's own output when it stops | off |

Each test file starts its own Core on a fresh root, stops it and removes the root when its tests
end, also when they fail; a file that is interrupted still kills its Core and removes its folders
as it exits. Nothing is left running and nothing is left in the scratch folder. Files run side by
side; a whole run takes about thirty seconds.

`npm test` runs with a two-minute limit for each test and ends each file when its tests are done, so
a Core that never answers fails a test instead of hanging the run.

## What a Core must provide for the suite

A Core is a program the suite starts and stops. The suite strips every `ZIMMO_*` setting of its own
surroundings and gives the Core exactly these.

**Always**

| Given | The Core must |
|---|---|
| `ZIMMO_ROOT` | keep everything under this folder, fresh and empty at first. The person's files are real files at `<root>/<person id>/…` (ZimmoOS path `/Users/<person id>/…`, spec §4.1). The suite writes and reads them there, as an editor or an agent's own tools would |
| `ZIMMO_PORT=0` | listen on a free port of 127.0.0.1 it picks itself, and write `<root>/.zimmo/core.json` with at least `{ "port": <number> }` once it listens. The suite waits for that file, then for `GET /api/boot` to answer 200 |
| `ZIMMO_INSTALL` | serve this install tree: its `system/` as `/System`, `/lib`, `/art` and in frames, its `shell/` as `/`. It is a copy made for the run, so a Core that wrongly lets `/System` be written cannot harm the real tree |
| `ZIMMO_NO_WORKERS=1` | never start a model, and look for none. Agents made here then have no model, and a task for one waits |
| `ZIMMO_CALLS_PER_SECOND=10000` | allow this many calls a second on one key. The suite calls faster than an agent may. One test restarts the Core without it and expects the Core's own limit, 20 |
| `SIGTERM` | stop: close its backends, save, exit. After five seconds the suite kills its process group |
| a restart on the same root | come back as it was: cursors, files, windows, keys, logins, the frame addresses |

**For some files**

| Given | The Core must | Used by |
|---|---|---|
| `ZIMMO_NET_ALLOW_PRIVATE=1` | let the egress proxy reach this machine and the local network. The suite's "web" is a small server on 127.0.0.1 | `m3` |
| `ZIMMO_NET_HOLD_MS=<ms>` | hold a request at first contact for this long before giving up with `needs_person` (the Core's own: 45 s) | `m3` |
| `ZIMMO_PAGE_WAIT_MS=<ms>` | give a window's page this long to answer an action it carries out (the Core's own: 10 s) | `m3` |
| `ZIMMO_GIT_BASE=<folder>` | publish to and fetch from bare repositories under this folder instead of GitHub: `github.com/a/b` is `<folder>/a/b.git` | `m6`, `can` |

`ZIMMO_CALLS_PER_SECOND`, `ZIMMO_NET_ALLOW_PRIVATE`, `ZIMMO_NET_HOLD_MS` and `ZIMMO_PAGE_WAIT_MS`
are hooks added to the reference build for this suite (one line each, read when the Core starts, in
`core/core.mjs`, `core/net.mjs` and `core/desk.mjs`). The others were there already. There is no
test-only route or tool: everything else goes through the doors a shell and an agent use.

**The doors, as the suite uses them**

- `/api/boot`, `/api/setup`, `/api/login`, `/api/logout`, `/api/mirror`, `/api/state`, `/api/file`,
  `/api/upload`, `/api/call`, `/api/events` with the `zimmo_session` cookie.
- `/api/mirror` is where the suite reads what the reference's tests read from memory: the
  notifications with their `data` (a sign-in's code and capabilities, a first contact's subject),
  the roster with each key's `from`, the windows with `z`, `focus` and each window's `frame`, the
  installed apps, the tasks, and the event cursor.
- `/api/events?cursor=N` replays every kept event after N, then stays open. A screen stands in for a
  window's page by hearing `shell.act` there and answering with `window_report { acted }`.
- `/mcp` with `x-zimmo-key`, `x-zimmo-time`, `x-zimmo-signature` (Ed25519 over
  `<key>.<time>.<sha256 of the body>`); a tool's result is `result.structuredContent`.
- `/frame/<window>.<token>/…`: the app's files, `@file`, `@lib/…`, `@part/…`, `@net/<url>`,
  `backend/…`.
- A backend is started with `ZIMMO_LIB` naming the install tree's `system/lib/backend.mjs`, as in
  the reference.

## What is in it

`lib/` is the harness: `core.mjs` (a Core as a child process), `person.mjs` (the person's doors),
`agent.mjs` (an outside agent with a keypair), `events.mjs` (the event stream, also an async
iterator), `contracts.mjs` (the contracts held against what crosses the doors), `world.mjs` (what
most files start from).

| File | From | Tests |
|---|---|---|
| `core.test.mjs` | the reference's `test/core.test.mjs`, case for case | 22 |
| `log.test.mjs` | `test/log.test.mjs`: the same merges, made through an app with the same schema | 13 |
| `can.test.mjs` | `test/can.test.mjs`: each case of the table shown by the tool that goes through its verb | 67 (13 of them skipped: no door, see below), and 1 more on grants |
| `m3.test.mjs` | `test/m3.test.mjs` | 8 |
| `m4.test.mjs` | `test/m4.test.mjs` | 3 |
| `m6.test.mjs` | `test/m6.test.mjs` | 8 |
| `relay.test.mjs` | `test/relay.test.mjs` | 3 |
| `modes.test.mjs` | the last three cases of `test/agents.test.mjs`, which need no stand-in for Claude | 3 |
| `contracts.test.mjs` | new: the Core's tool list, schemas and refusals against `contracts/` | 10 |
| `doors.test.mjs` | new: first run, login and lock, the mirror, state and frames, files, the event stream | 8 |

Every file ends with one more test, "every event seen fits contracts/events.json".

## The contracts

`../contracts/` holds the contracts as data. The suite does not only read them: it holds them
against the Core under test.

| File | What | How it is proved |
|---|---|---|
| `tools.json` | every tool: name, group, about, verb, who, keyless, later, input schema | every call the suite sends is checked against it first (the tool exists, the input fits, no field the schema does not list); `contracts.test.mjs` compares the Core's own `tools/list` and `session_capabilities` with it |
| `events.json` | every event type with a schema of its payload | every event on the person's stream and in every `event_wait` answer is checked: a type or a field the contract does not list fails the file |
| `errors.json` | every error code, with when, and how codes travel on each door | every error the suite gets must carry a listed code; `contracts.test.mjs` checks the doors' statuses |
| `can-cases.json` | the permission table's cases | `can.test.mjs` runs each case a door can show; each Core also runs all of them against its own `can()` |
| `rules.json` | the permission table itself (the integrator's) | `contracts.test.mjs` works out from it and `tools.json` which tools a key may list |

A test that must send what a contract forbids (an agent asking for the Core's own kind of ask) says
so with `{ offContract: "why" }`.

The contracts were first generated from the reference build (`tools.json`, `can-cases.json`) or
written from its code (`events.json`, `errors.json`); they are now the source, changed by hand with
the Core. To see what no test touches:

```
node tools/coverage.mjs    # which tools, events and error codes no test touches
```

## What is not covered

**Cases of the permission table that no door can show** (skipped in `can.test.mjs`, each with its
reason; they stay in `contracts/can-cases.json` for each Core's own test of `can()`):

| Case | Why |
|---|---|
| scout `file.write` in Documents/Notes by a standing grant | no door gives an agent a standing grant on a folder. That a grant adds reach and ends is shown instead by "a grant that has ended no longer counts" (a publish grant with an end) and "a grant for one task adds reach for that task, and ends with it" (a file sent with a request) |
| scout `share.create` for tasks t1 and t2; planner `share.create` | `share_create` waits for M7 and answers `not_supported` before the table is asked |
| scout `share.link` | no tool makes a link share |
| scout `key.create`, scout `session.unlock` | no tool goes through these verbs |
| monitor `file.read`, `file.write`, `notify.tell`, `log.read` | the monitor acts inside the Core; it has no key and no door |
| core `notify.ask` | the Core has no door to itself |
| scout `made.up` | a door names tools, never verbs |

Two cases are shown through the nearest door, not the verb itself: `session.approve` (the person's
answer to a sign-in sheet, `notify_answer`) and `agent.create` (`chat_fork`).

**Tests of the reference build not carried over**

- `test/agents.test.mjs` (24 of its 27; the three about modes are `modes.test.mjs`) and
  `test/monitor.test.mjs` (6): they put a stand-in for Claude inside the Core's process. What a
  stand-in outside the process has to do is below.
- `test/pages.test.mjs`, `webpage.test.mjs`, `icons.test.mjs`, `models.test.mjs`: unit tests of
  libraries, not of a Core. They stay in the reference build.

**In the carried tests, what a door shows differently**

- `m3`, "addresses on this machine and the local network": the reference tested the function that
  tells private addresses. At the door, IPv4 addresses and `localhost` are refused as private; a
  public IPv4 address goes on to first contact. An IPv6 address written in a URL (`[::1]`) is
  refused too, but as `not_found`: the reference never recognises a bracketed address as an address,
  so its IPv6 rule is reached only through names that resolve to one. A public IPv6 address cannot
  be shown at all for the same reason.
- `log`, "a field's rule is the nearest one declared": the rule is shown by what becomes of two
  changes to one path, not by reading the rule.
- `log`, "undo of one change": the door to undoing one change is the Undo on the tell that follows
  an agent's change. The reference compared the opposite operations themselves; here the state after
  the undo and the file's history line (`replace /items/2/done`) are compared.
- `can`, "capabilities match by name and argument": the hosts are `api.localhost` and patterns over
  it, so nothing touches the network.
- `relay`, "the Core found where the agent really runs": the program's name is checked when the
  Core has found one; the reference's test had the same condition.

**Contracts that are written but that no test touches** (from `node tools/coverage.mjs`)

- Tools never called: `chat_get`, `chat_tool`, `chat_queue`, `chat_stop`, `chat_new`, `chat_rewind`,
  `account_list`, `account_add`, `account_code`, `account_use`, `agent_send` (only refused, on plan
  only), `agent_wait`. `chat_fork` and the three `share_*` tools are only ever refused.
- Events never seen: `shell.accounts`. `shell.chat` is seen only as the item a request leaves in the
  conversation of an agent nothing runs.
- Error codes never returned: `too_large`, `internal`.
- MCP resources (`resources/list`, `resources/read`), `/api/art`, static files of the shell, the
  `@art/` files of a frame, pictures as image content, and `window_get` with `snapshot` or `history`.
- The live link (`/api/live`): `live.test.mjs` is the integrator's, and skips on a Core without one.

## A stand-in for Claude outside the process

`test/agents.test.mjs` replaces the Claude Agent SDK inside the Core with a scripted one
(`test/fake-claude.mjs`), and reads the Core's memory. For the suite, the stand-in has to be a
module with the SDK's shape that the *loader of the SDK* takes instead of the real one: the
reference Core itself, and in the rewrite the sidecar. Then one stand-in serves both builds, and the
sidecar's own code is under test. The script cannot stay a function inside the test: it has to
cross to the Core's side as data, or be driven over a local connection.

`fake/` in this folder is such a stand-in, being built by another builder while this file was
written (`sdk.mjs`, `sidecar.mjs`, `claude.mjs`; its script is a JSON file named by
`ZIMMO_FAKE_SCRIPT`). It is not the Suite builder's and nothing in `test/` uses it yet. The list
below is what the reference's tests ask of any stand-in, to check it against.

What it has to do, from what the 27 tests use:

1. `query({ prompt, options })`: say it started (`system/init` with the session id, model and
   permission mode); read each message from `prompt` and say it was read (the `user` replay with its
   id: the Core ties a task to the turn that read its message); run the script; end the turn with a
   `result` (success with the last words and a cost; `error_during_execution` when interrupted;
   another subtype on a failure); end the stream with words on stderr when the process "dies".
2. A message that arrives during a turn is kept and read at the turn's next step (steering).
3. Words and thinking as stream events and whole `assistant` messages; a tool call as `tool_use`,
   then the `PreToolUse` hooks the Core gave (a deny is an error result), then `canUseTool` when the
   mode asks (honouring allow with a changed input, deny with its words, and an abort on Stop), then
   the tool's work, the `PostToolUse` hooks, and the `tool_result`. In the reference's tests the
   tool's work is a function of the test that writes real files under the root; a stand-in outside
   has to do that work itself from its script, or hand it back to the suite.
4. The controls, recorded so a test can ask what was called: `interrupt`, `setModel`,
   `setPermissionMode`, `applyFlagSettings`, `close`; and the lists `supportedModels`,
   `supportedCommands`, `getContextUsage`.
5. Sessions: `options.resume` continues one; an unknown id fails as the real one does;
   `getSessionMessages` and `forkSession(id, { upToMessageId })` for going back and forking.
6. Tell the suite the options each session was started with: `cwd`, `permissionMode`, `model`,
   `settingSources`, `sandbox` (enabled, the folders it may write and may not read),
   `systemPrompt.append`, the account's environment, `resume`.
7. Limits: a `rate_limit_event` from the session, for "a limit that is near is said once".

And beside the module:

- A stand-in `claude` program (`ZIMMO_CLAUDE_PATH`, which the reference already reads) that answers
  `claude auth status` as signed in, plays the sign-in flow for `account_add` and `account_code`,
  and for the monitor speaks its line protocol (`-p --input-format stream-json`). The stand-in in
  `test/monitor.test.mjs` is already such a program.
- A stand-in for the API's `/v1/models` (`ANTHROPIC_BASE_URL`), for the API-key account's picker.
- The Core started without `ZIMMO_NO_WORKERS`, and a setting for how soon a cut turn is taken up
  again after a start (the tests set 20 ms in memory).
- What the tests read from memory has doors already: the conversation (`chat_get`, `chat_tool`),
  the roster's `state`, tasks (`task_get`), banners (`shell.notification` with `banner: true` on the
  stream), accounts and models (`account_list`, the mirror's `providers`).
- Three things have no door and would stay in each Core's own tests: "a desktop made before agents
  had a default is wired once" (it edits the Core's saved list of agents by hand), and in the
  monitor's file the count of calls it has gathered and a call handed to it directly.
