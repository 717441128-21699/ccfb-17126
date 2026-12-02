// 练习报告统计：每根手指的平均力量、落点间隔匀度、同指周期、
// 整串速度曲线与趋势、漏指/换弦清单，以及给学生的中文诊断。

import { FINGER_META, type FingerId, type FingerStat, type PracticeReport, type TempoPoint, type AssignmentResult } from '../core/types';

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}
function std(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / xs.length);
}

export function buildReport(assignment: AssignmentResult, duration: number): PracticeReport {
  const onsets = assignment.onsets;
  const total = onsets.length;
  const firstT = total ? onsets[0].time : 0;
  const lastT = total ? onsets[total - 1].time : 0;
  const activeSpan = Math.max(0.001, lastT - firstT);
  const avgStrikesPerSec = total / activeSpan;
  const avgTau = 1 / avgStrikesPerSec;

  // ---- 速度曲线（0.5s 桶）----
  const binSec = 0.5;
  const binCount = Math.max(1, Math.ceil(duration / binSec));
  const binCounts = new Array<number>(binCount).fill(0);
  for (const o of onsets) {
    const b = Math.min(binCount - 1, Math.floor(o.time / binSec));
    binCounts[b]++;
  }
  const tempoCurve: TempoPoint[] = [];
  for (let b = 0; b < binCount; b++) {
    const t = b * binSec + binSec / 2;
    const rate = binCounts[b] / binSec;
    tempoCurve.push({ time: t, slotsPerSec: rate, strikesPerSec: rate });
  }
  // 趋势：在“实际弹奏活跃区间”内按时间三等分，比较首尾两段的速率
  // （不把导入前静音、结尾余音和桶内空段算成减速）。
  const trendSpan = Math.max(0.001, lastT - firstT);
  const thirdLen = trendSpan / 3;
  const countIn = (t0: number, t1: number) => onsets.reduce((a, o) => a + (o.time >= t0 && o.time < t1 ? 1 : 0), 0);
  const rateFirst = countIn(firstT, firstT + thirdLen) / thirdLen;
  const rateLast = countIn(lastT - thirdLen, lastT + 1e-6) / thirdLen;
  const tempoTrend = rateFirst > 0 ? (rateLast - rateFirst) / rateFirst : 0;

  // ---- 每指统计（间隔只在同一段内计算，不跨换弦边界）----
  const forcesByFinger: number[][] = Array.from({ length: 5 }, () => []);
  const recurByFinger: number[][] = Array.from({ length: 5 }, () => []);
  const incomingByFinger: number[][] = Array.from({ length: 5 }, () => []);

  for (const run of assignment.runs) {
    const byFingerTimes: number[][] = Array.from({ length: 5 }, () => []);
    run.onsets.forEach((o, l) => {
      const f = o.finger;
      const force = o.features?.force ?? o.energy ?? 0;
      forcesByFinger[f].push(force);
      byFingerTimes[f].push(o.time);
      // 正常相邻衔接（槽差 d=1）的落点间隔归到“落下的那根手指”
      if (l > 0) {
        const prev = run.onsets[l - 1];
        const slotDiff = o.slot - prev.slot;
        if (slotDiff === 1) {
          incomingByFinger[f].push(o.time - prev.time);
        }
      }
    });
    for (let f = 0; f < 5; f++) {
      const ts = byFingerTimes[f];
      for (let i = 1; i < ts.length; i++) recurByFinger[f].push(ts[i] - ts[i - 1]);
    }
  }

  const allForces = forcesByFinger.flat();
  const meanForceAll = mean(allForces) || 1;
  const meanIncomingAll = mean(incomingByFinger.flat()) || avgTau;

  const fingerStats: FingerStat[] = [];
  for (let f = 0 as FingerId; f < 5; f++) {
    const meta = FINGER_META[f];
    const forces = forcesByFinger[f];
    const meanForce = mean(forces);
    const forceDeviationPct = (meanForce / meanForceAll - 1) * 100;
    const logForceStd = std(forces.map((x) => Math.log(x + 1e-6)));

    const incoming = incomingByFinger[f];
    const meanIncoming = mean(incoming);
    const intervalCv = meanIncoming > 0 ? std(incoming) / meanIncoming : 0;
    const recur = recurByFinger[f];
    const meanRecur = mean(recur) || avgTau * 5;
    const recurCv = meanRecur > 0 ? std(recur) / meanRecur : 0;
    const tempoDeviationPct = (meanIncoming / meanIncomingAll - 1) * 100;

    const tags: FingerStat['tags'] = [];
    if (forceDeviationPct >= 8) tags.push('heavy');
    if (forceDeviationPct <= -8) tags.push('light');
    if (tempoDeviationPct >= 5) tags.push('slow');
    if (intervalCv >= 0.12 || recurCv >= 0.18) tags.push('uneven');
    if (tags.length === 0) tags.push('steady');

    let verdict: FingerStat['verdict'] = 'ok';
    if (tags.includes('heavy')) verdict = 'heavy';
    else if (tags.includes('light')) verdict = 'light';
    else if (tags.includes('slow')) verdict = 'slow';
    else if (tags.includes('uneven')) verdict = 'uneven';

    const advice = buildAdvice(meta.name, tags, forceDeviationPct, tempoDeviationPct, intervalCv, recurCv, forces.length);
    fingerStats.push({
      finger: f as FingerId,
      count: forces.length,
      meanForce: meanForce / meanForceAll, // 相对力量指数：全体均值=1
      stdForce: logForceStd,
      meanRecurInterval: meanRecur,
      recurCv,
      meanLeadInterval: meanIncoming,
      intervalCv,
      forceDeviationPct,
      tempoDeviationPct,
      verdict,
      advice,
      tags,
    });
  }

  const validCounts = fingerStats.filter((s) => s.count >= 4);
  const heaviest = argMax(validCounts.map((s) => s.forceDeviationPct), fingerStats);
  const lightest = argMin(validCounts.map((s) => s.forceDeviationPct), fingerStats);
  const slowest = argMax(
    validCounts.filter((s) => s.tempoDeviationPct > 3).map((s) => s.tempoDeviationPct),
    validCounts.filter((s) => s.tempoDeviationPct > 3),
  );
  const mostUneven = argMax(validCounts.map((s) => Math.max(s.intervalCv, s.recurCv)), fingerStats);

  const summaries = buildSummaries({
    duration, total, avgStrikesPerSec, tempoTrend, fingerStats,
    heaviest, lightest, slowest, mostUneven, gapCount: assignment.gaps.length,
    runCount: assignment.runs.length, boundaryCount: assignment.boundaries.length,
  });

  return {
    duration,
    totalOnsets: total,
    totalGaps: assignment.gaps.length,
    totalRuns: assignment.runs.length,
    avgStrikesPerSec,
    avgTau,
    tempoTrend,
    tempoCurve,
    fingerStats,
    heaviest: heaviest?.finger ?? null,
    lightest: lightest?.finger ?? null,
    slowest: slowest?.finger ?? null,
    mostUneven: mostUneven?.finger ?? null,
    summaries,
  };
}

