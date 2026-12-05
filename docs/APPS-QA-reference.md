# The built-in apps, checked by hand

On 2026-12-03 every main function of the eight built-in apps was driven in real Chrome (1440 by 900
at 2x, a mouse and a keyboard) on a scratch desktop, and checked on screen and in the Core's state.
241 checks pass. What failed was fixed; what is not offered at all is named, so nobody takes its
absence for a fault.

## What passes now

| App | Main functions | Fixed in this pass |
|---|---|---|
| **Sticker** | type, Enter, fast typing; `write` and `style` actions; empty state; 400-character limit; kept after reload; a second screen follows live | "Write here" came back only on a new sticker; the paper showed more than the file kept; long text was clipped (it now shrinks, then scrolls); words typed just before leaving are saved |
| **Notes** | type, lines, Backspace, undo, paste; an agent's edit while you type; kept after close and reload; two screens at once | fast typing in the middle landed out of order; text put in as a block (dictation, a drop) lost its line breaks; Tab left the note; long notes ran under the window's buttons |
| **Page** (and Trip plan) | tick, add, search, sidebar, by mouse and by keyboard; fields, progress, buttons, lists; narrow windows | every draw dropped the keyboard's focus and the scroll position; a half-typed item vanished when someone else changed the page; content ran under the window's buttons; a narrow window squeezed the page to a word a line |
| **Photos** | turn, black and white, draw, add words, crop; versions; all seven actions; JPEG stays JPEG | the picture ran behind the window's buttons; only the last 12 versions could be reached; Escape while writing words still wrote them; an SVG would have been overwritten with PNG bytes (such pictures are now shown and not changed); no undo (added: ⌘Z and ⇧⌘Z); two wrong tool icons |
| **Canvas** | draw the board; drag, select, edit, delete; Note, Text, Box; pan, Fit, zoom; `insert`, `update`, `move`, `delete` | text inside a frame could not be edited by hand; one notch of the wheel jumped to 4x; in dark, white text on a white card |
| **Web page** | the page's own style and script; `fill`, `click`, `select`, `snapshot`; the proxy | a page whose script declares `const`, `let` or `class` was dead after any change (it now gets a fresh frame); a link to another site left the window blank; `select` by label never matched; `<body>` attributes were dropped |
| **Folders** | browse, select, open, the sidebar, Made by agents; follows new files | **a file name with markup in it ran as markup** (now always text); Enter did not open the selected row; no arrow keys; the Up button sat under the drag strip and could not be pressed; narrow windows cut columns mid-word |
| **Settings** | wallpaper, appearance, accent, corners, suggestions, locks, by mouse and keyboard | typing in one suggestion and tabbing to another lost the first; a toggle dropped the keyboard's focus; a new picture did not appear as a wallpaper until Settings was reopened; Auto appearance was always light |

Two faults were not the apps' but the bridge's (`system/lib/zimmo.js`) and the shell's
(`shell/js/frames.js`), and reached every app:

- **Changes made in quick succession were merged out of order.** Each was stamped with the page's
  last known revision though it was written on top of the page's own earlier changes. Changes now
  leave one at a time, each stamped with the revision the Core gave the one before.
- **The same window on two screens took each other's changes for its own**, because a change was
  marked "own" by window, not by screen. Each screen now marks its changes with its own token. Two
  screens typing in one note at the same moment end on the same text, each run of letters whole.

## Not offered (by design or not yet)

- Sticker: no control on the sticker for colour, font or size; the `style` action sets them.
- Page: a checklist item cannot be removed or renamed by hand.
- Canvas: no resizing a box, no moving or deleting items inside a frame, no undo.
- Web page: no editor for the source in the window.
- Folders: no rename, delete, new folder or restore from the Trash (the app may only read and open).

## Not checked

- Touch, Safari and Firefox: Chrome with a mouse only.
- A window open in phone mode.
- GIF and WebP pictures (JPEG, PNG and SVG were run).
- Apply and Discard on the bar that holds an agent's changes to the window you are in.

## A rule for app authors

The top 40 px of a window is the strip the person drags it by, except its last 130 px. A control
placed in that strip cannot be pressed. Start below it (`--z-strip` in `frame.css`), and centre top
controls on the line of the window's buttons (`--z-lights`).
