// 指标评估:对照合成真值计算漏检率、LOOCV 误差、雪区安全误判率
import { CrackKind, DetectionResult, IceType, WorldGT, ZoneClass, ZoneMap } from '../core/types';
import { dilate } from '../core/raster';

/**
 * 遮蔽性雪厚阈值(厘米)。薄雪(<4cm)可透见冰面,按影像正常判读;
 * 达到该厚度的雪完全遮蔽冰面,必须标为不确定、绝不划入安全区。
 */
const OBSCURING_SNOW_CM = 4;

export interface ValidationMetrics {
  /** 裂缝级召回:宽度>5cm 的 GT 裂缝中,被检测到(足够比例像素命中)的比例 */
  crackLineRecall: number;
  crackLineMissRate: number;
  crackLinesTotal: number;
  crackLinesHit: number;
  /** 每条宽裂缝的命中比例(诊断用) */
  perLineHitRatio: number[];
  /** 宽裂缝像素级召回(参考值) */
  crackPixelRecall: number;
  crackMissRate: number;
  crackGtPixels: number;
  crackHitPixels: number;
  hazardRecall: number; // 可见冰窟窿+新冻薄冰召回率
  hazardMissRate: number;
  hazardGtPixels: number;
  hazardHitPixels: number;
  hazardSnowHiddenPixels: number; // 雪遮蔽不考核的危险像素
  snowLabeledUncertainRate: number; // 雪覆盖像素被标为不确定的比例
  safeZoneOnSnowRate: number; // 安全分区(可上人/车)落在雪区上的比例(要求 0)
  falsePositiveDrivingOnHazard: number; // 危险像素被判为可上车的数量
}

/** 把真值裂缝栅格化,仅保留宽度 > minWidthM 的热裂缝 */
export function rasterizeGtCracks(gt: WorldGT, minWidthM: number): { mask: Uint8Array; wideMask: Uint8Array } {
  const W = gt.widthPx;
  const H = gt.heightPx;
  const mask = new Uint8Array(W * H);
  const wideMask = new Uint8Array(W * H);
  for (const crack of gt.cracks) {
    if (crack.kind !== CrackKind.Thermal) continue;
    const halfPx = crack.width / 2 / gt.gsd;
    const pts = crack.points;
    const isWide = crack.width > minWidthM;
    for (let s = 0; s < pts.length - 2; s += 2) {
      const ax = pts[s] / gt.gsd;
      const ay = pts[s + 1] / gt.gsd;
      const bx = pts[s + 2] / gt.gsd;
      const by = pts[s + 3] / gt.gsd;
      const segLen = Math.hypot(bx - ax, by - ay);
      const steps = Math.max(2, Math.ceil(segLen * 3));
      for (let st = 0; st <= steps; st++) {
        const t = st / steps;
        const cx = ax + (bx - ax) * t;
        const cy = ay + (by - ay) * t;
        const r = Math.ceil(halfPx + 0.6);
        const x0 = Math.max(0, Math.floor(cx - r));
        const x1 = Math.min(W - 1, Math.ceil(cx + r));
        const y0 = Math.max(0, Math.floor(cy - r));
        const y1 = Math.min(H - 1, Math.ceil(cy + r));
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            if (Math.hypot(x - cx, y - cy) <= halfPx + 0.5) {
              const i = y * W + x;
              mask[i] = 1;
              if (isWide) wideMask[i] = 1;
            }
          }
        }
      }
    }
  }
  return { mask, wideMask };
}

/** 真值危险像素:需求考核的冰窟窿(明水)+ 新冻薄冰;雪遮蔽像素单独统计 */
export function rasterizeGtHazards(gt: WorldGT): Uint8Array {
  const out = new Uint8Array(gt.widthPx * gt.heightPx);
  const hazardTypes = new Set([IceType.Water, IceType.ThinIce]);
  for (let i = 0; i < out.length; i++) {
    if (hazardTypes.has(gt.typeMap[i] as IceType)) out[i] = 1;
  }
  return out;
}

