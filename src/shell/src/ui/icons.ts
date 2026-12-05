// Icons: the same Lucide set the apps draw with (system/lib/icons.js), taken in when the shell is
// built. svg("bell", 14) is the markup of one icon, drawn in the current text colour.

import { icon } from "../../../../system/lib/icons.js";

export const svg = (name: string, size = 14, stroke = 2): string => icon(name, size, stroke);
