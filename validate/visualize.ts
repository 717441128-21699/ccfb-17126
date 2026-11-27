// 导出可视化调试图:拼接图、GT 裂缝、检测裂缝、暗斑、雪、分区
import { MissionConfig, IceType } from '../src/core/types';
import { generateWorld } from '../src/synth/world';
import { renderMissionPhotos } from '../src/synth/photos';
import { stitchPhotos } from '../src/pipeline/stitch';
import { detectIceConditions } from '../src/pipeline/detection';
import { generateSurveySamples } from '../src/pipeline/samples';
import { interpolateThickness } from '../src/pipeline/interpolate';
import { buildZones } from '../src/pipeline/zoning';
import { rasterizeGtCracks, rasterizeGtHazards } from '../src/pipeline/metrics';
import { writePng } from './png';

const seed = Number(process.argv[2] || 42);
const regime = (process.argv[3] || 'patchy') as 'clear' | 'patchy' | 'heavy';
const cfg: MissionConfig = {
  widthM: 60,
  heightM: 45,
  gsd: 0.025,
  targetPhotoCount: 30,
  photoSize: 160,
  seed,
  snowRegime: regime,
};
const { gt } = generateWorld(cfg);
const photos = renderMissionPhotos(gt, cfg);
const mosaic = stitchPhotos(photos, { widthPx: gt.widthPx, heightPx: gt.heightPx, gsd: gt.gsd });
const det = detectIceConditions(mosaic, { gsd: gt.gsd });
const samples = generateSurveySamples(gt, 16, seed);
const field = interpolateThickness(det, samples, { gsd: gt.gsd });
const zones = buildZones(det, field);
const W = gt.widthPx;
const H = gt.heightPx;
const N = W * H;

const out = (name: string, fn: (i: number) => [number, number, number]) => {
  const rgb = new Uint8Array(N * 3);
  for (let i = 0; i < N; i++) {
    const [r, g, b] = fn(i);
    rgb[i * 3] = r;
    rgb[i * 3 + 1] = g;
    rgb[i * 3 + 2] = b;
  }
  writePng(`validate/debug_${name}_s${seed}_${regime}.png`, rgb, W, H);
};

out('mosaic', (i) => [mosaic.rgba[i * 4], mosaic.rgba[i * 4 + 1], mosaic.rgba[i * 4 + 2]]);
const gtCracks = rasterizeGtCracks(gt, 0.05);
const gtHaz = rasterizeGtHazards(gt);
out('gt', (i) => {
  if (gtCracks.wideMask[i]) return [255, 0, 0];
  if (gtHaz[i]) return [255, 165, 0];
  if (gt.snowDepthCm[i] > 1.5) return [200, 200, 255];
  return [30, 30, 30];
});
out('crackdet', (i) => (det.crackMask[i] ? [255, 0, 0] : [mosaic.rgba[i * 4], mosaic.rgba[i * 4 + 1], mosaic.rgba[i * 4 + 2]]));
out('hazdet', (i) => (det.hazardMask[i] ? [255, 165, 0] : [40, 40, 40]));
out('snowdet', (i) => (det.uncertainMask[i] ? [180, 180, 255] : [60, 60, 60]));
const zc: Record<number, [number, number, number]> = {
  1: [60, 200, 60],
  2: [180, 230, 60],
  3: [230, 60, 60],
  4: [150, 150, 150],
};
out('zone', (i) => zc[zones.zone[i]] || [0, 0, 0]);
out('thickness', (i) => {
  const t = field.thicknessCm[i];
  const v = Math.max(0, Math.min(255, t * 4));
  return [v, 40, 255 - v];
});
console.log('written debug PNGs for seed', seed, regime);
console.log('GT wide crack px', gtCracks.wideMask.reduce((a, b) => a + b, 0));
console.log('det crack px', det.crackMask.reduce((a, b) => a + b, 0));
console.log('GT hazard px', gtHaz.reduce((a, b) => a + b, 0));
console.log('det hazard px', det.hazardMask.reduce((a, b) => a + b, 0));
console.log('snow GT px', Array.from({ length: N }).filter((_, i) => gt.snowDepthCm[i] > 1.5).length);
console.log('uncertain px', det.uncertainMask.reduce((a, b) => a + b, 0));
void IceType;
