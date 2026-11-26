/*
 * PulseDenoise 2.7
 * Zero-dependency spectral speech denoiser for AudioWorklet.
 *
 * 256 point STFT, 50% overlap, adaptive per-bin noise floor,
 * decision-directed Wiener suppression, voice protection and temporal smoothing.
 * The worklet intentionally avoids a hard noise gate so word endings and breaths
 * do not get chopped when the room is noisy.
 */
class PulseWirePulseDenoise extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'strength', defaultValue: 0.60, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'depth', defaultValue: 0.45, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'wind', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' }
    ];
  }

  constructor() {
    super();
    this.N = 256;
    this.H = 128;
    this.bins = this.N / 2 + 1;
    this.prev = new Float32Array(this.H);
    this.tail = new Float32Array(this.H);
    this.re = new Float64Array(this.N);
    this.im = new Float64Array(this.N);
    this.window = new Float64Array(this.N);
    this.noise = new Float64Array(this.bins);
    this.gain = new Float64Array(this.bins);
    this.prevPower = new Float64Array(this.bins);
    this.frames = 0;
    this.hangover = 0;
    this.voiceProbability = 0;
    this.outputGate = 1;

    // sqrt-Hann analysis/synthesis window. Squared overlapping windows sum to 1.
    for (let i = 0; i < this.N; i++) {
      const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / this.N);
      this.window[i] = Math.sqrt(Math.max(0, hann));
    }
    this.gain.fill(1);
    this.noise.fill(1e-7);
  }

  fft(inverse = false) {
    const n = this.N, re = this.re, im = this.im;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const angle = (inverse ? 2 : -2) * Math.PI / len;
      const wlenR = Math.cos(angle), wlenI = Math.sin(angle);
      for (let i = 0; i < n; i += len) {
        let wr = 1, wi = 0;
        const half = len >> 1;
        for (let j = 0; j < half; j++) {
          const uR = re[i + j], uI = im[i + j];
          const k = i + j + half;
          const vR = re[k] * wr - im[k] * wi;
          const vI = re[k] * wi + im[k] * wr;
          re[i + j] = uR + vR; im[i + j] = uI + vI;
          re[k] = uR - vR; im[k] = uI - vI;
          const nextWr = wr * wlenR - wi * wlenI;
          wi = wr * wlenI + wi * wlenR;
          wr = nextWr;
        }
      }
    }
    if (inverse) {
      for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
    }
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!output) return true;
    if (!input) { output.fill(0); return true; }

    const strength = Math.max(0, Math.min(1, parameters.strength[0] ?? 0.60));
    const depth = Math.max(0, Math.min(1, parameters.depth[0] ?? 0.45));
    const wind = Math.max(0, Math.min(1, parameters.wind[0] ?? 0));
    const windMode = wind > 0.5;
    const sr = typeof sampleRate === 'number' ? sampleRate : 48000;
    const binHz = sr / this.N;

    // Build one 256 sample, 50% overlapped analysis frame.
    for (let i = 0; i < this.H; i++) {
      this.re[i] = (this.prev[i] || 0) * this.window[i];
      this.im[i] = 0;
      this.re[i + this.H] = (input[i] || 0) * this.window[i + this.H];
      this.im[i + this.H] = 0;
      this.prev[i] = input[i] || 0;
    }
    this.fft(false);

    let bandSnr = 0, bandBins = 0, voiceEnergy = 0, midVoiceEnergy = 0, lowWindEnergy = 0, highNoiseEnergy = 0, totalEnergy = 0, flux = 0;
    const power = new Float64Array(this.bins);
    for (let k = 0; k < this.bins; k++) {
      const p = this.re[k] * this.re[k] + this.im[k] * this.im[k] + 1e-14;
      power[k] = p;
      totalEnergy += p;
      const hz = k * binHz;
      if (hz >= 180 && hz <= 5200) {
        const n = Math.max(this.noise[k], 1e-12);
        bandSnr += Math.min(40, p / n);
        voiceEnergy += p;
        bandBins++;
      }
      if (hz >= 300 && hz <= 3600) midVoiceEnergy += p;
      if (hz < 260) lowWindEnergy += p;
      if (hz > 6500) highNoiseEnergy += p;
      const rise = p - this.prevPower[k];
      if (rise > 0) flux += rise;
      this.prevPower[k] = p;
    }

    const avgSnr = bandBins ? bandSnr / bandBins : 1;
    const voiceRatio = voiceEnergy / Math.max(totalEnergy, 1e-14);
    const midVoiceRatio = midVoiceEnergy / Math.max(totalEnergy, 1e-14);
    const lowWindRatio = lowWindEnergy / Math.max(totalEnergy, 1e-14);
    const highNoiseRatio = highNoiseEnergy / Math.max(totalEnergy, 1e-14);
    const normFlux = flux / Math.max(totalEnergy, 1e-14);

    // Initial learning is deliberately permissive: don't mute the first syllable while
    // the noise floor is being discovered. After that, SNR + speech-band ratio + flux
    // are used instead of a hard amplitude gate.
    const learning = this.frames < 70;
    const ordinarySpeech = (
      (avgSnr > 2.8 && voiceRatio > 0.24) ||
      (avgSnr > 2.05 && voiceRatio > 0.36 && normFlux > 0.018) ||
      avgSnr > 5.2
    );
    const windSpeech = (
      (avgSnr > 4.6 && midVoiceRatio > 0.30 && normFlux > 0.012 && lowWindRatio < 0.62) ||
      (avgSnr > 6.8 && midVoiceRatio > 0.24) ||
      (avgSnr > 10.0 && voiceRatio > 0.20 && highNoiseRatio < 0.58)
    );
    const speechNow = !learning && (windMode ? windSpeech : ordinarySpeech);
    if (speechNow) this.hangover = windMode ? 54 : 74;
    else if (this.hangover > 0) this.hangover--;
    const speech = speechNow || this.hangover > 0;
    this.voiceProbability += ((speech ? 1 : 0) - this.voiceProbability) * (speech ? 0.26 : 0.055);

    // Per-bin adaptive noise floor. Min-statistics style asymmetric tracking lets
    // fans/AC follow slowly but prevents speech from becoming the new noise profile.
    for (let k = 0; k < this.bins; k++) {
      const p = power[k];
      if (this.frames === 0) {
        this.noise[k] = Math.max(1e-12, p);
        continue;
      }
      const old = Math.max(this.noise[k], 1e-12);
      let alpha;
      if (learning) {
        // During startup follow downward changes fast, but refuse to learn a sudden
        // louder source as "noise". This is safe even if the user starts speaking immediately.
        alpha = p < old ? 0.22 : (p < old * 1.45 ? 0.075 : 0.004);
      } else if (!speech && p < old * 1.7) alpha = 0.12;
      else if (!speech && p < old * 4.0) alpha = 0.032;
      else alpha = 0.00055;
      const candidate = Math.min(2.0, Math.max(1e-12, p));
      if (candidate < old) alpha = Math.max(alpha, 0.075);
      this.noise[k] = old + (candidate - old) * alpha;
    }

    const deep = depth > 0.7;
    const suppress = strength * (windMode ? 1.35 : (deep ? 1.12 : 0.92));
    for (let k = 0; k < this.bins; k++) {
      const hz = k * binHz;
      // Spectral over-subtraction is what makes stationary fans/hum actually disappear.
      // Strong speech bins still sit well above the scaled noise estimate and are protected below.
      const oversub = 1.35 + strength * (windMode ? 11.5 : (deep ? 6.5 : 2.55));
      const post = power[k] / Math.max(this.noise[k] * oversub, 1e-12);
      const cleanSnr = Math.max(0, post - 1);
      let wiener = cleanSnr / (cleanSnr + 1);

      // User strength bends the Wiener estimate rather than opening/closing a gate.
      const exponent = 0.72 + suppress * 1.45;
      wiener = Math.pow(Math.max(0, Math.min(1, wiener)), exponent);

      let floor = windMode ? 0.004 : (deep ? 0.020 : 0.095);
      floor += (1 - strength) * (windMode ? 0.06 : (deep ? 0.24 : 0.32));
      if (windMode && hz < 300) floor *= 0.08;
      else if (hz < 90) floor *= 0.42;
      else if (hz > 10500) floor *= 0.62;

      let wanted = floor + (1 - floor) * wiener;
      if (learning) wanted = Math.max(wanted, windMode ? 0.46 : 0.72);

      // Protect voiced/formant bins. Background-only bins can still be reduced heavily
      // while a person is talking, which is the useful bit missing from a simple gate.
      if (speech) {
        if (hz >= 140 && hz <= 6200 && post > (windMode ? 4.8 : 3.2)) wanted = Math.max(wanted, windMode ? 0.64 : (0.76 - strength * 0.08));
        if (hz >= 250 && hz <= 3600 && post > (windMode ? 7.5 : 6.0)) wanted = Math.max(wanted, windMode ? 0.80 : (0.88 - strength * 0.05));
      }
      if (strength < 0.015) wanted = 1;

      const old = this.gain[k];
      // Suppression attacks quickly; restoration is slower so stationary noise does not pump.
      const smooth = wanted < old ? 0.38 : (speech ? 0.18 : 0.085);
      this.gain[k] = old + (wanted - old) * smooth;
    }

    // Mirror gains, inverse FFT, and overlap-add synthesis.
    for (let k = 0; k < this.bins; k++) {
      const g = this.gain[k];
      this.re[k] *= g; this.im[k] *= g;
      if (k > 0 && k < this.N / 2) {
        const mirror = this.N - k;
        this.re[mirror] *= g; this.im[mirror] *= g;
      }
    }
    this.fft(true);

    const gateTarget = windMode ? (learning ? 0.42 : (speech ? 1 : 0.003)) : 1;
    const gateStep = gateTarget > this.outputGate ? 0.42 : 0.16;
    this.outputGate += (gateTarget - this.outputGate) * gateStep;

    for (let i = 0; i < this.H; i++) {
      const first = this.re[i] * this.window[i];
      const y = this.tail[i] + first;
      const nextTail = this.re[i + this.H] * this.window[i + this.H];
      this.tail[i] = Number.isFinite(nextTail) ? nextTail : 0;
      // Very soft safety saturation only for pathological peaks.
      const safe = (Number.isFinite(y) ? y : 0) * this.outputGate;
      output[i] = Math.max(-1, Math.min(1, safe / (1 + 0.035 * Math.abs(safe))));
    }

    this.frames++;
    return true;
  }
}
registerProcessor('pulsewire-pulse-denoise', PulseWirePulseDenoise);
