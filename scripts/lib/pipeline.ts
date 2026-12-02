// 评测/训练共享：读 WAV、从训练语料训练模型、时间对齐、单录音全指标。
import { readFileSync } from 'node:fs';
import { decodeWav, type DecodedWav } from '../../src/audio/wav';
import { detectOnsets } from '../../src/core/dsp';
import { extractOnsetFeature, robustStandardize } from '../../src/finger/features';
import { analyzeSamples, type AnalysisOutput } from '../../src/finger/analyze';
import { trainFingerModel, type FingerModel, type LabeledVector } from '../../src/finger/model';
import { ensureCorpus, loadTruth, type CorpusEntry, type CorpusManifest } from './corpus';
import type { RecordingTruth } from '../../src/synth/pipaSynth';
import type { FingerId } from '../../src/core/types';

export function readEntryWav(entry: CorpusEntry): DecodedWav {
  const b = readFileSync(entry.wav);
  const buf = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  return decodeWav(buf);
}

/** 训练用：跑检测+特征，按时间把检测点对齐到真值弹奏，返回带标签标准化向量。 */
export function extractLabeledVectors(entry: CorpusEntry): LabeledVector[] {
  const decoded = readEntryWav(entry);
  const { onsets: raw } = detectOnsets(decoded.samples, decoded.sampleRate);
  const onsets = raw.map((r, i) => ({
    id: i, time: r.time, sample: r.sample, strength: r.strength,
    energy: r.energy, energyJump: r.energyJump, spectralFlux: r.spectralFlux,
  }));
  const features = onsets.map((o, i) => extractOnsetFeature(decoded.samples, decoded.sampleRate, o, i));
  const { z } = robustStandardize(features.map((f) => f.vec));
  const truth = loadTruth(entry);
  const labeled: LabeledVector[] = [];
  let ti = 0;
  for (let di = 0; di < onsets.length; di++) {
    while (ti < truth.strikes.length && truth.strikes[ti].time < onsets[di].time - 0.025) ti++;
    if (ti < truth.strikes.length && Math.abs(truth.strikes[ti].time - onsets[di].time) <= 0.025) {
      labeled.push({ vec: z[di], finger: truth.strikes[ti].finger });
      ti++;
    }
  }
  return labeled;
}

export function trainModelFromManifest(manifest: CorpusManifest = ensureCorpus()): FingerModel {
  const trainEntries = manifest.entries.filter((e) => e.split === 'train');
  const labeled: LabeledVector[] = [];
  for (const e of trainEntries) labeled.push(...extractLabeledVectors(e));
  return trainFingerModel(labeled, {
    recordings: trainEntries.length,
    strikes: labeled.length,
    trainLabels: 'buildTrainSpecs(14) seeds 3100+',
  });
}

export interface TimePair { detIdx: number; truthIdx: number; dist: number }

/** 有序时间序列的保序匹配（容差 tol）。 */
export function matchTimes(detTimes: number[], truthTimes: number[], tol: number): TimePair[] {
  const pairs: TimePair[] = [];
  let ti = 0;
  for (let di = 0; di < detTimes.length; di++) {
    while (ti < truthTimes.length && truthTimes[ti] < detTimes[di] - tol) ti++;
    // 在 tol 内找最近的真值（通常只有一个候选）
    let best = -1;
    let bestDist = tol + 1e-9;
    for (let tj = ti; tj < truthTimes.length && truthTimes[tj] <= detTimes[di] + tol; tj++) {
      const d = Math.abs(truthTimes[tj] - detTimes[di]);
      if (d < bestDist) { bestDist = d; best = tj; }
    }
    if (best >= 0) { pairs.push({ detIdx: di, truthIdx: best, dist: bestDist }); ti = best + 1; }
  }
  return pairs;
}

export interface RecordingMetrics {
  name: string;
  split: string;
  durationSec: number;
  truthStrikes: number;
  detected: number;
  detTP: number;
  detFP: number;
  detFN: number;
  detectionPrecision: number;
  detectionRecall: number;
  detectionF1: number;
  matched: number;
  fingerCorrect: number;
  fingerAccuracyMatched: number;
  fingerAccuracyE2E: number;
  /** 联合归属：检测点 + 轮换网格缺口预测，对每一下真值弹奏给一个手指判断。 */
  jointCorrect: number;
  jointTotal: number;
  jointAccuracy: number;
  jointCoveredByGap: number;
  confusion: number[][];
  gapTruth: number;
  gapPred: number;
  gapMatched: number;
  gapFingerCorrect: number;
  gapRecall: number;
  gapPrecision: number;
  boundaryTruth: number;
  boundaryMatched: number;
  runsPred: number;
  runsTruth: number;
  gapsNearBoundary: number;
  reportHeaviest: FingerId | null;
  reportLightest: FingerId | null;
  injectedHeaviest: FingerId;
  injectedLightest: FingerId;
  timings: AnalysisOutput['timings'];
}

