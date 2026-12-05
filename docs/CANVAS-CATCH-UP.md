# Zimmo Canvas: catching up with pen.dev

*Spec for the Canvas app (`src/apps/canvas`, engine `crates/zimmo-pen`), 4 December 2026. Compared against Pen 1.2.19 (its editor's own tools, actions and panels, read from the installed app) and the pen file format. Extends spec §3.6 "Canvas".*

## Status: built (4 and 5 December 2026)

All seven steps are built and checked; nothing is committed. What changed from the plan, and why:

| Plan | Built | Why it differs |
|---|---|---|
| C1 draw every item type | connections (tied to two items, follow them), mesh gradients, background blur; shader and script layers as named placeholders; flip (Shift H, Shift V), select parent (Shift Return) | as planned |
| C2 the full properties panel | fills and lines as stacks (colour, gradient with stops, picture), blend, line position, each side and each corner, effects, font, nine weights, line height, letters apart, italic, underline, strike | as planned |
| C3 components, variables, themes | reset a part or a copy, go to the component, slots and filling them, variables with a value per theme, theme axes, looking at the canvas in a theme | as planned |
| C4 paths and booleans | point editing (drag points and handles, add on the outline, delete); union, subtract, intersect, exclude, flatten | **booleans make a path at once**: pen.dev's format has no live boolean group, so a live one would not survive a round trip |
| C5 precision, palette, agents' tools | Option measures, pixel grid from 800%, eyedropper, copy and paste a look, paste to replace, command palette, keys sheet, zoom typed; actions `look` (a picture as an image), `boxes`, `room`, `batch`, `copy`, `variables` | snap to the pixel grid is left out: places are whole pixels already when dragged |
| C6 export and import | export at 1x, 2x, 3x or a width as PNG, JPEG, SVG, PDF, several at once; copy as a picture, as pen items, as HTML and CSS; an SVG pasted becomes editable shapes | **Figma comes in through its Copy as SVG**: its own clipboard is a private binary format. Importing from a web page is left for later |
| C7 pages, slides, presenting, comments | slides (the top-level frames in reading order), presenting full window, comments as pins with replies and resolve | **no pages**: pen.dev's format has none, so a file with pages would not open there; its slides are top-level frames, as here |

Checks: 153 in the Canvas's browser check (93 before), all holding, engine tests 72 + 3 + 4 + 2 + 37 + 3 + 8, the door suite 286 of 299 (13 skipped). The skills `canvas-tools` and `canvas-design` teach every action above.

## Where it stood

The Canvas app already opens and saves pen's own format, draws frames with auto layout, groups, rectangles, ellipses, lines, arrows, polygons, paths, text, notes, icons, image fills, gradients, strokes and shadows; has the select, frame, shape, pen, text, note and hand tools with pen's keys; moves, resizes, rotates, nudges and snaps; has layers (rename, reorder, hide, lock, fold), a properties panel, align and distribute, group and frame, order, duplicate, copy and paste, components (make, place a copy, detach), zoom and fit, PNG of the canvas and SVG of a selection, and two screens editing at once. 93 checks hold.

What follows is what pen.dev does that the Canvas does not, or does only in part. "Not found" means the feature is not in the app's code; nothing here was guessed from memory.

## 1. Fix: in the code, but not finished

### 1.1 The properties panel shows a fraction of what the engine draws
- **Has**: size, place, one solid fill, one stroke with width and dash, corner, opacity, turn, a text's size, weight and alignment, a frame's layout (direction, gap, padding, sizing).
- **Add**: several fills in a stack, each switchable; gradient fills (linear, radial, angular) with stops edited on the item; image fills with stretch, fill and fit (the modes pen's format has); effects (drop shadow, inner shadow, layer blur, background blur) with their values; a stroke's position (inside, centre, outside) and per-side widths; a text's font family (from the system and the bundled fonts), letter spacing, line height, decoration and case; blend mode.
- **Done when**: each field changes the file by one patch, undoes in one step, and shows the value of a mixed selection as "Mixed".

### 1.2 Components stop at make, place and detach
- **Has**: make a component, place a copy from the canvas's properties, detach.
- **Add**: edit a copy's overrides in place (words, fills, a hidden child), and **reset** one; **slots** (pen's `make-slot`, `remove-slot`): a frame in a component that each copy fills with its own items; **go to component** from a copy; **replace inside a copy**; a **Components** panel that lists the file's components and places one by drag.
- **Done when**: a change to the component reaches every copy except where it is overridden; a copy saved here opens with the same overrides in pen.dev.

### 1.3 Variables and themes are drawn but cannot be seen or set
- **Has**: the engine resolves `$variables` and themes when it draws.
- **Add**: a **Variables** panel (pen's `toggle-variables-panel`): colours, numbers and strings, each with a value per theme; bind a field to a variable from the properties panel; switch the canvas's theme (pen's `toggle-theme`).
- **Done when**: changing a variable redraws every item that uses it, and a theme switch redraws the canvas without changing the file's items.

### 1.4 Paths can be drawn, not edited
- **Has**: the pen tool places points and pulls curve handles while drawing.
- **Add**: **edit a path** (double click or Enter: pen's `select-path`): move, add and delete points, pull and break handles, close and open; **boolean operations** on a selection (union, subtract, intersect, exclude) kept live as a group, and **flatten** to one path.
- **Done when**: a path edited here and in pen.dev draws the same; a boolean group stays editable until flattened.

### 1.5 Commands the engine has but no one can reach
- **Flip** horizontally and vertically (engine command `flip`): no menu entry and no key. Add Shift+H and Shift+V and the menu entries.
- **Select parent** (pen's `select-parent`): not found; add it beside the engine's existing `enter`, with pen's keys for both.
- **Done when**: each command is in the right-click menu and has pen's key.

### 1.6 Parts of the format are kept but not drawn
- **Connections** (pen's `connection`, an arrow tied to two items that follows them): not found in the engine. Draw them and keep them attached when either end moves.
- **Shaders** and **scripts** (pen's generative layers), **shader** and **mesh gradient** fills, **background blur** and a **shader** effect: not found in the engine. Draw mesh gradients and background blur for real; give shader and script layers a still placeholder with their name; running them is part 3.
- **Done when**: every item type in pen's format draws something, and nothing in a file from pen.dev is lost on save (already true) or invisible (not yet).

## 2. Add: not in the app yet

### 2.1 Precision
- **Measurements**: with Option held, the distances from the selection to what is under the pointer, in pen's red (#F24518).
- **Pixel grid** and **snap to pixel grid** (pen's `toggle-pixel-grid`, `toggle-snap-to-pixel-grid`), shown from 800% zoom.
- **Custom nudge**: the step for arrow keys and Shift plus arrow, in the canvas's settings.
- **Eyedropper** (pen's `eyedropper`, I): pick a colour from anything on the canvas into the field in hand.
- **Paste to replace** (pen's `paste-to-replace`): swap the selection for what is copied, in its place and size.
- **Copy and paste styles**: all of one item's look onto others.

### 2.2 Export and copy out
- **Export at any size**: 1x, 2x, 3x or a width, as PNG, JPEG, SVG or PDF, for a frame, the selection or the whole canvas, several at once.
- **Copy as PNG**, **copy as JSON** (the pen items) and **copy as code** (pen's `copy-as-code`, `export-code-file`): HTML with CSS from a frame and its auto layout.
- **Done when**: an exported frame matches the canvas at 1x pixel for pixel (within 1/255), and copied code lays out as the frame does.

### 2.3 Bring things in
- **Pictures and SVG**: an SVG dropped or pasted becomes editable paths, not a picture.
- **Figma**: a frame copied from Figma pastes as pen items (pen's Figma import).
- **A web page**: an element or a screenshot of a page in the Web page app brought in as items (pen's "Import HTML via browser"), through ZimmoOS's proxy.

### 2.4 Pages, slides and presenting
- **Pages** in one file, each a canvas of its own, listed above the layers.
- **Slides** (pen's slides tab): frames of a slide size in order, and **present** (pen's `start-presentation`) full screen, one frame at a time, with the arrow keys.

### 2.5 Comments
- **Comments pinned to a place or an item** (pen's comment markers), with replies and resolve, shown to everyone the file is shared with and to agents through the file's notes (spec §8.4). A switch shows or hides the markers.

### 2.6 Getting around
- **Command palette** (Cmd K, pen's `command-palette`): every command by name, with its key.
- **Keyboard shortcuts** sheet (pen's `keyboard-shortcuts`).
- **Zoom to** a number typed, and pen's keys for zoom to selection and fit (the app has both commands).
- **Libraries**: the icon sets the app has, plus UI kits (pen ships shadcn and HeroUI kits) as components to drag in.

### 2.7 Agents: skills and tools

- **Skills (built 4 December)**: the Canvas brings `canvas-tools` and `canvas-design` (spec §3.7), with pages for the format, screens, components, slides and diagrams. Agents find them in `skill_list`, in `app_actions` and in `window_get`. Keep them in step with every step below: a feature an agent cannot use is half a feature.
- **Tools agents still lack**, as pen.dev's own agent tools have them:
  - **see what was drawn**: an action that answers a PNG of a frame or the selection, so an agent checks its work by looking, not only by reading numbers;
  - **the laid-out boxes**: an action that answers each item's box after auto layout, so an agent finds overflow and clipping without drawing;
  - **a batch**: several inserts, updates, moves and deletes in one call and one step of undo, with ids made in the call usable later in it;
  - **copy**: copy an item or a component's copy by id, with changes, in one call;
  - **variables and themes**: read and set them by name, rather than by patching the document;
  - **find room**: where a frame of a size fits beside what is there, without overlapping.
- **Done when**: an agent following `canvas-design` makes a three-screen app from components and variables, checks it by picture, and fixes what it finds, with no patch written by hand.

## 3. Later, or not for ZimmoOS

- **Running shaders and scripts**: pen's generative layers run code. In ZimmoOS that code would go through the backend sandbox (§3.5) and is decided separately.
- **Pen's own agent panel, model providers, sign-in and sharing by snapshot**: ZimmoOS has its own composer, agents, accounts and sharing; the Canvas uses those, not a copy of pen's.

## 4. Order

| Step | What | Why first |
|---|---|---|
| C1 | 1.6 draw every item type; 1.5 flip, select parent, enter | files from pen.dev must look right before anything else |
| C2 | 1.1 the full properties panel | most of the format is already drawn but cannot be changed by hand |
| C3 | 1.2 components with overrides and slots; 1.3 variables and themes | design systems are what pen files are made of |
| C4 | 1.4 path editing and boolean operations | vector work |
| C5 | 2.1 precision; 2.6 palette, shortcuts, zoom; 2.7 the agents' tools (see, boxes, batch, copy, variables, room) | speed for people who design every day, and agents that check their own work |
| C6 | 2.2 export and copy as code; 2.3 import | getting work in and out |
| C7 | 2.4 pages, slides, presenting; 2.5 comments | working with others |

Every step adds its checks to `src/apps/canvas/check/canvas.mjs` and, where the engine changes, tests in `crates/zimmo-pen`; each change is one patch on the file and one step of undo, and both screens hold what the file holds, as the 93 checks already require.
