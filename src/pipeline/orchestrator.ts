// 端到端流水线编排(平台无关,浏览器 Worker 与 Node 验证共用)
import {
  AerialPhoto,
  DetectionResult,
  Mosaic,
  MissionConfig,
  ThicknessField,
  ThicknessSample,
  WorldGT,
  ZoneMap,
  ZoneParams,
} from '../core/types';
import { generateWorld } from '../synth/world';
import { renderMissionPhotos } from '../synth/photos';
import { stitchPhotos } from './stitch';
import { detectIceConditions } from './detection';
import { interpolateThickness } from './interpolate';
import { buildZones, DEFAULT_ZONE_PARAMS } from './zoning';
import { generateSurveySamples } from './samples';

export interface PipelineResult {
  cfg: MissionConfig;
  gt: WorldGT;
  photos: AerialPhoto[];
  mosaic: Mosaic;
  detection: DetectionResult;
  samples: ThicknessSample[];
  field: ThicknessField;
  zones: ZoneMap;
  timingsMs: Record<string, number>;
  totalMs: number;
}

export interface PipelineHooks {
  onStage?: (stage: string, fraction: number) => void;
  zoneParams?: ZoneParams;
  surveyCount?: number;
}

export async function runPipeline(cfg: MissionConfig, hooks: PipelineHooks = {}): Promise<PipelineResult> {
  const timingsMs: Record<string, number> = {};
  const t0 = performance.now();

  hooks.onStage?.('生成合成世界', 0.02);
  const { gt } = generateWorld(cfg);

  const tPhoto = performance.now();
  hooks.onStage?.('渲染航拍照片', 0.08);
  const photos = renderMissionPhotos(gt, cfg);
  timingsMs.photos = performance.now() - tPhoto;

  const tStitch = performance.now();
  hooks.onStage?.('图像拼接', 0.25);
  const mosaic = stitchPhotos(photos, {
    widthPx: gt.widthPx,
    heightPx: gt.heightPx,
    gsd: gt.gsd,
    onProgress: (f) => hooks.onStage?.('图像拼接', 0.25 + f * 0.2),
  });
  timingsMs.stitch = performance.now() - tStitch;

  const tDet = performance.now();
  hooks.onStage?.('冰情识别', 0.55);
  // 让出事件循环,保证 Worker/页面进度可刷新
  await new Promise((r) => setTimeout(r, 0));
  const detection = detectIceConditions(mosaic, {
    gsd: gt.gsd,
    onProgress: (f) => hooks.onStage?.('冰情识别', 0.45 + f * 0.25),
  });
  timingsMs.detection = performance.now() - tDet;

  const tSample = performance.now();
  const samples = generateSurveySamples(gt, hooks.surveyCount ?? 24, cfg.seed);
  timingsMs.samples = performance.now() - tSample;

  const tInterp = performance.now();
  hooks.onStage?.('冰厚插值', 0.8);
  await new Promise((r) => setTimeout(r, 0));
  const field = interpolateThickness(detection, samples, {
    gsd: gt.gsd,
    onProgress: (f) => hooks.onStage?.('冰厚插值', 0.72 + f * 0.18),
  });
  timingsMs.interpolation = performance.now() - tInterp;

  const tZone = performance.now();
  hooks.onStage?.('安全分区', 0.97);
  const zones = buildZones(detection, field, hooks.zoneParams ?? DEFAULT_ZONE_PARAMS);
  timingsMs.zoning = performance.now() - tZone;

  return {
    cfg,
    gt,
    photos,
    mosaic,
    detection,
    samples,
    field,
    zones,
    timingsMs,
    totalMs: performance.now() - t0,
  };
}