function argMax(values: number[], stats: FingerStat[]): FingerStat | null {
  if (values.length === 0) return null;
  let bi = 0;
  for (let i = 1; i < values.length; i++) if (values[i] > values[bi]) bi = i;
  return stats[bi] ?? null;
}
function argMin(values: number[], stats: FingerStat[]): FingerStat | null {
  if (values.length === 0) return null;
  let bi = 0;
  for (let i = 1; i < values.length; i++) if (values[i] < values[bi]) bi = i;
  return stats[bi] ?? null;
}

function buildAdvice(
  name: string,
  tags: FingerStat['tags'],
  forceDev: number,
  tempoDev: number,
  intervalCv: number,
  recurCv: number,
  count: number,
): string {
  if (count < 4) return `该手指只识别到 ${count} 下，样本太少，多弹一段再看。`;
  const parts: string[] = [];
  if (tags.includes('heavy')) {
    parts.push(`${name}力量比平均高 ${Math.round(forceDev)}%，音头偏砸，建议减轻指甲触弦力度、用指关节带动而不是手臂压`);
  }
  if (tags.includes('light')) {
    parts.push(`${name}力量比平均低 ${Math.round(Math.abs(forceDev))}%，颗粒发虚，建议加强该指的触弦深度和爆发力，单独做慢练强化`);
  }
  if (tags.includes('slow')) {
    parts.push(`${name}落点比平均晚约 ${Math.round(tempoDev)}%，有拖拍倾向，练习时用节拍器把该指的落点对准拍点`);
  }
  if (tags.includes('uneven')) {
    parts.push(`${name}相邻间隔波动较大（变异系数 ${(intervalCv * 100).toFixed(0)}%，同指周期 ${(recurCv * 100).toFixed(0)}%），建议放慢速度做每指均匀的轮换练习`);
  }
  if (parts.length === 0) {
    parts.push(`${name}的力量和间隔都在均匀范围内，保持当前状态`);
  }
  return parts.join('；') + '。';
}

