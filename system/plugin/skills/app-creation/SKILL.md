---
name: app-creation
description: Make an app for ZimmoOS. The folder and its manifest, a file's state with its schema and named actions, the page and the rules that keep it right, installing with app_write, what a version holds, capabilities, checking your work, versions and publishing. Read before app_write.
---

# Making an app

An app is a folder ending in `.app`: a manifest, a page, and (if it keeps state) a schema and
some actions. It opens files of one kind in a window. Make an app when the thing has its own
kind of file, will be used again and again, or needs what a stateful page cannot do. For a list
or a form, a page is quicker and safer: read the skill **pages** first.

**Start from the starter.** `app_guide` returns the files of a small working app. Write them
into a folder ending in `.app` that you may write to, change them into your app (its id, its
name and its file ending first), then install it.

## The folder

```
my.app/
  manifest.json   who it is, what it opens, what a new file starts as
  index.html      the page
  schema.json     the shape of a file's state (JSON Schema)
  actions.json    what an agent, or anyone, may ask it to do by name
```

`manifest.json`:

```json
{
  "id": "you.budget",
  "name": "Budget",
  "opens": [{ "ext": ".budget", "role": "edit" }],
  "creates": { "ext": ".budget", "state": { "title": "Budget", "rows": [] } },
  "schema": "schema.json",
  "actions": "actions.json",
  "entry": "index.html",
  "file": { "codec": "json" },
  "window": { "w": 520, "h": 480 },
  "capabilities": []
}
```

- `id`: yours to choose; ids starting `zimmo.` are the system's. An app meant to be published
  takes its repository as its id (`github.com/you/budget`).
- The file is the state: `Trip.budget` on disk is the JSON the window shows.
- `capabilities` is what the app may reach beyond its own file: `net:<host>`, `secret:<name>`,
  `workers`, `device.microphone`, `fs.read:<folder>`, `fs.write:<folder>`, `backend.run`. Ask for
  as little as it needs. **An app holds only what its author holds**: what you do not hold is
  left out at install, and said.

## The state, its schema, its actions

- **schema.json** says what a file may hold. Every change is checked against it. It also says
  how two people's changes to the same place meet: `"x-merge": "last"` (the later wins) or
  `"x-merge": "text"` (typing merges).
- **actions.json** names what can be done to a file. Agents call them with `app_call` and
  `window_act`; they are how the next agent, and you, change the app's state safely:

```json
{
  "add_row": {
    "description": "Add a line to the budget.",
    "input": { "type": "object", "properties": { "what": { "type": "string" }, "cost": { "type": "number" } }, "required": ["what", "cost"] },
    "ops": [{ "op": "add", "path": "/rows/-", "value": { "what": { "$input": "what" }, "cost": { "$input": "cost" } } }]
  }
}
```

  An action with `ops` runs with no window open. In a path, `{name}` is an input and
  `{$find:name}` the place of the item whose id is that input; `"when": "name"` skips an
  operation when that input is absent; `"each": "name"` repeats one for every item of an input.
  An action that only the page can carry out (a crop, a click) is `{ "page": true }` and is
  handled in the page with `zimmo.onAction`.

## The page

It runs in a sandboxed frame with no network of its own. Its state is the Core's, and it
reaches it through the bridge (the skill **page-bridge** has all of it):

```html
<link rel="stylesheet" href="@lib/frame.css" />
<script src="@lib/zimmo.js"></script>
<script type="module">
  await zimmo.ready;                         // { state, rev, file, title, person, theme }
  zimmo.expose({ describe: (s) => `${s.rows.length} rows` });   // one line, under 80 characters
  const draw = () => { /* build the page from zimmo.state */ };
  zimmo.onChange(draw);                      // anyone's change: the person's, an agent's, another screen's
  draw();
  zimmo.change([{ op: "add", path: "/rows/-", value: { what: "Tram", cost: 3 } }]);
</script>
```

Rules that keep an app right:

- **Draw from `zimmo.state`, always.** Keep no second copy. After `zimmo.change` the state
  comes back through `onChange`.
- **Call `zimmo.expose`**, and give the page roles, labels, headings and real buttons. That is
  how agents read your app, and how a person with a screen reader uses it.
- **Set what comes from the state as text** (`textContent`), never as markup.
- **A form does not submit** in the sandbox: answer Enter and the button yourself.
- Look like the rest of the desktop: link `@lib/frame.css` and use its pieces (the skill
  **ui-kit**). The top row of the window is yours: a `z-bar` the window is dragged by.

## Install it and look at it

1. `app_write { folder }`. It answers the app's id and version (a commit), and **warnings**:
   read them. A capability you do not hold, a missing schema, no `zimmo.expose`, and what was
   left out of the version are all said there.
2. `window_create { app: "you.budget", title: "Trip" }` opens a new file in it.
3. `window_get { id, include: ["snapshot"] }`: the visible text and the tree of roles and
   names. If it is empty, the page failed: for a page you are debugging, the Web page app's
   `console` action and your own reading of the source are the way in.
4. Change the state with one of your actions and see that the page follows.
5. Narrow the window (`window_arrange`): nothing should spill.
6. Say in a sentence what the app is and how to open it.

## What is in a version

A version is **what runs, not what it was built with**. `app_write` installs these files of the
folder and no others, and the same files travel to the person's other machines when their apps
sync:

- never: names that start with a dot, and the folders `node_modules`, `venv`, `__pycache__`, `target`
- not what the folder's own `.gitignore` leaves out
- not what the manifest names: `"sync": { "leave": ["cache/", "*.log"] }`

So build into the folder (`dist/`) and keep sources and packages out with a `.gitignore`. On
another machine the app holds what the person allowed it there, and asks for the rest.

## Versions, switching off, publishing

- Every `app_write` is a new version. Files stay bound to the version they were made with
  until rebound. `app_rollback { app }` goes back one (or to `commit`); with `list` it names
  them.
- `app_disable` switches an app off, or back on. You may switch off only what you wrote.
- `app_publish` pushes the folder to its repository. It is outward: the folder is scanned for
  secrets and personal data, and for an agent it always waits for the person.
- `app_fetch { app: "github.com/ana/trip-planner@3f9c2e1" }` installs someone's app at exactly
  one commit.

## More than a page

- The network, the person's keys, a socket, the microphone, a backend process: the skill
  **network-and-keys**.
- An app that talks to the desktop's agents and directs them: the skill **workers**.
- A place in the menu bar, the dock or on the desktop: `"slots"` in the manifest
  (`menubar`, `dock`, `desktop`, `wallpaper`, `lock`); a menu bar item is a tiny page 24 px high.
