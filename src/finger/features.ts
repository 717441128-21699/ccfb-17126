// 每一下弹奏的声学特征：基频（所弹弦）+ 音高归一化的音色特征 + 力量代理。
// 特征设计刻意消除“弹的是哪根弦”的影响：亮度用谐波倾斜/谐波能量比/
// 质心除以 f0 等相对量，使同一根手指在四根弦上的习惯可被同一模型识别。

import { FFT, hannWindow } from '../core/dsp';
import type { OnsetFeatures, OnsetEvent } from '../core/types';

// FFT 与窗按尺寸缓存，避免每个 onset 重复建表
const fftCache = new Map<number, FFT>();
const windowCache = new Map<number, Float64Array>();
function getFFT(size: number): FFT {
  let f = fftCache.get(size);
  if (!f) { f = new FFT(size); fftCache.set(size, f); }
  return f;
}
function getWindow(size: number): Float64Array {
  let w = windowCache.get(size);
  if (!w) { w = hannWindow(size); windowCache.set(size, w); }
  return w;
}

export const FEATURE_NAMES = [
  'logForce',        // 0 攻击段对数能量（力量）
  'harmonicTilt',    // 1 谐波幅度随阶数的对数斜率（音色亮度，越负越暗）
  'highHarmRatio',   // 2 高阶谐波(k>=6)能量占比
  'attackNoise',     // 3 起音段非谐波宽带噪声占比（指甲声）
  'centroidNorm',    // 4 频谱质心 / f0（归一化亮度）
  'logAttackSharp',  // 5 前 6ms 与 6-20ms 能量比的对数（攻击锐度）
  'rolloffNorm',     // 6 85% 滚降频率 / f0
  'lowBandRatio',    // 7 <500Hz 能量占比
  'midBandRatio',    // 8 500-2000Hz 占比
  'highBandRatio',   // 9 2k-8k 占比
  'attackFlux',      // 10 检测阶段的谱通量分量
  'sustainTilt',     // 11 余音段谐波倾斜（衰减亮度习惯）
] as const;

export const FEATURE_DIM = FEATURE_NAMES.length;

/** 自相关基频估计（FFT 自相关 + 抛物线插值），失败返回 0。 */
export function estimateF0(samples: Float32Array, onsetSample: number, sampleRate: number): number {
  const N = 2048;
  const start = Math.max(0, onsetSample);
  const avail = Math.min(N, samples.length - start);
  if (avail < 512) return 0;
  let mean = 0;
  for (let i = 0; i < avail; i++) mean += samples[start + i];
  mean /= avail;
  const win = getWindow(N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  for (let i = 0; i < avail; i++) re[i] = (samples[start + i] - mean) * win[i];
  const fft = getFFT(N);
  fft.transform(re, im, false);
  // 功率谱 → 逆变换得到循环自相关
  for (let k = 0; k < N; k++) {
    const p = re[k] * re[k] + im[k] * im[k];
    re[k] = p;
    im[k] = 0;
  }
  fft.transform(re, im, true);
  const ac0 = re[0];
  if (ac0 <= 1e-12) return 0;
  const minLag = Math.max(2, Math.floor(sampleRate / 1000)); // 1000Hz
  const maxLag = Math.min(N / 2 - 1, Math.floor(sampleRate / 65)); // 65Hz
  let bestLag = 0;
  let bestCorr = -Infinity;
  const corr = new Float64Array(maxLag + 1);
  for (let lag = minLag; lag <= maxLag; lag++) {
    const c = re[lag] / ac0;
    corr[lag] = c;
    if (c > bestCorr) { bestCorr = c; bestLag = lag; }
  }
  if (bestLag === 0 || bestCorr < 0.3) return 0;
  const c0 = corr[bestLag];
  const cm = corr[bestLag - 1] ?? c0;
  const cp = corr[bestLag + 1] ?? c0;
  const denom = cm - 2 * c0 + cp;
  let shift = 0;
  if (Math.abs(denom) > 1e-12) shift = 0.5 * (cm - cp) / denom;
  const lag = bestLag + Math.max(-1, Math.min(1, shift));
  const f0 = sampleRate / lag;
  if (f0 < 60 || f0 > 1200) return 0;
  return f0;
}

function linearSlope(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  let mx = 0; let my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n; my /= n;
  let num = 0; let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) * (xs[i] - mx);
  }
  return den > 1e-12 ? num / den : 0;
}

interface Spectrum {
  mag: Float64Array;
  binHz: number;
  fftSize: number;
}