export function evaluateEntry(entry: CorpusEntry, model: FingerModel): { metrics: RecordingMetrics; out: AnalysisOutput; truth: RecordingTruth } {
  const decoded = readEntryWav(entry);
  const truth = loadTruth(entry);
  const out = analyzeSamples(decoded.samples, decoded.sampleRate, model);

  const detTimes = out.onsets.map((o) => o.time);
  const truthTimes = truth.strikes.map((s) => s.time);
  const pairs = matchTimes(detTimes, truthTimes, 0.025);
  const detTP = pairs.length;
  const detFP = out.onsets.length - detTP;
  const detFN = truth.strikes.length - detTP;
  const prec = detTP / (detTP + detFP || 1);
  const rec = detTP / (detTP + detFN || 1);
  const f1 = (2 * prec * rec) / (prec + rec || 1);

  const predByid = new Map<number, FingerId>(out.assignment.onsets.map((o) => [o.id, o.finger]));
  const confusion = Array.from({ length: 5 }, () => new Array<number>(5).fill(0));
  let fingerCorrect = 0;
  for (const p of pairs) {
    const pred = predByid.get(p.detIdx) ?? -1;
    const gt = truth.strikes[p.truthIdx].finger;
    if (pred >= 0) confusion[gt][pred]++;
    if (pred === gt) fingerCorrect++;
  }

  // 联合归属口径：检测点 + 整串轮换推断给出的缺口槽位预测，
  // 每个真值弹奏独立取 ±30ms 内最近的预测，比较手指（真值间距≥40ms，无竞争）。
  const uni: { time: number; finger: FingerId; kind: 'det' | 'gap' }[] = [
    ...out.assignment.onsets.map((o) => ({ time: o.time, finger: o.finger, kind: 'det' as const })),
    ...out.assignment.gaps.map((g) => ({ time: g.time, finger: g.finger, kind: 'gap' as const })),
  ];
  let jointCorrect = 0;
  let jointCoveredByGap = 0;
  for (const s of truth.strikes) {
    let best: { time: number; finger: FingerId; kind: 'det' | 'gap' } | null = null;
    let bestDist = 0.03;
    for (const u of uni) {
      const d = Math.abs(u.time - s.time);
      if (d < bestDist) { bestDist = d; best = u; }
    }
    if (best) {
      if (best.finger === s.finger) jointCorrect++;
      if (best.kind === 'gap') jointCoveredByGap++;
    }
  }
  const jointTotal = truth.strikes.length;
  const jointAccuracy = jointCorrect / (jointTotal || 1);

  // 漏指匹配（时间容差 80ms，要求顺序一致）
  const gapPairs = matchTimes(
    out.assignment.gaps.map((g) => g.time),
    truth.missing.map((m) => m.expectedTime),
    0.08,
  );
  let gapFingerCorrect = 0;
  for (const gp of gapPairs) {
    const predGap = out.assignment.gaps[gp.detIdx];
    const truthGap = truth.missing[gp.truthIdx];
    if (predGap && truthGap && predGap.finger === truthGap.finger) gapFingerCorrect++;
  }
  const gapMatched = gapPairs.length;

  // 边界匹配 + 检查边界附近没有误报漏指
  const bPairs = matchTimes(
    out.assignment.boundaries.map((b) => b.time),
    truth.boundaries.map((b) => b.time),
    0.2,
  );
  let gapsNearBoundary = 0;
  for (const b of truth.boundaries) {
    for (const g of out.assignment.gaps) {
      if (Math.abs(g.time - b.time) < 0.25) gapsNearBoundary++;
    }
  }

  const injectedForce = truth.spec.fingers.map((f) => f.force);
  const injectedHeaviest = injectedForce.indexOf(Math.max(...injectedForce)) as FingerId;
  const injectedLightest = injectedForce.indexOf(Math.min(...injectedForce)) as FingerId;

  const metrics: RecordingMetrics = {
    name: entry.name,
    split: entry.split,
    durationSec: truth.duration,
    truthStrikes: truth.strikes.length,
    detected: out.onsets.length,
    detTP, detFP, detFN,
    detectionPrecision: prec, detectionRecall: rec, detectionF1: f1,
    matched: detTP,
    fingerCorrect,
    fingerAccuracyMatched: fingerCorrect / (detTP || 1),
    fingerAccuracyE2E: fingerCorrect / (truth.strikes.length || 1),
    jointCorrect,
    jointTotal,
    jointAccuracy,
    jointCoveredByGap,
    confusion,
    gapTruth: truth.missing.length,
    gapPred: out.assignment.gaps.length,
    gapMatched,
    gapFingerCorrect,
    gapRecall: gapMatched / (truth.missing.length || 1),
    gapPrecision: gapMatched / (out.assignment.gaps.length || 1),
    boundaryTruth: truth.boundaries.length,
    boundaryMatched: bPairs.length,
    runsPred: out.assignment.runs.length,
    runsTruth: truth.spec.segments.length,
    gapsNearBoundary,
    reportHeaviest: out.report.heaviest,
    reportLightest: out.report.lightest,
    injectedHeaviest,
    injectedLightest,
    timings: out.timings,
  };
  return { metrics, out, truth };
}
