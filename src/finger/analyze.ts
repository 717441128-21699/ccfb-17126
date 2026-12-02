// 分析流水线编排：检测（或接收 AudioWorklet 的检测结果）→ 逐下特征 →
// 录音内标准化 → 五指整串轮换推断 → 网格辅助漏检恢复 → 再次推断 → 报告。
// 浏览器 Web Worker 与 Node 评测脚本调用同一个入口，保证指标与产品一致。

import { detectOnsets, refineTimesWithEnvelope, analyzeFrames, resolveDetectorOptions, DEFAULT_DETECTOR_OPTIONS, type RawOnset, type FrameNovelty, type DetectorOptions } from '../core/dsp';
import type { AnalyzeResponse, AssignmentResult, OnsetEvent, OnsetFeatures, PracticeReport } from '../core/types';
import { extractOnsetFeature, robustStandardize } from './features';
import { inferAssignment, type InferOptions } from './sequence';
import type { FingerModel } from './model';
import { buildReport } from '../report/stats';
import { findRecoveryCandidates, RECOVER_NOVELTY_THRESHOLD } from './recover';

export interface PipelineTimings {
  detectMs: number;
  featuresMs: number;
  assignMs: number;
  recoveryMs: number;
  reportMs: number;
  totalMs: number;
}

export interface AnalysisOutput {
  assignment: AssignmentResult;
  report: PracticeReport;
  onsets: OnsetEvent[];
  features: OnsetFeatures[];
  timings: PipelineTimings;
  recoveredCount: number;
}

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** 把（可能来自 AudioWorklet 的、帧级粗时间的）起音统一细化并转成 OnsetEvent。 */
export function normalizeOnsets(samples: Float32Array, sampleRate: number, raw: RawOnset[]): OnsetEvent[] {
  const refined = refineTimesWithEnvelope(samples, raw, sampleRate);
  return refined.map((r, i) => rawToOnsetEvent(r, i));
}

/** 检测核输出的 RawOnset 已经过包络细化，直接转换（避免二次细化漂移）。 */
export function rawToOnsetEvent(r: RawOnset, i: number): OnsetEvent {
  return {
    id: i,
    time: r.time,
    sample: r.sample,
    strength: r.strength,
    energy: r.energy,
    energyJump: r.energyJump,
    spectralFlux: r.spectralFlux,
  };
}

function featuresAndStandardize(samples: Float32Array, sampleRate: number, onsets: OnsetEvent[]) {
  const features = onsets.map((o, i) => extractOnsetFeature(samples, sampleRate, o, i));
  const { z } = robustStandardize(features.map((f) => f.vec));
  return { features, z };
}

export interface AnalyzeOptions {
  /** AudioWorklet 流式检测给出的粗起音；不传则在本线程跑同一检测核。 */
  workletOnsets?: RawOnset[];
  /** 已规范化的 OnsetEvent（评测/特殊用途）。 */
  canonicalOnsets?: OnsetEvent[];
  /** 是否启用网格辅助恢复（默认开）。 */
  enableRecovery?: boolean;
  /** 恢复的帧新颖度阈值。 */
  recoveryThreshold?: number;
  /** 检测器参数（调参/评测用；产品路径用默认）。 */
  detectorOptions?: DetectorOptions;
  /** 序列推断参数（调参/评测用）。 */
  sequenceOptions?: InferOptions;
}

export function analyzeSamples(
  samples: Float32Array,
  sampleRate: number,
  model: FingerModel,
  options: AnalyzeOptions = {},
): AnalysisOutput {
  const tStart = now();
  let detectMs = 0;
  let recoveryMs = 0;
  let recoveredCount = 0;

  // ---- 检测 ----
  let raw: RawOnset[];
  let frames: FrameNovelty[] | null = null;
  let onsets: OnsetEvent[];
  if (options.canonicalOnsets) {
    onsets = options.canonicalOnsets.map((o, i) => ({ ...o, id: i }));
    raw = onsets.map((o) => ({ sample: o.sample, time: o.time, strength: o.strength, energy: o.energy, energyJump: o.energyJump, spectralFlux: o.spectralFlux }));
  } else {
    const tDet = now();
    if (options.workletOnsets) {
      raw = options.workletOnsets;
      // Worker 内另算一条帧新颖度曲线，仅用于恢复阶段的音头确认
      frames = analyzeFrames(samples, resolveDetectorOptions({ ...DEFAULT_DETECTOR_OPTIONS, ...options.detectorOptions, sampleRate }));
      onsets = normalizeOnsets(samples, sampleRate, raw);
    } else {
      const det = detectOnsets(samples, sampleRate, options.detectorOptions);
      raw = det.onsets; // 已含包络细化
      frames = det.frames;
      onsets = raw.map((r, i) => rawToOnsetEvent(r, i));
    }
    detectMs = now() - tDet;
  }

  // ---- 特征 + 第一轮整串推断 ----
  const tFeat = now();
  let { features, z } = featuresAndStandardize(samples, sampleRate, onsets);
  const featuresMs = now() - tFeat;

  const tAssign = now();
  let assignment = inferAssignment(onsets, features, z, model, options.sequenceOptions);
  let assignMs = now() - tAssign;

  // ---- 网格辅助恢复（实验性，默认关闭；补点会触发二次分段，需谨慎）----
  if (options.enableRecovery === true && frames && assignment.gaps.length > 0) {
    const tRec = now();
    const candidates = findRecoveryCandidates(frames, sampleRate, assignment.gaps, options.recoveryThreshold ?? RECOVER_NOVELTY_THRESHOLD);
    recoveryMs += now() - tRec;
    if (candidates.length > 0) {
      recoveredCount = candidates.length;
      const mergedRaw: RawOnset[] = [
        ...raw,
        ...candidates.map((c) => ({
          sample: c.sample,
          time: c.time,
          strength: c.score,
          energy: 0,
          // 补点的特征全部由 extractOnsetFeature 从音频重算；
          // 这里不能把新颖度分数塞进 spectralFlux（量纲不同，会污染标准化）。
          energyJump: 0,
          spectralFlux: 0,
        })),
      ];
      const mergedOnsets = normalizeOnsets(samples, sampleRate, mergedRaw);
      const tFeat2 = now();
      const second = featuresAndStandardize(samples, sampleRate, mergedOnsets);
      const featuresMs2 = now() - tFeat2;
      const tAssign2 = now();
      const assignment2 = inferAssignment(mergedOnsets, second.features, second.z, model, options.sequenceOptions);
      assignMs += now() - tAssign2;
      // 第二轮结果（补点后）作为最终结果
      assignment = assignment2;
      onsets = mergedOnsets;
      features = second.features;
      z = second.z;
      void featuresMs2;
    }
  }

  const tReport = now();
  const report = buildReport(assignment, samples.length / sampleRate);
  const reportMs = now() - tReport;

  return {
    assignment,
    report,
    onsets,
    features,
    timings: {
      detectMs,
      featuresMs,
      assignMs,
      recoveryMs,
      reportMs,
      totalMs: now() - tStart,
    },
    recoveredCount,
  };
}

/** Worker 消息处理的纯函数包装，返回可直接 postMessage 的响应体。 */
export function buildWorkerResponse(requestId: number, samples: Float32Array, sampleRate: number, model: FingerModel, workletOnsets?: RawOnset[]): AnalyzeResponse {
  const out = analyzeSamples(samples, sampleRate, model, workletOnsets ? { workletOnsets } : {});
  return {
    kind: 'result',
    requestId,
    assignment: out.assignment,
    report: out.report,
    timings: out.timings,
  };
}
