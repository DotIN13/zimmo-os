// The colour maths of Photos on the graphics card (spec §11.5: Photos on GPU shaders with a plain
// canvas path). What pixels.mjs does to a piece of pixels in a loop, two small shaders do to all
// of them at once, so a slider keeps up on a large window. It is the same arithmetic, step for
// step, from the same tables pixels.mjs compiles: the plain path stays the measure (it writes the
// file at Done, and Node tests it with known pixels), and check/photos.mjs holds the two against
// each other.
//
// One call, gpuProcess(imageData, colour, frame): the piece of pixels as the canvas hands it
// over, what colour does ({ adjust, filter }), and where the piece lies in the picture. It answers
// a canvas with the result, or null when the card cannot do it (no WebGL 2, a piece too large, a
// sharpening neighbourhood too wide to walk for every pixel): the caller then takes the plain path.

import { compile, filterValues, sharpRadius } from "./pixels.mjs";

const VERTEX = `#version 300 es
void main() {
	// one triangle over the whole target
	vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
	gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// The sliders, then the look: twice what pixels.mjs calls run(). A pixel is worked in 0 to 255, as
// there, and rounded to whole bytes after each of the two, as a canvas's own array rounds.
const COLOUR = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uSrc;
uniform sampler2D uLut0;   // 256 by 1: the red, green and blue tables of the sliders
uniform sampler2D uLut1;   // and of the look
uniform sampler2D uRatio0; // 256 by 1, one float each: the gain by brightness (highlights, shadows)
uniform sampler2D uRatio1;
uniform vec3 uOn0;         // which parts do anything: tables, gain, saturation
uniform vec3 uOn1;
uniform vec3 uSat0;        // saturation, vibrance, sepia
uniform vec3 uSat1;
out vec4 outColor;
const vec3 L = vec3(0.2126, 0.7152, 0.0722);

vec3 stage(vec3 c, sampler2D lut, sampler2D ratio, vec3 on, vec3 s) {
	if (on.x > 0.5) {
		c = vec3(texelFetch(lut, ivec2(int(c.r), 0), 0).r, texelFetch(lut, ivec2(int(c.g), 0), 0).g, texelFetch(lut, ivec2(int(c.b), 0), 0).b) * 255.0;
		c = floor(c + 0.5);
	}
	if (on.y > 0.5) {
		int at = (int(c.r) * 54 + int(c.g) * 183 + int(c.b) * 19) >> 8;
		c *= texelFetch(ratio, ivec2(at, 0), 0).r;
	}
	if (on.z > 0.5) {
		c = min(c, 255.0);
		float y = dot(c, L);
		float f = s.x;
		if (s.y != 0.0) {
			float hi = max(c.r, max(c.g, c.b));
			float lo = min(c.r, min(c.g, c.b));
			f *= 1.0 + s.y * (1.0 - (hi - lo) / 255.0);
		}
		if (f != 1.0) c = y + (c - y) * f;
		if (s.z != 0.0) {
			vec3 sepia = vec3(dot(c, vec3(0.393, 0.769, 0.189)), dot(c, vec3(0.349, 0.686, 0.168)), dot(c, vec3(0.272, 0.534, 0.131)));
			c += (sepia - c) * s.z;
		}
	}
	return clamp(floor(c + 0.5), 0.0, 255.0);
}

void main() {
	vec4 px = texelFetch(uSrc, ivec2(gl_FragCoord.xy), 0);
	vec3 c = floor(px.rgb * 255.0 + 0.5);
	c = stage(c, uLut0, uRatio0, uOn0, uSat0);
	c = stage(c, uLut1, uRatio1, uOn1, uSat1);
	outColor = vec4(c / 255.0, px.a);
}`;

// Sharpening (an unsharp mask on brightness over a square of neighbours, edges repeating) and the
// vignette: the two that need to know where a pixel is. This pass also turns the picture the right
// way up for the canvas it is drawn to.
const PLACE = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uImg;
uniform ivec2 uSize;
uniform float uSharp;  // 0, or the amount as pixels.mjs scales it
uniform int uRadius;
uniform float uVignette; // -1 to 1
uniform vec3 uFrame;   // where this piece starts in the picture (x, y) and how many of its pixels one of these covers
uniform vec2 uFull;    // the picture's size
out vec4 outColor;
const vec3 L = vec3(0.2126, 0.7152, 0.0722);

