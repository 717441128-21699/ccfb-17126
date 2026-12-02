// 琵琶轮指分析的共享类型定义。所有模块（DSP / Worker / UI / Node 评测）共用。

/** 五根手指的固定轮换顺序：食 → 中 → 无名 → 小 → 拇 →（回到食）。 */
export type FingerId = 0 | 1 | 2 | 3 | 4;

export const FINGER_IDS: readonly FingerId[] = [0, 1, 2, 3, 4];

export interface FingerMeta {
  id: FingerId;
  key: 'index' | 'middle' | 'ring' | 'pinky' | 'thumb';
  name: string;
  short: string;
  /** 界面与图表用的固定颜色（五指可区分，色盲友好度尽量兼顾）。 */
  color: string;
  /** 合成器里这根手指的典型习惯（仅用于造测试数据与报告文案参考）。 */
  typical: { force: number; brightness: number; noiseLevel: number; noiseCutoff: number; timingBiasMs: number };
}

export const FINGER_META: readonly FingerMeta[] = [
  {
    id: 0, key: 'index', name: '食指', short: '食', color: '#f43f5e',
    typical: { force: 1.16, brightness: 0.82, noiseLevel: 0.95, noiseCutoff: 5200, timingBiasMs: 0 },
  },
  {
    id: 1, key: 'middle', name: '中指', short: '中', color: '#f59e0b',
    typical: { force: 1.06, brightness: 0.74, noiseLevel: 0.82, noiseCutoff: 4600, timingBiasMs: 1.5 },
  },
  {
    id: 2, key: 'ring', name: '无名指', short: '无名', color: '#22c55e',
    typical: { force: 0.96, brightness: 0.66, noiseLevel: 0.70, noiseCutoff: 4000, timingBiasMs: 3.5 },
  },
  {
    id: 3, key: 'pinky', name: '小指', short: '小', color: '#38bdf8',
    typical: { force: 0.72, brightness: 0.55, noiseLevel: 0.52, noiseCutoff: 3200, timingBiasMs: 8.5 },
  },
  {
    id: 4, key: 'thumb', name: '拇指', short: '拇', color: '#a78bfa',
    typical: { force: 1.02, brightness: 0.60, noiseLevel: 0.60, noiseCutoff: 2700, timingBiasMs: 1.0 },
  },
];

export function fingerName(id: FingerId): string {
  return FINGER_META[id].name;
}

/** 一个检测到的弹奏点（起音）。时间单位秒，sample 为在原始 PCM 中的采样位置。 */
export interface OnsetEvent {
  id: number;
  time: number;
  sample: number;
  /** 起音新颖度峰值（能量突变 + 频谱变化的综合分，越大越明确）。 */
  strength: number;
  /** 起音帧 RMS 能量（线性幅值）。 */
  energy: number;
  /** 起音帧的能量突变分量。 */
  energyJump: number;
  /** 起音帧的频谱通量分量。 */
  spectralFlux: number;
}

/** 每一下弹奏的声学特征（用于手指音色/力量习惯分类）。 */
export interface OnsetFeatures {
  onsetId: number;
  time: number;
  /** 分类用特征向量（已做过跨录音稳健标准化）。 */
  vec: number[];
  /** 攻击段峰值能量（力量代理，线性）。 */
  force: number;
  /** 估计的基频 Hz（该下所弹弦）。 */
  f0: number;
  /** 原始（未标准化）特征，供报告/调试。 */
  raw: {
    logForce: number;
    spectralSlope: number;
    brightRatio: number;
    attackNoise: number;
    centroidNorm: number;
    attackSharpness: number;
    rolloffNorm: number;
    lowBandRatio: number;
    midBandRatio: number;
    highBandRatio: number;
    fluxAttack: number;
    decayBrightness: number;
  };
}

/** 一个（连续轮指）段：段内按五指轮换推断，段间是换弦/换气边界。 */
export interface RunResult {
  index: number;
  start: number;
  end: number;
  /** 段内估计的弦基频中位数（用于换弦判定与展示），无则 0。 */
  stringFreq: number;
  /** 段内每槽间隔（每根手指一个槽位）的稳健估计，秒。 */
  tau: number;
  /** 段首实际落到的手指（轮换相位）。 */
  phaseFinger: FingerId;
  onsets: AssignedOnset[];
  /** 段内漏指事件（该有弹奏但没有的槽位）。 */
  gaps: GapEvent[];
}

export interface AssignedOnset extends OnsetEvent {
  finger: FingerId;
  /** 段内全局槽位序号（从 phaseFinger 的规范编号起算，模 5 等于 finger）。 */
  slot: number;
  /** 该归属的后验/置信度 0..1。 */
  confidence: number;
  features?: OnsetFeatures;
}