function spectrumAt(samples: Float32Array, startSample: number, len: number, sampleRate: number, fftSize = 1024): Spectrum {
  const fft = getFFT(fftSize);
  const win = getWindow(fftSize);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const mag = new Float64Array(fftSize / 2 + 1);
  const seg = samples.subarray(Math.max(0, startSample), Math.min(samples.length, startSample + len));
  fft.magnitude(seg, win, mag, re, im);
  return { mag, binHz: sampleRate / fftSize, fftSize };
}

/** 在幅度谱上取 k 次谐波幅度（线性插值）。 */
function harmonicAmp(spec: Spectrum, f0: number, k: number): number {
  const freq = f0 * k;
  const bin = freq / spec.binHz;
  const b0 = Math.floor(bin);
  const frac = bin - b0;
  const m = spec.mag;
  if (b0 >= m.length - 1) return 0;
  return m[b0] * (1 - frac) + m[b0 + 1] * frac;
}

function bandEnergy(spec: Spectrum, loHz: number, hiHz: number): number {
  let e = 0;
  const b0 = Math.max(1, Math.floor(loHz / spec.binHz));
  const b1 = Math.min(spec.mag.length - 1, Math.ceil(hiHz / spec.binHz));
  for (let b = b0; b <= b1; b++) e += spec.mag[b] * spec.mag[b];
  return e;
}

function totalEnergyUpTo(spec: Spectrum, hiHz: number): number {
  return bandEnergy(spec, 0, hiHz);
}

/** 提取单个 onset 的特征。onset.sample 应为包络细化后的攻击采样点。 */
export function extractOnsetFeature(
  samples: Float32Array,
  sampleRate: number,
  onset: OnsetEvent,
  index: number,
): OnsetFeatures {
  const t0 = onset.sample;
  // 攻击段力量：起音后 15ms 内最大短块 RMS
  const block = 128;
  const hop = 64;
  let force = 0;
  const forceEnd = Math.min(samples.length, t0 + Math.round(0.015 * sampleRate));
  for (let start = t0; start + block <= forceEnd; start += hop) {
    let s = 0;
    for (let i = 0; i < block; i++) { const v = samples[start + i]; s += v * v; }
    force = Math.max(force, Math.sqrt(s / block));
  }
  if (force <= 0) force = onset.energy || 1e-4;

  const f0 = estimateF0(samples, t0, sampleRate);

  // 攻击窗谱（前 46ms，1024 FFT）
  const attackLen = Math.round(0.046 * sampleRate);
  const attackSpec = spectrumAt(samples, t0, attackLen, sampleRate, 1024);
  const mag = attackSpec.mag;

  // 质心与滚降
  let centroidNum = 0;
  let centroidDen = 0;
  let totalE = 0;
  const maxBin = Math.min(mag.length - 1, Math.floor(8000 / attackSpec.binHz));
  for (let b = 1; b <= maxBin; b++) {
    const e = mag[b] * mag[b];
    const f = b * attackSpec.binHz;
    centroidNum += f * e;
    centroidDen += e;
    totalE += e;
  }
  const centroid = centroidDen > 0 ? centroidNum / centroidDen : 0;
  let rolloff = 0;
  const target = 0.85 * totalE;
  let acc = 0;
  for (let b = 1; b <= maxBin; b++) {
    acc += mag[b] * mag[b];
    if (acc >= target) { rolloff = b * attackSpec.binHz; break; }
  }

  // 谐波倾斜与高阶比（依赖 f0；f0 估计失败时用绝对频率回退）
  let harmonicTilt = 0;
  let highHarmRatio = 0;
  let sustainTilt = 0;
  const f0Use = f0 > 0 ? f0 : 180;
  const kMax = Math.min(16, Math.floor(attackSpec.mag.length * attackSpec.binHz / f0Use) - 1);
  if (kMax >= 4) {
    const xs: number[] = [];
    const ys: number[] = [];
    let lowE = 0;
    let highE = 0;
    for (let k = 1; k <= kMax; k++) {
      const a = harmonicAmp(attackSpec, f0Use, k);
      xs.push(Math.log(k));
      ys.push(Math.log(a + 1e-6));
      const e = a * a;
      if (k >= 6) highE += e; else lowE += e;
    }
    harmonicTilt = linearSlope(xs, ys);
    highHarmRatio = highE / (highE + lowE + 1e-12);
  }

  // 起音噪声：前 18ms 谱中远离谐波峰的能量占比
  const noiseLen = Math.round(0.018 * sampleRate);
  const noiseSpec = spectrumAt(samples, t0, noiseLen, sampleRate, 1024);
  let harmonicEnergy = 0;
  let allEnergy = 0;
  for (let b = 1; b < noiseSpec.mag.length; b++) {
    const f = b * noiseSpec.binHz;
    const e = noiseSpec.mag[b] * noiseSpec.mag[b];
    allEnergy += e;
    let nearHarm = false;
    if (f0 > 0) {
      const k = Math.round(f / f0);
      if (k >= 1 && k <= 20 && Math.abs(f - k * f0) < 0.06 * f0) nearHarm = true;
    }
    if (nearHarm) harmonicEnergy += e;
  }
  const attackNoise = Math.max(0, (allEnergy - harmonicEnergy) / (allEnergy + 1e-12));

  // 攻击锐度：前 6ms 能量 / 随后 14ms 能量
  const e6 = timeEnergy(samples, t0, Math.round(0.006 * sampleRate));
  const e620 = timeEnergy(samples, t0 + Math.round(0.006 * sampleRate), Math.round(0.014 * sampleRate));
  const attackSharp = Math.log((e6 + 1e-8) / (e620 + 1e-8));

  const lowE = bandEnergy(attackSpec, 0, 500);
  const midE = bandEnergy(attackSpec, 500, 2000);
  const highE = bandEnergy(attackSpec, 2000, 8000);
  const bandTotal = lowE + midE + highE + 1e-12;

  // 余音段谐波倾斜（起音后 45~100ms）
  const susStart = t0 + Math.round(0.045 * sampleRate);
  const susLen = Math.round(0.055 * sampleRate);
  const susSpec = spectrumAt(samples, susStart, susLen, sampleRate, 1024);
  if (f0 > 0) {
    const kMax2 = Math.min(14, Math.floor((susSpec.mag.length * susSpec.binHz) / f0) - 1);
    if (kMax2 >= 4) {
      const xs: number[] = [];
      const ys: number[] = [];
      for (let k = 1; k <= kMax2; k++) {
        xs.push(Math.log(k));
        ys.push(Math.log(harmonicAmp(susSpec, f0, k) + 1e-6));
      }
      sustainTilt = linearSlope(xs, ys);
    }
  }

  const raw = {
    logForce: Math.log(force + 1e-6),
    spectralSlope: harmonicTilt,
    brightRatio: highHarmRatio,
    attackNoise,
    centroidNorm: centroid / f0Use,
    attackSharpness: attackSharp,
    rolloffNorm: rolloff / f0Use,
    lowBandRatio: lowE / bandTotal,
    midBandRatio: midE / bandTotal,
    highBandRatio: highE / bandTotal,
    fluxAttack: onset.spectralFlux,
    decayBrightness: sustainTilt,
  };

  const vec = [
    raw.logForce,
    raw.spectralSlope,
    raw.brightRatio,
    raw.attackNoise,
    raw.centroidNorm,
    raw.attackSharpness,
    raw.rolloffNorm,
    raw.lowBandRatio,
    raw.midBandRatio,
    raw.highBandRatio,
    raw.fluxAttack,
    raw.decayBrightness,
  ];
  return { onsetId: index, time: onset.time, vec, force, f0, raw };
}

