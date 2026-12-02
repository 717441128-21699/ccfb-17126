// 起音检测核心（同构：Node 评测、AudioWorklet、离线分析共用同一份代码）。
// 思路：短帧 RMS 的对数能量突变 + 谱通量（频谱正向变化）构成新颖度曲线，
// 再用局部自适应阈值与最小间隔做峰值拾取，最后把起音时刻细化到短能量包络。

export interface DetectorOptions {
  sampleRate?: number;      // 检测时必传（流式构造时传入）
  frameSize?: number;      // FFT/分析窗长（采样），默认 1024
  hopSize?: number;        // 帧移（采样），默认 256（@44.1k ≈ 5.8ms）
  minGapSec?: number;      // 两个弹奏点最小间隔，默认 28ms（保留 40ms 极限工况）
  localWinSec?: number;    // 自适应阈值局部窗半径，默认 0.12s
  thresholdK?: number;     // 阈值 = 局部中位 + k * 局部稳健离差尺度
  thresholdFloor?: number; // 离差尺度下限（新颖度单位），防安静段阈值塌缩
  noveltySmoothFrames?: number; // 新颖度平滑半宽（1 = 三帧平均）
  minNovelty?: number;     // 新颖度绝对下限
  fluxWeight?: number;
  energyWeight?: number;
  /** 细粒度短能量包络突变分量权重（64 采样跳，捕捉被长窗稀释的音头）。 */
  fineWeight?: number;
  /** librosa 式峰值阈值：峰新颖度需高于局部均值 + pickDelta。 */
  pickDelta?: number;
  /** 若 >0，阈值改为 局部均值 + pickKStd*局部标准差（自适应密集段基线波动）。 */
  pickKStd?: number;
  /** 局部均值窗半径（秒）。 */
  avgWinSec?: number;
}

export interface ResolvedDetectorOptions {
  sampleRate: number;
  frameSize: number;
  hopSize: number;
  minGapSec: number;
  localWinSec: number;
  thresholdK: number;
  thresholdFloor: number;
  noveltySmoothFrames: number;
  minNovelty: number;
  fluxWeight: number;
  energyWeight: number;
  fineWeight: number;
  pickDelta: number;
  pickKStd: number;
  avgWinSec: number;
}

export const DEFAULT_DETECTOR_OPTIONS: Required<Omit<DetectorOptions, 'sampleRate'>> = {
  frameSize: 512,
  hopSize: 128,
  minGapSec: 0.026,
  localWinSec: 0.10,
  thresholdK: 1.15,
  thresholdFloor: 0.35,
  noveltySmoothFrames: 1,
  minNovelty: 0.0,
  fluxWeight: 2.0,
  energyWeight: 0.6,
  fineWeight: 1.0,
  pickDelta: 0.3,
  pickKStd: 0,
  avgWinSec: 0.09,
};

export const DEFAULT_SAMPLE_RATE = 44100;

export function resolveDetectorOptions(options: DetectorOptions): ResolvedDetectorOptions {
  return {
    ...DEFAULT_DETECTOR_OPTIONS,
    ...options,
    sampleRate: options.sampleRate ?? DEFAULT_SAMPLE_RATE,
  };
}

export interface FrameNovelty {
  frame: number;
  startSample: number;
  time: number;
  rms: number;
  logRms: number;
  energyJump: number;
  spectralFlux: number;
  /** 原始（未平滑）综合新颖度。 */
  novelty: number;
}

export interface RawOnset {
  sample: number;
  time: number;
  strength: number;
  energy: number;
  energyJump: number;
  spectralFlux: number;
}

const EPS = 1e-9;

// 新颖度两个分量的参考尺度（对数域，与录音电平无关）：
// 能量突变：相邻 5.8ms 帧的 log-RMS 跳变，典型强攻击 0.3~1.0；
// 谱通量：log 压缩幅度的正向帧差按 bin 平均，典型攻击 0.05~0.25。
const ENERGY_JUMP_REF = 0.45;
const SPECTRAL_FLUX_REF = 0.10;
const FINE_JUMP_REF = 0.06;

