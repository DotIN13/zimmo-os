// Icons the Web page app needs that system/lib/icons.js does not have: Lucide (ISC licence), the
// inner markup of each 24 by 24 icon, in the same form. icon() here finds both.

import { ICONS as SHARED } from "./@lib/icons.js";

const OWN = {
	"code": "<path d=\"m16 18 6-6-6-6\" /><path d=\"m8 6-6 6 6 6\" />",
	"redo-2": "<path d=\"m15 14 5-5-5-5\" /><path d=\"M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13\" />",
	"wrap-text": "<path d=\"m16 16-3 3 3 3\" /><path d=\"M3 12h14.5a1 1 0 0 1 0 7H13\" /><path d=\"M3 19h6\" /><path d=\"M3 5h18\" />",
	"case-sensitive": "<path d=\"m2 16 4.039-9.69a.5.5 0 0 1 .923 0L11 16\" /><path d=\"M22 9v7\" /><path d=\"M3.304 13h6.392\" /><circle cx=\"18.5\" cy=\"12.5\" r=\"3.5\" />",
	// the shared globe with a line through it
	"globe-off": `${SHARED.globe}<path d="m3 3 18 18" />`,
	"replace": "<path d=\"M14 4a1 1 0 0 1 1-1\" /><path d=\"M15 10a1 1 0 0 1-1-1\" /><path d=\"M21 4a1 1 0 0 0-1-1\" /><path d=\"M21 9a1 1 0 0 1-1 1\" /><path d=\"m3 7 3 3 3-3\" /><path d=\"M6 10V5a2 2 0 0 1 2-2h2\" /><rect x=\"3\" y=\"14\" width=\"7\" height=\"7\" rx=\"1\" />",
};

export function icon(name, size = 16, stroke = 2) {
	const inner = OWN[name] ?? SHARED[name] ?? SHARED.file;
	return `<svg class="icon" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}
