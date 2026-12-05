# Preview: how it is built

Spec §3.6 says what Preview is. This says how it is made, where each part lives, and what is
left.

## Where a PDF's content is kept

A PDF is megabytes; a highlight is a rectangle. If the page wrote the whole file for every mark
(as Photos writes a picture), each highlight on a 20 MB scan would cost 20 MB of the file's log.
So PDFs have a codec of their own, `pdf` (`crates/zimmo-core/src/pdf.rs`):

```
state    { blob, size, type,        the PDF as it came: its bytes, kept once under blobs/<hash>
           marks:  { id: Mark },    what was put on it, in the page's own points
           fields: { name: value }, filled form fields
           turns:  { page: 90 },    quarter turns added to pages
           gone:   { ref: true } }  annotations of the PDF that were taken away

on disk  <the original bytes>
         %ZIMMO-MARKS 1 <where the original ends> <length of the whole file> <the extra state>
         <one PDF incremental update: annotations, field values, /Rotate, trimmed /Annots>
```

- **Writing** (`pdf::file`): the original bytes, the line, then an incremental update built with
  `lopdf`: one annotation a mark (Highlight, Underline, StrikeOut, Ink, Square, Circle, Line,
  FreeText, Text) with an appearance stream, so every reader draws it; form values with
  `NeedAppearances`; `/Rotate` for turned pages. Nothing above the update changes, so a signature
  on the PDF stays valid.
- **Reading back** (`pdf::lift`): the line gives the exact state the file was written from, so a
  file written here and read again is no change, and a copy made by `cp` keeps its marks as
  marks. A file whose length no longer matches the line was changed by another program: it is
  then a PDF as it came, and what was appended earlier is part of it.
- **A PDF `lopdf` cannot take apart** still keeps its marks: they ride in the line, and Preview
  draws them from the state. Other readers then show the PDF without them.
- **Typed text** is written in Helvetica when it is Western, and in one of the fonts readers
  stand in for themselves (STSong, HeiseiKakuGo, HYGoThic: named, not carried) when it is
  Chinese, Japanese or Korean. Other scripts are written without a picture, for the reader to
  draw from the annotation's words.
- **Pages** are named by their object number in the PDF, which the library that rewrites pages
  keeps (`test/pages.test.ts`), so a mark stays on its page when pages move.

- **A locked PDF** is enciphered, and so is what is added to it. Preview hands the Core the
  password that opened it (`zimmo.host("unlock")`, the door `/api/pdfkey`); the Core checks it,
  keeps it in its own folder (`.zimmo/pdfkeys.json`, by the PDF's name among the blobs: never in
  the file, its state or its log), and writes the update enciphered with the PDF's own key and
  the line's state sealed with a key made from the password. Until a locked PDF has been opened
  here, nothing is appended to it: its marks stay in the Core, never beside it in the clear, and
  a file found on disk as it came while its state holds marks is taken as behind, not as edited.
- **An annotation the PDF came with** is drawn by the engine. A press on one picks it up
  (`links.ts`): in one change it is taken away (`gone`) and a mark like it put in its place
  (`from` names it), so it can be moved, recoloured and removed as any mark.

Two doors serve it: a frame's `@base` gives the PDF as it came (the page shows that, and draws
the marks itself, so nothing is drawn twice); `POST /api/blob?path=` keeps new bytes and answers
their name, which the page then puts into the state (`zimmo.host("keep")`).

## The page

`src/apps/preview` (TypeScript and Vite, no framework), built into `system/apps/preview.app`.

| File | What it holds |
|---|---|
| `engine.ts` | Mozilla's pdf.js: its worker, opening a PDF, a password |
| `view.ts` | the pages: sheets, drawing those near the window, zoom, fit, going to a place |
| `model.ts` | the shapes of the state, operations on it, the geometry of marks (nothing touches the page) |
| `marks.ts` | drawing marks, the tools that make them, the selected mark, typing, the signature, Undo |
| `links.ts` | the PDF's links, its form fields as fields of the page, the annotations it came with |
| `pages.ts` | turning pages (state), and rewriting the PDF with pdf-lib: remove, move, add, take out |
| `find.ts` | every page's text, searching it, lighting matches, locating a passage for an agent |
| `side.ts` | the sidebar: small pages (and dragging them), the outline, the list of marks |
| `actions.ts` | what an agent can ask for (`public/actions.json`) |
| `main.ts` | opening, the row of tools, the keys, following the state |

Things worth knowing:

- **A window's frame has no origin.** A module worker cannot start there, so
  `tools/engine-data.mjs` turns the engine's worker into a plain script and the page starts it
  from its text. What the engine reads at run time (character maps, standard fonts, decoders) is
  copied into the app and fetched by the page. A sandboxed window may not submit a form, open a
  link, or take the keyboard before the person has pressed in it: questions answer to keys and
  buttons, a link that leaves shows its address to copy, and `focusOn` asks first.
- **Layers of a sheet**, bottom to top: the drawing, highlights (multiplied into the page), the
  words (invisible, to select and find), links and form fields, the other marks, the box round
  what is selected.
- **The engine is told what to leave out**: form fields (the page's own fields stand there) and
  annotations taken away (`annotationStorage` with `noView`).
- **pdf-lib is fetched when pages are first changed**, not when a PDF opens.
- **The row of tools is built once** and only updated: a press never lands on a button that is
  being replaced.
- The library's `removePage` deletes the page's object; `moving()` puts it back before the page.

## Checked by

- `cargo test -p zimmo-core pdf::` (9 tests): the codec, a locked PDF among them.
- `cd src/apps/preview && npm test` (17 tests): marks' arithmetic, operations, pages keeping
  their numbers.
- `node check/preview.mjs` (148 checks in Chrome): reading, marking, what the file on disk holds
  (read back with pdf.js as another reader would), pages, a form, an agent's actions, two
  screens, dark and narrow. `ONLY=read,marks` runs some groups.

## Left for later

- A private (sealed) share of a PDF or a picture: its bytes would have to be sealed too. It is
  refused in words. Open shares carry the bytes (docs/SHARING.md).
- A guest by link reads and marks a shared PDF; changing its pages needs a Core of one's own.
- A stamp, a polygon or an attached file that a PDF came with is drawn and listed, and can be
  taken away, but is not picked up as a mark (there is no mark of that kind).
- A small page an app puts in the menu bar does not turn light over a dark wallpaper.
- Printing, rewriting the PDF's own text, redaction, certificate signatures (spec §3.6).
- The file is written whole at every change (the original and the update): for very large PDFs
  the write could be put off a moment.
