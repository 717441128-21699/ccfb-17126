// 巡湖员实测点生成:模拟在若干可到达点用冰镩实测冰厚
import { ThicknessSample, WorldGT } from '../core/types';
import { Rng } from '../core/rng';

/**
 * 在湖上均匀撒点并加入随机抖动,避开明水(巡湖员不会在窟窿里打孔)。
 * 实测值取真值并加入 ±1cm 测量噪声。
 */
export function generateSurveySamples(
  gt: WorldGT,
  count: number,
  seed: number,
  measurementNoiseCm = 1,
): ThicknessSample[] {
  const rng = new Rng(seed + 909);
  const samples: ThicknessSample[] = [];
  let attempts = 0;
  while (samples.length < count && attempts < count * 40) {
    attempts++;
    const xM = rng.range(gt.widthM * 0.06, gt.widthM * 0.94);
    const yM = rng.range(gt.heightM * 0.06, gt.heightM * 0.94);
    const ix = Math.round(xM / gt.gsd);
    const iy = Math.round(yM / gt.gsd);
    const idx = iy * gt.widthPx + ix;
    // 跳过明水与过薄区域
    if (gt.thicknessCm[idx] < 4) continue;
    samples.push({
      xM,
      yM,
      thicknessCm: Math.max(1, gt.thicknessCm[idx] + rng.gaussian() * measurementNoiseCm),
    });
  }
  return samples;
}
