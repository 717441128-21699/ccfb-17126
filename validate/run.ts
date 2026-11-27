// Node 端验证:多种雪况/冰情场景下对照真值评估全部验收指标
import { MissionConfig } from '../src/core/types';
import { runPipeline, PipelineResult } from '../src/pipeline/orchestrator';
import { evaluate } from '../src/pipeline/metrics';

interface ScenarioDef {
  name: string;
  cfg: MissionConfig;
  surveyCount: number;
}

const base = {
  widthM: 120,
  heightM: 90,
  photoSize: 200,
};

const scenarios: ScenarioDef[] = [
  {
    name: '少雪-精度网格(2.5cm/px)',
    cfg: { ...base, gsd: 0.025, targetPhotoCount: 120, seed: 42, snowRegime: 'clear' },
    surveyCount: 24,
  },
  {
    name: '斑状雪-精度网格',
    cfg: { ...base, gsd: 0.025, targetPhotoCount: 120, seed: 137, snowRegime: 'patchy' },
    surveyCount: 24,
  },
  {
    name: '大雪-精度网格',
    cfg: { ...base, gsd: 0.025, targetPhotoCount: 120, seed: 256, snowRegime: 'heavy' },
    surveyCount: 28,
  },
];

function fmt(pct: number): string {
  return (pct * 100).toFixed(2) + '%';
}

async function main() {
  const results: { name: string; r: PipelineResult; metrics: ReturnType<typeof evaluate> }[] = [];
  for (const sc of scenarios) {
    console.log(`\n=== 场景:${sc.name} (seed=${sc.cfg.seed}) ===`);
    const r = await runPipeline(sc.cfg, { surveyCount: sc.surveyCount });
    const metrics = evaluate(r.gt, r.detection, r.zones, 0.05, Math.max(1, Math.round(0.1 / r.gt.gsd)));
    results.push({ name: sc.name, r, metrics });
    console.log('照片数:', r.photos.length, ' 拼接图:', r.mosaic.width + 'x' + r.mosaic.height);
    console.log('耗时(ms):', JSON.stringify(r.timingsMs), ' 总计:', Math.round(r.totalMs) + 'ms');
    console.log(
      `裂缝级漏检率(>5cm): ${fmt(metrics.crackLineMissRate)}  (${metrics.crackLinesHit}/${metrics.crackLinesTotal} 条被检出; 像素级召回 ${fmt(metrics.crackPixelRecall)})`,
    );
    console.log(
      `窟窿/薄冰漏检率: ${fmt(metrics.hazardMissRate)}  (GT像素 ${metrics.hazardGtPixels}, 命中 ${metrics.hazardHitPixels})`,
    );
    const loo = r.field.loocv;
    console.log(`留一法 MAE: ${loo.maeCm.toFixed(2)}cm  RMSE: ${loo.rmseCm.toFixed(2)}cm  最大: ${loo.maxAbsCm.toFixed(2)}cm`);
    console.log(`雪区标为不确定: ${fmt(metrics.snowLabeledUncertainRate)}  安全分区落在雪区: ${fmt(metrics.safeZoneOnSnowRate)}`);
    console.log('分区面积(km²):', JSON.stringify(r.zones.stats));
  }

  console.log('\n========== 验收对照 ==========');
  const pass: string[] = [];
  const fail: string[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    (ok ? pass : fail).push(`${ok ? 'PASS' : 'FAIL'} ${name} — ${detail}`);
  };
  for (const { name, r, metrics } of results) {
    check(`[${name}] 裂缝漏检<=5%`, metrics.crackLineMissRate <= 0.05, fmt(metrics.crackLineMissRate));
    check(`[${name}] 窟窿薄冰漏检<=2%`, metrics.hazardMissRate <= 0.02, fmt(metrics.hazardMissRate));
    check(`[${name}] LOOCV MAE<=3cm`, r.field.loocv.maeCm <= 3, r.field.loocv.maeCm.toFixed(2) + 'cm');
    check(`[${name}] 雪区不当安全`, metrics.safeZoneOnSnowRate === 0, fmt(metrics.safeZoneOnSnowRate));
  }
  console.log(pass.join('\n'));
  if (fail.length) {
    console.log('\n' + fail.join('\n'));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
