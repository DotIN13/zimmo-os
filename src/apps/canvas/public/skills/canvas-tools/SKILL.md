---
name: canvas-tools
description: Read before you change a drawing (.pen) in Canvas. How to find items by id, add, change, move and remove them, make many changes in one call, copy items and components, set variables and themes, see a picture of what you made, read the boxes after layout, find free room, and keep out of the person's way while they draw.
---

# Working in Canvas

A drawing is a `.pen` file in pen.dev's own format: a document with `children`, each child an
item (`frame`, `group`, `rectangle`, `ellipse`, `polygon`, `path`, `text`, `note`, `icon`,
`ref`, `connection`) with an `id`, a place (`x`, `y`) and its own fields. A drawing made here
opens in pen.dev and one from pen.dev opens here. The fields are on the page `format.md` of the
skill **canvas-design** (`skill_read { name: "canvas-design", page: "format.md" }`).

## Look before you draw

- `file_read { path }` gives the whole document. With a window open, `window_get { id }` gives
  the same with its `rev`.
- Find items **by id**, at any depth. Before adding, look for what is already there: a frame to
  put things in, a component to copy, a free place (`room`, below).
- Ids are yours to choose: short, plain and unique in the file (`hero`, `hero-title`,
  `card-price`). Never reuse an id that exists.

## The actions

Run each with `window_act { id, action, input }` on an open window. The first four also work
with no window: `app_call { app: "zimmo.canvas", file, action, input }`. The rest need the window
open (`window_create { file }` first): they use the drawing as Canvas lays it out.

| Action | Input | Does |
|---|---|---|
| `insert` | `{ node, parent? }` | adds `node` (a whole item, children too) at the end, or inside the frame `parent` |
| `update` | `{ id, set }` | sets each field of `set` on the item |
| `move` | `{ id, x, y }` | puts the item at `x`, `y` in its parent |
| `delete` | `{ id }` | removes the item and what is in it |
| `batch` | `{ steps }` | many changes as one step: each step is `{ op, ... }` with `op` one of `insert`, `update`, `move`, `delete`, `copy`, `variable`, `themes`, `boolean`; a step may use an id an earlier one made |
| `copy` | `{ id, as?, parent?, x?, y?, set?, descendants? }` | a copy of any item with changes; for a component's copy, `descendants` changes what is inside it by id |
| `variables` | `{ set?, themes? }` | reads the file's variables and themes, or sets them by name (`null` removes one) |
| `look` | `{ id?, ids?, scale? }` | **a picture** of an item, several, or the whole canvas, which reaches you as an image |
| `boxes` | `{ id? }` | every item's box after layout, and what goes wrong: `cut`, `outside`, `squeezed`, `overflows` |
| `room` | `{ width, height, near? }` | where a new frame of that size fits, 100 px clear of everything |

Prefer one `batch` (or one `insert` of a whole section, children inside) to many calls: the person
sees the section appear at once, and it is one step to take back. **Build with the actions, not by
writing the `.pen` file with a script**: the actions check what you add, show it at once, and the
person can take it back.

**An arrow between two items is a `connection`** tied to both (`{ type: "connection", source: {
path, anchor }, target: { path, anchor } }`): it follows them and draws its own head. Never draw an
arrow as a line and a separate head. The page `guide/diagrams.md` of **canvas-design** has both
forms.

`boolean` in a batch is `{ op: "boolean", ids, how }` with `how` `union`, `subtract` (the bottom
shape less those above), `intersect`, `exclude` or `flatten`: the shapes become one path, wearing
the bottom one's look.

## Anything else: patches

For what no action covers (reorder, move an item into another frame, remove one field), change the
file with `window_change { id, baseRev, ops }`: JSON Patch on the document
(`/children/2/children/0/fill`). Read first, so the paths and the `rev` are current; on
`stale_rev`, read again and redo it against what is there now.

## Check what you made

After each section, before you go on:
1. `boxes { id: "<the frame>" }`: no item `cut`, `outside` or `squeezed`, no frame that
   `overflows`. Fix what is listed by changing those items, not by starting over.
2. `look { id: "<the frame>" }`: look at the picture. Is the text readable against its ground,
   are things aligned, is the spacing even, does it look like what was asked?

Auto layout places children for you: give a frame `layout`, `gap` and `padding`, and size children
with `fill_container` or `fit_content` rather than counting pixels.

## Comments and slides

- **A comment** is a `note` with `metadata: { type: "zimmo.comment", by, at, replies, resolved }`, 28 by
  28 where it was dropped; its words are its `content`. Read them in the document. Answer one with
  `update { id, set: { metadata: { ...its metadata, replies: [...its replies, { by: "<your name>", at:
  "<now, ISO>", text }] } } }`, and set `resolved: true` when the thing it asks is done. Do not
  delete the person's comments.
- **Slides** are the top-level frames, presented in reading order (rows left to right, top to
  bottom). To make a deck, place each slide as a top-level frame in that order.

## The person is drawing too

- A window the person is using may hold your change (`held`): they press Apply. Say what you
  changed in a sentence so they can decide.
- Do not move or restyle what they made unless they asked. Add beside it (`room`).
- Work in the order a designer would, the frame first, then its sections, so what appears on their
  screen makes sense as it grows.
- What the person can do by hand and you need not: edit a path's points (two clicks on a path),
  measure with Option, the command palette (Command K). If they ask how, tell them those.
