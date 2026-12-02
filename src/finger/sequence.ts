// 五指轮换的整串联合推断。
// 不是一下一下猜手指：先按时间间隔/音高把录音切成若干“轮指串”（段间是
// 换弦或停顿，不算漏指）；每段内用 Viterbi 在 (手指 × 局部速度格) 状态上
// 联合解码整条轮换序列。相邻检测点之间允许跳过 d-1 个槽位（漏指），
// 时间代价按 d*τ 校验，漏指位置由此标出，后续归属自动接回轮换顺序。
// 解码后用归属路径对五指声学模型做收缩自适应，再重新解码（Viterbi 训练）。

import { emissionLogScores, adaptModel, type FingerModel } from './model';
import type {
  AssignedOnset,
  AssignmentResult,
  GapEvent,
  OnsetEvent,
  OnsetFeatures,
  RunResult,
  FingerId,
  SegmentBoundary,
} from '../core/types';
import { FINGER_META } from '../core/types';

const K_TEMPO_BINS = 9;
const TEMPO_LOG_RANGE = 0.3; // 速度格相对 τ 的对数范围 ±30%
const MISS_PENALTY = 2.2;    // 每跳过一个槽位的先验代价
const TEMPO_SMOOTH_W = 26;   // 相邻速度格变化代价
const TIME_SIGMA_BASE = 0.008;
const TIME_SIGMA_REL = 0.085;
const EMISSION_TEMP = 3.0;

export interface DecodeParams {
  /** 发射分在 DP 代价中的权重。 */
  emissionWeight: number;
  /** 回溯后是否做整串全局相位重锚。 */
  reanchor: boolean;
  /** 每跳过一个槽位的代价。 */
  missPenalty: number;
}

export const DEFAULT_DECODE_PARAMS: DecodeParams = {
  emissionWeight: 0.5,
  reanchor: true,
  missPenalty: 4.5,
};

/**
 * 网格搜索稳健槽间隔 τ（秒）。相邻检测点的 IOI 通常是 1τ（正常轮换），
 * 漏指时才是 2τ/3τ。候选 τ 与“最近整数倍 m”对齐时，对 m>1 施加漏槽代价，
 * 避免把真实 τ 错选成它的一半（那样所有正常衔接都会被当成漏指）。
 */
