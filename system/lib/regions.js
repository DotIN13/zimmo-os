// Where a window is moved from: for a page whose bar is the window's top row.
//
//   <script src="@lib/regions.js"></script>
//   <header class="z-bar" data-z-drag> … buttons, fields … </header>
//
// The top of a window belongs to its app: there is no title bar over the page, and the app's bar
// sits beside the window's buttons. The shell moves the window but cannot see into the page, so
// the page says which of its parts the window is dragged by (what is marked `data-z-drag`: a bar,
// the top of a sidebar) and what in or over those parts is pressed instead: buttons, fields,
// links, anything marked `data-z-press`, and whatever lies on top of them (a menu, a sheet). It is
// said again whenever the page's layout may have changed, and only when the answer differs.
//
// A page that does not load this, or marks nothing, is dragged by a plain strip along its top
// (frame.css, --z-strip). Nothing of what the page shows is said: only rectangles.

(() => {
	if (window.zimmoRegions) return; // loaded once, however many tags ask
	window.zimmoRegions = true;
	const post = (message) => parent.postMessage({ zimmo: true, ...message }, "*");

	const PRESSED =
		'button, a[href], input, select, textarea, summary, label, [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="slider"], [role="menuitem"], [role="option"], [role="link"], [role="textbox"], [contenteditable=""], [contenteditable="true"], [tabindex]:not([tabindex="-1"]), [draggable="true"], [data-z-press]';
	let saidRegions = "";
	function regions() {
		const bars = [...document.querySelectorAll("[data-z-drag]")];
		if (!bars.length) {
			// the marks were taken off: the shell goes back to its plain strip
			if (saidRegions) post({ type: "regions", width: 0, drag: [], press: [] });
			saidRegions = "";
			return;
		}
		// (everything is measured in the page's own units, and the page's width in them is sent along:
		// the text size the person chose scales the page, and the shell works in its own units)
		const root = document.documentElement.getBoundingClientRect();
		const [vw, vh] = [root.width, (root.width * innerHeight) / Math.max(1, innerWidth)];
		const seen = (el) => (el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : true);
		const box = (el) => {
			const r = el.getBoundingClientRect();
			const [x, y, x2, y2] = [Math.max(0, r.left), Math.max(0, r.top), Math.min(vw, r.right), Math.min(vh, r.bottom)];
			return x2 - x > 0.5 && y2 - y > 0.5 ? [x, y, x2 - x, y2 - y].map((n) => Math.round(n * 2) / 2) : null;
		};
		const shown = bars.filter(seen);
		const drag = shown.map(box).filter(Boolean);
		const press = [];
		for (const bar of shown) for (const el of bar.querySelectorAll(PRESSED)) if (seen(el)) press.push(box(el));
		// what lies over a bar is found by asking what is on top at points along it
		const over = new Set();
		for (const [x, y, w, h] of drag) {
			for (const py of [y + 3, y + h / 2, y + h - 3]) {
				for (let px = x + 4; px < x + w; px += 20) {
					let top = document.elementFromPoint(px, py);
					if (!top || top === document.body || top === document.documentElement || shown.some((bar) => bar.contains(top))) continue;
					// the whole of the thing on top: its outermost part that does not hold a bar itself
					while (top.parentElement && top.parentElement !== document.body && !shown.some((bar) => top.parentElement.contains(bar))) top = top.parentElement;
					over.add(top);
				}
			}
		}
		for (const el of over) press.push(box(el));
		const said = JSON.stringify([vw, drag, press.filter(Boolean)]);
		if (said === saidRegions) return;
		saidRegions = said;
		post({ type: "regions", width: vw, drag, press: press.filter(Boolean) });
	}
	// once a frame at most, and once more a little later, when what moved has come to rest
	let regionsDue = 0;
	let regionsLater = null;
	const measure = () => {
		regionsDue ||= requestAnimationFrame(() => ((regionsDue = 0), regions()));
		clearTimeout(regionsLater);
		regionsLater = setTimeout(regions, 260);
	};
	const watchRegions = () => {
		new MutationObserver(measure).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "disabled", "data-z-drag", "data-z-press", "aria-hidden", "open"] });
		new ResizeObserver(measure).observe(document.documentElement);
		// (the keyboard going into a field or out of it can change a bar too: a search field that opens)
		for (const type of ["scroll", "transitionend", "animationend", "pointerup", "keyup", "focusin", "focusout", "input"]) addEventListener(type, measure, { passive: true, capture: true });
		document.fonts?.ready.then(measure);
		measure();
	};
	if (document.readyState === "loading") addEventListener("DOMContentLoaded", watchRegions, { once: true });
	else watchRegions();
})();
