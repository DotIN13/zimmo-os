# Components and variables

## When

As soon as a part appears twice (a button, a card, a list row, a tab), make it a component and
copy it. Make the components first, in a frame of their own above the screens (named
Components), then build the screens from copies.

## How

1. Insert the part as a frame with `reusable: true` and a plain id (`button-primary`). Give the
   children that will change their own ids (`label`, `icon`).
2. Place a copy: `{ type: "ref", id: "buy", ref: "button-primary", x, y }`, or inside a frame with
   `parent`.
3. Change a copy only where it differs: `descendants: { "label": { content: "Buy now" } }`, or a
   field on the copy itself (`width`). Everything else follows the component.
4. A component frame with `slot: []` is a place each copy fills with its own children: a card's
   body, a list's rows.

Change the component, not each copy, when every copy should change. Never detach a copy to make
one small change: use `descendants`.

## Variables

Put colours, spaces, radii and fonts in the document's `variables` when there is more than one
screen, and use them by name (`"$accent"`, `"$space-4"`, `"$radius-card"`). Name them by role
(`text`, `text-muted`, `surface`, `accent`, `danger`), not by colour. A dark theme is a second
value for the same names, so the screens need no change: set `theme: { mode: "dark" }` on a copy
of the screen to see it.
