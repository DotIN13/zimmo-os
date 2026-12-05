// The zimmo bridge: what every app's frame uses to keep its state in the Core (spec §2.2).
//
//   <script src="@lib/zimmo.js"></script>
//   const init = await zimmo.ready;            // { state, rev, file, title, madeBy, person, theme }
//   zimmo.expose({ describe: (s) => "…" });    // one line under 80 characters, kept current
//   zimmo.onChange((ops, info) => draw(zimmo.state));   // a change from anyone, the person included
//   zimmo.change([{ op: "replace", path: "/text", value: "hi" }]);
//   zimmo.action("book", { id: 3 });           // a button the opener hears as ui.action
//
// The frame is sandboxed: it has no network and no way to the Core except these messages to the
// shell around it. The state it shows is always the Core's; what it changes it asks for.

(() => {
	const listeners = new Set();
	// changes made here that the Core's state, as last sent, may not hold yet: { id, ops, rev }
	const ahead = [];
	// Changes leave one at a time. Each is written against this page's state, which already holds
	// the changes made here before it, so it may only go once the Core's revision holding those is
	// known. Stamped with an older revision it would be merged past this page's own earlier changes
	// as if someone else had made them: a splice shifted twice, a list index moved or dropped.
	const waiting = []; // not sent yet, in order
	let flying = null; // sent, not answered yet: { id, base }
	let base = 0; // the Core's revision that this page's state, less what is waiting or flying, stands on
	let hold = 0; // a revision the Core's state has to reach here before the next change leaves
	let settled = []; // answers kept back until then: [rev, run]
	let unseen = 0; // changes the Core took from this page whose state has not come back yet
	const actions = new Map();
	const workerHears = new Set(); // what listens to the workers (zimmo.workers.on)
	let soundHears = null; // what takes the microphone's pieces while it is lent to this page (zimmo.sound)
	const pending = new Map();
	let seq = 0;
	let describe = null;
	let resolveReady;
	// Each message says whether it follows the person's own press or key (the browser vouches for
	// it): the shell does some things for a window only then, such as saving a file.
	const post = (message) => parent.postMessage({ zimmo: true, ...message }, { targetOrigin: "*", includeUserActivation: true });

	const zimmo = (window.zimmo = {
		state: null,
		rev: 0,
		/**
		 * The Core's revision the state here stands on, once no change of this page is on its way.
		 * `rev` is the revision of the last state the Core sent; a change of this page that landed
		 * straight after it moves `stands` forward before that state has come back.
		 */
		get stands() {
			return Math.max(base, zimmo.rev);
		},
		init: null,
		ready: new Promise((resolve) => (resolveReady = resolve)),

		/** Says this app exposes its state; `describe(state)` gives the window's one-line summary. */
		expose(options = {}) {
			describe = options.describe ?? null;
			post({ type: "expose", schema: !!options.schema });
			report();
			// what the Core asked for while this page was still loading is carried out now, once the
			// code that called expose has set up its actions
			setTimeout(loaded);
		},

		/** Hears every change to the state. `info`: { actor, rev, own, state }. */
		onChange(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},

		/**
		 * Asks the Core for a change. The state here moves at once; the Core's answer settles it.
		 * Changes leave one at a time, each stamped with the newest revision known when it leaves. A
		 * text splice counts places in the text as it was when the splice was written, so a page that
		 * sends splices awaits each one before it works out the next from `zimmo.state`: a splice
		 * queued behind another's change would be laid at a place that has moved.
		 *
		 * A page whose changes are written somewhere else (another frame, which hears of the Core's
		 * state a moment later than this one) says which revision they were written on: `baseRev`.
		 * When that is older than the state here, the Core lays the change where it belongs, and the
		 * state here waits for the Core's answer instead of guessing.
		 */
		change(ops, { baseRev } = {}) {
			if (!Array.isArray(ops) || !ops.length) return Promise.resolve({ rev: zimmo.rev });
			const id = ++seq;
			if (Number.isInteger(baseRev) && baseRev < zimmo.stands) {
				waiting.push({ id, ops, base: baseRev });
				send();
				return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
			}
			ops = wholeCharacters(ops, zimmo.state);
			try {
				zimmo.state = applyOps(zimmo.state, ops);
			} catch {}
			ahead.push({ id, ops, rev: null });
			waiting.push({ id, ops });
			send();
			report();
			return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
		},

		/** Something the person pressed, for whoever opened this window. */
		action(name, input) {
			post({ type: "action", action: String(name), input: input ?? null });
		},

		/** A call to the shell that the app's capabilities must allow: "list", "open", "meta". */
		host(method, args) {
			const id = ++seq;
			const answer = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
			// A file the person chose in this page (a picker, a drop) is this page's to read and nobody
			// else's: the browser refuses the shell its bytes, though it lets the File itself cross. So
			// the page reads it here, and what crosses is the bytes.
			const files = Object.entries(args ?? {}).filter(([, value]) => value instanceof Blob);
			if (!files.length) post({ type: "host", id, method, args: args ?? {} });
			else
				Promise.all(files.map(async ([key, file]) => [key, new Blob([await file.arrayBuffer()], { type: file.type })])).then(
					(read) => post({ type: "host", id, method, args: { ...args, ...Object.fromEntries(read) } }),
					(err) => {
						pending.get(id)?.reject(Object.assign(new Error("That file could not be read"), { code: "invalid_state", cause: err }));
						pending.delete(id);
					},
				);
			return answer;
		},

		/**
		 * The person's keys this app's manifest asks for (`secret:<name>`): `[{ name, there, open }]`,
		 * whether each is in the key store and whether the store is open. A page never reads a key.
		 * It asks the Core to add one to a request: `fetch("@net/https://api.example.com/…",
		 * { headers: { "x-zimmo-secret": "<name>" } })`, for a host the key is tied to.
		 */
		secrets: () => zimmo.host("secrets"),

		/**
		 * The person's microphone and speakers, for a page whose app holds `device.microphone`. A
		 * frame cannot open a microphone itself, so the shell does and hands over what it hears; what
		 * the page wants said is played by the shell too, which is what lets the browser take it back
		 * out of what the microphone hears (two can talk at once, without a headset).
		 *
		 *   open({ piece, voice })    at a press of the person's. `piece(pcm, level)`: 80 ms of the
		 *                             microphone, an Int16Array at 16 kHz. `voice({ voice, speaking })`:
		 *                             how loud what is playing is (0 to 1), and whether it still plays.
		 *                             Answers { hears, why }: with no microphone the page is still heard.
		 *   play(pcm, rate)           one piece to say (16-bit, mono, 24 kHz unless said), end to end
		 *   hush()                    cuts what is being said off
		 *   close()                   gives both back
		 */
		sound: {
			open(on) {
				soundHears = on || {};
				return zimmo.host("sound.open");
			},
			play(pcm, rate) {
				const bytes = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength);
				parent.postMessage({ zimmo: true, type: "sound", play: bytes, rate }, { targetOrigin: "*", transfer: [bytes] });
			},
			hush: () => post({ type: "sound", hush: true }),
			close() {
				soundHears = null;
				post({ type: "sound", close: true });
			},
		},

		/**
		 * A line that stays open both ways (a WebSocket), for what a request and an answer cannot do:
		 * a live conversation with a voice model, a feed. The Core opens it and passes what is said
		 * on as it is, under the rules a request is held to (`net:<host>` in the manifest). With
		 * `{ key: "<name>" }` one of the person's keys goes in its handshake, for a host the key is
		 * tied to, over wss only. A line that could not be opened closes at once, and its close
		 * event says why: `code` 4401 the person is asked first, 4403 not allowed, 4404 no answer.
		 */
		socket(url, options) {
			const key = options && options.key ? "key:" + encodeURIComponent(options.key) + "/" : "";
			const at = new URL("@ws/" + key + encodeURIComponent(String(url)), document.baseURI);
			at.protocol = at.protocol === "https:" ? "wss:" : "ws:";
			return new WebSocket(at.href);
		},

		/**
		 * The workers: the agents on this desktop, as an API for a page whose app holds the
		 * capability `workers`. What a page asks here is carried out as the person's own word: a
		 * message to a worker is a task of the person's, shown and stopped like any other.
		 *
		 *   list()                    { workers: [{ id, name, role, status, state, model, app, tasks }] }
		 *   ensure({ name, role, brief, model })   the app's own worker, made the first time: it holds no reach
		 *                             of its own, and its brief is what its session is told of who it is
		 *   send(worker, text)        hands it a message: { task, worker }
		 *   chat(worker, { before, limit })   its conversation: { items, state, … } as the person sees it
		 *   stop(worker)              ends what it is doing now
		 *   fresh(worker)             a new conversation: it forgets the old one
		 *   on(fn)                    hears { type: "shell.chat" | "shell.agents" | "task.changed", … } as they
		 *                             happen; answers a function that stops listening
		 */
		workers: {
			list: () => zimmo.host("workers.list"),
			ensure: (who) => zimmo.host("workers.ensure", who),
			send: (worker, text) => zimmo.host("workers.send", { worker, text }),
			chat: (worker, options) => zimmo.host("workers.chat", { worker, ...(options ?? {}) }),
			stop: (worker) => zimmo.host("workers.stop", { worker }),
			fresh: (worker) => zimmo.host("workers.fresh", { worker }),
			on(fn) {
				if (!workerHears.size) zimmo.host("workers.watch", { on: true }).catch(() => {});
				workerHears.add(fn);
				return () => {
					workerHears.delete(fn);
					if (!workerHears.size) zimmo.host("workers.watch", { on: false }).catch(() => {});
				};
			},
		},

		/** Handles one of the app's actions that only its page can carry out (a click, a crop). `fn(input)` answers { ops }, { write: base64 } or { value }. */
		onAction(name, fn) {
			actions.set(name, fn);
		},

		/** The address that reaches `url` through the Core's proxy, for src and href. fetch() goes that way by itself. */
		net(url) {
			return proxied(url);
		},

		/** For widgets and menu bar items: the size this frame would like. */
		resize(size) {
			post({ type: "resize", ...size });
		},

		/** An actor's name and avatar by id, from those the shell knows. */
		actor(id) {
			return zimmo.init?.actors?.[id] ?? { id, name: id, avatar: { letter: String(id ?? "?")[0]?.toUpperCase() ?? "?", colors: ["#b9bcc4", "#8a8e97"] } };
		},

		/** A small round avatar as an element. */
		avatar(actor, size = 16) {
			const a = typeof actor === "string" ? zimmo.actor(actor) : actor;
			const el = document.createElement("span");
			el.className = "z-avatar";
			el.textContent = a?.avatar?.letter ?? "?";
			el.title = a?.name ?? "";
			const [top, bottom] = a?.avatar?.colors ?? ["#b9bcc4", "#8a8e97"];
			el.style.cssText = `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.44)}px;background:linear-gradient(180deg,${top},${bottom})`;
			// a picture of the person's own choosing, a data address the shell handed over
			if (typeof a?.avatar?.image === "string" && a.avatar.image.startsWith("data:image/")) {
				el.textContent = "";
				el.style.background = `center / cover no-repeat url("${a.avatar.image}")`;
			}
			return el;
		},
	});

	window.addEventListener("message", (event) => {
		if (event.source !== parent || !event.data?.zimmo) return;
		const m = event.data;
		if (m.type === "init") {
			zimmo.init = m;
			zimmo.state = m.state;
			zimmo.rev = base = m.rev;
			theme(m.theme);
			resolveReady(m);
			report();
		} else if (m.type === "sync") {
			// the Core's state after a change: ours, the person's in another window, or an agent's.
			// It may be older than what this page has already done (a change still on its way), so
			// those changes are laid over it again: the state here never steps back.
			// The shell marks a change "own" by its window, and a window can be open on a second screen:
			// it is this page's own only while this page has a change out whose state is still to come.
			const own = !!m.own && (unseen > 0 || (!!flying && !flying.seen));
			if (own && unseen > 0) unseen--;
			else if (own) flying.seen = true;
			for (let i = ahead.length - 1; i >= 0; i--) if (ahead[i].rev !== null && ahead[i].rev <= m.rev) ahead.splice(i, 1);
			let state = m.state;
			for (const mine of ahead) {
				try {
					state = applyOps(state, mine.ops);
				} catch {}
			}
			zimmo.state = state;
			zimmo.rev = m.rev;
			if (m.actors) Object.assign(zimmo.init.actors, m.actors);
			for (const fn of listeners) fn(m.ops, { actor: m.actor, rev: m.rev, own, state: zimmo.state });
			// answers that waited for this state are given now, and the next change may leave
			const due = settled.filter(([rev]) => rev <= m.rev);
			settled = settled.filter(([rev]) => rev > m.rev);
			for (const [, run] of due) run();
			send();
			report();
		} else if (m.type === "result") {
			// a change the Core took is held until its state arrives; one it refused is dropped
			const mine = ahead.find((a) => a.id === m.id);
			if (mine && m.error) ahead.splice(ahead.indexOf(mine), 1);
			else if (mine) mine.rev = m.result?.rev ?? 0;
			const waiter = pending.get(m.id);
			pending.delete(m.id);
			const answer = () => waiter && (m.error ? waiter.reject(Object.assign(new Error(m.error.message), m.error)) : waiter.resolve(m.result));
			if (flying?.id !== m.id) return answer(); // a host call's answer
			const from = flying.base;
			const rev = m.result?.rev;
			// a change that came to nothing (already so, or dropped in the merge) sends no state back
			if (!m.error && !flying.seen && m.result?.applied !== 0) unseen++;
			flying = null;
			// The change became revision `rev`. Straight after the revision it was written on, the Core's
			// state there is this page's own, so the next change can be stamped with it at once. With
			// someone else's change in between, the next one waits until that state has arrived here,
			// and so does the answer: whoever awaits it then builds on what the Core really holds.
			if (Number.isInteger(rev) && rev > zimmo.rev && rev !== from + 1) {
				hold = rev;
				settled.push([rev, answer]);
				// should that state never come (the line to the Core dropped), the wait ends by itself
				setTimeout(() => {
					if (hold !== rev) return;
					hold = 0;
					for (const [, run] of settled.splice(0)) run();
					send();
				}, 3000);
			} else {
				if (Number.isInteger(rev)) base = Math.max(base, rev);
				answer();
			}
			send();
		} else if (m.type === "theme") {
			theme(m.theme);
		} else if (m.type === "sound") {
			// from the shell, which holds the microphone for this page: a piece of it, or how the voice stands
			try {
				if (m.piece) soundHears?.piece?.(new Int16Array(m.piece), m.level);
				else soundHears?.voice?.(m);
			} catch {}
		} else if (m.type === "workers") {
			// something happened among the workers (a word said, a turn ended, a task changed)
			for (const fn of workerHears) {
				try {
					fn(m.event);
				} catch {}
			}
		} else if (m.type === "act") {
			// a page that is still loading (or loading again) has no actions yet: the call waits for them
			if (exposed) act(m);
			else early.push(m);
		}
	});

	// the Core asks this page to carry something out, for whoever called the action
	let exposed = false;
	const early = [];
	function loaded() {
		exposed = true;
		for (const m of early.splice(0)) act(m);
	}
	setTimeout(loaded, 3000); // a page that never exposes still answers, a little late, with what it has
	function act(m) {
		const run = m.action === "@picture" ? picture : actions.get(m.action);
		Promise.resolve()
			.then(() => {
				if (!run) throw new Error(`This page does not carry out "${m.action}"`);
				// the second thing a page is handed: who asked (an actor's id), for work that is signed
				return run(m.input ?? {}, { actor: m.actor ?? null });
			})
			.then(
				(result) => post({ type: "acted", call: m.call, result: result ?? {} }),
				(err) => post({ type: "acted", call: m.call, error: String(err?.message ?? err) }),
			);
	}

	function send() {
		if (flying || !waiting.length || zimmo.rev < hold) return;
		const next = waiting.shift();
		flying = { id: next.id, base: next.base ?? Math.max(base, zimmo.rev) };
		post({ type: "change", id: next.id, ops: next.ops, baseRev: flying.base });
	}

	// ── the only way out: every request to another site goes through the Core's proxy ──

	const here = new URL(document.baseURI);
	function proxied(url) {
		let target;
		try {
			target = new URL(url, document.baseURI);
		} catch {
			return url;
		}
		if (!/^https?:$/.test(target.protocol) || target.origin === here.origin) return url;
		return new URL("@net/" + encodeURIComponent(target.href), here).href;
	}
	const plainFetch = window.fetch.bind(window);
	window.fetch = (input, init) => (typeof input === "string" || input instanceof URL ? plainFetch(proxied(String(input)), init) : plainFetch(new Request(proxied(input.url), input), init));
	const plainOpen = XMLHttpRequest.prototype.open;
	XMLHttpRequest.prototype.open = function (method, url, ...rest) {
		return plainOpen.call(this, method, proxied(String(url)), ...rest);
	};

	// ── a picture of this page, drawn here because nothing outside a frame can see into it ──

	const asData = async (url) => {
		const blob = await (await plainFetch(url)).blob();
		return new Promise((resolve) => {
			const reader = new FileReader();
			reader.onload = () => resolve(reader.result);
			reader.readAsDataURL(blob);
		});
	};
	async function inlineUrls(css, base) {
		const found = [...css.matchAll(/url\((['"]?)(?!data:)([^'")]+)\1\)/g)];
		for (const [whole, , ref] of found.slice(0, 12)) {
			try {
				css = css.replace(whole, `url("${await asData(new URL(ref, base).href)}")`);
			} catch {}
		}
		return css;
	}
	async function picture() {
		const w = Math.max(1, innerWidth);
		const height = Math.max(1, innerHeight);
		const clone = document.documentElement.cloneNode(true);
		// a canvas is copied empty: each is put back as a picture of what it shows now, at its size
		// (the Canvas app's drawing, Photos, Preview's pages), before the scripts go
		const liveCanvases = [...document.querySelectorAll("canvas")];
		[...clone.querySelectorAll("canvas")].forEach((el, i) => {
			const live = liveCanvases[i];
			if (!live || !live.width || !live.height) return;
			try {
				const img = document.createElement("img");
				img.setAttribute("src", live.toDataURL("image/png"));
				for (const name of ["id", "class", "style"]) if (el.hasAttribute(name)) img.setAttribute(name, el.getAttribute(name));
				const box = live.getBoundingClientRect();
				img.style.width = `${box.width}px`;
				img.style.height = `${box.height}px`;
				el.replaceWith(img);
			} catch {
				// a canvas drawn with another site's pictures cannot be read: it stays empty
			}
		});
		for (const el of clone.querySelectorAll("script, link[rel=stylesheet], iframe")) el.remove();
		// what the person typed is state of the live page, not of its markup
		const live = [...document.querySelectorAll("input, textarea")];
		[...clone.querySelectorAll("input, textarea")].forEach((el, i) => (el.tagName === "TEXTAREA" ? (el.textContent = live[i]?.value ?? "") : el.setAttribute("value", live[i]?.value ?? "")));
		let css = "";
		for (const sheet of document.styleSheets) {
			try {
				css += sheet.href ? await inlineUrls(await (await plainFetch(sheet.href)).text(), sheet.href) : [...sheet.cssRules].map((r) => r.cssText).join("\n");
			} catch {}
		}
		for (const el of clone.querySelectorAll("style")) el.textContent = await inlineUrls(el.textContent, document.baseURI);
		const liveImages = [...document.querySelectorAll("img")];
		const images = [...clone.querySelectorAll("img")];
		for (let i = 0; i < images.length && i < 8; i++) {
			try {
				if (liveImages[i]?.currentSrc && !liveImages[i].currentSrc.startsWith("data:")) images[i].setAttribute("src", await asData(liveImages[i].currentSrc));
			} catch {}
		}
		for (const el of clone.querySelectorAll("[style*='url(']")) el.setAttribute("style", await inlineUrls(el.getAttribute("style"), document.baseURI));
		const style = document.createElement("style");
		style.textContent = css;
		clone.querySelector("head")?.append(style);
		clone.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${height}"><foreignObject width="100%" height="100%">${new XMLSerializer().serializeToString(clone)}</foreignObject></svg>`;
		const img = new Image();
		img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
		await img.decode();
		const scale = Math.min(1, 1000 / w);
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(w * scale);
		canvas.height = Math.round(height * scale);
		const g = canvas.getContext("2d");
		g.fillStyle = getComputedStyle(document.body).backgroundColor === "rgba(0, 0, 0, 0)" ? "#ffffff00" : getComputedStyle(document.body).backgroundColor;
		g.fillRect(0, 0, canvas.width, canvas.height);
		g.drawImage(img, 0, 0, canvas.width, canvas.height);
		return { picture: canvas.toDataURL("image/png") };
	}
	zimmo.picture = picture;

	// theme tokens reach every frame as CSS variables, so apps follow the person's look (spec §5.1)
	function theme(t) {
		if (!t) return;
		const root = document.documentElement;
		root.dataset.theme = t.mode === "dark" ? "dark" : "light";
		if (t.accent) root.style.setProperty("--z-accent", t.accent);
		for (const [k, v] of Object.entries(t.tokens ?? {})) root.style.setProperty(`--z-${k}`, v);
		// the size of text the person chose scales the whole page; less motion stills it (frame.css)
		root.style.zoom = typeof t.textScale === "number" && t.textScale !== 1 ? String(t.textScale) : "";
		if (t.still) root.dataset.still = "yes";
		else delete root.dataset.still;
	}

	// ── in use ──────────────────────────────────────────────────────────────────
	// A press, a key or the wheel in this page says the person is here: the shell cannot see them,
	// and locks the screen after a time without use. Said at most every few seconds, and nothing
	// of what was pressed or typed is said.
	let saidActive = 0;
	const active = () => {
		const now = Date.now();
		if (now - saidActive < 5000) return;
		saidActive = now;
		post({ type: "active" });
	};
	for (const type of ["pointerdown", "keydown", "wheel"]) addEventListener(type, active, { passive: true, capture: true });
	// Each press here is also said as it happens (that it happened, not where or on what): the shell
	// cannot see into this page, and what it has open beside it (the composer, a menu) folds or
	// closes when the person turns to something else.
	addEventListener("pointerdown", () => post({ type: "pressed" }), { passive: true, capture: true });
	// and that the pointer came into this page: the shell hears nothing of a pointer over a page that
	// runs apart, so the dock and the composer it shows on hover would never learn the pointer left them
	// (said on the pointer's moves, at most every 400 ms: a pointer that comes in does not always
	// bring an "enter" with it, and a move is what is certain)
	let saidEntered = 0;
	addEventListener(
		"pointermove",
		(e) => {
			// when the move happened, not when this page came to it: the shell's own moves are dated the same way
			const at = performance.timeOrigin + e.timeStamp;
			// at the page's own edge it is said at once, with where: the screen's edge may be there, and the
			// dock with it
			const edge = e.clientY >= innerHeight - 4 || e.clientX <= 3 || e.clientX >= innerWidth - 4;
			if (!edge && at - saidEntered < 400) return;
			saidEntered = at;
			post({ type: "entered", at, x: e.clientX, y: e.clientY });
		},
		{ passive: true, capture: true },
	);

	// ── the summary and the snapshot, kept current ─────────────────────────────

	let timer = null;
	function report() {
		clearTimeout(timer);
		timer = setTimeout(() => {
			let summary;
			try {
				summary = describe ? String(describe(zimmo.state) ?? "").slice(0, 80) : undefined;
			} catch {}
			post({ type: "report", summary, snapshot: snapshot() });
		}, 400);
	}

	/** What the OS can always say of a window: its visible text, form values, focus, scroll, and a tree of roles and names. */
	function snapshot() {
		const forms = [...document.querySelectorAll("input, textarea, select")].slice(0, 40).map((el) => ({
			name: el.getAttribute("aria-label") ?? el.name ?? el.id ?? el.type,
			value: el.type === "checkbox" || el.type === "radio" ? el.checked : String(el.value ?? "").slice(0, 200),
		}));
		const tree = [];
		const walk = (el, depth) => {
			if (tree.length > 150 || depth > 8) return;
			for (const child of el.children) {
				const role = child.getAttribute("role") ?? { BUTTON: "button", A: "link", H1: "heading", H2: "heading", H3: "heading", INPUT: "textbox", TEXTAREA: "textbox", UL: "list", OL: "list", LI: "listitem", NAV: "navigation", MAIN: "main", IMG: "img" }[child.tagName];
				if (role) {
					const label = (child.getAttribute("aria-label") ?? child.getAttribute("alt") ?? (child.children.length ? "" : child.textContent) ?? "").trim().slice(0, 80);
					const state = child.getAttribute("aria-checked") ?? child.getAttribute("aria-selected");
					tree.push({ depth, role, name: label, ...(state !== null ? { state } : {}) });
				}
				walk(child, depth + (role ? 1 : 0));
			}
		};
		walk(document.body, 0);
		const active = document.activeElement;
		return {
			text: (document.body.innerText ?? "").replace(/\n{3,}/g, "\n\n").slice(0, 4000),
			forms,
			focus: active && active !== document.body ? (active.getAttribute("aria-label") ?? active.tagName.toLowerCase()) : null,
			scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
			tree,
		};
	}

	zimmo.snapshot = snapshot;
	zimmo.report = report; // for a page whose summary depends on something that loads later
	new MutationObserver(report).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["aria-checked", "aria-selected", "value"] });

	// ── the same operations the Core applies, for the frame's own copy ─────────

	function applyOps(state, ops) {
		let next = structuredClone(state);
		for (const op of ops) {
			const segs = op.path === "" ? [] : op.path.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
			if (!segs.length) {
				next = op.op === "text" ? splice(next, op) : structuredClone(op.value);
				continue;
			}
			let at = next;
			for (const s of segs.slice(0, -1)) at = at[s];
			const key = segs.at(-1);
			const list = Array.isArray(at);
			const i = list ? (key === "-" ? at.length : Number(key)) : key;
			if (op.op === "add") list ? at.splice(i, 0, structuredClone(op.value)) : (at[key] = structuredClone(op.value));
			else if (op.op === "replace") at[i] = structuredClone(op.value);
			else if (op.op === "remove") list ? at.splice(i, 1) : delete at[key];
			else if (op.op === "text") at[i] = splice(at[i], op);
		}
		return next;
	}
	const splice = (text, op) => String(text ?? "").slice(0, op.at) + (op.ins ?? "") + String(text ?? "").slice(op.at + (op.del ?? 0));

	// A text change never cuts a character in two. An emoji is two units in a browser's string, and a
	// change worked out unit by unit can start or end between them (one emoji typed over another that
	// shares its first half). The Core keeps whole characters only, so such a change is widened here
	// to the character's edge, taking the half it would have left behind into what it puts in.
	const high = (c) => c >= 0xd800 && c <= 0xdbff;
	const low = (c) => c >= 0xdc00 && c <= 0xdfff;
	function wholeCharacters(ops, state) {
		if (!ops.some((op) => op?.op === "text")) return ops;
		let at = state;
		return ops.map((op) => {
			let out = op;
			if (op?.op === "text") {
				let text;
				try {
					text = String(op.path.slice(1).split("/").reduce((v, seg) => (seg === "" ? v : v?.[seg.replace(/~1/g, "/").replace(/~0/g, "~")]), at) ?? "");
				} catch {
					text = "";
				}
				let start = Math.max(0, Math.min(op.at ?? 0, text.length));
				let end = Math.min(text.length, start + (op.del ?? 0));
				let ins = op.ins ?? "";
				if (start > 0 && start < text.length && high(text.charCodeAt(start - 1)) && low(text.charCodeAt(start))) ins = text[--start] + ins;
				if (end > 0 && end < text.length && high(text.charCodeAt(end - 1)) && low(text.charCodeAt(end))) ins += text[end++];
				if (typeof ins.toWellFormed === "function") ins = ins.toWellFormed();
				if (start !== (op.at ?? 0) || end - start !== (op.del ?? 0) || ins !== (op.ins ?? "")) out = { ...op, at: start, del: end - start, ins };
			}
			try {
				at = applyOps(at, [out]);
			} catch {}
			return out;
		});
	}
	zimmo.applyOps = applyOps;

	post({ type: "ready" });
})();
