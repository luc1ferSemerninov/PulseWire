/*
 * PulseWire voice gate (3.1)
 * Runs after RNNoise and removes the residual hiss between phrases.
 *
 * Adaptive: it tracks the background level (fast down, slow up) and opens only
 * when the signal is `margin` dB above that floor AND above an absolute
 * `threshold`. Smooth gain (4 ms attack / 140 ms release, 220 ms hold) so word
 * endings are not chopped and there are no clicks; `floor` sets how much of the
 * background is kept while closed (0 = silence).
 */
class PulseWireVoiceGate extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'threshold', defaultValue: -58, minValue: -90, maxValue: -20, automationRate: 'k-rate' },
      { name: 'margin', defaultValue: 12, minValue: 0, maxValue: 30, automationRate: 'k-rate' },
      { name: 'floor', defaultValue: 0.06, minValue: 0, maxValue: 1, automationRate: 'k-rate' }
    ];
  }

  constructor() {
    super();
    this.env = 0;
    this.noise = 1e-4;
    this.gain = 0;
    this.open = false;
    this.holdLeft = 0;
    this.holdSamples = Math.round(sampleRate * 0.22);
    this.attackCoef = Math.exp(-1 / (sampleRate * 0.004));
    this.releaseCoef = Math.exp(-1 / (sampleRate * 0.14));
    this.envCoef = Math.exp(-1 / (sampleRate * 0.015));
    this.noiseDownCoef = Math.exp(-1 / (sampleRate * 0.25));
    this.noiseUpCoef = Math.exp(-1 / (sampleRate * 4.0));
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input.length || !input[0]) return true;
    const frames = input[0].length;
    const absOpen = Math.pow(10, parameters.threshold[0] / 20);
    const marginLin = Math.pow(10, parameters.margin[0] / 20);
    const floor = parameters.floor[0];

    for (let i = 0; i < frames; i++) {
      let peak = 0;
      for (let c = 0; c < input.length; c++) {
        const v = Math.abs(input[c][i]);
        if (v > peak) peak = v;
      }
      this.env = peak > this.env ? peak : this.envCoef * this.env + (1 - this.envCoef) * peak;

      // Background estimate: follows quiet parts quickly, rises only slowly while talking.
      const nc = this.env < this.noise ? this.noiseDownCoef : this.noiseUpCoef;
      this.noise = nc * this.noise + (1 - nc) * this.env;
      if (this.noise < 1e-6) this.noise = 1e-6;

      const openLevel = Math.max(absOpen, this.noise * marginLin);
      const closeLevel = openLevel * 0.6;

      if (this.env >= openLevel) {
        this.open = true;
        this.holdLeft = this.holdSamples;
      } else if (this.open && this.env < closeLevel) {
        if (this.holdLeft > 0) this.holdLeft--;
        else this.open = false;
      }

      const target = this.open ? 1 : floor;
      const coef = target > this.gain ? this.attackCoef : this.releaseCoef;
      this.gain = coef * this.gain + (1 - coef) * target;

      for (let c = 0; c < output.length; c++) {
        const src = input[Math.min(c, input.length - 1)];
        output[c][i] = src[i] * this.gain;
      }
    }
    return true;
  }
}

registerProcessor('pulsewire-voice-gate', PulseWireVoiceGate);
