// Where desktop icons sit. An icon nobody has moved sits in a grid that fills from the top right.
// One that was dragged somewhere stays there: its place is kept in the shell's state
// (desktop_arrange), so it is the same after a reload and on every screen, an agent can arrange
// icons too, and a move can be undone.

export const GRID = { w: 90, h: 90, stepX: 100, stepY: 96, top: 120, right: 24, foot: 240 };

export interface Point {
	x: number;
	y: number;
}
export interface Size {
	w: number;
	h: number;
}

/** A place kept on the desktop as it is now: a place made on a wide screen still shows on a narrow one. */
export const onDesk = ({ x, y }: Point, desk: Size): Point => ({ x: Math.max(0, Math.min(desk.w - GRID.w, x)), y: Math.max(4, Math.min(desk.h - GRID.h, y)) });

/**
 * Puts every icon where it belongs: at its own place, or in the grid. A moved icon still counts
 * for its cell in the grid, so moving one never makes the others shift; a cell a moved icon sits
 * on is passed over. Answers each name's place and whether it is the icon's own.
 */
export function layIcons(names: string[], places: Record<string, Point | undefined>, desk: Size): Map<string, Point & { placed: boolean }> {
	const placed = names.filter((name) => places[name]).map((name) => onDesk(places[name] as Point, desk));
	const perColumn = Math.max(1, Math.floor((desk.h - GRID.top - GRID.foot) / GRID.stepY));
	let cell = 0;
	const nextCell = (): Point => {
		for (;;) {
			const x = desk.w - GRID.right - GRID.w - Math.floor(cell / perColumn) * GRID.stepX;
			const y = GRID.top + (cell % perColumn) * GRID.stepY;
			cell++;
			if (x < 0 || !placed.some((p) => Math.abs(p.x - x) < GRID.w - 10 && Math.abs(p.y - y) < GRID.h - 10)) return { x: Math.max(0, x), y };
		}
	};
	const out = new Map<string, Point & { placed: boolean }>();
	for (const name of names) {
		const own = places[name];
		if (own) cell++;
		out.set(name, own ? { ...onDesk(own, desk), placed: true } : { ...nextCell(), placed: false });
	}
	return out;
}
