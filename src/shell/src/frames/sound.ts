// The person's microphone and speakers, lent to a window (spec §3.4).
//
// A frame is sandboxed and has no origin of its own, and a browser opens a microphone only for a
// page that has one. So the shell opens it, for a window whose app holds `device.microphone`,
// and hands over what it hears: pieces of 80 ms at 16 kHz. What the window wants said is played
// here too, by the same sound context. That matters: the browser takes what is played out of
// what the microphone hears (echo cancelling) only when both pass through one page, and that is
// what lets the person and a voice talk at once without a headset.
//
// The frame's side is zimmo.sound (system/lib/zimmo.js).

/** The worklet that cuts the microphone into pieces: a file of the system's own, since the shell's page runs no script from anywhere else. */
const EARS = "/lib/ears.worklet.js";

/** What goes to the frame: a piece of the microphone, or how her voice stands. */
type Send = (message: Record<string, unknown>, transfer?: Transferable[]) => void;

interface Lent {
	context: AudioContext;
	stream: MediaStream | null;
	out: GainNode;
	meter: AnalyserNode;
	samples: Float32Array<ArrayBuffer>;
	playing: Set<AudioBufferSourceNode>;
	next: number;
	tick: number;
	said: string;
}

const lent = new Map<string, Lent>();

/** Is a window holding the microphone now? (For whoever shows that one is open.) */
export const soundHeld = (id: string) => !!lent.get(id)?.stream;

/**
 * Opens the microphone and the speakers for a window. Answers whether it hears: with no
 * microphone, or one the person did not allow, the window can still be heard.
 */
export async function openSound(id: string, send: Send): Promise<{ hears: boolean; why: string }> {
	closeSound(id);
	const context = new AudioContext({ latencyHint: "interactive" });
	await context.resume().catch(() => {});
	const out = context.createGain();
	const meter = context.createAnalyser();
	meter.fftSize = 512;
	out.connect(meter);
	meter.connect(context.destination);
	const mine: Lent = { context, stream: null, out, meter, samples: new Float32Array(meter.fftSize), playing: new Set(), next: 0, tick: 0, said: "" };
	lent.set(id, mine);

	let why = "";
	try {
		const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
		// (closed, or opened again, while the person was being asked)
		if (lent.get(id) !== mine) {
			for (const track of stream.getTracks()) track.stop();
			return { hears: false, why: "closed" };
		}
		mine.stream = stream;
		await context.audioWorklet.addModule(EARS);
		const ears = new AudioWorkletNode(context, "ears", { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1 });
		ears.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer; level: number }>) => lent.get(id) === mine && send({ type: "sound", piece: e.data.pcm, level: e.data.level }, [e.data.pcm]);
		context.createMediaStreamSource(stream).connect(ears);
	} catch (err) {
		why = (err as Error)?.name === "NotAllowedError" ? "The microphone is not allowed for this page." : (err as Error)?.name === "NotFoundError" ? "This computer has no microphone." : ((err as Error)?.message ?? "The microphone could not be opened.");
		for (const track of mine.stream?.getTracks() ?? []) track.stop();
		mine.stream = null;
	}
	// how loud the voice is, and whether it is still playing: told as it changes, for a mouth to follow
	mine.tick = window.setInterval(() => {
		const speaking = mine.playing.size > 0;
		let voice = 0;
		if (speaking) {
			meter.getFloatTimeDomainData(mine.samples);
			let sum = 0;
			for (const s of mine.samples) sum += s * s;
			voice = Math.min(1, Math.sqrt(sum / mine.samples.length) * 6.5);
		}
		const now = `${speaking} ${voice.toFixed(2)}`;
		if (now !== mine.said) {
			mine.said = now;
			send({ type: "sound", voice, speaking });
		}
	}, 33);
	return { hears: !!mine.stream, why };
}

/** One piece of a voice (16-bit, mono, 24 kHz unless said), played right after the piece before it. */
export function playSound(id: string, pcm: ArrayBuffer, rate = 24000) {
	const mine = lent.get(id);
	const count = pcm.byteLength >> 1;
	if (!mine || !count || count > 2_400_000 || !(rate >= 8000 && rate <= 48000)) return;
	const buffer = mine.context.createBuffer(1, count, rate);
	const into = buffer.getChannelData(0);
	const view = new DataView(pcm, 0, count * 2);
	for (let i = 0; i < count; i++) into[i] = view.getInt16(i * 2, true) / 32768;
	const source = mine.context.createBufferSource();
	source.buffer = buffer;
	source.connect(mine.out);
	// end to end: a piece starts when the one before it ends, or now when nothing is playing
	mine.next = Math.max(mine.next, mine.context.currentTime + 0.03);
	source.start(mine.next);
	mine.next += buffer.duration;
	mine.playing.add(source);
	source.onended = () => mine.playing.delete(source);
}

/** Cuts the voice off: the person spoke over it. */
export function hushSound(id: string) {
	const mine = lent.get(id);
	if (!mine) return;
	for (const source of mine.playing) {
		source.onended = null;
		try {
			source.stop();
		} catch {}
	}
	mine.playing.clear();
	mine.next = 0;
}

/** Gives the microphone and the speakers back. */
export function closeSound(id: string) {
	const mine = lent.get(id);
	if (!mine) return;
	lent.delete(id);
	hushSound(id);
	clearInterval(mine.tick);
	for (const track of mine.stream?.getTracks() ?? []) track.stop();
	void mine.context.close().catch(() => {});
}
