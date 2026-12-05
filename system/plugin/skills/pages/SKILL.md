---
name: pages
description: Stateful pages (.jui) on ZimmoOS, for lists, checklists, tables, forms, trackers, dashboards and small tools made from ready parts with no code. How a page is put together, how to bind parts to data, buttons that call you back, and writing a part of your own. Read before making anything a person will tick, fill in or sort.
---

# Stateful pages

A stateful page is a file ending in `.jui`, opened in the app Page. It is the quickest way to
give the person something they can use: a checklist they tick, a table they sort and edit, a
form, a few numbers with a chart. No code runs: a page is a tree of ready parts over some data.

```json
{
  "catalog": "zimmo/basic@1",
  "spec": { "type": "Stack", "children": [
    { "type": "Heading", "text": "Lisbon, {count(/items, done)} of {count(/items)} packed" },
    { "type": "Checklist", "items": { "$bind": "/items" }, "editable": true },
    { "type": "Button", "label": "Find the weather", "action": "weather" }
  ] },
  "data": { "items": [{ "label": "Passport", "done": true }, { "label": "Charger", "done": false }] }
}
```

- **spec**: the parts and how they are laid out. The person does not change it by hand unless
  they switch on design mode.
- **data**: what the parts show and change. What the person ticks or types changes the data.
- Every word is put on the page as text. Nothing in a spec or in the data is read as markup or
  run as script.

## Read the catalog first

`file_read { path: "/System/Lib/page-catalog.json" }` (or `window_act { id, action: "catalog" }`
on an open page) answers every part with its options and an example, and the expression
language. Read it once before writing a spec: guessing an option's name draws nothing.

The parts, in short:

| Group | Parts |
|---|---|
| Layout | Stack, Row, Grid, Card, Tabs and Tab, Accordion and Section, Repeat, Split, Divider, Spacer |
| Text | Heading, Text, Rich, Byline, Badge, Callout, Empty |
| Lists | List, Checklist, Table |
| Fields | Field (text, long, number, date, time, select, radio, toggle, slider, color, stepper) |
| Actions | Buttons, Button |
| Numbers | Progress, Meter, Stat, Chart, Countdown, Timer |
| Media | Picture |

## Binding

- `{ "$bind": "/pointer" }`: the value at a JSON pointer into the data. A part that changes its
  value (a Field, a Checklist, a Table) writes back to the same place.
- `{ "$expr": "sum(/rows, price * qty)" }`: a value worked out from the data. Read only.
- In any text, braces hold an expression: `"{/trip/city}"`, `"{/total | number(2)}"`,
  `"{count(/items, done)}"`.
- `"when": "count(/items) > 0"` on any part: drawn only while that is true.
- Inside a `Repeat`'s item, bare names are the item's fields (`"{= name}"`), and `"./field"`
  binds to one.
- A `Field` names its place plainly: `"bind": "/trip/city"`.
- Functions: `count`, `sum`, `avg`, `min`, `max`, `filter`, `map`, `first`, `last`, `join`,
  `days`, `today`, `round`, `number`, `percent`, `money`, `date`, `if`, `default`, `plural`.

## Making one, and changing it

1. `window_create { app: "zimmo.page", title, state: { catalog, spec, data } }`.
2. Look at it: `window_get { id, include: ["snapshot"] }`.
3. Change **data** with the page's actions: `set`, `set_field`, `add_item`, `check`,
   `rename_item`, `remove_item`, `move_item`, `add_row`, `remove_row`, `set_cell`.
4. Change the **spec** with `add_part`, `set_part`, `set_option`, `remove_part`, `move_part`, or
   `set_spec` for all of it. Prefer the small ones: a part the person is looking at stays put.

## A button that calls you back

A `Button` with an `action` raises a `ui.action` event when pressed. Listen with
`event_wait { cursor }`; the event names the window, the action and what was in the page. That
is how a page becomes a tool: the person presses, you do the work, you write the result into
the data. A button can also change data by itself (`set`), with no agent needed.

Do not leave a page waiting on you after your task is over unless that was asked for: say what
its buttons do, or give them a `set` so they work without you.

## A part of your own

When no ready part fits, write one: `part_write { name, source, about }`. `source` is a module,
`export default function (node, api) { … }`, that returns an element for one node of a spec.
It runs only inside the page's sandboxed frame, lives in your own catalog
(`agent/<you>/<Name>`), is versioned like an app, and can be rolled back (`part_rollback`) or
switched off (`part_disable`). Give it roles and labels: the person may use a screen reader,
and you read the page by its tree of roles and names too. Use it in a spec by its full name.

A part is for one piece that is missing. When the whole thing is its own kind of tool, make an
app: read the skill **app-creation**.

## Small things that matter

- Lay out for a narrow window as well: a `Row` wraps, a `Grid` takes as many columns as fit.
- Dates, numbers and money are formatted by the expression language (`| number(2)`,
  `| money('EUR')`, `| date`), not written into the data as text.
- A page in the menu bar or on the desktop is a `Glance` part in an app's slot, not a page
  file: that is an app.
