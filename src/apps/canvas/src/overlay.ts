// The marks over the picture: what is selected and its handles, what the pointer is over, guides
// while something is moved, the marquee, where a dragged item would land, and the names of frames.
// The engine says where each is, on the stage; this draws them at the screen's own scale, so a
// handle is the same size at any zoom.

import type { View } from "./draw";

type Point = [number, number];

export interface Overlay {
	selection: Array<{ key: string; corners: Point[] }>;
	box: { corners: Point[]; free: boolean } | null;
	size: string | null;
	hover: Point[] | null;
	scope: Point[] | null;
	guides: Array<[number, number, number, number]>;
	marquee: [number, number, number, number] | null;
	target: Point[] | null;
	slot: [number, number, number, number] | null;
	labels: Array<{ key: string; x: number; y: number; w: number; text: string; selected: boolean; component: boolean }>;
	pen: unknown;
	/** With Option held: distances from the selection, each a line and its length. */
	measure?: Array<{ a: Point; b: Point; label: string }>;
	/** A path whose points are being edited: its outline, its points, the chosen one's handles. */
	points: { key: string; d: string; anchors: Array<{ at: Point; seg: number; on: boolean }>; handles: Array<[Point, Point]> } | null;
}

const ACCENT = "#0a84ff";
const COMPONENT = "#a45cf6";

