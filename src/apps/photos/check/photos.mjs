// Photos in a real browser, on a Core started for this check: the graphics card's colour held
// against the plain loop's, pixel by pixel, for every slider and every look; then the editor by
// hand with the card and without it; and what Done writes.
//
//   node check/photos.mjs        starts a Core on 4672, and stops it

import fs from "node:fs";
import path from "node:path";
import { bare, check, done, frameOf, screen, sleep, soon, until, withBrowser, withCore } from "../../check-lib/lib.mjs";

const SHOTS = "/tmp/zphotos/shots";
fs.mkdirSync(SHOTS, { recursive: true });

await withCore({ port: 4672, scratch: "/tmp/zphotos" }, ({ url, root }) =>
	withBrowser(async (browser) => {
		const one = await screen(browser, url);
		await bare(one);
		const FILE = "/Users/ana/Pictures/sunset.png";
		const size = () => fs.statSync(path.join(root, "ana/Pictures/sunset.png")).size;
		const first = size();
		const w = await one.call("window_create", { file: FILE, place: { x: 60, y: 30, w: 1000, h: 620 } });
		await one.page.goto(url);
		const frame = await frameOf(one.page, w.id, "#picture, #paper");
		await one.call("window_focus", { id: w.id });
		await until(one.page, (id) => document.querySelector(`.window.focused[data-id="${id}"]`) && document.querySelector(`.window[data-id="${id}"]`).getAnimations().length === 0, w.id);
		await sleep(400);
		check("the picture is shown", await until(frame, () => document.getElementById("picture")?.naturalWidth > 0 || document.getElementById("paper")?.width > 0));

		// ── the card against the plain loop, on made-up pixels with every kind of colour in them ──
		const compared = await frame.evaluate(async () => {
			const gpu = await import("./gpu.js");
			const px = await import("./pixels.mjs");
			const [w, h] = [96, 64];
			const make = () => {
				const data = new Uint8ClampedArray(w * h * 4);
				for (let y = 0; y < h; y++)
					for (let x = 0; x < w; x++) {
						const i = (y * w + x) * 4;
						data[i] = (x * 255) / (w - 1);
						data[i + 1] = (y * 255) / (h - 1);
						data[i + 2] = ((x * 7 + y * 13) % 256) ^ ((x >> 3) % 2 ? 255 : 0);
						data[i + 3] = x < 8 ? 0 : x < 16 ? 128 : 255;
					}
				return new ImageData(data, w, h);
			};
			const cases = [];
			for (const a of px.ADJUST) for (const v of [a.min / 2, a.max / 2, a.max]) if (v) cases.push([`${a.key} ${v}`, { adjust: { [a.key]: v } }, {}]);
			cases.push(["all the sliders", { adjust: { exposure: 0.4, brightness: -20, contrast: 30, highlights: -40, shadows: 35, saturation: 25, vibrance: 40, warmth: 30, tint: -15, sharpness: 60, vignette: 45 } }, {}]);
			for (const name of px.LOOKS) cases.push([`look ${name}`, { adjust: {}, filter: { name, strength: 100 } }, {}], [`look ${name} at 40`, { adjust: { contrast: 10 }, filter: { name, strength: 40 } }, {}]);
			cases.push(["a piece of a larger picture", { adjust: { vignette: 80, sharpness: 100 } }, { x: 300, y: 120, scale: 2.5, fullW: 2400, fullH: 1600 }]);
			cases.push(["a view zoomed in", { adjust: { sharpness: 90, vignette: -60 } }, { x: 10, y: 10, scale: 0.4, fullW: 4000, fullH: 3000 }]);
			const out = [];
			for (const [name, colour, at] of cases) {
				const plain = make();
				px.process(plain.data, w, h, colour, at);
				const card = gpu.gpuPixels(make(), colour, at);
				if (!card) {
					out.push({ name, missing: true });
					continue;
				}
				let worst = 0;
				let sum = 0;
				let alpha = 0;
				for (let i = 0; i < plain.data.length; i++) {
					const d = Math.abs(plain.data[i] - card[i]);
					if (i % 4 === 3) alpha = Math.max(alpha, d);
					else (worst = Math.max(worst, d)), (sum += d);
				}
				out.push({ name, worst, mean: sum / (w * h * 3), alpha });
			}
			return { on: gpu.gpuOn(), out };
		});
		check("this browser has the graphics card path", compared.on && compared.out.every((c) => !c.missing), JSON.stringify(compared.out.filter((c) => c.missing).map((c) => c.name)));
		const off = compared.out.filter((c) => !c.missing && (c.worst > 2 || c.mean > 0.35 || c.alpha > 0));
		check(`the card and the plain loop agree on every slider and every look (${compared.out.length} cases: no channel more than 2 of 255 apart, clear pixels kept)`, off.length === 0, JSON.stringify(off.slice(0, 6)));
		console.log(`     worst ${Math.max(...compared.out.map((c) => c.worst ?? 0))}, mean ${(compared.out.reduce((s, c) => s + (c.mean ?? 0), 0) / compared.out.length).toFixed(3)} of 255`);

		// ── the editor, by hand ──
		await frame.locator("button", { hasText: /^Edit$/ }).click();
		await frame.locator('#tabs [role="tab"]', { hasText: "Adjust" }).click();
		check("Edit opens the editor on its Adjust sliders", await until(frame, () => !!document.querySelector('input[type="range"][aria-label="Exposure"]')));
		const paper = () => frame.evaluate(() => {
			const c = document.getElementById("paper");
			const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
			let sum = 0;
			const sample = [];
			for (let i = 0; i < d.length; i += 4 * 211) (sum += d[i] + d[i + 1] + d[i + 2]), sample.push(d[i], d[i + 1], d[i + 2]);
			return { sum, sample };
		});
		const before = await paper();
		const slide = async (label, value) => {
			const input = frame.locator(`input[type="range"][aria-label="${label}"]`);
			await input.fill(String(value));
			await sleep(250);
		};
		await slide("Exposure", 0.8);
		await slide("Saturation", 60);
		await slide("Vignette", 50);
		await slide("Sharpness", 40);
		const withCard = await paper();
		check("the sliders change the view at once", withCard.sum !== before.sum);
		await sleep(300);
		await one.page.screenshot({ path: `${SHOTS}/adjust.png` });
		// the same view, drawn by the plain loop
		await frame.evaluate(async () => (await import("./gpu.js")).setGpu(false));
		await slide("Sharpness", 41);
		await slide("Sharpness", 40);
		const plain = await paper();
		const apart = withCard.sample.map((v, i) => Math.abs(v - plain.sample[i]));
		check("the view drawn by the card is the view drawn by the plain loop", Math.max(...apart) <= 3 && apart.reduce((a, b) => a + b, 0) / apart.length < 0.6, `worst ${Math.max(...apart)}, mean ${(apart.reduce((a, b) => a + b, 0) / apart.length).toFixed(3)}`);
		await frame.evaluate(async () => (await import("./gpu.js")).setGpu(true));

		await frame.locator('#tabs [role="tab"]', { hasText: "Filters" }).click();
		await frame.locator("[data-look]").nth(2).click();
		await sleep(300);
		check("a look changes the view", (await paper()).sum !== withCard.sum);
		await one.page.screenshot({ path: `${SHOTS}/look.png` });
		await frame.locator("#done").click();
		check("Done writes the picture as a new version, by the plain loop", await soon(() => size() !== first, 15000), `${first} then ${size()}`);
		const history = await one.call("file_history", { path: FILE });
		check("and the file's history has it", history.history.length >= 2, JSON.stringify(history.history.map((v) => v.version)));

		// ── an agent's edit ──
		const mid = size();
		await one.call("window_act", { id: w.id, action: "adjust", input: { contrast: 20 } });
		check("an agent's adjust writes one more version", await soon(() => size() !== mid, 15000));
		check("nothing went wrong in the page", one.problems.filter((p) => !p.includes("focus-without-user-activation")).length === 0, one.problems.join(" | "));
		done();
	}),
);
