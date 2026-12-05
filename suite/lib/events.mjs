// The person's event stream: /api/events, server-sent events, read as they arrive (spec §2.4).
//
// A stream keeps everything it has seen, checks each event against contracts/events.json, and comes
// back by itself when the Core restarts or the session ends, asking for what it missed by cursor:
// kept events are never lost to a gap, only passing ones can be.
//
//   const stream = person.events();           // from the first event the Core ever emitted
//   stream.on((e) => …)                       // every event from now on; returns a function that stops it
//   await stream.next((e) => e.type === "…")  // the first event that fits, seen already or still to come
//   for await (const e of stream) …           // each event in turn
//   stream.close()

import { sawEvent } from "./contracts.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class EventStream {
	/** @param {{ cursor?: number, check?: boolean }} options  `cursor`: events after this one; 0 is everything kept */
	constructor(person, { cursor = 0, check = true } = {}) {
		this.person = person;
		this.cursor = cursor; // the last kept event seen
		this.check = check;
		this.events = [];
		this.listeners = new Set();
		this.closed = false;
		this.abort = null;
		person.core.streams.add(this); // a stream nobody closed goes with its Core
		this.done = this.#run();
	}

	async #run() {
		while (!this.closed) {
			try {
				await this.#read();
			} catch {}
			// the Core is restarting, or the screen was locked: try again shortly, from where we were
			if (!this.closed) await sleep(60);
		}
	}

	async #read() {
		const url = this.person.core.url;
		if (!url || !this.person.cookie) return;
		this.abort = new AbortController();
		const res = await fetch(`${url}/api/events?cursor=${this.cursor}`, { headers: { cookie: this.person.cookie, accept: "text/event-stream" }, signal: this.abort.signal });
		if (!res.ok) return void (await res.arrayBuffer());
		const text = new TextDecoder();
		let buffer = "";
		for await (const chunk of res.body) {
			buffer += text.decode(chunk, { stream: true });
			let end;
			while ((end = buffer.indexOf("\n\n")) >= 0) {
				const block = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
				if (data) this.#take(JSON.parse(data));
			}
		}
	}

	#take(event) {
		// a kept event seen before the line dropped is not taken twice
		if (!event.passing && event.cursor <= this.cursor) return;
		if (!event.passing) this.cursor = event.cursor;
		if (this.check) sawEvent(event);
		this.events.push(event);
		for (const fn of [...this.listeners]) fn(event);
	}

	/** Calls `fn` with every event from now on. Returns the function that stops it. */
	on(fn) {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/**
	 * The first event that fits: one already seen (after cursor `after`), or the next to come.
	 * Rejects after `ms` with what it was waiting for.
	 */
	next(fits, { after = 0, ms = 5000, what = "an event" } = {}) {
		const had = this.events.find((e) => e.cursor > after && fits(e));
		if (had) return Promise.resolve(had);
		return new Promise((resolve, reject) => {
			const stop = this.on((e) => {
				if (!fits(e)) return;
				clearTimeout(timer);
				stop();
				resolve(e);
			});
			const timer = setTimeout(() => {
				stop();
				reject(new Error(`Waited ${ms} ms for ${what} on the event stream; the last seen was ${this.events.at(-1)?.type ?? "nothing"} (cursor ${this.cursor})`));
			}, ms);
		});
	}

	/** Resolves once the stream has seen the event with this cursor (the mirror's, say). */
	async reached(cursor, ms = 5000) {
		const end = Date.now() + ms;
		while (this.cursor < cursor && Date.now() < end) await sleep(15);
		return this.cursor >= cursor;
	}

	async *[Symbol.asyncIterator]() {
		let at = 0;
		while (!this.closed) {
			if (at < this.events.length) yield this.events[at++];
			else await new Promise((resolve) => {
				const stop = this.on(() => (stop(), resolve()));
				setTimeout(() => (stop(), resolve()), 100);
			});
		}
	}

	close() {
		this.closed = true;
		this.abort?.abort();
		this.person.core.streams.delete(this);
		return this.done;
	}
}
