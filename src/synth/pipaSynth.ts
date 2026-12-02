// 琵琶轮指合成录音器（测试语料与应用内示例共用）。
// 用 Karplus-Strong 拨弦模型合成四根琵琶弦（A2/D3/E3/A3），
// 每根手指有独立的力量、亮度、指甲噪声与时间习惯；支持速度曲线、
// 漏指（跳过槽位）、段间换弦/停顿。输出 PCM 与逐下真值，供指标核对。

import { FINGER_META, type FingerId } from '../core/types';

/** 琵琶四根弦，从粗到细（四弦→一弦）的标准定弦 A-D-E-A。 */
export const PIPA_STRINGS = [
  { name: '四弦', freq: 110.0, label: 'A2' },
  { name: '三弦', freq: 146.832, label: 'D3' },
  { name: '二弦', freq: 164.814, label: 'E3' },
  { name: '一弦', freq: 220.0, label: 'A3' },
] as const;

export interface FingerProfile {
  /** 力量倍率（直接决定振幅与攻击噪声）。 */
  force: number;
  /** 音色亮度 0..1（KS 环路低通系数 + 噪声滤波截止）。 */
  brightness: number;
  /** 指甲攻击噪声强度。 */
  noiseLevel: number;
  /** 攻击噪声低通截止 Hz。 */
  noiseCutoff: number;
  /** 该手指系统性时间偏差 ms（正 = 偏晚/拖）。 */
  timingBiasMs: number;
  /** 该手指每次计时抖动标准差 ms。 */
  jitterMs: number;
  /** KS 反馈衰减（决定余音长度）。 */
  decay: number;
}

export interface SegmentSpec {
  /** 使用 PIPA_STRINGS 的下标。 */
  stringIndex: number;
  /** 槽位数（每个槽位对应一次轮换中的某根手指；含被漏掉的槽）。 */
  slots: number;
  /** 本段第一个槽位对应的手指（轮换相位）。 */
  phase: FingerId;
  /** 要漏掉的槽位下标（不发声，但记入真值 missing）。 */
  missingSlots: number[];
  /** 本段速度倍率（相对全局 tau0），默认 1。 */
  tempoScale?: number;
}

export interface TempoSpec {
  /** 基础槽间隔秒（相邻两槽的标称间隔；40ms 极限工况取 0.040）。 */
  tau0: number;
  /** 段内速度漂移比例：正 = 越弹越慢（tau 增大），负 = 渐快。 */
  drift: number;
  /** 速度周期性波动幅度（相对 tau）。 */
  wobbleAmp: number;
  /** 波动周期数（按段内进度）。 */
  wobbleCycles: number;
  /** 波动相位。 */
  wobblePhase: number;
}

export interface RecordingSpec {
  seed: number;
  sampleRate: number;
  leadInSec: number;
  tailSec: number;
  tempo: TempoSpec;
  fingers: FingerProfile[]; // 长度 5，下标即 FingerId
  segments: SegmentSpec[];
  /** 段间停顿范围秒（明显大于漏指的 2τ）。 */
  gapMinSec: number;
  gapMaxSec: number;
  /** 主增益。 */
  level: number;
  label: string;
}

export interface StrikeTruth {
  id: number;
  time: number;
  sample: number;
  finger: FingerId;
  fingerName: string;
  segment: number;
  slot: number;
  stringIndex: number;
  stringName: string;
  freq: number;
  velocity: number;
}

export interface MissingTruth {
  segment: number;
  slot: number;
  finger: FingerId;
  fingerName: string;
  expectedTime: number;
  expectedSample: number;
  stringIndex: number;
}

export interface BoundaryTruth {
  time: number;
  segmentFrom: number;
  segmentTo: number;
  gapSeconds: number;
  stringChanged: boolean;
  freqFrom: number;
  freqTo: number;
}

export interface RecordingTruth {
  label: string;
  seed: number;
  sampleRate: number;
  duration: number;
  spec: RecordingSpec;
  strikes: StrikeTruth[];
  missing: MissingTruth[];
  boundaries: BoundaryTruth[];
}

export interface GeneratedRecording {
  samples: Float32Array;
  sampleRate: number;
  truth: RecordingTruth;
}

