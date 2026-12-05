---
name: ui-kit
description: Reference for the look of a ZimmoOS app. The tokens (colours, corners, sizes that follow the person's look), the kit of classes the built-in apps are made of (bars, tools, buttons, fields, menus, boxes, toasts), the top of the window, the icons, and how to override or leave any of it. Read when you write or restyle an app's page.
---

# The kit: how an app looks like the rest of the desktop

Link one sheet and use its pieces:

```html
<link rel="stylesheet" href="@lib/frame.css" />
```

`app_guide { part: "kit" }` returns the sheet itself, when you need to read a rule.

## Tokens

Custom properties the shell sets on the page's root. They follow the person's look (light or
dark, their accent, their corners), so **use them instead of fixed colours**.

| Token | What it is |
|---|---|
| `--z-ink`, `--z-soft`, `--z-muted` | text: main, secondary, faint |
| `--z-window` | the window's ground |
| `--z-accent`, `--z-red`, `--z-green`, `--z-orange` | the accent and the signal colours |
| `--z-hair`, `--z-fill`, `--z-field`, `--z-raised` | a hairline, a hover fill, a field's ground, a raised surface |
| `--z-pop`, `--z-pop-edge` | a floating menu or card: its ground and its shadow |
| `--z-r`, `--z-r-inner`, `--z-r-button`, `--z-r-capsule`, `--z-r-menu` | corners: the window's, small things, buttons, groups, menus |
| `--z-bar`, `--z-lights`, `--z-lights-room` | the top bar's height, the line of the window's buttons, the room they take |

## The kit

Each class is one piece.

| Class | Piece | How |
|---|---|---|
| `z-bar` | the window's top row | a `header`; add `z-lead` when it starts at the window's left edge, and `data-z-drag` so the window is dragged by it |
| `z-group` | a group of tools on glass | a `span` around `z-tool` buttons in a bar |
| `z-tool` | a button that is only an icon | `aria-pressed="true"` shows it on; `z-wide` for one with words |
| `z-sep`, `z-gap` | a hairline between tools; the room that pushes what follows to the far end | empty `span`s |
| `z-button` | a button with words | `z-primary` for the one to press, `z-danger`, `z-small` |
| `z-field` | a field | on an `input`, `select` or `textarea`, or on a `label` around an input |
| `z-seg` | one of a few | a `span` of `button`s; the chosen one has `aria-pressed="true"` |
| `z-switch` | on or off | a `button role="switch"` with `aria-checked` |
| `z-menu`, `z-item`, `z-heading` | a menu | place the `z-menu` yourself; `hr` divides; `kbd` in an item shows its keys |
| `z-veil`, `z-card`, `z-choices` | a question over the page | a veil, a card on it, its buttons in a row |
| `z-box`, `z-line` | a box of lines | settings, a form, facts in rows |
| `z-toast` | a line to the person, there for a moment | add `z-on` to show it |
| `z-status` | the row at the window's foot | a count, a state |
| `z-sidebar`, `z-grab` | a sidebar that floats in the window; the part of it the window is dragged by | |

**Side panels the person can widen.** Load `@lib/panels.js` and mark a side panel with an `id` and
`data-z-resize="right"` (a handle on its right edge, for a panel on the left) or `"left"` (for one
on the right), with `data-z-min` and `data-z-max` in pixels (160 and 520 if left out). The person
drags the handle or uses the arrow keys on it; two clicks put it back. Each app's widths are kept
on the machine, so every window of the app opens with them. Mark every side panel of your app.

A window that reads well, from top to bottom:

```html
<header class="z-bar z-lead" data-z-drag role="toolbar" aria-label="Budget">
  <span class="z-group"><button class="z-tool" id="add" aria-label="Add a line" title="Add a line"></button></span>
  <span class="z-gap"></span>
  <button class="z-button z-primary z-small" id="done">Done</button>
</header>
<main id="rows" class="z-box" role="list"></main>
<footer class="z-status" id="count"></footer>
<div class="z-toast" id="toast" role="status" aria-live="polite"></div>
<script src="@lib/zimmo.js"></script>
<script src="@lib/regions.js"></script>
<script src="@lib/panels.js"></script>
```

## The top of the window

There is no title bar over a page: the top row is the app's. Give your bar
`class="z-bar z-lead"` and `data-z-drag`, and load `@lib/regions.js`. The window is then dragged
by the bar's bare glass, and the buttons and fields in it are pressed as usual. The window's
three buttons sit over the top left: `z-lead` keeps their room clear. A page that does none of
this is dragged by a plain strip, its top 40 px, where a control of yours cannot be pressed:
start below `--z-strip`.

## Icons

The system's icons are a module, with Lucide's names:

```js
import { icon } from "./@lib/icons.js";
button.innerHTML = icon("check", 15);     // the markup of one icon, in the current text colour
```

An icon button needs words for those who cannot see it: `aria-label` and `title`.

## Changing it, or leaving it

- **Override one piece**: write the rule. Everything in the kit is in a cascade layer (`zimmo`),
  beneath whatever your page writes, so your rule wins whatever its specificity:
  `.z-button { height: 34px }` changes every button, `#save { background: teal }` one.
  No `!important`, no long selectors.
- **Restyle everything at once**: set a token on `body`. `body { --z-accent: #0a7 }` recolours
  every primary button, switch and focus ring. On `body`, not `:root`: the root carries the
  person's own look.
- **Leave a piece out**: do not give it the class. An element with no `z-` class gets only the
  page's start (the font, the box sizing, a button with no chrome of its own).
- **Leave it all out**: do not link `frame.css`. The bridge does not need it. Read
  `zimmo.init.theme` if you still want to follow light and dark.
- Do not copy the kit's rules into your app: a copy goes stale when the system's look changes.

## The taste of the system

Plain ground, glass for what floats, one accent, few lines. Words in sentence case, short, no
exclamation marks. One primary button in a view. Room around things rather than borders
between them. Check a narrow window: wrap, do not spill.
