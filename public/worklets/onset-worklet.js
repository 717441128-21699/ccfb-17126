// src/core/dsp.ts
var DEFAULT_DETECTOR_OPTIONS = {
  frameSize: 512,
  hopSize: 128,
  minGapSec: 0.026,
  localWinSec: 0.1,
  thresholdK: 1.15,
  thresholdFloor: 0.35,
  noveltySmoothFrames: 1,
  minNovelty: 0,
  fluxWeight: 2,
  energyWeight: 0.6,
  fineWeight: 1,
  pickDelta: 0.3,
  pickKStd: 0,
  avgWinSec: 0.09
};
var DEFAULT_SAMPLE_RATE = 44100;
function resolveDetectorOptions(options) {
  return {
    ...DEFAULT_DETECTOR_OPTIONS,
    ...options,
    sampleRate: options.sampleRate ?? DEFAULT_SAMPLE_RATE
  };
}
var EPS = 1e-9;
var ENERGY_JUMP_REF = 0.45;
var SPECTRAL_FLUX_REF = 0.1;
var FINE_JUMP_REF = 0.06;
function frameFineJump(frameSamples) {
  const win = 256;
  const hop = 64;
  const rms = [];
  for (let start = 0; start + win <= frameSamples.length; start += hop) {
    let sum = 0;
    for (let i = 0; i < win; i++) {
      const v = frameSamples[start + i];
      sum += v * v;
    }
    rms.push(Math.sqrt(sum / win));
  }
  let best = 0;
  for (let i = 1; i < rms.length; i++) {
    const d = rms[i] - rms[i - 1];
    if (d > best) best = d;
  }
  return best;
}
function combineNovelty(energyJump, spectralFlux, opts, fineJump = 0) {
  const e = energyJump / ENERGY_JUMP_REF;
  const s = spectralFlux / SPECTRAL_FLUX_REF;
  const f = fineJump / FINE_JUMP_REF;
  return opts.energyWeight * e + opts.fluxWeight * s + opts.fineWeight * f;
}
var FFT = class {
  size;
  rev;
  cosTable;
  sinTable;
  constructor(size) {
    if ((size & size - 1) !== 0) throw new Error(`FFT size must be power of two, got ${size}`);
    this.size = size;
    const bits = Math.log2(size);
    this.rev = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= (i >> b & 1) << bits - 1 - b;
      this.rev[i] = r;
    }
    this.cosTable = new Float64Array(size / 2);
    this.sinTable = new Float64Array(size / 2);
    for (let i = 0; i < size / 2; i++) {
      const a = -2 * Math.PI * i / size;
      this.cosTable[i] = Math.cos(a);
      this.sinTable[i] = Math.sin(a);
    }
  }
  /** 计算实信号幅度谱（长度 size/2+1），re/im 为工作缓冲（长度 size）。 */
  magnitude(input, window, magOut, re, im) {
    const n = this.size;
    for (let i = 0; i < n; i++) {
      const v = i < input.length ? input[i] : 0;
      re[i] = window ? v * window[i] : v;
      im[i] = 0;
    }
    for (let i = 0; i < n; i++) {
      const j = this.rev[i];
      if (j > i) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let j = 0; j < half; j++) {
          const tw = j * step;
          const wr = this.cosTable[tw];
          const wi = this.sinTable[tw];
          const a = i + j;
          const b = a + half;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }
    const bins = n / 2 + 1;
    for (let k = 0; k < bins; k++) magOut[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / n;
  }
  /** 原地复数 FFT（re/im 长度均为 size）。inverse=true 为逆变换（结果除以 n）。 */
  transform(re, im, inverse) {
    const n = this.size;
    for (let i = 0; i < n; i++) {
      const j = this.rev[i];
      if (j > i) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let j = 0; j < half; j++) {
          const tw = j * step;
          const wr = this.cosTable[tw];
          const wi = this.sinTable[tw];
          const a = i + j;
          const b = a + half;
          let xr;
          let xi;
          if (!inverse) {
            xr = re[b] * wr - im[b] * wi;
            xi = re[b] * wi + im[b] * wr;
          } else {
            xr = re[b] * wr + im[b] * wi;
            xi = im[b] * wr - re[b] * wi;
          }
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }
    if (inverse) {
      for (let i = 0; i < n; i++) {
        re[i] /= n;
        im[i] /= n;
      }
    }
  }
};
function hannWindow(size) {
  const w = new Float64Array(size);
  const denom = size - 1 || 1;
  for (let i = 0; i < size; i++) w[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / denom));
  return w;
}
var StreamingOnsetDetector = class {
  opts;
  minGapFrames;
  avgRadius;
  confirmDelay;
  pending = new Float32Array(0);
  absOffset = 0;
  frames = [];
  nextEvalIdx = 0;
  lastEmittedSample = -1e9;
  idCounter = 0;
  events = [];
  fft = null;
  window = null;
  re = null;
  im = null;
  mag = null;
  prevMag = null;
  constructor(sampleRate, options = {}) {
    this.opts = resolveDetectorOptions({ ...DEFAULT_DETECTOR_OPTIONS, ...options, sampleRate });
    const hopSec = this.opts.hopSize / sampleRate;
    this.minGapFrames = Math.max(1, Math.round(this.opts.minGapSec / hopSec));
    this.avgRadius = Math.max(2, Math.round(this.opts.avgWinSec / hopSec));
    this.confirmDelay = this.avgRadius + this.minGapFrames + 1;
  }
  /** 喂入一个音频块（AudioWorklet 通常 128 采样），返回本次新确认的起音。 */
  push(chunk) {
    const merged = new Float32Array(this.pending.length + chunk.length);
    merged.set(this.pending, 0);
    merged.set(chunk, this.pending.length);
    this.pending = merged;
    const { frameSize, hopSize } = this.opts;
    while (this.pending.length >= frameSize) {
      const mod = this.absOffset % hopSize;
      if (mod !== 0) {
        const drop = hopSize - mod;
        if (drop >= this.pending.length) break;
        this.consume(drop);
        continue;
      }
      const frameSamples = this.pending.subarray(0, frameSize);
      const fIdx = this.frames.length;
      this.frames.push(this.computeFrame(frameSamples, fIdx, this.absOffset));
      this.consume(hopSize);
    }
    const newestIdx = this.frames.length - 1;
    const confirmable = newestIdx - this.confirmDelay;
    const out = [];
    while (this.nextEvalIdx <= confirmable) {
      const ev = this.evaluateFrame(this.nextEvalIdx);
      if (ev) {
        this.events.push(ev);
        out.push(ev);
      }
      this.nextEvalIdx++;
    }
    return out;
  }
  /** 流结束（OfflineAudioContext 渲染完）时吐出尾部尚未确认的峰。 */
  flush() {
    const out = [];
    while (this.nextEvalIdx < this.frames.length) {
      const ev = this.evaluateFrame(this.nextEvalIdx, true);
      if (ev) {
        this.events.push(ev);
        out.push(ev);
      }
      this.nextEvalIdx++;
    }
    return out;
  }
  consume(n) {
    this.pending = this.pending.slice(n);
    this.absOffset += n;
  }
  /** 取某帧平滑后的新颖度（与 analyzeFrames 的三帧平滑同口径）。 */
  smoothedNovelty(i) {
    const half = this.opts.noveltySmoothFrames;
    if (half <= 0) return this.frames[i].novelty;
    let acc = 0;
    let cnt = 0;
    for (let k = Math.max(0, i - half); k <= Math.min(this.frames.length - 1, i + half); k++) {
      acc += this.frames[k].novelty;
      cnt++;
    }
    return acc / cnt;
  }
  evaluateFrame(i, tail = false) {
    void tail;
    const n = this.frames.length;
    const c = this.smoothedNovelty(i);
    const mg = this.minGapFrames;
    const lo = Math.max(0, i - mg);
    const hi = Math.min(n - 1, i + mg);
    for (let j = lo; j <= hi; j++) {
      if (j !== i && this.smoothedNovelty(j) > c) return null;
    }
    const alo = Math.max(0, i - this.avgRadius);
    const ahi = Math.min(n - 1, i + this.avgRadius);
    let sum = 0;
    const vals = [];
    for (let j = alo; j <= ahi; j++) {
      const v = this.smoothedNovelty(j);
      sum += v;
      vals.push(v);
    }
    const cnt = ahi - alo + 1;
    const localMean = sum / cnt;
    let threshold = localMean + this.opts.pickDelta + this.opts.minNovelty;
    if (this.opts.pickKStd > 0) {
      let vs = 0;
      for (const v of vals) {
        const d = v - localMean;
        vs += d * d;
      }
      threshold = localMean + this.opts.pickKStd * Math.sqrt(vs / cnt) + this.opts.minNovelty;
    }
    if (c < threshold) return null;
    const frame = this.frames[i];
    const sample = frame.startSample + Math.round(this.opts.frameSize * 0.25);
    if (sample - this.lastEmittedSample < this.opts.minGapSec * this.opts.sampleRate) return null;
    this.lastEmittedSample = sample;
    return {
      id: this.idCounter++,
      sample,
      time: sample / this.opts.sampleRate,
      strength: c,
      energy: frame.rms,
      energyJump: frame.energyJump,
      spectralFlux: frame.spectralFlux
    };
  }
  computeFrame(frameSamples, fIdx, startSample) {
    const { frameSize } = this.opts;
    if (!this.fft) {
      this.fft = new FFT(frameSize);
      this.window = hannWindow(frameSize);
      this.re = new Float64Array(frameSize);
      this.im = new Float64Array(frameSize);
      this.mag = new Float64Array(frameSize / 2 + 1);
      this.prevMag = new Float64Array(frameSize / 2 + 1);
    }
    let sumSq = 0;
    for (let i = 0; i < frameSize; i++) {
      const v = frameSamples[i];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / frameSize);
    this.fft.magnitude(frameSamples, this.window, this.mag, this.re, this.im);
    let flux = 0;
    if (fIdx > 0) {
      for (let k = 1; k < this.mag.length; k++) {
        const cur = Math.log1p(this.mag[k] * 64);
        const prv = Math.log1p(this.prevMag[k] * 64);
        const d = cur - prv;
        if (d > 0) flux += d;
      }
      flux /= this.mag.length;
    }
    this.prevMag.set(this.mag);
    const logRms = Math.log(rms + EPS);
    const prev = this.frames[fIdx - 1];
    const energyJump = prev ? Math.max(0, logRms - prev.logRms) : 0;
    const fineJump = frameFineJump(frameSamples);
    const novelty = combineNovelty(energyJump, flux, this.opts, fineJump);
    return {
      frame: fIdx,
      startSample,
      time: startSample / this.opts.sampleRate,
      rms,
      logRms,
      energyJump,
      spectralFlux: flux,
      novelty
    };
  }
};

// src/audio/onset-worklet.ts
var g = globalThis;
var PipaOnsetProcessor = class extends g.AudioWorkletProcessor {
  detector;
  constructor() {
    super();
    this.detector = new StreamingOnsetDetector(g.sampleRate);
    this.port.onmessage = (e) => {
      const data = e.data;
      if (data?.type === "flush") {
        const tail = this.detector.flush();
        this.port.postMessage({ type: "onsets", onsets: tail });
        this.port.postMessage({ type: "flushed" });
      }
    };
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (input && input.length > 0) {
      const events = this.detector.push(input);
      if (events.length > 0) {
        this.port.postMessage({ type: "onsets", onsets: events });
      }
    }
    return true;
  }
};
g.registerProcessor("pipa-onset-detector", PipaOnsetProcessor);
