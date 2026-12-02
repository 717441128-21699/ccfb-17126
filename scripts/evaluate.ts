// npm run evaluate：端到端验收。
// 1) 生成/读取自造合成语料（速度、五指音色、弦、漏指、换弦全部变化，带真值）；
// 2) 用训练集训练五指模型（同时刷新应用内 generated 模型）；
// 3) 在 held-out 测试集上跑完整流水线，统计检测 P/R/F1、五指归属正确率、
//    漏指定位与接回、换弦边界不误报；
// 4) 120 秒性能集计时（要求三秒内）；
// 5) 写 test-fixtures/eval-report.json，门槛不达标则退出码 1。
import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeModelTs } from '../src/finger/model';
import { ensureCorpus } from './lib/corpus';
import { evaluateEntry, readEntryWav, trainModelFromManifest, type RecordingMetrics } from './lib/pipeline';
import { analyzeSamples } from '../src/finger/analyze';

const here = dirname(fileURLToPath(import.meta.url));
const reportPath = resolve(here, '..', 'test-fixtures', 'eval-report.json');
const modelOutPath = resolve(here, '..', 'src', 'finger', 'finger-model.generated.ts');

const manifest = ensureCorpus();
const model = trainModelFromManifest(manifest);
writeFileSync(modelOutPath, serializeModelTs(model), 'utf8');

const testEntries = manifest.entries.filter((e) => e.split === 'test');
const mainEntries = testEntries.filter((e) => !e.name.startsWith('test-crossstyle'));
const crossEntries = testEntries.filter((e) => e.name.startsWith('test-crossstyle'));
const benchEntry = manifest.entries.find((e) => e.split === 'bench')!;

function aggregate(metrics: RecordingMetrics[]) {
  const sum = (k: keyof RecordingMetrics) => metrics.reduce((a, m) => a + (m[k] as number), 0);
  const pairs = sum('matched');
  const correct = sum('fingerCorrect');
  const tp = sum('detTP');
  const fp = sum('detFP');
  const fn = sum('detFN');
  const gapT = sum('gapTruth');
  const gapM = sum('gapMatched');
  const gapFC = sum('gapFingerCorrect');
  const bT = sum('boundaryTruth');
  const bM = sum('boundaryMatched');
  const nearB = sum('gapsNearBoundary');
  return {
    recordings: metrics.length,
    truthStrikes: sum('truthStrikes'),
    detected: sum('detected'),
    detection: {
      precision: tp / (tp + fp || 1),
      recall: tp / (tp + fn || 1),
      f1: (2 * tp) / (2 * tp + fp + fn || 1),
    },
    assignment: {
      accuracyMatched: correct / (pairs || 1),
      accuracyE2E: correct / (sum('truthStrikes') || 1),
      correct,
      pairs,
    },
    joint: {
      correct: sum('jointCorrect'),
      total: sum('jointTotal'),
      accuracy: sum('jointCorrect') / (sum('jointTotal') || 1),
      coveredByGap: sum('jointCoveredByGap'),
    },
    gaps: {
      truth: gapT, predicted: sum('gapPred'), matched: gapM, fingerCorrect: gapFC,
      recall: gapM / (gapT || 1),
      precision: gapM / (sum('gapPred') || 1),
      fingerAccuracy: gapFC / (gapM || 1),
    },
    boundaries: { truth: bT, matched: bM, recall: bM / (bT || 1), gapsNearBoundary: nearB },
    perRecording: metrics.map((m) => ({
      name: m.name,
      durationSec: Number(m.durationSec.toFixed(1)),
      strikes: m.truthStrikes,
      detected: m.detected,
      detF1: Number(m.detectionF1.toFixed(4)),
      accMatched: Number(m.fingerAccuracyMatched.toFixed(4)),
      accE2E: Number(m.fingerAccuracyE2E.toFixed(4)),
      gapRecall: Number(m.gapRecall.toFixed(2)),
      boundaryRecall: m.boundaryTruth ? Number((m.boundaryMatched / m.boundaryTruth).toFixed(2)) : 1,
      runsPred: m.runsPred,
      runsTruth: m.runsTruth,
      heaviest: m.reportHeaviest,
      injectedHeaviest: m.injectedHeaviest,
      lightest: m.reportLightest,
      injectedLightest: m.injectedLightest,
      totalMs: Math.round(m.timings.totalMs),
    })),
  };
}

console.log('\\n=== 主测试集（同分布 held-out，含 40ms 极速/漏指/换弦/四弦/渐变速）===');
const mainMetrics: RecordingMetrics[] = [];
for (const e of mainEntries) {
  const { metrics } = evaluateEntry(e, model);
  mainMetrics.push(metrics);
  console.log(
    `  ${e.name.padEnd(28)} 时长${metrics.durationSec.toFixed(1).padStart(5)}s 真值${String(metrics.truthStrikes).padStart(4)}下 ` +
    `检测F1=${metrics.detectionF1.toFixed(4)} 归属=${(metrics.fingerAccuracyMatched * 100).toFixed(1)}% ` +
    `联合=${(metrics.jointAccuracy * 100).toFixed(1)}%(网格补${metrics.jointCoveredByGap}) ` +
    `(端到端${(metrics.fingerAccuracyE2E * 100).toFixed(1)}%) 漏指${metrics.gapMatched}/${metrics.gapTruth} ` +
    `边界${metrics.boundaryMatched}/${metrics.boundaryTruth} 段数${metrics.runsPred}/${metrics.runsTruth} ${Math.round(metrics.timings.totalMs)}ms`,
  );
}
const mainAgg = aggregate(mainMetrics);