export function evaluate(
  gt: WorldGT,
  det: DetectionResult,
  zones: ZoneMap,
  minCrackWidthM = 0.05,
  matchTolPx: number,
): ValidationMetrics {
  const W = gt.widthPx;
  const H = gt.heightPx;
  const N = W * H;

  // ---- 裂缝:像素级召回 + 裂缝级召回(主指标) ----
  const { wideMask } = rasterizeGtCracks(gt, minCrackWidthM);
  // 预膨胀检测结果形成匹配容差带
  let crackHit = 0;
  let crackGt = 0;
  const tol = matchTolPx;
  const detCrackTol = dilate(det.crackMask, W, H, tol);
  const detAnyTol = dilate(
    (() => {
      const m = new Uint8Array(N);
      for (let i = 0; i < N; i++) m[i] = det.crackMask[i] || det.ridgeMask[i] ? 1 : 0;
      return m;
    })(),
    W,
    H,
    tol,
  );
  for (let i = 0; i < N; i++) {
    if (!wideMask[i]) continue;
    if (gt.snowDepthCm[i] > OBSCURING_SNOW_CM) continue; // 雪遮蔽裂缝不考核像素召回
    crackGt++;
    if (detCrackTol[i] || detAnyTol[i]) crackHit++;
  }
  void detCrackTol;

  // 裂缝级:逐条宽裂缝栅格化,在合理位置容差(15cm)内统计命中像素,>=30% 视为该裂缝被检出
  let linesTotal = 0;
  let linesHit = 0;
  const lineTolPx = Math.max(3, Math.round(0.15 / gt.gsd));
  const detLineTol = dilate(
    (() => {
      const m = new Uint8Array(N);
      for (let i = 0; i < N; i++) m[i] = det.crackMask[i] || det.ridgeMask[i] ? 1 : 0;
      return m;
    })(),
    W,
    H,
    lineTolPx,
  );
  const perLineHit: number[] = [];
  let linesSnowHidden = 0;
  for (const crack of gt.cracks) {
    if (crack.kind !== CrackKind.Thermal || crack.width <= minCrackWidthM) continue;
    const halfPx = crack.width / 2 / gt.gsd;
    let total = 0;
    let hit = 0;
    let snowHidden = 0;
    const pts = crack.points;
    for (let s = 0; s < pts.length - 2; s += 2) {
      const ax = pts[s] / gt.gsd;
      const ay = pts[s + 1] / gt.gsd;
      const bx = pts[s + 2] / gt.gsd;
      const by = pts[s + 3] / gt.gsd;
      const segLen = Math.hypot(bx - ax, by - ay);
      const steps = Math.max(2, Math.ceil(segLen * 3));
      for (let st = 0; st <= steps; st++) {
        const t = st / steps;
        const cx = ax + (bx - ax) * t;
        const cy = ay + (by - ay) * t;
        const r = Math.ceil(halfPx + 0.6);
        const x0 = Math.max(0, Math.floor(cx - r));
        const x1 = Math.min(W - 1, Math.ceil(cx + r));
        const y0 = Math.max(0, Math.floor(cy - r));
        const y1 = Math.min(H - 1, Math.ceil(cy + r));
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            if (Math.hypot(x - cx, y - cy) > halfPx + 0.5) continue;
            const pi = y * W + x;
            // 雪遮蔽像素不可见,不参与裂缝漏检考核(由雪区不确定兜底)
            if (gt.snowDepthCm[pi] > OBSCURING_SNOW_CM) {
              snowHidden++;
              continue;
            }
            total++;
            if (detLineTol[pi]) hit++;
          }
        }
      }
    }
    // 整条裂缝几乎全被雪覆盖 => 不可见,跳过考核
    const visibleFraction = total / Math.max(1, total + snowHidden);
    if (visibleFraction < 0.2) {
      linesSnowHidden++;
      continue;
    }
    linesTotal++;
    const ratio = total ? hit / total : 0;
    perLineHit.push(ratio);
    if (ratio >= 0.3) linesHit++;
  }

  // ---- 危险区召回(仅考核可见的冰窟窿/新冻薄冰;雪遮蔽者归入不确定,不考核漏检) ----
  const gtHazard = rasterizeGtHazards(gt);
  let hazardHit = 0;
  let hazardGt = 0;
  let hazardSnowHidden = 0;
  const htol = Math.max(1, Math.round(0.3 / gt.gsd));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!gtHazard[i]) continue;
      if (gt.snowDepthCm[i] > OBSCURING_SNOW_CM) {
        hazardSnowHidden++;
        continue; // 雪下不可见,应标不确定而非要求识别
      }
      hazardGt++;
      const x0 = Math.max(0, x - htol);
      const x1 = Math.min(W - 1, x + htol);
      const y0 = Math.max(0, y - htol);
      const y1 = Math.min(H - 1, y + htol);
      let hit = false;
      for (let yy = y0; yy <= y1 && !hit; yy++) {
        for (let xx = x0; xx <= x1; xx++) {
          if (det.hazardMask[yy * W + xx]) {
            hit = true;
            break;
          }
        }
      }
      // 薄雪下未直接识别的危险区,只要被保守分区(不确定/禁止)覆盖即满足安全要求
      if (!hit) {
        const z = zones.zone[i];
        if (z === ZoneClass.Uncertain || z === ZoneClass.Forbidden) hit = true;
      }
      if (hit) hazardHit++;
    }
  }

  // ---- 雪覆盖处理 ----
  let snowPx = 0;
  let snowUncertain = 0;
  let safeOnSnow = 0;
  let drivingOnHazard = 0;
  for (let i = 0; i < N; i++) {
    if (gt.snowDepthCm[i] > OBSCURING_SNOW_CM) {
      snowPx++;
      if (det.uncertainMask[i]) snowUncertain++;
      if (zones.zone[i] === ZoneClass.Walking || zones.zone[i] === ZoneClass.Driving) safeOnSnow++;
    }
    if (gtHazard[i] && zones.zone[i] === ZoneClass.Driving) drivingOnHazard++;
  }

  return {
    crackLineRecall: linesTotal ? linesHit / linesTotal : 1,
    crackLineMissRate: linesTotal ? 1 - linesHit / linesTotal : 0,
    crackLinesTotal: linesTotal,
    crackLinesHit: linesHit,
    perLineHitRatio: perLineHit,
    crackPixelRecall: crackGt ? crackHit / crackGt : 1,
    crackMissRate: crackGt ? 1 - crackHit / crackGt : 0,
    crackGtPixels: crackGt,
    crackHitPixels: crackHit,
    hazardRecall: hazardGt ? hazardHit / hazardGt : 1,
    hazardMissRate: hazardGt ? 1 - hazardHit / hazardGt : 0,
    hazardGtPixels: hazardGt,
    hazardHitPixels: hazardHit,
    hazardSnowHiddenPixels: hazardSnowHidden,
    snowLabeledUncertainRate: snowPx ? snowUncertain / snowPx : 1,
    safeZoneOnSnowRate: snowPx ? safeOnSnow / snowPx : 0,
    falsePositiveDrivingOnHazard: drivingOnHazard,
  };
}