export function estimateTau(times: number[]): number {
  if (times.length < 3) {
    const dts: number[] = [];
    for (let i = 1; i < times.length; i++) dts.push(times[i] - times[i - 1]);
    dts.sort((a, b) => a - b);
    return dts.length ? dts[Math.floor(dts.length / 2)] : 0.07;
  }
  const dts: number[] = [];
  for (let i = 1; i < times.length; i++) dts.push(times[i] - times[i - 1]);
  const SIGMA = 0.007;
  const MISS_COST = 3.0; // 每多一个整数倍槽位的代价（平方残差尺度）
  let bestTau = median(dts) || 0.07;
  let bestCost = Infinity;
  for (let tau = 0.03; tau <= 0.1701; tau += 0.001) {
    let cost = 0;
    for (const dt of dts) {
      let best = Infinity;
      for (let m = 1; m <= 6; m++) {
        const residual = dt - m * tau;
        const c = (residual * residual) / (2 * SIGMA * SIGMA) + MISS_COST * (m - 1);
        if (c < best) best = c;
      }
      cost += best;
    }
    if (cost < bestCost) { bestCost = cost; bestTau = tau; }
  }
  return bestTau;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

/** 轮换前向距离：从 pf 到 f 需要前进几个槽位（同指相邻检测记为 5，即跨一整圈）。 */
export function forwardDistance(pf: FingerId, f: FingerId): number {
  let d = (f - pf + 5) % 5;
  if (d === 0) d = 5;
  return d;
}

interface RunSlice {
  startIdx: number; // 在全局 onsets 数组中的下标
  endIdx: number;   // 含
}

/** 把整条 onset 序列切成轮指段。 */
function segmentRuns(onsets: OnsetEvent[], features: OnsetFeatures[], tauGlobal: number): {
  slices: RunSlice[];
  boundaries: SegmentBoundary[];
} {
  const slices: RunSlice[] = [];
  const boundaries: SegmentBoundary[] = [];
  let start = 0;
  for (let i = 1; i < onsets.length; i++) {
    const dt = onsets[i].time - onsets[i - 1].time;
    const f0a = features[i - 1]?.f0 ?? 0;
    const f0b = features[i]?.f0 ?? 0;
    const longGap = dt > Math.max(0.40, 3.0 * tauGlobal);
    const pitchJump = f0a > 0 && f0b > 0 && Math.abs(Math.log2(f0b / f0a)) > 0.13;
    const stringJumpWithGap = pitchJump && dt > 1.5 * tauGlobal;
    if (longGap || stringJumpWithGap) {
      slices.push({ startIdx: start, endIdx: i - 1 });
      const runA = median(features.slice(start, i).map((f) => f.f0).filter((v) => v > 0));
      // 下一段的频率要等切完才知道，这里先放当前段中位，后面回填
      boundaries.push({
        index: boundaries.length,
        time: onsets[i - 1].time,
        fromRun: slices.length - 1,
        toRun: slices.length,
        gapSeconds: dt,
        stringChanged: pitchJump,
        freqFrom: runA,
        freqTo: f0b,
      });
      start = i;
    }
  }
  slices.push({ startIdx: start, endIdx: onsets.length - 1 });
  // 回填每个 boundary 的 freqTo 为后一段中位 f0
  for (const b of boundaries) {
    const slice = slices[b.toRun];
    if (slice) {
      b.freqTo = median(features.slice(slice.startIdx, slice.endIdx + 1).map((f) => f.f0).filter((v) => v > 0));
      b.stringChanged = b.freqFrom > 0 && b.freqTo > 0 && Math.abs(Math.log2(b.freqTo / b.freqFrom)) > 0.13;
    }
  }
  boundaries.forEach((b, idx) => { b.index = idx; });
  return { slices, boundaries };
}

interface DecodedRun {
  run: RunResult;
  globalFingers: FingerId[]; // 与全局 onsets 下标对齐的手指
}

/** 单段 Viterbi 解码。z 为该段每个 onset 的标准化特征向量。 */
function decodeRun(
  onsets: OnsetEvent[],
  features: OnsetFeatures[],
  z: number[][],
  slice: RunSlice,
  runIndex: number,
  model: FingerModel,
  params: DecodeParams = DEFAULT_DECODE_PARAMS,
): DecodedRun {
  const idx = (local: number) => slice.startIdx + local;
  const n = slice.endIdx - slice.startIdx + 1;
  const times: number[] = [];
  const f0s: number[] = [];
  for (let l = 0; l < n; l++) {
    times.push(onsets[idx(l)].time);
    f0s.push(features[idx(l)]?.f0 ?? 0);
  }
  const tauRun = estimateTau(times);
  const delta: number[] = [];
  const tauBins: number[] = [];
  for (let b = 0; b < K_TEMPO_BINS; b++) {
    const d = -TEMPO_LOG_RANGE + (2 * TEMPO_LOG_RANGE * b) / (K_TEMPO_BINS - 1);
    delta.push(d);
    tauBins.push(tauRun * Math.exp(d));
  }
  const S = 5 * K_TEMPO_BINS;
  const stateOf = (f: FingerId, b: number) => f * K_TEMPO_BINS + b;
  const fingerOf = (s: number): FingerId => Math.floor(s / K_TEMPO_BINS) as FingerId;
  const binOf = (s: number) => s % K_TEMPO_BINS;

  // 发射得分（对数似然）
  const emit: number[][] = [];
  for (let l = 0; l < n; l++) emit.push(emissionLogScores(z[idx(l)], model));

  // DP
  let dp = new Float64Array(S).fill(Infinity);
  const bp: Int32Array[] = []; // bp[l][state] = 上一时刻 state
  for (let f = 0; f < 5; f++) {
    for (let b = 0; b < K_TEMPO_BINS; b++) {
      const s = stateOf(f as FingerId, b);
      dp[s] = -params.emissionWeight * emit[0][f] + 0.15 * delta[b] * delta[b];
    }
  }
  for (let l = 1; l < n; l++) {
    const ndp = new Float64Array(S).fill(Infinity);
    const back = new Int32Array(S).fill(-1);
    const dt = times[l] - times[l - 1];
    for (let cs = 0; cs < S; cs++) {
      const f = fingerOf(cs);
      const b = binOf(cs);
      const expected0 = tauBins[b];
      for (let ps = 0; ps < S; ps++) {
        if (!isFinite(dp[ps])) continue;
        const pf = fingerOf(ps);
        const pb = binOf(ps);
        const d = forwardDistance(pf, f);
        const expected = d * expected0;
        const sigma = TIME_SIGMA_BASE + TIME_SIGMA_REL * expected;
        const r = dt - expected;
        const timeCost = Math.min(25, 0.5 * (r * r) / (sigma * sigma));
        const missCost = params.missPenalty * (d - 1);
        const tempoCost = TEMPO_SMOOTH_W * (delta[b] - delta[pb]) * (delta[b] - delta[pb]);
        const cand = dp[ps] + timeCost + missCost + tempoCost - params.emissionWeight * emit[l][f];
        if (cand < ndp[cs]) { ndp[cs] = cand; back[cs] = ps; }
      }
    }
    dp = ndp;
    bp.push(back);
  }

  // 回溯
  const pathStates = new Int32Array(n);
  let bestState = 0;
  let bestCost = Infinity;
  for (let s = 0; s < S; s++) if (dp[s] < bestCost) { bestCost = dp[s]; bestState = s; }
  pathStates[n - 1] = bestState;
  for (let l = n - 1; l >= 1; l--) {
    pathStates[l - 1] = bp[l - 1][pathStates[l]];
  }

  const pathFingers: FingerId[] = [];
  for (let l = 0; l < n; l++) pathFingers.push(fingerOf(pathStates[l]));

  // 整串全局相位重锚（可选）：用声学模型对 5 个全局相位整体打分选最优。
  let bestDelta = 0;
  if (params.reanchor) {
    let bestPhaseScore = -Infinity;
    for (let d = 0; d < 5; d++) {
      let score = 0;
      for (let l = 0; l < n; l++) score += emit[l][(pathFingers[l] + d) % 5];
      if (score > bestPhaseScore) { bestPhaseScore = score; bestDelta = d; }
    }
  }
  const fingers: FingerId[] = pathFingers.map((f) => (((f + bestDelta) % 5) as FingerId));

  const slots: number[] = new Array(n);
  slots[0] = fingers[0];
  for (let l = 1; l < n; l++) {
    slots[l] = slots[l - 1] + forwardDistance(fingers[l - 1], fingers[l]);
  }

  // 置信度（发射 softmax 的路径手指概率，仅用于界面展示）
  const confidences: number[] = [];
  for (let l = 0; l < n; l++) {
    const scores = emit[l];
    const maxS = Math.max(...scores);
    const exps = scores.map((s) => Math.exp((s - maxS) / EMISSION_TEMP));
    const sum = exps.reduce((a, b) => a + b, 0);
    confidences.push(Math.max(0.2, Math.min(0.99, exps[fingers[l]] / sum)));
  }

  // 组装 AssignedOnset 与漏指事件
  const assigned: AssignedOnset[] = [];
  const gaps: GapEvent[] = [];
  for (let l = 0; l < n; l++) {
    const g = idx(l);
    const o = onsets[g];
    assigned.push({
      ...o,
      finger: fingers[l],
      slot: slots[l],
      confidence: confidences[l],
      features: features[g],
    });
  }
  for (let l = 1; l < n; l++) {
    const d = slots[l] - slots[l - 1];
    if (d > 1) {
      const gPrev = idx(l - 1);
      const gCur = idx(l);
      for (let m = slots[l - 1] + 1; m < slots[l]; m++) {
        const gapFinger = (((m % 5) + 5) % 5) as FingerId;
        const frac = (m - slots[l - 1]) / d;
        const gapTime = times[l - 1] + frac * (times[l] - times[l - 1]);
        gaps.push({
          runIndex: runIndex,
          finger: gapFinger,
          time: gapTime,
          afterOnsetId: onsets[gPrev].id,
          beforeOnsetId: onsets[gCur].id,
          missingSlots: d - 1,
          afterTime: times[l - 1],
          beforeTime: times[l],
        });
      }
    }
  }

  const stringFreq = median(f0s.filter((v) => v > 0));
  const run: RunResult = {
    index: runIndex,
    start: times[0],
    end: times[n - 1],
    stringFreq,
    tau: tauRun,
    phaseFinger: fingers[0],
    onsets: assigned,
    gaps,
  };
  return { run, globalFingers: fingers };
}

export interface InferOptions extends Partial<DecodeParams> {
  adaptationPasses?: number;
}

/** 整串推断入口：分段 → 多轮 Viterbi + 模型自适应。 */
export function inferAssignment(
  onsets: OnsetEvent[],
  features: OnsetFeatures[],
  z: number[][],
  initialModel: FingerModel,
  options: InferOptions = {},
): AssignmentResult {
  if (onsets.length === 0) {
    return { runs: [], onsets: [], gaps: [], boundaries: [], modelVersion: initialModel.version, featureVecs: z };
  }
  const decodeParams: DecodeParams = {
    emissionWeight: options.emissionWeight ?? DEFAULT_DECODE_PARAMS.emissionWeight,
    reanchor: options.reanchor ?? DEFAULT_DECODE_PARAMS.reanchor,
    missPenalty: options.missPenalty ?? DEFAULT_DECODE_PARAMS.missPenalty,
  };
  const tauGlobal = estimateTau(onsets.map((o) => o.time));
  const { slices, boundaries } = segmentRuns(onsets, features, tauGlobal);

  const passes = options.adaptationPasses ?? 2;
  let model = initialModel;
  let decoded: DecodedRun[] = [];

  for (let pass = 0; pass <= passes; pass++) {
    decoded = slices.map((slice, ri) => decodeRun(onsets, features, z, slice, ri, model, decodeParams));
    if (pass < passes) {
      const zByFinger: number[][][] = Array.from({ length: 5 }, () => [] as number[][]);
      slices.forEach((slice, ri) => {
        const dec = decoded[ri];
        for (let l = 0; l < slice.endIdx - slice.startIdx + 1; l++) {
          const globalIdx = slice.startIdx + l;
          zByFinger[dec.globalFingers[l]].push(z[globalIdx]);
        }
      });
      model = adaptModel(model, zByFinger);
    }
  }

  const runs = decoded.map((d) => d.run);
  const allOnsets = runs.flatMap((r) => r.onsets);
  const gaps = runs.flatMap((r) => r.gaps).sort((a, b) => a.time - b.time);
  return {
    runs,
    onsets: allOnsets,
    gaps,
    boundaries,
    modelVersion: model.version + (passes > 0 ? '+adapt' : ''),
    featureVecs: z,
  };
}

/** 供界面/报告使用：手指中文名与颜色。 */
export function fingerLabel(f: FingerId): string {
  return FINGER_META[f].name;
}
