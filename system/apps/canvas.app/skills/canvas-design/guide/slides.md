# Slides

- Each slide is a top-level frame of 1920 by 1080, `clip: true`, in a row from left to right in
  the order they are shown, 100 px apart (a second row below continues the order). Name them
  `1 Title`, `2 Problem`. The person presents them with Present (Command Return) in that order.
- One idea per slide, said as a sentence in its title. Text 32 and up, titles 64 and up; six
  lines at most.
- A slide master is a component: make the layout once (title, body, footer with a page number)
  and copy it for each slide, changing the words with `descendants`.
- Keep a margin of 120 px on every side. Pictures fill their frame (`mode: "fill"`) or sit inside
  the margin, never in between.
- Charts and diagrams are drawn large and simple, with the one number or line that matters in
  the accent colour.
