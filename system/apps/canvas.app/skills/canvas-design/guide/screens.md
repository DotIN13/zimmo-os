# Screens, web pages and dashboards

## Sizes

| Kind | Frame |
|---|---|
| phone | 390 by 844 |
| tablet | 834 by 1194 |
| laptop page or app | 1440 wide, height `fit_content` for a page, 900 for an app |
| dashboard | 1440 by 900 |

## The skeleton first

Make the screen frame (`layout: "vertical"`, `clip: true`, the background `fill`), then its
sections as empty frames with names (Header, Hero, Features, Footer; or Sidebar and Main), each
`width: "fill_container"`. Insert the skeleton in one `insert`, so the person sees the plan at
once; then fill one section at a time.

- An app with a sidebar: the screen `layout: "horizontal"`; Sidebar `width: 240`, `height:
  "fill_container"`, `layout: "vertical"`; Main `width: "fill_container"`.
- A web page: sections stacked, each with `padding: [64, 120]` on a laptop, `[32, 20]` on a phone,
  and its content in a frame of a set width (1200) centred with `alignItems: "center"`.

## Parts

- **Buttons**: a frame `layout: "horizontal"`, `padding: [10, 16]`, `gap: 8`, `alignItems:
  "center"`, `cornerRadius` 8, a text and maybe an icon. One primary button per view.
- **Fields**: a frame with a label text above an input frame (`height: 40`, a 1 px stroke,
  `padding: [0, 12]`).
- **Cards**: a frame `layout: "vertical"`, `padding: 20`, `gap: 12`, a fill a step off the
  background, `cornerRadius` 12.
- **Tables**: a frame per row (`layout: "horizontal"`), each cell `width: "fill_container"` or a
  set width for narrow columns; the header row bolder and quieter in colour; a 1 px line between
  rows. Numbers right-aligned.
- **Navigation**: the current place marked by weight and a background, not colour alone.

## Dashboards

Lead with the three or four numbers that matter, large, each with its label and what it is
measured in. Charts go below, each with a title that says what to see in it. Keep everything on
one screen: a dashboard does not scroll.
