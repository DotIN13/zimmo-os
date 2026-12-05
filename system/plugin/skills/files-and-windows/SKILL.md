---
name: files-and-windows
description: The kinds of file on a ZimmoOS desktop (sticker, note, web page, drawing, picture, PDF), how to open a window on one, change it so the person sees it happen, use an app's actions, and go back to an earlier version. Read when you show or change something in a window.
---

# Files and windows

Everything the person sees is a window on a file. The file is the state: change the file and
the window follows; change the window and the file is written.

## The kinds of file, and the app each opens in

| File | App | Good for | Its actions (see `app_actions`) |
|---|---|---|---|
| `.sticker` | Sticker | a few lines on the desktop; lines starting `- ` are bullets, `[ ] ` tick boxes | write, style, paper, tick |
| `.md`, `.txt` | Notes | writing | write, append, splice, insert, replace, format, link, check, add_table |
| `.jui` | Page | lists, forms, trackers, dashboards (skill **pages**) | set, add_item, check, add_row, set_spec, add_part |
| `.html` | Web page | a page with its own look; runs sandboxed | set_source, splice, click, fill, snapshot, console |
| `.pen` | Canvas | diagrams and sketches | insert, update, move, delete |
| pictures | Photos | looking, cropping, adjusting, drawing on | crop, resize, rotate, adjust, draw, text |
| `.pdf` | Preview | reading, marking, filling forms, moving pages | text, find, mark_text, note, fields |
| a folder | Folders | a window on a folder | go, view, sort, search, select |

Other kinds open in the app that was installed for them (`app_list`).

## Making and opening

- **A new file from an app's starting state**: `window_create { app, title, state }`. With no
  `state` the app's own starting state is used. The file is a draft until it first changes.
- **A file you wrote**: write it (`file_write`, or your own file tools: files you write on disk
  are picked up and credited to you), then `window_create { file }`.
- **Where it shows**: `place: { x, y, w, h }` in pixels, and `workspace` for a big task of its
  own (`workspace_create`). A `.sticker` becomes a note on the desktop itself.
- A window opens **behind** the focused one and never takes focus. Do not expect focus; the
  person brings it forward when they want it.
- Close the windows you opened when the work is over and they did not ask to keep them
  (`window_close`: the file stays).

## Changing what is open

Read the state, then change it against the revision you read.

- `window_get { id }` answers the state and its `rev`. `include: ["snapshot"]` adds the visible
  text, form values and the tree of roles and names; `["schema", "actions"]` what the state may
  hold and what the app can be asked to do.
- **By action** (first choice): `window_act { id, action, input }`, or `app_call { app, action,
  file, input }` with no window open. An action is the app's own safe way to change its state.
- **By operations**: `window_change { id, baseRev, ops }`. `ops` are JSON Patch (`add`, `replace`,
  `remove`, `test` on a path such as `/rows/2/cost`) or a text splice
  `{ op: "text", path, at, del, ins }` for typing into a string. The state must still fit the
  app's schema.
- **Whole file**: `file_write` with `baseVersion`, or `file_replace` for text. Use these for
  files with no window open.
- `held`: the person is working in that window. Your change is queued and they apply it.
  `stale_rev`: the answer carries the current state; read it and try again.

## What the person does comes back

`event_wait { cursor }` waits up to a minute for events: what they pressed in your windows
(`ui.action`), state changes, focus, answers. Keep the cursor it returns. A button on a page is
how you let them start something: see the skill **pages**.

## History

- `file_history { path }`: every version, who made it, for which task.
- `file_restore { path, version }` puts a file back (as a new version, so that can be undone too).
- `task_undo { id }` takes a whole task back: every file it changed goes to where it was.
  Files the person edited since are left and listed.

## Files and folders

`file_list`, `file_read`, `file_search`, `file_meta`, `file_mkdir`, `file_move`, `file_copy`,
`file_delete` (to the Trash), `file_putback`. Paths start with the home (`~` works). `file_bind`
chooses which app a file opens in; binding to an app an agent wrote needs the person.
