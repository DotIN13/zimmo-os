# The sidecar protocol

How the Rust Core runs the agents the person makes (spec §6.7, §11.5). The Claude Agent SDK is
TypeScript, so a small TypeScript program, the **sidecar** (`src/sidecar/`), drives it. The Core
starts the sidecar and speaks to it over the sidecar's stdin and stdout.

**The sidecar only drives.** A conversation (its transcript, turns, queue, tasks), every answer
to "may this tool run", "may this file be reached", and what happens after a file was written are
the Core's (`crates/zimmo-core/src/agents/`). The sidecar holds nothing the Core does not also
have: its only state is the SDK's live objects, keyed by names the Core chose. Another provider
later is another program speaking this protocol.

## The line

- One sidecar process serves the whole Core. The Core starts it at the first need: the command
  line in `ZIMMO_SIDECAR_CMD`, else `node <install>/src/sidecar/main.ts`. Its working folder is
  `<root>/.zimmo`.
- Newline-delimited JSON, UTF-8: one object a line, in both directions. The sidecar's stdout
  carries nothing else; its stderr is its own log, of which the Core keeps the last words.
- The sidecar's first line is `{ "ev": "ready", "protocol": 1, "sdk": true }` (`sdk` false: the
  SDK is not installed; `open` will then fail and say so).
- **When the Core's end of stdin closes, the sidecar closes every session and exits.** So a Core
  that dies takes its agents with it. On a clean stop the Core closes stdin, waits a moment, then
  kills the process.
- **When the sidecar dies**, every session it held has ended: the Core closes each (a running
  turn fails with a line in the conversation, as when one Claude process dies) and starts a new
  sidecar at the next need. Each conversation is then continued by its session id (`resume` in
  `open`), which the Core keeps on the agent.

## Requests: the Core asks, the sidecar answers

Every request has an `id` the Core made up; the answer names it in `re`.

```
→ { "id": "c7", "do": "<verb>", … }
← { "re": "c7", "ok": true, … }        or        ← { "re": "c7", "ok": false, "error": "why, in words" }
```

A `session` is a name the Core chose for one opened session (`"zimmo#3"`); it is never reused.

| `do` | With | Answer | What the sidecar does |
|---|---|---|---|
| `open` | `session`, `options` (below) | `{}` | starts one SDK session (`query`) fed by this session's messages |
| `push` | `session`, `uuid`, `text`, `sessionId` | `{}` | hands the session a user message; it is read at its next step, and a `read` event with the same `uuid` says when |
| `interrupt` | `session` | `{}` | drops messages not yet read, then interrupts the turn |
| `set_model` | `session`, `model` | `{}` | `setModel` on the live session |
| `set_mode` | `session`, `mode` (`ask`, `edit`, `plan`, `auto`) | `{}` | `setPermissionMode`, in the provider's own word |
| `set_effort` | `session`, `effort` (`low` … `max`) | `{}` | `applyFlagSettings({ effortLevel })` |
| `close` | `session` | `{}` | lets the process go; the conversation stays with the provider under its session id |
| `models` | `session` | `{ models: [{ value, resolvedModel?, displayName, description, supportsEffort?, supportedEffortLevels? }] }` | what this login may run |
| `commands` | `session` | `{ commands: [{ name, description, argumentHint?, aliases? }] }` | the session's slash commands |
| `usage` | `session` | `{ used, max }` | how full the conversation's window is |
| `messages` | `env`, `sessionId`, `dir` | `{ uuids: [ … ] }` | the uuids of a stored session's messages, in order |
| `fork` | `env`, `sessionId`, `dir`, `upTo` | `{ sessionId }` | a copy of a stored session that ends with the message `upTo` |

`options` of `open`, all decided by the Core:

```
{
  "cwd": "/…/Agents/zimmo",              the agent's own folder
  "dirs": ["/…/Desktop"],                the other folders it may reach
  "env": { … },                          the environment of the account it spends
  "executable": "/…/claude",             the provider's program, when the Core found one
  "model": "sonnet", "effort": "high",   left out for the provider's own (the Core leaves the model out for
                                         "default"; `set_model` with "default" goes back to it)
  "mode": "edit",                        ask | edit | plan | auto
  "resume": "<session id>",              the conversation to continue, when there is one
  "append": "You are Zimmo, …",          added to the provider's own system prompt
  "relay": { "command": "/…/zimmo-mcp", "args": [], "env": { "ZIMMO_KEY_FILE": "…" } },
                                         the zimmo tools: the MCP relay (the `zimmo-mcp` beside `zimmod`,
                                         or `ZIMMO_RELAY_CMD`) and the key made for this process
  "sandbox": { "autoAllowBash": true, "allowWrite": ["/…"], "denyRead": ["/…"] }
}
```

Nothing of the person's own Claude Code set-up comes along: the sidecar passes no settings, no
skills, no hooks of the person's and no other MCP servers.

## Events: what the session says

```
← { "ev": "<kind>", "session": "zimmo#3", … }
```

Only the session's own messages are sent; a helper's (a subagent's) stay inside its tool call.

| `ev` | With | From the SDK's |
|---|---|---|
| `init` | `sessionId` | `system` / `init` |
| `status` | `status?` (`compacting`), `compact?` (`failed`) | `system` / `status` |
| `compacted` | | `system` / `compact_boundary` |
| `note` | `text` | `system` / `local_command_output` |
| `commands_changed` | | `system` / `commands_changed` |
| `speaking` | | stream `message_start`: the agent began an answer |
| `delta` | `field` (`text`, `thinking`), `text` | stream `content_block_delta` |
| `said` | `blocks`: `{ type: "text", text }`, `{ type: "thinking", thinking }`, `{ type: "tool_use", id, name, input }`; `error?` | a whole `assistant` message |
| `read` | `uuid` | the replayed `user` message: the read receipt of a `push` |
| `tool_result` | `use`, `content` (text), `error` (bool) | a `tool_result` block of a `user` message |
| `result` | `subtype`, `is_error`, `result`, `cost`, `usage` (`{ used, max }` or null) | `result`: the turn is over. The sidecar reads the window's usage before sending it |
| `limit` | `info` | `rate_limit_event` |
| `auth` | `error` | `auth_status` with an error |
| `stderr` | `text` | the provider process's stderr |
| `ended` | `error?` | the session's stream ended without `close`: the process died |

## Questions: the sidecar asks, the Core answers

Three things the SDK asks its host are not the sidecar's to decide. Each is sent on with an `id`
the sidecar made up, and the SDK waits until the Core's answer names it.

```
← { "id": "s4", "ask": "<kind>", "session": "zimmo#3", "name": "Write", "input": { … }, "use": "toolu_…" }
→ { "re": "s4", … }
```

| `ask` | When | Extra | The Core's answer |
|---|---|---|---|
| `tool` | `canUseTool`: may this tool run? | `canAlways` (the SDK offers a standing rule), `reason?` | `{ allow: true, input?, always?, setMode? }` or `{ allow: false, message }`. The Core asks the person through its own notices and conversation; `input` replaces the tool's input (a question's answers), `always` accepts the offered rule, `setMode` moves the session to a mode |
| `reach` | the PreToolUse hook, before every tool | | `{}` to let it go on, `{ deny: "why" }` to refuse. The Core's `inner.reach`: the permission table |
| `wrote` | the PostToolUse hook, after every tool | | `{}`. The Core takes what was written into its log (`inner.take_in`), and after a shell command looks for what changed |

`← { "ev": "gone", "ask": "s4" }`: the SDK withdrew a `tool` question (the turn was stopped). The
Core closes its ask and still answers, with `allow: false`.

A question the Core never answers (it stopped) dies with the sidecar.

## Testing without a model

`suite/fake/sidecar.mjs` is the same sidecar with a stand-in for the SDK (`suite/fake/sdk.mjs`)
that follows a script (the JSON file named by `ZIMMO_FAKE_SCRIPT`) instead of calling a model, and
writes what it was given to a log the suite reads. `suite/fake/claude.mjs` stands in for the
`claude` program (sign-in, identity, the monitor's line protocol) on `ZIMMO_CLAUDE_PATH`.
The script's format is at the head of `suite/fake/sdk.mjs`.