function timeEnergy(samples: Float32Array, start: number, len: number): number {
  const s0 = Math.max(0, start);
  const e = Math.min(samples.length, s0 + len);
  let sum = 0;
  let n = 0;
  for (let i = s0; i < e; i++) { sum += samples[i] * samples[i]; n++; }
  return n > 0 ? sum / n : 0;
}

/** 对一段录音的全部特征做稳健标准化（中位 + MAD），返回标准化向量与变换参数。 */
export function robustStandardize(veccs: number[][]): { z: number[][]; med: number[]; scale: number[] } {
  const d = veccs[0]?.length ?? FEATURE_DIM;
  const med = new Array<number>(d).fill(0);
  const scale = new Array<number>(d).fill(1);
  for (let j = 0; j < d; j++) {
    const col = veccs.map((v) => v[j]).sort((a, b) => a - b);
    const m = col.length % 2 ? col[(col.length - 1) >> 1] : 0.5 * (col[col.length / 2 - 1] + col[col.length / 2]);
    med[j] = m;
    const dev = col.map((v) => Math.abs(v - m)).sort((a, b) => a - b);
    const mad = dev.length % 2 ? dev[(dev.length - 1) >> 1] : 0.5 * (dev[dev.length / 2 - 1] + dev[dev.length / 2]);
    scale[j] = 1.4826 * mad + 1e-3;
  }
  const z = veccs.map((v) => v.map((x, j) => (x - med[j]) / scale[j]));
  return { z, med, scale };
}
