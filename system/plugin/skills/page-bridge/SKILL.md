---
name: page-bridge
description: Reference for zimmo, the object an app's page uses to reach the desktop from inside its sandboxed frame. Reading and changing state, actions, the summary agents read, host calls for files, the network, sockets, sound, the person's keys, the workers. Read when you write the script of an app's page.
---

# The bridge: `zimmo`

An app's page runs in a sandboxed frame. It has no cookie, no origin, no network and no
storage of its own. Everything it does outside itself goes through `window.zimmo`:

```html
<script src="@lib/zimmo.js"></script>
```

## State

| | |
|---|---|
| `await zimmo.ready` | resolves with `{ state, rev, file, title, person, home, theme, actors, madeBy, changedBy }` once the Core has handed the file's state over. Same as `zimmo.init`. |
| `zimmo.state` | the state now. Draw from it, always. |
| `zimmo.rev` | the revision of the last state the Core sent. |
| `zimmo.onChange(fn)` | hears every change, whoever made it: `fn(ops, { actor, rev, own, state })`. Answers a function that stops listening. |
| `zimmo.change(ops)` | asks for a change. The state here moves at once and the Core's answer settles it. Resolves with `{ rev }`; rejects with the Core's refusal (`code`, `message`), and the state steps back. |
| `zimmo.applyOps(state, ops)` | the same operations on a value of your own, for working something out. |

Operations are JSON Patch (`add`, `replace`, `remove`, `test`, on a path such as `/rows/2/cost`;
`/rows/-` appends), or a text splice for typing into a string:
`{ op: "text", path: "/text", at, del, ins }`. A page that sends splices awaits each one before
it works out the next from `zimmo.state`.

## Being read, and being asked

| | |
|---|---|
| `zimmo.expose({ describe })` | says the app exposes its state. `describe(state)` is the window's one-line summary (under 80 characters): what the desktop and every agent see of it at a glance. Call it once, after `ready`. |
| `zimmo.onAction(name, fn)` | carries out one of the app's named actions that only the page can do. `fn(input)` answers `{ ops }`, `{ write: base64 }` or `{ value }`. Actions with `ops` in `actions.json` need no handler. |
| `zimmo.action(name, input)` | something the person pressed, told to whoever opened the window as a `ui.action` event. |
| `zimmo.snapshot()` | what an agent sees of the page: its text, form values, focus, and the tree of roles and names. Use it to check your own accessibility. |
| `zimmo.picture()` | a picture of the page, as `{ picture }` (a data address). |

## Who is who

`zimmo.actor(id)` answers `{ id, name, kind, avatar }` for anyone a change is credited to.
`zimmo.avatar(actorOrId, size)` is a small round face as an element. `zimmo.init.person` is the
person at this desktop.

## The shell's calls

`zimmo.host(method, args)` asks the shell for something outside the page's own file. Each is
checked against the app's capabilities first, then carried out as the person. A refusal
rejects with `{ code, message }`.

| Needs | Calls |
|---|---|
| nothing: the window's own file | `write { base64 }`, `history`, `restore { version }`, `saveBeside { name, base64 or text }`, `download { name, base64 or text }`, `window`, `view { set }` |
| `fs.read:<folder>` over the path | `list`, `meta`, `peek`, `picture { path, max }`, `versions`, `search { query, in }`, `kinds`, `download { path }` |
| `fs.write:<folder>` over every path | `mkdir`, `create`, `import { dir, name, blob }`, `rename`, `move { from, to }`, `copy`, `trash`, `putBack`, `bind`, `revert` |
| `zimmo.open` | `open { path }`: a window on a file or a folder |

Never, whatever the app holds: a path with `..`, the Core's own `.zimmo`, a write under
`/System` or `~/Settings`, a hidden name, or moving one of the home's standing folders. Saving
and downloading need the person's own click.

## The network

| | |
|---|---|
| `fetch(url)` | goes through the Core's proxy by itself. The manifest must hold `net:<host>`. |
| `zimmo.net(url)` | the address that reaches `url` through the proxy, for `src` and `href`. |
| `fetch(url, { headers: { "x-zimmo-secret": "<name>" } })` | has the Core add one of the person's keys. Needs `secret:<name>`. |
| `zimmo.secrets()` | `[{ name, there, open }]` for the keys the manifest asks for. Never a key. |
| `zimmo.socket(url, { key })` | a WebSocket the Core opens for the page. |
| `fetch("backend/<route>")` | the app's own backend, started when first asked. |

The skill **network-and-keys** has the rules.

## Sound

For an app that holds `device.microphone`:

```js
const { hears, why } = await zimmo.sound.open({
  piece(pcm, level) { /* 80 ms of the microphone: an Int16Array at 16 kHz */ },
  voice({ voice, speaking }) { /* how loud what you play is, 0 to 1, and whether it still plays */ },
});
zimmo.sound.play(pcm);      // 16-bit, mono, 24 kHz: pieces are played end to end
zimmo.sound.hush();
zimmo.sound.close();
```

## The workers

For an app that holds `workers`: `zimmo.workers.list()`, `ensure({ name, role, brief, model })`,
`send(worker, text)`, `chat(worker, { before, limit })`, `stop(worker)`, `fresh(worker)`,
`on(fn)`. The skill **workers** has what each answers.

## The window itself

- `zimmo.resize({ w, h })`: for a widget or a menu bar item, the size it would like.
- `zimmo.init.theme`: `{ mode: "light" | "dark", accent, tokens }`. The tokens are already set
  on the page's root; `frame.css` uses them.
- `@lib/regions.js`, loaded beside the bridge, makes a bar marked `data-z-drag` the part the
  window is dragged by.

## What a page cannot do

- Submit a form, open a pop-up, read a cookie, use `localStorage`: the sandbox refuses.
- Open a microphone or a camera itself: the shell lends the microphone (`zimmo.sound`).
- Reach a site its manifest does not name, or this machine's own network.
- Hold a key.
