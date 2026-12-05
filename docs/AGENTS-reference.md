# Agents in ZimmoOS

How the agents the person makes here are run, what the person can do with them, and how that
compares with Decks, whose agent side this was built to match (inventory of 2026-12-03).

## The shape of it

```
 composer ──► task_create ──► chats.mjs ──► session.mjs ──► Claude Agent SDK ──► a Claude Code process
   who, mode, model           the conversation   one process per agent              its own tools, sandboxed
   the conversation panel     turns, queue, Stop its reach, its asks                + the zimmo tools (MCP relay)
                                                                                          │
 task feed ◄── tasks.narrate ◄── monitor.mjs: one Haiku process ◄── every call an agent makes ┘
```

- **An agent the Core runs is a normal Claude Code agent**, kept as one long-lived session
  (`core/session.mjs`) and continued by its session id across idle hours, a change of model and a
  restart of the Core. It has Claude Code's own tools (Read, Write, Edit, Bash, WebFetch, WebSearch,
  Task, TodoWrite, AskUserQuestion, plan mode) and the zimmo tools, through which it opens windows
  and changes what the person sees.
- **Its reach is its capabilities.** A hook checks every file tool against the same permission table
  as every other door of the Core (`core.reach`); its shell runs in the system sandbox and can
  write only in the folders it may write, and cannot read the Core's own folder (keys, logs). A
  file it writes itself is taken into the Core's log as its change, under the task, so it is shown
  live and undone with the task (`core.takeIn`).
- **The monitor** (`core/monitor.mjs`) is one background Haiku process with no tools. It is shown
  the calls each agent makes and writes one short line per batch as a step of the task: the
  progress in the task feed. Agents do not narrate.
- **An agent from outside** (its own program, signed in over MCP) has the same conversation,
  modes and task feed; what it says through `notify_send` shows in its conversation.
- **Accounts** (`core/claude.mjs`): the login the Core's own environment carries ("Signed in on this
  computer"), and any number signed in from ZimmoOS, each a folder of Claude's own configuration
  under `<root>/.zimmo/claude/`. Each agent can spend its own.

The SDK (`@anthropic-ai/claude-agent-sdk`) is ZimmoOS's one dependency. Without it, or without the
`claude` program it brings, everything else runs and agents made here wait for an outside program.

## Modes

How much an agent does before asking. The words are Decks's.

| Mode | The agent's own tools (Claude Code) | The zimmo tools (the Core) |
|---|---|---|
| **Ask first** | each write, edit and command asks: Allow, Always allow, Deny | the first change in a task asks once, "Let Zimmo make changes for …?"; its own folder needs no asking |
| **Edit freely** (default) | file edits in its folders go ahead; commands run in the sandbox without asking | what its capabilities reach |
| **Plan only** | it reads and writes a plan; the plan is shown whole with Go ahead, Keep planning, Change it. Go ahead moves it to edit freely | every change is refused with `plan_only` |
| **Auto** | Claude Code's auto mode; its folders are the whole home | it reaches the whole home without asking; `/System` and parts the person locked stay closed |

The Core's half is in `core/can.mjs` (`inMode`), so it holds for agents from outside as well.

## Against Decks