/**
 * 帧内细能量包络突变：在 1024 采样帧内用 256 窗 / 64 跳算短块 RMS，
 * 取相邻块最大正向跳变。时间分辨率 ~1.5ms，密集轮指下也能分辨每个音头。
 */
export function frameFineJump(frameSamples: Float32Array): number {
  const win = 256;
  const hop = 64;
  const rms: number[] = [];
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

/** 由原始能量突变与谱通量合成新颖度（离线/流式共用，保证口径一致）。 */
export function combineNovelty(energyJump: number, spectralFlux: number, opts: ResolvedDetectorOptions, fineJump = 0): number {
  const e = energyJump / ENERGY_JUMP_REF;
  const s = spectralFlux / SPECTRAL_FLUX_REF;
  const f = fineJump / FINE_JUMP_REF;
  return opts.energyWeight * e + opts.fluxWeight * s + opts.fineWeight * f;
}

/** 迭代基-2 FFT（原地）。预分配位反转表与旋转因子，供逐帧重复使用。 */
export class FFT {
  readonly size: number;
  private readonly rev: Uint32Array;
  private readonly cosTable: Float64Array;
  private readonly sinTable: Float64Array;

  constructor(size: number) {
    if ((size & (size - 1)) !== 0) throw new Error(`FFT size must be power of two, got ${size}`);
    this.size = size;
    const bits = Math.log2(size);
    this.rev = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cosTable = new Float64Array(size / 2);
    this.sinTable = new Float64Array(size / 2);
    for (let i = 0; i < size / 2; i++) {
      const a = (-2 * Math.PI * i) / size;
      this.cosTable[i] = Math.cos(a);
      this.sinTable[i] = Math.sin(a);
    }
  }

  /** 计算实信号幅度谱（长度 size/2+1），re/im 为工作缓冲（长度 size）。 */
  magnitude(input: Float32Array | Float64Array, window: Float64Array | null, magOut: Float64Array, re: Float64Array, im: Float64Array): void {
    const n = this.size;
    for (let i = 0; i < n; i++) {
      const v = i < input.length ? input[i] : 0;
      re[i] = window ? v * window[i] : v;
      im[i] = 0;
    }
    for (let i = 0; i < n; i++) {
      const j = this.rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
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
  transform(re: Float64Array, im: Float64Array, inverse: boolean): void {
    const n = this.size;
    for (let i = 0; i < n; i++) {
      const j = this.rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let j = 0; j < half; j++) {
          const tw = j * step;
          const wr = this.cosTable[tw];
          const wi = this.sinTable[tw]; // 前向表对应负角
          const a = i + j;
          const b = a + half;
          let xr: number;
          let xi: number;
          if (!inverse) {
            xr = re[b] * wr - im[b] * wi;
            xi = re[b] * wi + im[b] * wr;
          } else {
            // 逆变换用共轭旋转因子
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
      for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
    }
  }
}

export function hannWindow(size: number): Float64Array {
  const w = new Float64Array(size);
  const denom = size - 1 || 1;
  for (let i = 0; i < size; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
  return w;
}

function medianSorted(sorted: number[]): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = n >> 1;
  return n % 2 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function quantileSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** 对整条 PCM 做帧分析，返回每帧的能量突变/谱通量/综合新颖度（已平滑）。 */
export function analyzeFrames(samples: Float32Array, opts: ResolvedDetectorOptions): FrameNovelty[] {
  const { sampleRate, frameSize, hopSize } = opts;
  const fft = new FFT(frameSize);
  const window = hannWindow(frameSize);
  const re = new Float64Array(frameSize);
  const im = new Float64Array(frameSize);
  const mag = new Float64Array(frameSize / 2 + 1);
  const prevMag = new Float64Array(frameSize / 2 + 1);

  const frameCount = Math.max(0, Math.floor((samples.length - frameSize) / hopSize) + 1);
  const rmsArr = new Float64Array(frameCount);
  const fluxArr = new Float64Array(frameCount);
  const fineArr = new Float64Array(frameCount);

  for (let f = 0; f < frameCount; f++) {
    const start = f * hopSize;
    let sumSq = 0;
    for (let i = 0; i < frameSize; i++) {
      const v = samples[start + i];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / frameSize);
    rmsArr[f] = rms;
    fineArr[f] = frameFineJump(samples.subarray(start, start + frameSize));
    fft.magnitude(samples.subarray(start, start + frameSize), window, mag, re, im);
    if (f > 0) {
      let flux = 0;
      for (let k = 1; k < mag.length; k++) {
        const cur = Math.log1p(mag[k] * 64);
        const prv = Math.log1p(prevMag[k] * 64);
        const d = cur - prv;
        if (d > 0) flux += d;
      }
      fluxArr[f] = flux / mag.length;
    }
    prevMag.set(mag);
  }

  const logRms = new Float64Array(frameCount);
  for (let f = 0; f < frameCount; f++) logRms[f] = Math.log(rmsArr[f] + EPS);
  const energyJump = new Float64Array(frameCount);
  for (let f = 1; f < frameCount; f++) {
    const d = logRms[f] - logRms[f - 1];
    energyJump[f] = d > 0 ? d : 0;
  }

  const rawNovelty = new Float64Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    rawNovelty[f] = combineNovelty(energyJump[f], fluxArr[f], opts, fineArr[f]);
  }

  const frames: FrameNovelty[] = [];
  const half = opts.noveltySmoothFrames;
  for (let f = 0; f < frameCount; f++) {
    let nov = rawNovelty[f];
    if (half > 0 && frameCount > 1) {
      let acc = 0;
      let cnt = 0;
      for (let k = Math.max(0, f - half); k <= Math.min(frameCount - 1, f + half); k++) {
        acc += rawNovelty[k];
        cnt++;
      }
      nov = acc / cnt;
    }
    frames.push({
      frame: f,
      startSample: f * hopSize,
      time: (f * hopSize) / sampleRate,
      rms: rmsArr[f],
      logRms: logRms[f],
      energyJump: energyJump[f],
      spectralFlux: fluxArr[f],
      novelty: nov,
    });
  }
  return frames;
}

/** 帧级峰 → 粗略起音位置（帧起点 + 1/4 窗），后续由包络细化。 */
function frameLevelOnset(frame: FrameNovelty, opts: ResolvedDetectorOptions): RawOnset {
  const sample = frame.startSample + Math.round(opts.frameSize * 0.25);
  return {
    sample,
    time: sample / opts.sampleRate,
    strength: frame.novelty,
    energy: frame.rms,
    energyJump: frame.energyJump,
    spectralFlux: frame.spectralFlux,
  };
}

/**
 * 峰值拾取（librosa 风格，离线/流式同口径）：
 * 1) 帧 i 是 ±gapFrames 邻域内的局部最大（同时承担非极大抑制）；
 * 2) 新颖度高于 ±avgRadius 局部均值 + pickDelta（自适应基线）；
 * 3) 按时间顺序做最小间隔约束。
 * 返回帧级粗略位置，之后由 refineTimesWithEnvelope 细化。
 */
export function pickPeaks(frames: FrameNovelty[], opts: ResolvedDetectorOptions): RawOnset[] {
  const n = frames.length;
  if (n === 0) return [];
  const hopSec = opts.hopSize / opts.sampleRate;
  const gapFrames = Math.max(1, Math.round(opts.minGapSec / hopSec));
  const avgRadius = Math.max(2, Math.round(opts.avgWinSec / hopSec));

  const chosen: number[] = [];
  let lastChosen = -Infinity;
  for (let i = 0; i < n; i++) {
    const c = frames[i].novelty;
    const lo = Math.max(0, i - gapFrames);
    const hi = Math.min(n - 1, i + gapFrames);
    let isMax = true;
    for (let j = lo; j <= hi; j++) {
      if (j !== i && frames[j].novelty > c) { isMax = false; break; }
    }
    if (!isMax) continue;

    const alo = Math.max(0, i - avgRadius);
    const ahi = Math.min(n - 1, i + avgRadius);
    let sum = 0;
    for (let j = alo; j <= ahi; j++) sum += frames[j].novelty;
    const cnt = ahi - alo + 1;
    const localMean = sum / cnt;
    let threshold = localMean + opts.pickDelta + opts.minNovelty;
    if (opts.pickKStd > 0) {
      let varSum = 0;
      for (let j = alo; j <= ahi; j++) { const d = frames[j].novelty - localMean; varSum += d * d; }
      const sd = Math.sqrt(varSum / cnt);
      threshold = localMean + opts.pickKStd * sd + opts.minNovelty;
    }
    if (c < threshold) continue;

    if (i - lastChosen < gapFrames) continue;
    chosen.push(i);
    lastChosen = i;
  }
  return chosen.map((idx) => frameLevelOnset(frames[idx], opts));
}

/** 用 64 采样跳的短能量包络细化每个峰的攻击位置与攻击能量。 */
export function refineTimesWithEnvelope(samples: Float32Array, onsets: RawOnset[], sampleRate: number): RawOnset[] {
  const envWin = 256;
  const envHop = 64;
  const env: number[] = [];
  for (let start = 0; start + envWin <= samples.length; start += envHop) {
    let sum = 0;
    for (let i = 0; i < envWin; i++) {
      const v = samples[start + i];
      sum += v * v;
    }
    env.push(Math.sqrt(sum / envWin));
  }
  const blockTime = envHop / sampleRate;
  return onsets.map((o) => {
    const approxBlock = Math.round(o.sample / envHop);
    const radius = Math.round(0.03 / blockTime);
    const lo = Math.max(1, approxBlock - radius);
    const hi = Math.min(env.length - 1, approxBlock + radius);
    let bestB = approxBlock;
    let bestRise = -Infinity;
    for (let b = lo; b <= hi; b++) {
      const rise = env[b] - env[b - 1];
      const score = rise + 0.15 * env[b];
      if (score > bestRise) { bestRise = score; bestB = b; }
    }
    const refinedSample = bestB * envHop;
    const attackBlocks = Math.round(0.012 / blockTime);
    let attackEnergy = 0;
    for (let b = bestB; b <= Math.min(env.length - 1, bestB + attackBlocks); b++) {
      if (env[b] > attackEnergy) attackEnergy = env[b];
    }
    return { ...o, sample: refinedSample, time: refinedSample / sampleRate, energy: attackEnergy || o.energy };
  });
}

export interface DetectResult {
  onsets: RawOnset[];
  frames: FrameNovelty[];
}

/** 离线整段检测（Node 评测与浏览器兜底共用）。 */
export function detectOnsets(samples: Float32Array, sampleRate: number, options: DetectorOptions = {}): DetectResult {
  const opts = resolveDetectorOptions({ ...DEFAULT_DETECTOR_OPTIONS, ...options, sampleRate });
  const frames = analyzeFrames(samples, opts);
  const peaks = pickPeaks(frames, opts);
  const onsets = refineTimesWithEnvelope(samples, peaks, sampleRate);
  return { onsets, frames };
}

export interface StreamOnset extends RawOnset {
  id: number;
}

/**
 * 流式检测器（AudioWorklet 内使用）。逐块喂入 PCM，增量成帧、增量确认：
 * 每个帧在其右侧局部窗上下文齐备后才做一次峰值判定，总复杂度 O(帧数×窗长)。
 * 判定口径与 pickPeaks 相同（局部最大 + 局部自适应阈值 + 最小间隔）。
 */
export class StreamingOnsetDetector {
  private readonly opts: ResolvedDetectorOptions;
  private readonly minGapFrames: number;
  private readonly avgRadius: number;
  private readonly confirmDelay: number;
  private pending = new Float32Array(0);
  private absOffset = 0;
  private frames: FrameNovelty[] = [];
  private nextEvalIdx = 0;
  private lastEmittedSample = -1e9;
  private idCounter = 0;
  readonly events: StreamOnset[] = [];

  private fft: FFT | null = null;
  private window: Float64Array | null = null;
  private re: Float64Array | null = null;
  private im: Float64Array | null = null;
  private mag: Float64Array | null = null;
  private prevMag: Float64Array | null = null;

  constructor(sampleRate: number, options: DetectorOptions = {}) {
    this.opts = resolveDetectorOptions({ ...DEFAULT_DETECTOR_OPTIONS, ...options, sampleRate });
    const hopSec = this.opts.hopSize / sampleRate;
    this.minGapFrames = Math.max(1, Math.round(this.opts.minGapSec / hopSec));
    this.avgRadius = Math.max(2, Math.round(this.opts.avgWinSec / hopSec));
    this.confirmDelay = this.avgRadius + this.minGapFrames + 1;
  }

  /** 喂入一个音频块（AudioWorklet 通常 128 采样），返回本次新确认的起音。 */
  push(chunk: Float32Array): StreamOnset[] {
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
    const out: StreamOnset[] = [];
    while (this.nextEvalIdx <= confirmable) {
      const ev = this.evaluateFrame(this.nextEvalIdx);
      if (ev) { this.events.push(ev); out.push(ev); }
      this.nextEvalIdx++;
    }
    return out;
  }

  /** 流结束（OfflineAudioContext 渲染完）时吐出尾部尚未确认的峰。 */
  flush(): StreamOnset[] {
    const out: StreamOnset[] = [];
    while (this.nextEvalIdx < this.frames.length) {
      const ev = this.evaluateFrame(this.nextEvalIdx, true);
      if (ev) { this.events.push(ev); out.push(ev); }
      this.nextEvalIdx++;
    }
    return out;
  }

  private consume(n: number): void {
    this.pending = this.pending.slice(n);
    this.absOffset += n;
  }

  /** 取某帧平滑后的新颖度（与 analyzeFrames 的三帧平滑同口径）。 */
  private smoothedNovelty(i: number): number {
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

  private evaluateFrame(i: number, tail = false): StreamOnset | null {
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
    const vals: number[] = [];
    for (let j = alo; j <= ahi; j++) { const v = this.smoothedNovelty(j); sum += v; vals.push(v); }
    const cnt = ahi - alo + 1;
    const localMean = sum / cnt;
    let threshold = localMean + this.opts.pickDelta + this.opts.minNovelty;
    if (this.opts.pickKStd > 0) {
      let vs = 0;
      for (const v of vals) { const d = v - localMean; vs += d * d; }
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
      spectralFlux: frame.spectralFlux,
    };
  }

  private computeFrame(frameSamples: Float32Array, fIdx: number, startSample: number): FrameNovelty {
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
    for (let i = 0; i < frameSize; i++) { const v = frameSamples[i]; sumSq += v * v; }
    const rms = Math.sqrt(sumSq / frameSize);
    this.fft.magnitude(frameSamples, this.window!, this.mag!, this.re!, this.im!);
    let flux = 0;
    if (fIdx > 0) {
      for (let k = 1; k < this.mag!.length; k++) {
        const cur = Math.log1p(this.mag![k] * 64);
        const prv = Math.log1p(this.prevMag![k] * 64);
        const d = cur - prv;
        if (d > 0) flux += d;
      }
      flux /= this.mag!.length;
    }
    this.prevMag!.set(this.mag!);
    const logRms = Math.log(rms + EPS);
    const prev = this.frames[fIdx - 1];
    const energyJump = prev ? Math.max(0, logRms - prev.logRms) : 0;
    const fineJump = frameFineJump(frameSamples);
    const novelty = combineNovelty(energyJump, flux, this.opts, fineJump);
    return {
      frame: fIdx,
      startSample,
      time: startSample / this.opts.sampleRate,
      rms, logRms, energyJump, spectralFlux: flux, novelty,
    };
  }
}

/** 供评测/调试：把任意分位数工具导出。 */
export { quantileSorted };
