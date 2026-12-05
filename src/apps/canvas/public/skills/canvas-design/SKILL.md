---
name: canvas-design
description: Read before you design anything in Canvas (a screen, a web page, a dashboard, a slide, a diagram, a set of components) as a pen.dev drawing. How to lay a design out with frames and auto layout, build it from components and variables, choose type, colour and spacing, and check it before you call it done. Pages beside it cover screens, components, slides, diagrams and the format.
---

# Designing in Canvas

Canvas draws pen.dev's format, so you design the way pen.dev works: **frames with auto layout,
components and variables**, not boxes placed by hand. Read the skill **canvas-tools** for how to
make each change; this skill is how to make it look right.

| Page | Read when |
|---|---|
| `format.md` | always, before your first item: the item types and their fields |
| `guide/screens.md` | an app screen, a web page, a dashboard |
| `guide/components.md` | anything with repeated parts, or a set of styles to reuse |
| `guide/slides.md` | slides or a deck |
| `guide/diagrams.md` | a flow, a map, a plan, notes laid out on the canvas |

Read a page with `skill_read { name: "canvas-design", page: "guide/screens.md" }`.

## How a design is built

1. **One top-level frame per screen, page or slide**, at a real size (a phone 390 by 844, a
   laptop page 1440 wide, a slide 1920 by 1080), with `clip: true`. Nothing else sits loose at
   the top level: no text, button or icon outside a frame.
2. **Sections are frames inside it, stacked by auto layout**: the screen frame `layout:
   "vertical"`, each section `width: "fill_container"`, `height: "fit_content"`. Rows of things
   are `layout: "horizontal"` with a `gap`.
3. **Repeated parts are components**: make the button, the card, the row once (`reusable: true`),
   then place copies (`ref`) and change only what differs. A change to the component then reaches
   every copy.
4. **Colours, sizes and fonts are variables** when a design has more than one screen: set them
   once in the document's `variables` and use `$name` in fields. Themes (light, dark) are values
   per theme of the same variables.
5. **Place new screens to the right of what is there**, components above the screens, in a grid
   with 100 px or more between frames.

## Look

- **Type**: one family, two at most. A scale such as 12, 14, 16, 20, 24, 32, 48. Body 14 to 16
  on screens, 24 and up on slides. Weight and size make hierarchy, not colour alone.
- **Spacing**: multiples of 4 (4, 8, 12, 16, 24, 32, 48, 64). The same gap for the same
  relation everywhere; more space between groups than within them.
- **Colour**: a neutral background and text, one accent for what to press, one each for good,
  warning and danger. Text against its ground at a contrast of at least 4.5 to 1 (3 to 1 for
  large text).
- **Corners and lines**: one corner radius for controls and one for cards; hairlines (1 px) in a
  neutral a little darker than the ground.
- **Real content**: real-sounding words, numbers and names, never lorem ipsum. Icons from the
  icon sets (`{ type: "icon", library: "lucide", icon: "rocket" }`), not drawn by hand.

## Check before you say it is done

Ask Canvas, then look (the skill **canvas-tools**): `boxes` lists what is cut off, outside its frame or squeezed, and `look` gives you a picture to judge by eye. Go through each, and fix by changing the items, never by deleting and starting over:
- every frame's children fit inside it; nothing is cut off by `clip`;
- auto layout did what you meant: no child squeezed to nothing, no row overflowing;
- text contrast is enough everywhere, including on pictures and coloured cards;
- things that should line up do; gaps are the same where the relation is the same;
- copies of a component still follow it (no detached copies by accident);
- the top level holds only frames, in a tidy grid.

Then tell the person in a sentence what you made and where it is on the canvas.
