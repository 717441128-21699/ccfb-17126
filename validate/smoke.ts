// 冒烟测试:小世界 + 分阶段计时,快速验证端到端流水线
import {
  MissionConfig,
  WorldGT,
  Mosaic,
  DetectionResult,
  ThicknessField,
  ZoneMap,
} from '../src/core/types';
import { generateWorld } from '../src/synth/world';
import { renderMissionPhotos } from '../src/synth/photos';
import { stitchPhotos } from '../src/pipeline/stitch';
import { detectIceConditions } from '../src/pipeline/detection';
import { generateSurveySamples } from '../src/pipeline/samples';
import { interpolateThickness } from '../src/pipeline/interpolate';
import { buildZones } from '../src/pipeline/zoning';
import { evaluate, ValidationMetrics } from '../src/pipeline/metrics';

async function main() {
  const cfg: MissionConfig = {
    widthM: 60,
    heightM: 45,
    gsd: 0.025,
    targetPhotoCount: 30,
    photoSize: 160,
    seed: 42,
    snowRegime: 'patchy',
  };
  const time = <T>(name: string, fn: () => T): T => {
    const a = performance.now();
    const out = fn();
    console.log(`${name}: ${Math.round(performance.now() - a)}ms`);
    return out;
  };
  const { gt }: { gt: WorldGT } = time('world', () => generateWorld(cfg));
  console.log('raster', gt.widthPx, gt.heightPx, 'cracks', gt.cracks.length);
  const photos = time('photos', () => renderMissionPhotos(gt, cfg));
  console.log('photo count', photos.length, 'photoGSD', (photos[0].footprintM / photos[0].width).toFixed(4), 'm');
  const mosaic: Mosaic = time('stitch', () =>
    stitchPhotos(photos, { widthPx: gt.widthPx, heightPx: gt.heightPx, gsd: gt.gsd }),
  );
  let covered = 0;
  for (let i = 0; i < mosaic.coverage.length; i++) if (mosaic.coverage[i] > 0) covered++;
  console.log('coverage', (covered / mosaic.coverage.length).toFixed(3));
  const det: DetectionResult = time('detect', () => detectIceConditions(mosaic, { gsd: gt.gsd }));
  const counts: Record<number, number> = {};
  for (const v of det.typeMap) counts[v] = (counts[v] || 0) + 1;
  console.log('types', counts);
  const samples = generateSurveySamples(gt, 16, cfg.seed);
  const field: ThicknessField = time('interp', () => interpolateThickness(det, samples, { gsd: gt.gsd }));
  console.log('LOO MAE', field.loocv.maeCm.toFixed(2), 'RMSE', field.loocv.rmseCm.toFixed(2));
  const zones: ZoneMap = time('zoning', () => buildZones(det, field));
  console.log('zones', zones.stats);
  const m: ValidationMetrics = time('metrics', () => evaluate(gt, det, zones, 0.05, Math.max(1, Math.round(0.1 / gt.gsd))));
  console.log(
    '裂缝级漏检',
    (m.crackLineMissRate * 100).toFixed(1) + '%',
    `(${m.crackLinesHit}/${m.crackLinesTotal})`,
    '逐条命中',
    m.perLineHitRatio.map((r) => (r * 100).toFixed(0) + '%').join(','),
    '像素召回',
    (m.crackPixelRecall * 100).toFixed(1) + '%',
    'hazard漏检',
    (m.hazardMissRate * 100).toFixed(1) + '%',
  );
  console.log('雪区安全漏标', (m.safeZoneOnSnowRate * 100).toFixed(2) + '%');
}
void main();
