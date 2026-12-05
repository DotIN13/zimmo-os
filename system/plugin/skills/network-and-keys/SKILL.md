---
name: network-and-keys
description: How an app on ZimmoOS reaches the world. The proxy every request goes through and what the person is asked, the person's keys to other services and how one is added to a request without the app ever seeing it, sockets for live lines, the microphone and speakers, and an app's backend. Read when an app needs another site, a key, a live voice or a process of its own.
---

# The network, keys, sockets, sound, backends

An app's page has no network of its own. Every way out is the Core's, named in the app's
manifest, and written to the window's network log, which the person can read
(`window_get { id, include: ["network"] }`).

## Requests

```json
"capabilities": ["net:api.open-meteo.com"]
```

```js
const res = await fetch("https://api.open-meteo.com/v1/forecast?latitude=38.7&longitude=-9.1");
```

- `fetch` goes through the Core's proxy by itself. For `src` and `href`, use `zimmo.net(url)`.
- The manifest names each host: `net:<host>`, or `net:*` when it cannot be known. You hold
  `net:` in an app only if you hold it yourself.
- **An app an agent wrote asks the person the first time it reaches a host.** The request
  waits a little for their answer, then answers 403 with `needs_person`: show a line in the
  page ("Waiting for you to allow api.open-meteo.com") and try again when asked.
- This machine's own network (localhost, the local network) is out of reach. So are a name
  and password written into an address.
- A window's network can be switched off by the person (`window_arrange { network }`); then
  every request is refused.

## Keys

The person keeps their keys (a Gemini key, a weather service's) in ZimmoOS's key store. **An
app never holds one, and neither do you.** The Core adds it to a request:

```json
"capabilities": ["net:generativelanguage.googleapis.com", "secret:gemini"]
```

```js
const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models", {
  headers: { "x-zimmo-secret": "gemini" },      // the name; the Core writes the key in
});
```

- `secret_list` tells you the names the person has and the hosts each is tied to. A key goes
  only to its hosts, only over https, only for an app whose manifest holds `secret:<name>`.
- `await zimmo.secrets()` in the page: `[{ name, there, open }]`. When a key is missing, say so
  in the page ("Add your Gemini key in Settings, Keys") and stop.
- **Never ask the person to paste a key into your app, a file, or a message to you.** Never
  put one in a tool's input: inputs are written to the call log. The person adds keys in
  Settings, Keys.
- An app an agent wrote asks the person before its first use of a key.
- A refusal is `{ error: { code, message } }` with status 403: `needs_person` when the key is
  not there yet, the store is closed, or the person has not allowed the app.

## A line that stays open

For what a request and an answer cannot do (a live conversation with a voice model, a feed):

```js
const line = zimmo.socket("wss://generativelanguage.googleapis.com/ws/…", { key: "gemini" });
line.binaryType = "arraybuffer";
line.onmessage = (e) => { /* text, or bytes */ };
line.onclose = (e) => { /* e.code, e.reason */ };
```

A WebSocket like any other, opened by the Core. The same rules hold: `net:<host>`,
`secret:<name>` for the key, only to a host the key is tied to, only over `wss`. A line that
could not be opened closes at once and says why in `e.reason`:

| `e.code` | Means |
|---|---|
| 4401 | the person is being asked first, or the key is not there yet |
| 4403 | not allowed: the manifest, the key's hosts, the window's network |
| 4404 | the service did not answer |
| 4400 | not a socket's address |

## The microphone and the speakers

A window cannot open a microphone itself. The shell lends it, to an app whose manifest holds
`device.microphone`, in the window the person is in, at a press of theirs (the browser asks
them too, the first time):

```js
const { hears, why } = await zimmo.sound.open({
  piece(pcm, level) { /* 80 ms of the microphone: an Int16Array at 16 kHz */ },
  voice({ voice, speaking }) { /* how loud what you play is, and whether it still plays */ },
});
zimmo.sound.play(pcm);      // 16-bit, mono, 24 kHz: pieces are played end to end
zimmo.sound.hush();         // cut it off: the person spoke over it
zimmo.sound.close();
```

Play what you want said through `zimmo.sound.play`, not an audio element of your own: the
browser takes out of the microphone only what the shell itself plays, which is what lets the
person and a voice talk at once. With no microphone (`hears: false`, and `why`), let them type.

## A backend

For what a page cannot do (a long computation, a library that needs a process), an app can
have a backend. It is sandboxed, holds what the app holds and no more, and starts when the
page first asks.

```json
"backend": { "run": "node main.mjs" },
"capabilities": ["backend.run"],
"runsOn": { "systems": ["macos", "linux"] }
```

```js
// main.mjs
const { call, serve, dataDir } = await import(process.env.ZIMMO_LIB);
serve({ "/total": async (body) => ({ total: body.rows.reduce((sum, r) => sum + r.cost, 0) }) });
```

```js
// the page
const { total } = await (await fetch("backend/total", { method: "POST", body: JSON.stringify({ rows }) })).json();
```

- `call(tool, args)` in the backend calls the Core's tools as the app itself.
- The backend keeps no state of record: what it works out it writes through the Core, where
  the window and every agent see it. `dataDir` is the one folder it may write, for caches.
- `"backend": { "wasm": "main.wasm" }` is one module that runs the same on every system, with
  nothing to set up. Prefer it when the work can be WebAssembly.
- `app_backend { app, do: "start" | "stop" | "status" }` and `app_logs { app }` are how you
  watch one. `job: true` runs it as a long job under your task (`job_list`, `job_stop`).
- Packages (`node_modules`, a virtual environment) are not part of the app's version: they do
  not travel to the person's other machines. Say which systems the backend runs on.