void main() {
	ivec2 p = ivec2(int(gl_FragCoord.x), uSize.y - 1 - int(gl_FragCoord.y));
	vec4 px = texelFetch(uImg, p, 0);
	vec3 c = floor(px.rgb * 255.0 + 0.5);
	if (uSharp > 0.0) {
		float sum = 0.0;
		for (int dy = -uRadius; dy <= uRadius; dy++) {
			for (int dx = -uRadius; dx <= uRadius; dx++) {
				ivec2 q = clamp(p + ivec2(dx, dy), ivec2(0), uSize - 1);
				sum += dot(floor(texelFetch(uImg, q, 0).rgb * 255.0 + 0.5), L);
			}
		}
		float span = float(2 * uRadius + 1);
		c += (dot(c, L) - sum / (span * span)) * uSharp;
		c = clamp(floor(c + 0.5), 0.0, 255.0);
	}
	if (uVignette != 0.0) {
		vec2 n = (uFrame.xy + (vec2(p) + 0.5) * uFrame.z) / uFull * 2.0 - 1.0;
		// 0 at the centre, 1 at a corner; nothing happens in the middle third
		float t = clamp((sqrt(dot(n, n) / 2.0) - 0.35) / 0.65, 0.0, 1.0);
		float fall = t * t * (3.0 - 2.0 * t);
		if (uVignette > 0.0) c *= 1.0 - 0.75 * uVignette * fall;
		else c += (255.0 - c) * (-0.6 * uVignette * fall);
		c = clamp(floor(c + 0.5), 0.0, 255.0);
	}
	outColor = vec4(c / 255.0, px.a);
}`;

/** The widest neighbourhood walked for every pixel: (2 × 6 + 1)² looks each. Wider than that the plain path is taken. */
const WIDEST = 6;

let card = null; // what was made on the graphics card, once
let off = false; // the plain path was asked for, or the card failed

/** Asks for the plain path whatever the card can do (and back). The checks hold the two against each other with it. */
export function setGpu(on) {
	off = !on;
}
export const gpuOn = () => !off && card !== false;

function program(gl, fragment) {
	const make = (type, source) => {
		const shader = gl.createShader(type);
		gl.shaderSource(shader, source);
		gl.compileShader(shader);
		if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "shader");
		return shader;
	};
	const p = gl.createProgram();
	gl.attachShader(p, make(gl.VERTEX_SHADER, VERTEX));
	gl.attachShader(p, make(gl.FRAGMENT_SHADER, fragment));
	gl.linkProgram(p);
	if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "program");
	const uniforms = {};
	for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
		const name = gl.getActiveUniform(p, i).name;
		uniforms[name] = gl.getUniformLocation(p, name);
	}
	return { p, u: uniforms };
}

function start() {
	const canvas = document.createElement("canvas");
	// straight colour out, as a 2D canvas's own pixels are: a clear pixel keeps its colour
	const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true, powerPreference: "high-performance" });
	if (!gl) return false;
	try {
		const texture = (unit) => {
			const t = gl.createTexture();
			gl.activeTexture(gl.TEXTURE0 + unit);
			gl.bindTexture(gl.TEXTURE_2D, t);
			for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
			return t;
		};
		const made = { canvas, gl, colour: program(gl, COLOUR), place: program(gl, PLACE), src: texture(0), lut: [texture(1), texture(2)], ratio: [texture(3), texture(4)], mid: texture(5), frame: gl.createFramebuffer(), w: 0, h: 0, most: gl.getParameter(gl.MAX_TEXTURE_SIZE) };
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
		gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
		// a card that is taken away (the computer slept, the driver fell over) is made again when it is next needed
		canvas.addEventListener("webglcontextlost", () => (card = null));
		return made;
	} catch (err) {
		console.warn("[photos] the graphics card path is off:", err?.message ?? err);
		return false;
	}
}

/** One of the two things colour does (the sliders, the look), as the tables and numbers the shader reads. */
function load(c, stage, values) {
	const { gl } = c;
	const p = values ? compile(values) : { r: null, ratio: null, colour: false, sat: 1, vib: 0, sepia: 0 };
	if (p.r) {
		const lut = new Uint8Array(256 * 4);
		for (let i = 0; i < 256; i++) (lut[i * 4] = p.r[i]), (lut[i * 4 + 1] = p.g[i]), (lut[i * 4 + 2] = p.b[i]), (lut[i * 4 + 3] = 255);
		gl.activeTexture(gl.TEXTURE1 + stage);
		gl.bindTexture(gl.TEXTURE_2D, c.lut[stage]);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, lut);
	}
	if (p.ratio) {
		gl.activeTexture(gl.TEXTURE3 + stage);
		gl.bindTexture(gl.TEXTURE_2D, c.ratio[stage]);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, 256, 1, 0, gl.RED, gl.FLOAT, p.ratio);
	}
	const u = c.colour.u;
	gl.uniform1i(u[`uLut${stage}`], 1 + stage);
	gl.uniform1i(u[`uRatio${stage}`], 3 + stage);
	gl.uniform3f(u[`uOn${stage}`], p.r ? 1 : 0, p.ratio ? 1 : 0, p.colour ? 1 : 0);
	gl.uniform3f(u[`uSat${stage}`], p.sat, p.vib, p.sepia);
}

export function gpuProcess(image, colour = {}, frame = {}) {
	if (off || card === false) return null;
	card ??= start();
	if (!card) return null;
	const c = card;
	const { gl } = c;
	const [w, h] = [image.width, image.height];
	if (w > c.most || h > c.most || gl.isContextLost()) return null;

	// what pixels.mjs's process() works out before its loops
	const adjust = colour.adjust ?? {};
	const look = colour.filter && colour.filter.name && colour.filter.name !== "none" ? filterValues(colour.filter.name, colour.filter.strength ?? 100) : null;
	const sharp = (adjust.sharpness ?? 0) + (look?.sharpness ?? 0);
	let amount = 0;
	let radius = 1;
	if (sharp > 0 && w >= 2 && h >= 2) {
		const wide = sharpRadius(frame.fullW ?? w, frame.fullH ?? h) / (frame.scale ?? 1);
		amount = Math.min(100, sharp) * Math.min(1, wide);
		radius = Math.max(1, Math.round(Math.max(1, wide)));
		if (radius > WIDEST) return null;
	}
	const dark = Math.max(-100, Math.min(100, (adjust.vignette ?? 0) + (look?.vignette ?? 0)));

	try {
		if (c.canvas.width !== w || c.canvas.height !== h) [c.canvas.width, c.canvas.height] = [w, h];
		gl.viewport(0, 0, w, h);
		// the piece of pixels, as the canvas handed it over
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, c.src);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, image.data);
		// the sliders and the look, into a picture kept on the card
		gl.activeTexture(gl.TEXTURE5);
		gl.bindTexture(gl.TEXTURE_2D, c.mid);
		if (c.w !== w || c.h !== h) (gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null), (c.w = w), (c.h = h));
		gl.bindFramebuffer(gl.FRAMEBUFFER, c.frame);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, c.mid, 0);
		gl.useProgram(c.colour.p);
		gl.uniform1i(c.colour.u.uSrc, 0);
		load(c, 0, adjust);
		load(c, 1, look);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
		// sharpening and the vignette, onto the canvas
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.useProgram(c.place.p);
		const u = c.place.u;
		gl.uniform1i(u.uImg, 5);
		gl.uniform2i(u.uSize, w, h);
		gl.uniform1f(u.uSharp, (amount / 100) * 1.6);
		gl.uniform1i(u.uRadius, radius);
		gl.uniform1f(u.uVignette, dark / 100);
		gl.uniform3f(u.uFrame, frame.x ?? 0, frame.y ?? 0, frame.scale ?? 1);
		gl.uniform2f(u.uFull, frame.fullW ?? w, frame.fullH ?? h);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
		return gl.getError() === gl.NO_ERROR ? c.canvas : null;
	} catch (err) {
		console.warn("[photos] the graphics card path failed, the plain one goes on:", err?.message ?? err);
		card = false;
		return null;
	}
}

/** The result as bytes, top row first: what the checks hold against the plain path. */
export function gpuPixels(image, colour, frame) {
	const out = gpuProcess(image, colour, frame);
	if (!out) return null;
	const { gl } = card;
	const [w, h] = [image.width, image.height];
	const up = new Uint8Array(w * h * 4);
	gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, up);
	// the card's rows run from the foot of the canvas
	const data = new Uint8ClampedArray(w * h * 4);
	for (let y = 0; y < h; y++) data.set(up.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
	return data;
}