/** 漏指：两个相邻 detected 弹奏点之间跳过了一个（或多个）轮换槽位。 */
export interface GapEvent {
  runIndex: number;
  /** 漏掉的那根手指。 */
  finger: FingerId;
  /** 漏掉槽位的估计时刻（秒）。 */
  time: number;
  /** 漏指前一下的 onset id。 */
  afterOnsetId: number;
  /** 漏指后一下的 onset id。 */
  beforeOnsetId: number;
  /** 跳过的槽位数（1 = 漏一根）。 */
  missingSlots: number;
  /** 前一下时间。 */
  afterTime: number;
  /** 后一下时间。 */
  beforeTime: number;
}

/** 段间边界：换弦或停顿，绝不能算漏指。 */
export interface SegmentBoundary {
  index: number;
  time: number;
  fromRun: number;
  toRun: number;
  gapSeconds: number;
  stringChanged: boolean;
  freqFrom: number;
  freqTo: number;
}

export interface AssignmentResult {
  runs: RunResult[];
  onsets: AssignedOnset[];
  gaps: GapEvent[];
  boundaries: SegmentBoundary[];
  /** 每条 onset 对应的 Viterbi 置信度等信息已挂在 AssignedOnset 上。 */
  modelVersion: string;
  /** 每条 onset 的标准化特征（与 onsets 同序）。 */
  featureVecs: number[][];
}

/** 每根手指的统计。 */
export interface FingerStat {
  finger: FingerId;
  count: number;
  /** 平均力量（攻击能量，已做录音内归一化的相对值，约 1 为全体均值）。 */
  meanForce: number;
  /** 力量标准差。 */
  stdForce: number;
  /** 该手指相邻两次出现的间隔均值（秒，同指周期 ≈ 5τ）。 */
  meanRecurInterval: number;
  /** 同指间隔变异系数（越小越匀）。 */
  recurCv: number;
  /** 从该手指这一下到下一下的相邻槽间隔均值（只统计正常衔接，秒）。 */
  meanLeadInterval: number;
  /** 该手指相关间隔的变异系数。 */
  intervalCv: number;
  /** 相对全体平均力量的偏差百分比。 */
  forceDeviationPct: number;
  /** 相对全体平均槽间隔的偏差百分比（正 = 偏慢/拖）。 */
  tempoDeviationPct: number;
  /** 多标签结论（可同时偏重且偏慢）。 */
  tags: Array<'heavy' | 'light' | 'slow' | 'uneven' | 'steady'>;
  verdict: 'heavy' | 'light' | 'slow' | 'uneven' | 'ok';
  advice: string;
}

export interface TempoPoint {
  time: number;
  /** 每秒槽位数（= 每秒弹奏数，漏指槽位已按网格补齐口径）。 */
  slotsPerSec: number;
  /** 该窗口内原始 IOI 中位数换算的弹奏速度。 */
  strikesPerSec: number;
}

export interface PracticeReport {
  duration: number;
  totalOnsets: number;
  totalGaps: number;
  totalRuns: number;
  /** 整体平均速度（下/秒）。 */
  avgStrikesPerSec: number;
  /** 整体平均槽间隔 τ（秒）。 */
  avgTau: number;
  /** 速度趋势：>0 渐快，<0 渐慢（每秒槽位速度相对变化比例）。 */
  tempoTrend: number;
  tempoCurve: TempoPoint[];
  fingerStats: FingerStat[];
  /** 力量最重的手指。 */
  heaviest: FingerId | null;
  /** 力量最轻的手指。 */
  lightest: FingerId | null;
  /** 间隔最拖（偏慢）的手指。 */
  slowest: FingerId | null;
  /** 间隔最不匀的手指。 */
  mostUneven: FingerId | null;
  summaries: string[];
  generatedAt?: string;
}

/** Worker 输入消息。 */
export interface AnalyzeRequest {
  kind: 'analyze';
  requestId: number;
  /** 单声道 PCM（若原始为立体声，主线程已 downmix）。 */
  samples: Float32Array;
  sampleRate: number;
  /** 可选：主线程 AudioWorklet 检测到的起音（帧级时间会在 Worker 内细化）；不传则 Worker 内跑同一检测核。 */
  onsets?: WorkletOnsetLike[];
  /** 是否在 Worker 内重新跑检测（评测/兜底用）。 */
  runDetector?: boolean;
  modelVersion?: string;
}

/** AudioWorklet 回传的起音结构（与 core/dsp.RawOnset 同构，不含 id）。 */
export interface WorkletOnsetLike {
  time: number;
  sample: number;
  strength: number;
  energy: number;
  energyJump: number;
  spectralFlux: number;
}

export interface AnalyzeResponse {
  kind: 'result';
  requestId: number;
  assignment: AssignmentResult;
  report: PracticeReport;
  /** 检测耗时 + 推断耗时（毫秒），用于性能自检。 */
  timings: { detectMs: number; featuresMs: number; assignMs: number; reportMs: number; totalMs: number };
}

export interface WorkerError {
  kind: 'error';
  requestId: number;
  message: string;
}
