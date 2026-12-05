// Side panels the person makes wider or narrower: part of the kit, for any app.
//
//   <script src="@lib/panels.js"></script>
//   <nav class="z-sidebar" id="side" data-z-resize="right"> … </nav>     a handle on its right edge
//   <aside id="info" data-z-resize="left" data-z-min="220" data-z-max="520"> … </aside>
//
// A panel marked `data-z-resize` gets a thin handle on the edge it names: drag it, or focus it and
// use the arrow keys (Shift for bigger steps); two clicks put the panel back to its own width. Each
// panel needs an `id`. How wide each one is, is the person's choice for that app on this machine:
// the shell keeps it (a view setting, nothing in the file) and every window of the app opens with it.
// Panels that appear later (a page that draws its sidebar after loading) are found too.

(() => {
	if (window.zimmoPanels) return; // loaded once, however many tags ask
	window.zimmoPanels = true;

	const style = document.createElement("style");
	style.textContent = `
		.z-resize { position: absolute; width: 9px; z-index: 25; cursor: col-resize; touch-action: none; outline: 0 }
		.z-resize::after { content: ""; position: absolute; top: 12px; bottom: 12px; left: 4px; width: 1px; border-radius: 1px; background: transparent; transition: background 0.15s }
		.z-resize:hover::after, .z-resize:focus-visible::after, .z-resize.on::after { background: var(--z-accent, #007aff); width: 2px; left: 3.5px }
		html.z-resizing, html.z-resizing * { cursor: col-resize !important; user-select: none !important }
	`;
	document.head.append(style);

	let kept = null; // { panelId: width } for this app, once the shell has said
	const ask = (method, args) => window.zimmo?.host?.(method, args) ?? Promise.reject(new Error("no bridge"));
	const ready = (window.zimmo?.ready ?? Promise.resolve())
		.then(() => ask("layout", {}))
		.then((got) => (kept = got?.panels ?? {}))
		.catch(() => (kept = {}));
	let saving = 0;
	const save = (id, width) => {
		if (kept) kept[id] = width;
		clearTimeout(saving);
		saving = setTimeout(() => ask("layout", { set: { [id]: width } }).catch(() => {}), 250);
	};

	function wire(panel) {
		if (panel.dataset.zResizeWired || !panel.id) return;
		panel.dataset.zResizeWired = "1";
		const edge = panel.dataset.zResize === "left" ? "left" : "right";
		const min = Number(panel.dataset.zMin) || 160;
		const max = Number(panel.dataset.zMax) || 520;
		// the handle lies on the panel's parent, along the panel's edge: inside a panel that scrolls it
		// would scroll away with what is in it
		const host = panel.parentElement;
		if (!host) return;
		if (getComputedStyle(host).position === "static") host.style.position = "relative";
		const handle = document.createElement("div");
		handle.className = "z-resize";
		handle.dataset.edge = edge;
		handle.dataset.zPress = "";
		handle.setAttribute("role", "separator");
		handle.setAttribute("aria-orientation", "vertical");
		handle.setAttribute("aria-label", `Width of ${panel.getAttribute("aria-label") ?? "the panel"}`);
		handle.tabIndex = 0;
		host.append(handle);
		const place = () => {
			const shown = !panel.hidden && panel.offsetWidth > 0;
			handle.style.display = shown ? "" : "none";
			if (!shown) return;
			handle.style.top = `${panel.offsetTop}px`;
			handle.style.height = `${panel.offsetHeight}px`;
			handle.style.left = `${panel.offsetLeft + (edge === "right" ? panel.offsetWidth : 0) - 4.5}px`;
		};
		new ResizeObserver(place).observe(panel);
		new ResizeObserver(place).observe(host);
		new MutationObserver(place).observe(panel, { attributes: true, attributeFilter: ["hidden", "style", "class"] });
		place();
		const set = (width, keep) => {
			const w = Math.round(Math.max(min, Math.min(max, width)));
			panel.style.width = `${w}px`;
			panel.style.flex = "none";
			handle.setAttribute("aria-valuenow", String(w));
			handle.setAttribute("aria-valuemin", String(min));
			handle.setAttribute("aria-valuemax", String(max));
			if (keep) save(panel.id, w);
			// the page lays itself out again (a canvas measures its stage, regions are said again)
			dispatchEvent(new Event("resize"));
		};
		ready.then(() => kept?.[panel.id] && set(kept[panel.id], false));
		handle.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			e.preventDefault();
			handle.setPointerCapture(e.pointerId);
			handle.classList.add("on");
			document.documentElement.classList.add("z-resizing");
			const [startX, startW] = [e.clientX, panel.getBoundingClientRect().width];
			const move = (m) => set(startW + (edge === "right" ? m.clientX - startX : startX - m.clientX), false);
			const up = (u) => {
				handle.removeEventListener("pointermove", move);
				handle.removeEventListener("pointerup", up);
				handle.removeEventListener("pointercancel", up);
				handle.classList.remove("on");
				document.documentElement.classList.remove("z-resizing");
				void u;
				set(panel.getBoundingClientRect().width, true);
			};
			handle.addEventListener("pointermove", move);
			handle.addEventListener("pointerup", up);
			handle.addEventListener("pointercancel", up);
		});
		handle.addEventListener("dblclick", () => {
			panel.style.width = "";
			panel.style.flex = "";
			if (kept) delete kept[panel.id];
			ask("layout", { set: { [panel.id]: null } }).catch(() => {});
			dispatchEvent(new Event("resize"));
		});
		handle.addEventListener("keydown", (e) => {
			const step = e.shiftKey ? 40 : 10;
			const now = panel.getBoundingClientRect().width;
			const grow = edge === "right" ? 1 : -1;
			if (e.key === "ArrowRight") set(now + step * grow, true);
			else if (e.key === "ArrowLeft") set(now - step * grow, true);
			else if (e.key === "Home") set(min, true);
			else if (e.key === "End") set(max, true);
			else return;
			e.preventDefault();
			e.stopPropagation();
		});
	}

	const scan = () => document.querySelectorAll("[data-z-resize]").forEach(wire);
	if (document.readyState === "loading") addEventListener("DOMContentLoaded", scan);
	else scan();
	new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });
})();
