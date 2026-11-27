// 性能压测:约 800 张照片,验证业务流水线(拼接→识别→插值→分区)总耗时不超过 3 分钟
import { MissionConfig } from '../src/core/types';
import { generateWorld } from '../src/synth/world';
import { renderMissionPhotos, planFlight } from '../src/synth/photos';
import { stitchPhotos } from '../src/pipeline/stitch';
import { detectIceConditions } from '../src/pipeline/detection';
import { generateSurveySamples } from '../src/pipeline/samples';
import { interpolateThickness } from '../src/pipeline/interpolate';
import { buildZones } from '../src/pipeline/zoning';

async function main() {
  const cfg: MissionConfig = {
    widthM: 400,
    heightM: 300,
    gsd: 0.08,
    targetPhotoCount: 800,
    photoSize: 256,
    seed: 555,
    snowRegime: 'patchy',
  };
  const plan = planFlight(cfg);
  console.log(`规划照片数: ${plan.centers.length}  footprint=${plan.footprintM.toFixed(1)}m 重叠=${(plan.overlap * 100).toFixed(0)}%`);

  // 合成与照片渲染:离线数据准备(真实场景中照片来自无人机相机),不计入 3 分钟业务时限
  const { gt } = generateWorld(cfg);
  const photos = renderMissionPhotos(gt, cfg);

  // ===== 业务流水线开始(对应每日飞行后处理) =====
  const t0 = performance.now();
  const mosaic = stitchPhotos(photos, { widthPx: gt.widthPx, heightPx: gt.heightPx, gsd: gt.gsd });
  const tStitch = performance.now();
  await new Promise((r) => setTimeout(r, 0));
  const det = detectIceConditions(mosaic, { gsd: gt.gsd });
  const tDet = performance.now();
  const samples = generateSurveySamples(gt, 32, cfg.seed);
  const field = interpolateThickness(det, samples, { gsd: gt.gsd });
  const tInterp = performance.now();
  const zones = buildZones(det, field);
  const tEnd = performance.now();

  const sec = (ms: number) => (ms / 1000).toFixed(1) + 's';
  console.log(`拼图尺寸: ${mosaic.width}x${mosaic.height}  照片: ${photos.length} 张`);
  console.log(`拼接:      ${sec(tStitch - t0)}`);
  console.log(`冰情识别:  ${sec(tDet - tStitch)}`);
  console.log(`冰厚插值:  ${sec(tInterp - tDet)}`);
  console.log(`安全分区:  ${sec(tEnd - tInterp)}`);
  const total = tEnd - t0;
  console.log(`业务总耗时: ${sec(total)}  (限制 180s)`);
  console.log(total <= 180000 ? 'PASS 性能:约 800 张照片出分区图 < 3 分钟' : 'FAIL 性能超时');
  console.log('分区面积(km²):', JSON.stringify(zones.stats));
}
void main();