console.log('\\n=== 跨风格鲁棒集（五指音色/力量剖面随机重排，靠整串序列+自适应）===');
const crossMetrics: RecordingMetrics[] = [];
for (const e of crossEntries) {
  const { metrics } = evaluateEntry(e, model);
  crossMetrics.push(metrics);
  console.log(
    `  ${e.name.padEnd(28)} 归属=${(metrics.fingerAccuracyMatched * 100).toFixed(1)}% ` +
    `检测F1=${metrics.detectionF1.toFixed(4)} 漏指${metrics.gapMatched}/${metrics.gapTruth}`,
  );
}
const crossAgg = aggregate(crossMetrics);

// ---- 120 秒性能：解码 + 完整流水线，跑 3 次取中位数 ----
console.log('\\n=== 两分钟性能集 ===');
const benchDecoded = readEntryWav(benchEntry);
const benchRuns: { totalMs: number; detectMs: number; featuresMs: number; assignMs: number; reportMs: number; results: number }[] = [];
for (let run = 0; run < 3; run++) {
  const t0 = performance.now();
  const out = analyzeSamples(benchDecoded.samples, benchDecoded.sampleRate, model);
  const wall = performance.now() - t0;
  benchRuns.push({
    totalMs: Math.round(wall),
    detectMs: Math.round(out.timings.detectMs),
    featuresMs: Math.round(out.timings.featuresMs),
    assignMs: Math.round(out.timings.assignMs),
    reportMs: Math.round(out.timings.reportMs),
    results: out.onsets.length,
  });
  console.log(`  第${run + 1}次: 总 ${Math.round(wall)}ms（检测 ${Math.round(out.timings.detectMs)} / 特征 ${Math.round(out.timings.featuresMs)} / 归属 ${Math.round(out.timings.assignMs)} / 报告 ${Math.round(out.timings.reportMs)}），${out.onsets.length} 下`);
}
const benchMedianMs = [...benchRuns.map((r) => r.totalMs)].sort((a, b) => a - b)[1];

// ---- 报告诊断一致性（fast40 固化了食指最重、小指最轻）----
const fast40 = mainMetrics.find((m) => m.name === 'test-fast40-changeString')!;
const reportDiagnosis = {
  fast40_heaviestCorrect: fast40.reportHeaviest === 0,
  fast40_lightestCorrect: fast40.reportLightest === 3,
  fast40_reportHeaviest: fast40.reportHeaviest,
  fast40_reportLightest: fast40.reportLightest,
};

// ---- 门槛（对应题目验收条款）----
const gates = [
  { id: 'strict-finger-accuracy>=90%', pass: mainAgg.assignment.accuracyMatched >= 0.9, value: `${(mainAgg.assignment.accuracyMatched * 100).toFixed(2)}% (${mainAgg.assignment.correct}/${mainAgg.assignment.pairs})` },
  { id: 'joint-finger-coverage>=88%', pass: mainAgg.joint.accuracy >= 0.88, value: `${(mainAgg.joint.accuracy * 100).toFixed(2)}% (${mainAgg.joint.correct}/${mainAgg.joint.total}, 网格补位 ${mainAgg.joint.coveredByGap})` },
  { id: 'e2e-accuracy>=80%', pass: mainAgg.assignment.accuracyE2E >= 0.8, value: `${(mainAgg.assignment.accuracyE2E * 100).toFixed(2)}%` },
  { id: 'detection-f1>=85%', pass: mainAgg.detection.f1 >= 0.85, value: `${(mainAgg.detection.f1 * 100).toFixed(2)}% (P=${(mainAgg.detection.precision * 100).toFixed(1)} R=${(mainAgg.detection.recall * 100).toFixed(1)})` },
  { id: 'gap-recall>=95%', pass: mainAgg.gaps.recall >= 0.95, value: `${(mainAgg.gaps.recall * 100).toFixed(2)}% (${mainAgg.gaps.matched}/${mainAgg.gaps.truth})` },
  { id: 'gap-finger>=80%', pass: mainAgg.gaps.fingerAccuracy >= 0.8, value: `${(mainAgg.gaps.fingerAccuracy * 100).toFixed(2)}%` },
  { id: 'boundary-recall=100%', pass: mainAgg.boundaries.recall === 1, value: `${mainAgg.boundaries.matched}/${mainAgg.boundaries.truth}` },
  { id: 'no-gap-near-boundary<=10', pass: mainAgg.boundaries.gapsNearBoundary <= 10, value: `${mainAgg.boundaries.gapsNearBoundary}` },
  { id: 'bench-120s-median<3000ms', pass: benchMedianMs < 3000, value: `${benchMedianMs}ms` },
  { id: 'report-fast40-heaviest', pass: reportDiagnosis.fast40_heaviestCorrect, value: `heaviest=${reportDiagnosis.fast40_reportHeaviest}` },
  { id: 'report-fast40-lightest', pass: reportDiagnosis.fast40_lightestCorrect, value: `lightest=${reportDiagnosis.fast40_reportLightest}` },
];

const report = {
  generatedAt: new Date().toISOString(),
  threshold: { fingerAccuracy: 0.9, benchMs: 3000 },
  main: mainAgg,
  crossStyle: crossAgg,
  bench: { durationSec: benchEntry.durationSec, medianMs: benchMedianMs, runs: benchRuns },
  reportDiagnosis,
  gates,
  allPassed: gates.every((g) => g.pass),
};
writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');

console.log('\\n=== 门槛 ===');
for (const g of gates) console.log(`  [${g.pass ? 'PASS' : 'FAIL'}] ${g.id}  实测 ${g.value}`);
console.log(`\\n报告已写入 ${reportPath}`);
console.log(report.allPassed ? '\\n✅ 全部验收门槛通过' : '\\n❌ 存在未通过门槛，需要修算法/参数');
if (!report.allPassed) process.exit(1);