function buildSummaries(ctx: {
  duration: number; total: number; avgStrikesPerSec: number; tempoTrend: number;
  fingerStats: FingerStat[]; heaviest: FingerStat | null; lightest: FingerStat | null;
  slowest: FingerStat | null; mostUneven: FingerStat | null; gapCount: number;
  runCount: number; boundaryCount: number;
}): string[] {
  const out: string[] = [];
  out.push(`这段轮指共识别 ${ctx.total} 下，分 ${ctx.runCount} 串，平均速度 ${ctx.avgStrikesPerSec.toFixed(1)} 下/秒（约每 ${Math.round(1000 / ctx.avgStrikesPerSec)}ms 一下），时长 ${ctx.duration.toFixed(1)} 秒。`);
  if (Math.abs(ctx.tempoTrend) >= 0.06) {
    out.push(ctx.tempoTrend > 0
      ? `整串速度后段比前段快 ${Math.round(ctx.tempoTrend * 100)}%，有渐快趋势，注意收尾不要抢。`
      : `整串速度后段比前段慢 ${Math.round(Math.abs(ctx.tempoTrend) * 100)}%，有渐慢趋势，注意保持颗粒密度。`);
  } else {
    out.push('整串速度基本稳定，没有明显渐快或渐慢。');
  }
  if (ctx.heaviest) out.push(`力量最重的是${FINGER_META[ctx.heaviest.finger].name}（比均值高 ${Math.round(ctx.heaviest.forceDeviationPct)}%）。`);
  if (ctx.lightest) out.push(`力量最轻的是${FINGER_META[ctx.lightest.finger].name}（比均值低 ${Math.round(Math.abs(ctx.lightest.forceDeviationPct))}%）。`);
  if (ctx.slowest) out.push(`落点最拖的是${FINGER_META[ctx.slowest.finger].name}（晚约 ${Math.round(ctx.slowest.tempoDeviationPct)}%）。`);
  if (ctx.mostUneven && Math.max(ctx.mostUneven.intervalCv, ctx.mostUneven.recurCv) >= 0.12) {
    out.push(`间隔最不匀的是${FINGER_META[ctx.mostUneven.finger].name}，建议单独慢练。`);
  }
  if (ctx.gapCount > 0) {
    out.push(`序列中标记出 ${ctx.gapCount} 处漏指，已按轮换顺序把后续归属接回，位置见“手指归属”页的虚线缺口。`);
  } else {
    out.push('没有检测到漏指，五指轮换链完整。');
  }
  if (ctx.boundaryCount > 0) {
    out.push(`识别到 ${ctx.boundaryCount} 处串间换弦/停顿边界，这些边界没有被当作漏指。`);
  }
  return out;
}
