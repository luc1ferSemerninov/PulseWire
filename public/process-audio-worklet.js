class PulseWireProcessAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 48000 * 4;
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.available = 0;
    this.port.onmessage = event => {
      const payload = event.data || {};
      if (payload.type === 'reset') {
        this.readIndex = 0;
        this.writeIndex = 0;
        this.available = 0;
        return;
      }
      if (payload.type !== 'pcm' || !payload.buffer) return;
      const samples = new Int16Array(payload.buffer);
      for (let i = 0; i + 1 < samples.length; i += 2) {
        if (this.available >= this.capacity) {
          this.readIndex = (this.readIndex + 1) % this.capacity;
          this.available -= 1;
        }
        this.left[this.writeIndex] = samples[i] / 32768;
        this.right[this.writeIndex] = samples[i + 1] / 32768;
        this.writeIndex = (this.writeIndex + 1) % this.capacity;
        this.available += 1;
      }
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output?.length) return true;
    const leftOut = output[0];
    const rightOut = output[1] || leftOut;
    for (let i = 0; i < leftOut.length; i += 1) {
      if (this.available > 0) {
        leftOut[i] = this.left[this.readIndex];
        rightOut[i] = this.right[this.readIndex];
        this.readIndex = (this.readIndex + 1) % this.capacity;
        this.available -= 1;
      } else {
        leftOut[i] = 0;
        rightOut[i] = 0;
      }
    }
    return true;
  }
}

registerProcessor('pulsewire-process-audio', PulseWireProcessAudioProcessor);
