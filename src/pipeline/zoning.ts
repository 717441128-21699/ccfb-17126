// 安全分区:结合冰厚、GP 不确定性、裂缝/危险缓冲、雪覆盖不确定区
import { DetectionResult, ThicknessField, ZoneClass, ZoneMap, ZoneParams } from '../core/types';
import { closeMask, dilate } from '../core/raster';

export const DEFAULT_ZONE_PARAMS: ZoneParams = {
  // 依据常见冰上通行管理经验:步行 >=10cm,小型车辆 >=25cm(积雪白冰再降档)
  drivingThicknessCm: 25,
  walkingThicknessCm: 10,
  maxSigmaCm: 6,
  crackBufferM: 2,
  hazardBufferM: 5,
};

export function buildZones(
  det: DetectionResult,
  field: ThicknessField,
  params: ZoneParams = DEFAULT_ZONE_PARAMS,
): ZoneMap {
  const W = det.width;
  const H = det.height;
  const gsd = field.gsd;
  const zone = new Uint8Array(W * H);

  // 缓冲区栅格化
  const crackBuf = dilate(det.crackMask, W, H, Math.max(1, Math.round(params.crackBufferM / gsd)));
  const ridgeBuf = dilate(det.ridgeMask, W, H, Math.max(1, Math.round(params.crackBufferM / gsd)));
  const hazardBuf = dilate(det.hazardMask, W, H, Math.max(1, Math.round(params.hazardBufferM / gsd)));
  // 雪覆盖区外扩缓冲(约 0.5m),兜住雪缘过渡与暗雪像素,保证雪覆盖绝不划入安全区
  const snowDilated = dilate(det.snowCoverMask, W, H, Math.max(2, Math.round(0.5 / gsd)));
  // 填充雪区内部孔洞:被雪包围的孤立暗像素(视觉上与黑冰混淆的暗雪)也归不确定
  const snowFilled = closeMask(snowDilated, W, H, Math.max(3, Math.round(0.8 / gsd)));
  const snowBuf = snowFilled;

  let driving = 0;
  let walking = 0;
  let forbidden = 0;
  let uncertain = 0;
  const cellAreaKm2 = (gsd * gsd) / 1e6;

  for (let i = 0; i < W * H; i++) {
    // 1. 雪覆盖(含薄雪及雪缘缓冲)/无数据:不确定,绝不当成安全
    if (det.uncertainMask[i] || snowBuf[i]) {
      zone[i] = ZoneClass.Uncertain;
      uncertain++;
      continue;
    }
    // 2. 危险源及其缓冲带:禁止
    if (det.hazardMask[i] || hazardBuf[i] || det.crackMask[i] || crackBuf[i] || det.ridgeMask[i] || ridgeBuf[i]) {
      zone[i] = ZoneClass.Forbidden;
      forbidden++;
      continue;
    }
    const t = field.thicknessCm[i];
    const sig = field.sigmaCm[i];
    // 3. 证据不足(插值不确定度大):不确定
    if (sig > params.maxSigmaCm) {
      zone[i] = ZoneClass.Uncertain;
      uncertain++;
      continue;
    }
    // 4. 按冰厚与冰型分档;白冰偏软,厚度要求上浮 20%
    const whitePenalty = det.typeMap[i] === 2 ? 1.2 : 1;
    if (t >= params.drivingThicknessCm * whitePenalty) {
      zone[i] = ZoneClass.Driving;
      driving++;
    } else if (t >= params.walkingThicknessCm * whitePenalty) {
      zone[i] = ZoneClass.Walking;
      walking++;
    } else {
      zone[i] = ZoneClass.Forbidden;
      forbidden++;
    }
  }

  return {
    width: W,
    height: H,
    zone,
    params,
    stats: {
      drivingKm2: driving * cellAreaKm2,
      walkingKm2: walking * cellAreaKm2,
      forbiddenKm2: forbidden * cellAreaKm2,
      uncertainKm2: uncertain * cellAreaKm2,
    },
  };
}
