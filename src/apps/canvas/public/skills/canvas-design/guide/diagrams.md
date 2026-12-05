# Diagrams, maps and boards

- **Flows**: boxes as frames (`layout: "horizontal"`, `padding: [10, 14]`, `cornerRadius: 8`, a
  text inside) placed on a grid, 80 px apart. Start at the top left; the main path runs one way.
- **An arrow between two things is a `connection`**, never a line and a head drawn apart (they
  come apart the first time anything moves):
  `{ type: "connection", id: "a-to-b", source: { path: "a", anchor: "bottom" }, target: { path: "b",
  anchor: "top" }, stroke: "#8a93a6", strokeWidth: 2 }`. `path` is the id of what it starts or
  ends at (a box inside a frame by its own id), `anchor` one of `top`, `bottom`, `left`, `right`
  or `center` (the side facing the other end). It curves from side to side, draws its own head
  at the target, and follows both ends when they move. Put connections last, above the boxes.
- **An arrow pointing at nothing in particular** is one path whose outline holds the line and the
  head together, in its own box: `{ type: "path", x: 300, y: 200, width: 120, height: 12, viewBox:
  [0, 0, 120, 12], geometry: "M0 6L118 6M110 1L118 6L110 11", stroke: "#8a93a6", strokeWidth: 2,
  strokeLinecap: "round", strokeLinejoin: "round" }`. The arrow tool (A) draws exactly this.
- **Mind maps and plans**: the subject in the middle, branches as frames around it, one colour per
  branch, lines from the centre.
- **Boards of notes**: `note` items in columns (each column a frame with `layout: "vertical"`,
  `gap: 12` and a title text), so a note added later lands in order.
- **Groups of things** sit in a frame with a soft fill and a title, so the eye sees the group
  before the items.
- Label everything in words. Colour is a second hint, never the only one.
