# The pen format, for designing

Every item has `type` and `id`, and may have `name` (what the layers list shows), `x`, `y` (from
its parent's top-left; ignored inside auto layout), `opacity` (0 to 1), `rotation` (degrees,
counter-clockwise), `enabled: false` (hidden and left out of layout), `flipX`, `flipY`,
`layoutPosition: "absolute"` (out of its parent's layout, at its own `x`, `y`), `reusable: true`
(a component) and `theme` (`{ mode: "dark" }` for it and what is in it).

## Sizes and values

- `width`, `height`: a number in px, `"fit_content"` (hug what is inside), `"fit_content(120)"`
  (hug, never under 120) or `"fill_container"` (take the room the parent's layout leaves).
- Any number or colour may be a variable: `"$space-4"`, `"$accent"`.
- Colours are `#RGB`, `#RRGGBB` or `#RRGGBBAA`.

## Items

| Type | For | Its own fields |
|---|---|---|
| `frame` | screens, sections, buttons, cards, rows | `layout` (`"horizontal"` default, `"vertical"`, `"none"`), `gap`, `padding` (one number, `[v, h]` or `[t, r, b, l]`), `justifyContent` (`start`, `center`, `end`, `space_between`, `space_around`), `alignItems` (`start`, `center`, `end`), `clip`, `cornerRadius`, `fill`, `stroke`, `strokeWidth`, `effect`, `children`, `slot` |
| `group` | items kept together, no layout | `children`, `effect` |
| `rectangle` | boxes, bars, dividers | `cornerRadius` (one or four), `fill`, `stroke` |
| `ellipse` | dots, rings, arcs | `innerRadius` (0 to 1), `startAngle`, `sweepAngle` |
| `polygon` | triangles, hexagons | `polygonCount`, `cornerRadius` |
| `path` | any outline | `geometry` (an SVG path `d`) in the path's own box: `x`, `y` at its top left, `width`, `height`, and `viewBox: [0, 0, width, height]` the geometry's own coordinates; `fillRule` |
| `text` | words | `content`, `fontFamily` (any Google font), `fontSize`, `fontWeight` (`"400"` to `"700"`), `lineHeight` (a multiple: 1.4 reading, 1.1 titles), `letterSpacing`, `textAlign`, `textAlignVertical`, `textGrowth` (`auto` one line, `fixed-width` wraps, `fixed-width-height`), `underline`, `strikethrough`, `href`, `fill` (the words' colour) |
| `note` | sticky notes on a board | `content` and the text fields |
| `icon` | icons | `library` (`lucide`, `feather`, `phosphor`, `Material Symbols Outlined`), `icon` (`"rocket"`), `fill` |
| `connection` | an arrow tied to two items | `source` and `target`, each `{ path: "<id>", anchor: "top" \| "bottom" \| "left" \| "right" \| "center" }`, `stroke`, `strokeWidth`; it follows both items and draws its own head |
| `ref` | a copy of a component | `ref` (the component's id), `descendants` (`{ "label": { content: "Buy" } }` changes inside the copy, by id path), and any field to override |

## Fills, lines and effects

- `fill` is a colour, or `{ type: "gradient", gradientType: "linear" | "radial" | "angular",
  rotation, colors: [{ color, position }] }`, or `{ type: "image", url, mode: "fill" | "fit" |
  "stretch" }`, or a list of these drawn back to front.
- `stroke` takes the same; `strokeWidth` is one number or `{ top, right, bottom, left }`;
  `strokeAlignment` is `inner`, `center` or `outer`.
- `effect` is `{ type: "shadow", offset: { x, y }, blur, spread, color }` (add `shadowType:
  "inner"` for an inner one) or `{ type: "blur", radius }`, or a list.

## Variables and themes

The document's `variables`: `{ "accent": { "type": "color", "value": "#3b82f6" } }`, or a value per
theme: `"value": [{ "value": "#fff", "theme": { "mode": "light" } }, { "value": "#111", "theme": {
"mode": "dark" } }]`, with the axes listed in `themes`: `{ "mode": ["light", "dark"] }`. Use one as
`"$accent"`.

## Not to use

No CSS: there is no margin, no percentage size, no `alignItems: "stretch"` or `"baseline"`. A field
that is not listed here or in pen.dev's format does nothing. Use auto layout, `fill_container` and
`padding` instead.