/** 可复现随机数（mulberry32）。 */
export function rngFromSeed(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  // Box-Muller
  const u = Math.max(1e-12, rng());
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** 由 FINGER_META.typical 构造一组手指习惯，加可选随机扰动。 */
export function makeFingerProfiles(rng: () => number, jitter = 0): FingerProfile[] {
  return FINGER_META.map((m) => {
    const t = m.typical;
    const j = (base: number, amp: number) => base * (1 + (rng() * 2 - 1) * amp * jitter);
    return {
      force: j(t.force, 0.10),
      brightness: Math.max(0.3, Math.min(0.95, j(t.brightness, 0.08))),
      noiseLevel: j(t.noiseLevel, 0.12),
      noiseCutoff: j(t.noiseCutoff, 0.12),
      timingBiasMs: t.timingBiasMs + (rng() * 2 - 1) * 2.5 * jitter,
      jitterMs: 1.6 + rng() * 2.2,
      decay: 0.99978 + rng() * 0.00006,
    };
  });
}

/** 渲染单个拨弦（KS + 指甲噪声），返回从起音开始的波形。 */
function renderPluck(
  sr: number,
  freq: number,
  fp: FingerProfile,
  rng: () => number,
  velocity: number,
): Float32Array {
  const tailSec = 1.4;
  const len = Math.round(tailSec * sr);
  const out = new Float32Array(len);
  const N = Math.max(2, Math.round(sr / freq));
  const line = new Float32Array(N);
  // 激励：白噪声 + 轻微倾斜，模拟指甲拨弦瞬间
  const excAmp = 0.55 * velocity * fp.force;
  for (let i = 0; i < N; i++) {
    const tilt = 1 - 0.25 * (i / N);
    line[i] = (rng() * 2 - 1) * excAmp * tilt;
  }
  // KS 环路里的 one-pole 低通系数：brightness 越高越亮
  const lpCoeff = 0.22 + 0.72 * fp.brightness;
  let lpState = 0;
  let idx = 0;
  const decay = fp.decay;
  for (let n = 0; n < len; n++) {
    const y = line[idx];
    lpState += lpCoeff * (y - lpState);
    const v = decay * lpState;
    line[idx] = v;
    out[n] = lpState; // 输出滤波后的弦振动
    idx = idx + 1 === N ? 0 : idx + 1;
  }
  // 起音指甲噪声 burst（独立的频谱特征，手指间差异明显）
  const attackMs = 7 + 9 * (1 - fp.brightness);
  const attackLen = Math.round((attackMs / 1000) * sr);
  const noiseCoeff = Math.min(0.95, (2 * Math.PI * fp.noiseCutoff) / sr);
  let nlp = 0;
  const noiseAmp = 0.32 * velocity * fp.force * fp.noiseLevel;
  for (let n = 0; n < attackLen && n < len; n++) {
    const white = rng() * 2 - 1;
    nlp += noiseCoeff * (white - nlp);
    const env = Math.exp(-n / (attackLen * 0.35));
    out[n] += nlp * noiseAmp * env;
  }
  // 起音处极短淡入，避免数字点击
  const ramp = Math.min(64, len);
  for (let n = 0; n < ramp; n++) out[n] *= n / ramp;
  return out;
}

/** 按规格合成整段录音，返回 PCM 与真值。 */
export function generateRecording(spec: RecordingSpec): GeneratedRecording {
  const sr = spec.sampleRate;
  const rng = rngFromSeed(spec.seed);
  // 先用一个独立 rng 流生成手指画像？规格里已带 fingers；这里 rng 用于演奏抖动与渲染噪声。
  const strikes: StrikeTruth[] = [];
  const missing: MissingTruth[] = [];
  const boundaries: BoundaryTruth[] = [];

  // 估算总时长以分配主缓冲
  let cursor = spec.leadInSec;
  const segStarts: number[] = [];
  for (let s = 0; s < spec.segments.length; s++) {
    segStarts.push(cursor);
    const seg = spec.segments[s];
    const ts = spec.tempo;
    const tauAt = (k: number) => {
      const p = seg.slots <= 1 ? 0 : k / (seg.slots - 1);
      const base = ts.tau0 * (seg.tempoScale ?? 1);
      const driftFactor = 1 + ts.drift * p;
      const wobble = 1 + ts.wobbleAmp * Math.sin(2 * Math.PI * ts.wobbleCycles * p + ts.wobblePhase);
      return base * driftFactor * wobble;
    };
    // 段内最后一个槽的标称时刻
    let t = cursor;
    for (let k = 0; k < seg.slots; k++) {
      if (k > 0) t += tauAt(k - 1);
    }
    const segEnd = t;
    if (s < spec.segments.length - 1) {
      const gap = spec.gapMinSec + rng() * (spec.gapMaxSec - spec.gapMinSec);
      const nextFirst = segEnd + gap;
      const curStr = PIPA_STRINGS[seg.stringIndex];
      const nextStr = PIPA_STRINGS[spec.segments[s + 1].stringIndex];
      boundaries.push({
        time: segEnd,
        segmentFrom: s,
        segmentTo: s + 1,
        gapSeconds: gap,
        stringChanged: seg.stringIndex !== spec.segments[s + 1].stringIndex,
        freqFrom: curStr.freq,
        freqTo: nextStr.freq,
      });
      cursor = nextFirst;
    } else {
      cursor = segEnd;
    }
  }
  const duration = cursor + spec.tailSec;
  const samples = new Float32Array(Math.ceil(duration * sr));

  // 第二遍：实际渲染与调度（时间用同一公式，保证与第一遍一致）
  let strikeId = 0;
  cursor = spec.leadInSec;
  for (let s = 0; s < spec.segments.length; s++) {
    const seg = spec.segments[s];
    const str = PIPA_STRINGS[seg.stringIndex];
    const ts = spec.tempo;
    const tauAt = (k: number) => {
      const p = seg.slots <= 1 ? 0 : k / (seg.slots - 1);
      const base = ts.tau0 * (seg.tempoScale ?? 1);
      const driftFactor = 1 + ts.drift * p;
      const wobble = 1 + ts.wobbleAmp * Math.sin(2 * Math.PI * ts.wobbleCycles * p + ts.wobblePhase);
      return base * driftFactor * wobble;
    };
    let nominal = cursor;
    const missingSet = new Set(seg.missingSlots);
    for (let k = 0; k < seg.slots; k++) {
      if (k > 0) nominal += tauAt(k - 1);
      const finger = ((seg.phase + k) % 5) as FingerId;
      const fp = spec.fingers[finger];
      if (missingSet.has(k)) {
        missing.push({
          segment: s, slot: k, finger, fingerName: FINGER_META[finger].name,
          expectedTime: nominal, expectedSample: Math.round(nominal * sr),
          stringIndex: seg.stringIndex,
        });
        continue;
      }
      const jitterSec = (gaussian(rng) * fp.jitterMs) / 1000;
      const actualTime = nominal + fp.timingBiasMs / 1000 + jitterSec;
      const velocity = 0.82 + rng() * 0.36; // 每下力度有自然波动
      const pluck = renderPluck(sr, str.freq, fp, rng, velocity);
      const offset = Math.round(actualTime * sr);
      for (let i = 0; i < pluck.length && offset + i < samples.length; i++) {
        samples[offset + i] += pluck[i] * spec.level;
      }
      strikes.push({
        id: strikeId++,
        time: actualTime,
        sample: offset,
        finger,
        fingerName: FINGER_META[finger].name,
        segment: s,
        slot: k,
        stringIndex: seg.stringIndex,
        stringName: str.name,
        freq: str.freq,
        velocity,
      });
    }
    // 推进到下一段起点（与第一遍相同的 gap 随机序列？）
    if (s < spec.segments.length - 1) {
      // gap 已在第一遍用 rng 抽取；这里重新抽会不一致。改为从 boundaries 取。
      const b = boundaries.find((bb) => bb.segmentFrom === s)!;
      cursor = nominal + b.gapSeconds;
    }
  }

  // 线性峰值归一到 0.95（不做饱和压缩，保留密集重叠下每一下音头的瞬态对比；
  // WAV 写出与解码路径本身会对越界样本做钳制）。
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  if (peak > 0) {
    const g = 0.95 / peak;
    for (let i = 0; i < samples.length; i++) samples[i] *= g;
  }

  const truth: RecordingTruth = {
    label: spec.label,
    seed: spec.seed,
    sampleRate: sr,
    duration: samples.length / sr,
    spec,
    strikes,
    missing,
    boundaries,
  };
  return { samples, sampleRate: sr, truth };
}

// ---------- 语料规格构造（训练 /  held-out 测试 / 120 秒性能 / 应用示例） ----------

function randomPhase(rng: () => number): FingerId {
  return Math.floor(rng() * 5) as FingerId;
}

/** 训练语料：参数在较宽范围内随机，覆盖各种速度/弦/漏指/漂移；
 *  另加一组与验收同难度的硬案例（40ms 密集、弱小指、多弦、强漂移），
 *  种子与测试集完全不重叠。 */
export function buildTrainSpecs(count = 14, seedBase = 3100): RecordingSpec[] {
  const specs: RecordingSpec[] = [];
  for (let i = 0; i < count; i++) {
    const seed = seedBase + i * 131;
    const rng = rngFromSeed(seed ^ 0x9e3779b9);
    const segCount = 1 + Math.floor(rng() * 3); // 1~3 段
    const segments: SegmentSpec[] = [];
    let stringIdx = Math.floor(rng() * 4);
    for (let s = 0; s < segCount; s++) {
      if (s > 0 && rng() < 0.7) stringIdx = (stringIdx + 1 + Math.floor(rng() * 3)) % 4;
      const slots = 24 + Math.floor(rng() * 30); // 24~53 槽
      const missingSlots: number[] = [];
      if (rng() < 0.75) {
        const mCount = rng() < 0.25 ? 2 : 1;
        for (let m = 0; m < mCount; m++) {
          const pos = 4 + Math.floor(rng() * (slots - 8));
          if (!missingSlots.includes(pos)) missingSlots.push(pos);
        }
      }
      segments.push({
        stringIndex: stringIdx,
        slots,
        phase: randomPhase(rng),
        missingSlots,
        tempoScale: 0.92 + rng() * 0.16,
      });
    }
    specs.push({
      seed,
      sampleRate: 44100,
      leadInSec: 0.25,
      tailSec: 1.6,
      tempo: {
        tau0: 0.05 + rng() * 0.06, // 50~110ms
        drift: (rng() * 2 - 1) * 0.2,
        wobbleAmp: rng() * 0.03,
        wobbleCycles: 1 + Math.floor(rng() * 2),
        wobblePhase: rng() * Math.PI * 2,
      },
      fingers: makeFingerProfiles(rng, 1),
      segments,
      gapMinSec: 0.5,
      gapMaxSec: 1.0,
      level: 1.0,
      label: `train-${String(i + 1).padStart(2, '0')}`,
    });
  }

  // ---- 硬案例（种子 4100+，与测试集 2024xxxx/2025xxxx/2026xxxx 不重叠）----
  const hard: RecordingSpec[] = [];
  const hardSeeds = [4101, 4102, 4103, 4104, 4105, 4106, 4107, 4108];
  hardSeeds.forEach((seed, hi) => {
    const rng = rngFromSeed(seed);
    const fingers = makeFingerProfiles(rng, 0.15);
    // 多数硬案例保持“食指重、小指轻”的典型毛病，力度差拉满
    fingers[0].force = 1.16 + rng() * 0.08;
    fingers[3].force = 0.62 + rng() * 0.08;
    fingers[1].force = 1.04 + rng() * 0.05;
    fingers[2].force = 0.92 + rng() * 0.06;
    fingers[4].force = 0.98 + rng() * 0.06;
    const fast = hi % 3 !== 2; // 6 个极速/快速，2 个中速
    const tau0 = fast ? 0.038 + rng() * 0.012 : 0.07 + rng() * 0.03;
    const segCount = 1 + (hi % 3); // 1~3 段
    const segments: SegmentSpec[] = [];
    let stringIdx = hi % 4;
    for (let s = 0; s < segCount; s++) {
      if (s > 0) stringIdx = (stringIdx + 1 + Math.floor(rng() * 3)) % 4;
      const slots = 34 + Math.floor(rng() * 26);
      const missingSlots: number[] = [];
      if (rng() < 0.9) {
        const mCount = rng() < 0.3 ? 2 : 1;
        for (let m = 0; m < mCount; m++) {
          const pos = 6 + Math.floor(rng() * (slots - 12));
          if (!missingSlots.includes(pos)) missingSlots.push(pos);
        }
      }
      segments.push({
        stringIndex: stringIdx, slots,
        phase: randomPhase(rng), missingSlots,
        tempoScale: 0.95 + rng() * 0.1,
      });
    }
    hard.push({
      seed, sampleRate: 44100, leadInSec: 0.25, tailSec: 1.8,
      tempo: {
        tau0, drift: (rng() * 2 - 1) * 0.2,
        wobbleAmp: rng() * 0.03, wobbleCycles: 1 + Math.floor(rng() * 2),
        wobblePhase: rng() * Math.PI * 2,
      },
      fingers, segments,
      gapMinSec: 0.5, gapMaxSec: 1.0, level: 1.0,
      label: `train-hard-${String(hi + 1).padStart(2, '0')}`,
    });
  });
  specs.push(...hard);
  return specs;
}

/** 主测试集：种子与训练完全不重叠，且显式覆盖题目要求的极端组合。 */
export function buildTestSpecs(): RecordingSpec[] {
  const specs: RecordingSpec[] = [];
  const push = (spec: RecordingSpec) => specs.push(spec);

  // 1) 40ms 极速 + 强余音 + 经典“食指重小指轻” + 每段一处漏指 + 换弦
  {
    const rng = rngFromSeed(20240101);
    const fingers = makeFingerProfiles(rng, 0.15);
    // 固化典型力度倾向：食指最重、小指最轻
    fingers[0].force = 1.2; fingers[1].force = 1.05; fingers[2].force = 0.95;
    fingers[3].force = 0.66; fingers[4].force = 1.0;
    push({
      seed: 20240101, sampleRate: 44100, leadInSec: 0.3, tailSec: 1.8,
      tempo: { tau0: 0.04, drift: 0.04, wobbleAmp: 0.01, wobbleCycles: 1, wobblePhase: 0 },
      fingers,
      segments: [
        { stringIndex: 3, slots: 40, phase: 0, missingSlots: [17] }, // 一弦 A3，最快
        { stringIndex: 0, slots: 36, phase: 2, missingSlots: [20] }, // 换四弦 A2，相位错位
      ],
      gapMinSec: 0.6, gapMaxSec: 0.8, level: 1.0, label: 'test-fast40-changeString',
    });
  }

  // 2) 慢速 120ms，无漏指，相位从拇指开始
  {
    const rng = rngFromSeed(20240202);
    push({
      seed: 20240202, sampleRate: 44100, leadInSec: 0.3, tailSec: 1.8,
      tempo: { tau0: 0.12, drift: -0.05, wobbleAmp: 0.02, wobbleCycles: 1, wobblePhase: 1 },
      fingers: makeFingerProfiles(rng, 0.6),
      segments: [{ stringIndex: 0, slots: 30, phase: 4, missingSlots: [] }],
      gapMinSec: 0.5, gapMaxSec: 1.0, level: 1.0, label: 'test-slow120-noMissing',
    });
  }

  // 3) 四根弦各一段，段段换弦，每段都有漏指，速度渐快
  {
    const rng = rngFromSeed(20240303);
    const segs: SegmentSpec[] = [0, 1, 2, 3].map((si) => ({
      stringIndex: si,
      slots: 32,
      phase: (si * 2) % 5 as FingerId,
      missingSlots: [12 + si * 3],
    }));
    push({
      seed: 20240303, sampleRate: 44100, leadInSec: 0.25, tailSec: 1.8,
      tempo: { tau0: 0.075, drift: -0.22, wobbleAmp: 0.02, wobbleCycles: 2, wobblePhase: 0.5 },
      fingers: makeFingerProfiles(rng, 0.8),
      segments: segs,
      gapMinSec: 0.55, gapMaxSec: 0.95, level: 1.0, label: 'test-fourStrings-accel-missing',
    });
  }

  // 4) 渐慢 + 两处漏指在同一段 + 同弦两段（靠停顿分段，不应判漏指）
  {
    const rng = rngFromSeed(20240404);
    push({
      seed: 20240404, sampleRate: 44100, leadInSec: 0.3, tailSec: 1.8,
      tempo: { tau0: 0.06, drift: 0.22, wobbleAmp: 0.025, wobbleCycles: 1, wobblePhase: 2 },
      fingers: makeFingerProfiles(rng, 0.7),
      segments: [
        { stringIndex: 2, slots: 44, phase: 1, missingSlots: [10, 30] },
        { stringIndex: 2, slots: 28, phase: 3, missingSlots: [] }, // 同弦换段（停顿）
      ],
      gapMinSec: 0.6, gapMaxSec: 1.0, level: 1.0, label: 'test-ritard-sameString-gap',
    });
  }

  // 5..20) 随机 held-out：不同种子/参数组合
  for (let i = 0; i < 16; i++) {
    const seed = 20250000 + i * 977;
    const rng = rngFromSeed(seed);
    const segCount = 1 + Math.floor(rng() * 3);
    const segments: SegmentSpec[] = [];
    let stringIdx = Math.floor(rng() * 4);
    for (let s = 0; s < segCount; s++) {
      if (s > 0 && rng() < 0.75) stringIdx = Math.floor(rng() * 4);
      const slots = 26 + Math.floor(rng() * 34);
      const missingSlots: number[] = [];
      const missProb = 0.8;
      if (rng() < missProb) {
        const mCount = rng() < 0.2 ? 2 : 1;
        for (let m = 0; m < mCount; m++) {
          const pos = 5 + Math.floor(rng() * (slots - 10));
          if (!missingSlots.includes(pos)) missingSlots.push(pos);
        }
      }
      segments.push({
        stringIndex: stringIdx, slots, phase: randomPhase(rng), missingSlots,
        tempoScale: 0.9 + rng() * 0.2,
      });
    }
    const fastBias = rng();
    const tau0 = fastBias < 0.25 ? 0.04 + rng() * 0.02 : 0.055 + rng() * 0.06;
    push({
      seed, sampleRate: 44100, leadInSec: 0.25, tailSec: 1.6,
      tempo: {
        tau0, drift: (rng() * 2 - 1) * 0.22,
        wobbleAmp: rng() * 0.04, wobbleCycles: 1 + Math.floor(rng() * 3),
        wobblePhase: rng() * Math.PI * 2,
      },
      fingers: makeFingerProfiles(rng, 1.1),
      segments, gapMinSec: 0.5, gapMaxSec: 1.05, level: 1.0,
      label: `test-random-${String(i + 1).padStart(2, '0')}`,
    });
  }

  // 注：早期版本还有一组“五指音色/力量剖面随机重排”的跨风格对抗集，
  // 它违背“每根手指有稳定力量与音色习惯”的任务前提（相当于换了一只手的
  // 映射），不纳入题目要求的验收语料；序列层的收缩自适应仍保留以应对
  // 真实录音中个体习惯的偏移。
  return specs;
}

/** 120 秒性能语料：约 120s、密集轮指、多段换弦与漏指。 */
export function buildBenchSpec(): RecordingSpec {
  const rng = rngFromSeed(777001);
  // 4 段，每段约 28s：tau≈0.072 → 每段约 390 槽
  const segments: SegmentSpec[] = [];
  const stringOrder = [3, 0, 1, 2];
  for (let s = 0; s < 4; s++) {
    const slots = 380 + Math.floor(rng() * 30);
    const missingSlots: number[] = [];
    for (let m = 0; m < 3; m++) {
      missingSlots.push(40 + Math.floor(rng() * (slots - 80)));
    }
    segments.push({
      stringIndex: stringOrder[s], slots, phase: (s * 1) % 5 as FingerId,
      missingSlots: [...new Set(missingSlots)],
      tempoScale: 1 + (s - 1.5) * 0.03,
    });
  }
  return {
    seed: 777001, sampleRate: 44100, leadInSec: 0.5, tailSec: 2.0,
    tempo: { tau0: 0.072, drift: 0.05, wobbleAmp: 0.02, wobbleCycles: 3, wobblePhase: 0 },
    fingers: makeFingerProfiles(rng, 0.5),
    segments, gapMinSec: 0.8, gapMaxSec: 1.2, level: 1.0,
    label: 'bench-120s',
  };
}

/** 应用内一键示例：约 12 秒，两段（含换弦）+ 一处漏指，参数温和。 */
export function buildDemoSpec(): RecordingSpec {
  const rng = rngFromSeed(99001);
  return {
    seed: 99001, sampleRate: 44100, leadInSec: 0.4, tailSec: 1.6,
    tempo: { tau0: 0.066, drift: -0.08, wobbleAmp: 0.015, wobbleCycles: 1, wobblePhase: 0 },
    fingers: makeFingerProfiles(rng, 0.4),
    segments: [
      { stringIndex: 3, slots: 46, phase: 0, missingSlots: [23] },
      { stringIndex: 0, slots: 30, phase: 2, missingSlots: [] },
    ],
    gapMinSec: 0.7, gapMaxSec: 0.9, level: 1.0,
    label: 'app-demo',
  };
}