export function drawOverlay(ctx: CanvasRenderingContext2D, o: Overlay, v: View, dark: boolean, pixelGrid = true) {
	ctx.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
	ctx.clearRect(0, 0, v.width, v.height);
	const on = ([x, y]: Point): Point => [x * v.zoom + v.x, y * v.zoom + v.y];
	const loop = (corners: Point[]) => {
		ctx.beginPath();
		corners.map(on).forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
		ctx.closePath();
	};
	ctx.lineJoin = "round";

	// the pixel grid, from 800%: a line between every two pixels of the drawing
	if (pixelGrid && v.zoom >= 8) {
		ctx.save();
		ctx.strokeStyle = dark ? "#ffffff14" : "#0000000f";
		ctx.lineWidth = 1;
		ctx.beginPath();
		const [x0, y0] = [Math.floor(-v.x / v.zoom), Math.floor(-v.y / v.zoom)];
		const [x1, y1] = [x0 + Math.ceil(v.width / v.zoom) + 1, y0 + Math.ceil(v.height / v.zoom) + 1];
		for (let x = x0; x <= x1; x++) {
			const sx = Math.round(x * v.zoom + v.x) + 0.5;
			ctx.moveTo(sx, 0);
			ctx.lineTo(sx, v.height);
		}
		for (let y = y0; y <= y1; y++) {
			const sy = Math.round(y * v.zoom + v.y) + 0.5;
			ctx.moveTo(0, sy);
			ctx.lineTo(v.width, sy);
		}
		ctx.stroke();
		ctx.restore();
	}

	// the names of frames, above their top left corner
	ctx.font = "500 11px Inter, system-ui, sans-serif";
	ctx.textBaseline = "bottom";
	for (const label of o.labels) {
		const [x, y] = on([label.x, label.y]);
		ctx.fillStyle = label.selected ? (label.component ? COMPONENT : ACCENT) : label.component ? COMPONENT : dark ? "#ffffff80" : "#00000073";
		let text = label.text;
		const room = Math.max(20, label.w * v.zoom);
		while (text.length > 1 && ctx.measureText(text).width > room) text = text.slice(0, -2) + "…";
		ctx.fillText(text, x, y - 5);
	}

	if (o.scope) {
		loop(o.scope);
		ctx.setLineDash([4, 3]);
		ctx.strokeStyle = dark ? "#ffffff55" : "#00000040";
		ctx.lineWidth = 1;
		ctx.stroke();
		ctx.setLineDash([]);
	}
	if (o.hover) {
		loop(o.hover);
		ctx.strokeStyle = ACCENT;
		ctx.lineWidth = 2;
		ctx.stroke();
	}
	if (o.target) {
		loop(o.target);
		ctx.strokeStyle = ACCENT;
		ctx.lineWidth = 2;
		ctx.stroke();
		ctx.fillStyle = "#0a84ff14";
		ctx.fill();
	}
	if (o.slot) {
		const [a, b] = [on([o.slot[0], o.slot[1]]), on([o.slot[2], o.slot[3]])];
		ctx.beginPath();
		ctx.moveTo(a[0], a[1]);
		ctx.lineTo(b[0], b[1]);
		ctx.strokeStyle = ACCENT;
		ctx.lineWidth = 2.5;
		ctx.lineCap = "round";
		ctx.stroke();
	}
	for (const item of o.selection) {
		loop(item.corners);
		ctx.strokeStyle = ACCENT;
		ctx.lineWidth = o.selection.length > 1 ? 1 : 1.5;
		ctx.stroke();
	}
	if (o.box) {
		const c = o.box.corners.map(on);
		if (o.selection.length > 1) {
			loop(o.box.corners);
			ctx.strokeStyle = ACCENT;
			ctx.lineWidth = 1.5;
			ctx.stroke();
		}
		if (o.box.free) {
			// eight handles: the corners and the middles of the sides
			const mid = (a: Point, b: Point): Point => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
			const spots = [c[0], mid(c[0], c[1]), c[1], mid(c[1], c[2]), c[2], mid(c[2], c[3]), c[3], mid(c[3], c[0])];
			const long = Math.hypot(c[1][0] - c[0][0], c[1][1] - c[0][1]);
			const tall = Math.hypot(c[3][0] - c[0][0], c[3][1] - c[0][1]);
			spots.forEach(([x, y], i) => {
				// the middles give way when the box is too small to hold them apart
				if (i % 2 && (i % 4 === 1 ? long : tall) < 28) return;
				ctx.beginPath();
				ctx.rect(x - 4, y - 4, 8, 8);
				ctx.fillStyle = "#fff";
				ctx.fill();
				ctx.strokeStyle = ACCENT;
				ctx.lineWidth = 1.5;
				ctx.stroke();
			});
		}
		if (o.size) {
			// how large it is, under the box
			const low = c.reduce((m, p) => (p[1] > m[1] ? p : m));
			const cx = (Math.min(...c.map((p) => p[0])) + Math.max(...c.map((p) => p[0]))) / 2;
			ctx.font = "600 11px Inter, system-ui, sans-serif";
			const w = ctx.measureText(o.size).width + 12;
			ctx.beginPath();
			ctx.roundRect(cx - w / 2, low[1] + 8, w, 18, 5);
			ctx.fillStyle = ACCENT;
			ctx.fill();
			ctx.fillStyle = "#fff";
			ctx.textAlign = "center";
			ctx.textBaseline = "middle";
			ctx.fillText(o.size, cx, low[1] + 17.5);
			ctx.textAlign = "left";
		}
	}
	for (const [x1, y1, x2, y2] of o.guides) {
		const [a, b] = [on([x1, y1]), on([x2, y2])];
		ctx.beginPath();
		ctx.moveTo(a[0], a[1]);
		ctx.lineTo(b[0], b[1]);
		ctx.strokeStyle = "#ff3b82";
		ctx.lineWidth = 1;
		ctx.stroke();
	}
	if (o.marquee) {
		const [x, y] = on([o.marquee[0], o.marquee[1]]);
		ctx.beginPath();
		ctx.rect(x, y, o.marquee[2] * v.zoom, o.marquee[3] * v.zoom);
		ctx.fillStyle = "#0a84ff1a";
		ctx.fill();
		ctx.strokeStyle = ACCENT;
		ctx.lineWidth = 1;
		ctx.stroke();
	}
	// the outline being drawn with the pen: its points so far
	const drawn = o.pen as { points?: Point[]; closed?: boolean; d?: string } | null;
	if (drawn?.points?.length) {
		ctx.save();
		ctx.translate(v.x, v.y);
		ctx.scale(v.zoom, v.zoom);
		ctx.strokeStyle = ACCENT;
		ctx.lineWidth = 1.5 / v.zoom;
		if (drawn.d) ctx.stroke(new Path2D(drawn.d));
		ctx.restore();
		ctx.strokeStyle = ACCENT;
		ctx.lineWidth = 1.5;
		for (const [x, y] of drawn.points.map(on)) {
			ctx.beginPath();
			ctx.arc(x, y, 3.5, 0, Math.PI * 2);
			ctx.fillStyle = "#fff";
			ctx.fill();
			ctx.stroke();
		}
	}
	// a path being edited: its outline, its handles, then its points on top
	if (o.points) {
		ctx.save();
		ctx.translate(v.x, v.y);
		ctx.scale(v.zoom, v.zoom);
		ctx.strokeStyle = ACCENT;
		ctx.lineWidth = 1 / v.zoom;
		ctx.stroke(new Path2D(o.points.d));
		ctx.restore();
		ctx.lineWidth = 1;
		for (const [a, h] of o.points.handles) {
			const [ax, ay] = on(a);
			const [hx, hy] = on(h);
			ctx.beginPath();
			ctx.moveTo(ax, ay);
			ctx.lineTo(hx, hy);
			ctx.strokeStyle = ACCENT;
			ctx.stroke();
			ctx.beginPath();
			ctx.arc(hx, hy, 3.5, 0, Math.PI * 2);
			ctx.fillStyle = "#fff";
			ctx.fill();
			ctx.stroke();
		}
		for (const p of o.points.anchors) {
			const [x, y] = on(p.at);
			ctx.beginPath();
			ctx.rect(x - 4, y - 4, 8, 8);
			ctx.fillStyle = p.on ? ACCENT : "#fff";
			ctx.fill();
			ctx.strokeStyle = ACCENT;
			ctx.lineWidth = 1.5;
			ctx.stroke();
		}
	}
	// distances, with Option held, in pen.dev's red
	for (const m of o.measure ?? []) {
		const [ax, ay] = on(m.a);
		const [bx, by] = on(m.b);
		ctx.strokeStyle = "#F24518";
		ctx.lineWidth = 1;
		ctx.beginPath();
		ctx.moveTo(ax, ay);
		ctx.lineTo(bx, by);
		ctx.stroke();
		ctx.font = "600 11px Inter, system-ui, sans-serif";
		const w = ctx.measureText(m.label).width + 8;
		const [mx, my] = [(ax + bx) / 2, (ay + by) / 2];
		ctx.fillStyle = "#F24518";
		ctx.beginPath();
		ctx.roundRect(mx - w / 2, my - 9, w, 18, 4);
		ctx.fill();
		ctx.fillStyle = "#fff";
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.fillText(m.label, mx, my + 0.5);
		ctx.textAlign = "start";
	}
}