| # | Decks | ZimmoOS |
|---|---|---|
| 1 | Runtimes: Claude, pi, opencode, opencode2, antigravity, outside | **Claude and outside.** The other four are not built: one runtime, done fully |
| 2 | Add, remove, reset, focus an agent | New agent (composer or roster), Retire, New conversation (`/new`, `chat_new`). Only the person makes agents (spec §6.4), so an agent cannot create one |
| 3 | Send a message; one long-lived SDK session per agent, streaming input | The same (`chats.say` → `session.push`) |
| 4 | Enter steers a running turn, ⌘Enter queues; queue add, remove, send, release; held after Stop; kept across restarts | The same (`chat_queue`). A task belongs to the turn that reads its message, known from the process's own read receipts |
| 5 | Stop | The same (`chat_stop`, and the roster's Stop) |
| 6 | Modes manual, acceptEdits, plan, auto; live change | The same four, live (`setPermissionMode`), and enforced by the Core for its own tools too. New agents start on edit freely, not auto |
| 7 | Model picker from `supportedModels()`, live `setModel`, a notice on change. An API-key account is also asked directly (`GET /v1/models`, its own key, kept ten minutes) and that list is laid over the session's; a wanted model is settled onto the name the login lists it under (`claude-fable-5-2` → `claude-fable-5-2[1m]` on a key) | The same, rule for rule (`core/models.mjs`, with Decks's own test cases). Each account keeps its own list; an API key's picker has the API's list even before a session has run |
| 8 | Thinking off to max; low to max map to effort | Effort: the model's own, low, medium, high, higher (xhigh), max; live (`applyFlagSettings`). No "off" and "minimal": they changed nothing for Claude in Decks either |
| 9 | Accounts: subscription and API key, signed in from the app, chosen per agent; five-hour reading | The same (`account_add`, `account_code`, `account_use`). The reading shown is the last limit Claude reported, not polled every half hour |
| 10 | Limits: a warning once per window, a plain line when refused | The same (`chats.limit`) |
| 11 | Context ring (amber past 70%, red past 85%), usage after each turn, `/cost` | The same. Cost is the session's `total_cost_usd` from each turn's result |
| 12 | `/compact`, "Compacted the conversation." | The same |
| 13 | Slash menu; own commands and the session's | The same. Own: `/status /cost /compact /new /login /logout /help` |
| 14 | `@name` to another agent; files as `@path` pills, dropped or picked | The same. A file is uploaded to `~/Documents/Sent to agents`, or a Desktop icon is dropped on the composer; the agent may read it for that task |
| 15 | Voice (browser or server), scribble | Voice with the browser's own recogniser. Not built: server speech-to-text, Pencil scribble |
| 16 | Drafts kept per agent | The same |
| 17 | Transcript: user, assistant with thinking and streaming, tools with state and full output on demand, notices; last 100, earlier by page | The same, plus asks as items |
| 18 | Rewind, fork | The same (`chat_rewind`, `chat_fork`). Files changed since are left; Undo on a task takes those back |
| 19 | The agent names itself, draws its avatar, sets tags | Not built, on purpose: the person names agents (spec §6.4) |
| 20 | Agent to agent: send, queue, wait, create, inbox, news | `agent_list`, `agent_send` (with `reply`), `agent_wait`; events serve as inbox and news. No create (see 2) |
| | A dead process starts again on the same session at the next message | The same |
| | A stale session starts fresh; a login being refreshed is retried | The same |
| | Turns cut by a restart are resumed with a note | The same (`chats.wake`), not twice within three minutes |
| | Permission asks: yes or no, no "always" | Allow, Always allow (when Claude offers a rule), Deny |
| | AskUserQuestion: one question at a time, with "other" | The same, with several choices at once where the question allows |
| | ExitPlanMode: a generic confirm, the plan not shown | The plan shown whole, with its own three answers |
| | No background model | The monitor (Haiku) writes each task's progress |

## Not done, and why it matters

- **No API-key account has been used here.** The API's answer is read by Decks's own test cases,
  and the real API was reached with a made-up key (refused with 401, as it should be); the key of
  a real account, read from its `.claude.json` or the keychain, has not been tried.
- **A sign-in has not been carried through to the end here.** `account_add` starts Claude's real
  sign-in for both kinds and returns its address, and a wrong code is refused and cleaned up
  (after Claude's own 60 seconds); finishing one needs a person at a browser.
- **A subagent's own steps are not shown.** A helper the agent starts (Task) shows as one tool line,
  as in Decks.
- **The sandbox is the one Claude Code provides.** It was tried on macOS only. Commands may not
  run outside it (`allowUnsandboxedCommands: false`); what happens on a machine where the sandbox
  is not available has not been tried.
- **Sessions are stored by Claude Code** under the account's folder. Forgetting an account removes
  the conversations it held; an agent then starts fresh, with a notice.
