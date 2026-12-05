// The microphone as pieces: an audio worklet the shell loads when it lends the microphone to a
// window (src/shell/src/frames/sound.ts). Whatever rate the device runs at, what goes out is
// 16 kHz, 16-bit, mono, 80 ms at a time (1280 samples), with how loud each piece was.
class Ears extends AudioWorkletProcessor {
	constructor() {
		super();
		this.step = sampleRate / 16000; // how many samples of the device make one of ours
		this.at = 0;
		this.sum = 0;
		this.count = 0;
		this.piece = new Int16Array(1280);
		this.filled = 0;
		this.energy = 0;
	}
	process(inputs) {
		const heard = inputs[0] && inputs[0][0];
		if (!heard) return true;
		for (let i = 0; i < heard.length; i++) {
			// each of our samples is the mean of the device's samples that fall into it
			this.sum += heard[i];
			this.count++;
			this.at++;
			if (this.at >= this.step) {
				this.at -= this.step;
				const s = Math.max(-1, Math.min(1, this.sum / this.count));
				this.sum = 0;
				this.count = 0;
				this.energy += s * s;
				this.piece[this.filled++] = s < 0 ? s * 32768 : s * 32767;
				if (this.filled === this.piece.length) {
					const out = this.piece;
					this.port.postMessage({ pcm: out.buffer, level: Math.sqrt(this.energy / out.length) }, [out.buffer]);
					this.piece = new Int16Array(1280);
					this.filled = 0;
					this.energy = 0;
				}
			}
		}
		return true;
	}
}
registerProcessor("ears", Ears);
