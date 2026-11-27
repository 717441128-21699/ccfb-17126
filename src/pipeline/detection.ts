// 冰情识别:裂缝/压力脊/冰窟窿/薄冰/泉眼/进水口检测,雪覆盖区标记为不确定
import { DetectionResult, IceType, Mosaic } from '../core/types';
import {
  closeMask,
  connectedComponents,
  dilate,
  distanceTransform,
  gaussianBlur2D,
  nmsAlongNormal,
  openMask,
  removeSmallComponents,
  stegerDarkLineResponse,
} from '../core/raster';
import { traceLines } from '../core/linetrace';
import { clamp } from '../core/rng';

export interface DetectOptions {
  gsd: number;
  onProgress?: (fraction: number) => void;
}

/** 自适应阈值:基于鲁棒分位数(限制抽样规模保证速度) */
function quantile(arr: Float32Array, q: number, mask?: Uint8Array): number {
  const vals: number[] = [];
  const target = 60000;
  let total = 0;
  for (let i = 0; i < arr.length; i++) if (!mask || mask[i]) total++;
  const stride = Math.max(1, Math.floor(total / target));
  for (let i = 0, k = 0; i < arr.length; i++) {
    if (mask && !mask[i]) continue;
    if (k++ % stride === 0) vals.push(arr[i]);
  }
  vals.sort((a, b) => a - b);
  return vals[Math.min(vals.length - 1, Math.floor(q * vals.length))];
}

function grayFromMosaic(m: Mosaic): Float32Array {
  const gray = new Float32Array(m.width * m.height);
  for (let i = 0; i < gray.length; i++) {
    const o = i * 4;
    gray[i] = (0.299 * m.rgba[o] + 0.587 * m.rgba[o + 1] + 0.114 * m.rgba[o + 2]) / 255;
  }
  return gray;
}

export function detectIceConditions(mosaic: Mosaic, opts: DetectOptions): DetectionResult {
  const W = mosaic.width;
  const H = mosaic.height;
  const N = W * H;
  const gsd = opts.gsd;
  const gray = grayFromMosaic(mosaic);
  const valid = new Uint8Array(N);
  for (let i = 0; i < N; i++) valid[i] = mosaic.rgba[i * 4 + 3] > 0 ? 1 : 0;

  // 色度特征:蓝红差(黑冰偏蓝)与饱和度(黑冰高、薄冰/泉眼低)
  const blueRed = new Float32Array(N);
  const saturation = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const o = i * 4;
    const R = mosaic.rgba[o];
    const G = mosaic.rgba[o + 1];
    const B = mosaic.rgba[o + 2];
    blueRed[i] = (B - R) / 255;
    const mx = Math.max(R, G, B);
    saturation[i] = mx > 0 ? (mx - Math.min(R, G, B)) / mx : 0;
  }

  // ---------- 1. 雪覆盖检测:高亮 + 低局部对比 ----------
  const blurSnow = gaussianBlur2D(gray, W, H, 3);
  const localMean = gaussianBlur2D(gray, W, H, 12);
  const localVar = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const d = gray[i] - localMean[i];
    localVar[i] = d * d;
  }
  const localStd = gaussianBlur2D(localVar, W, H, 12).map((v) => Math.sqrt(v));
  const brightQ = quantile(gray, 0.72, valid);
  // 宽口径雪覆盖:中高亮度 + 低纹理。用绝对亮度为主、自适应分位兜底,
  // 避免全域皆亮(大雪)时高分位阈值失效
  const coverBrightThr = Math.min(0.55, Math.max(0.42, brightQ - 0.18));
  const snowCoverRaw = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (!valid[i]) continue;
    // 常规雪:中高亮度 + 低纹理;或高亮度(风吹起伏雪纹理较高但完全遮蔽)直接判雪
    const normalSnow = blurSnow[i] > coverBrightThr && localStd[i] < 0.1;
    const brightSnow = blurSnow[i] > 0.72;
    if (normalSnow || brightSnow) snowCoverRaw[i] = 1;
  }
  const snowCoverMask = closeMask(openMask(snowCoverRaw, W, H, 2), W, H, 3);
  // 严口径:厚雪完全遮蔽冰面 => 不确定(高亮度、纹理极弱)
  const obscureBrightThr = Math.min(0.78, Math.max(0.6, brightQ - 0.05));
  const snowMask = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (!valid[i]) continue;
    if (blurSnow[i] > obscureBrightThr && localStd[i] < 0.05) snowMask[i] = 1;
  }
  const snowClean = closeMask(openMask(snowMask, W, H, 2), W, H, 3);

  // ---------- 2. 多尺度暗线(裂缝)检测 ----------
  const minCrackPx = 0.05 / gsd; // 5cm 对应像素
  const sigmas = [
    Math.max(0.9, minCrackPx * 0.6),
    Math.max(1.4, minCrackPx),
    Math.max(2.2, minCrackPx * 2),
    Math.max(3.5, minCrackPx * 4),
  ].filter((v, i, a) => a.indexOf(v) === i && v < 12);
  const lineResp = new Float32Array(N);
  const lineOri = new Float32Array(N);
  const lineWid = new Float32Array(N);
  const lineAni = new Float32Array(N);
  sigmas.forEach((sigma, si) => {
    const r = stegerDarkLineResponse(gray, W, H, sigma);
    const nms = nmsAlongNormal(r.response, r.orientation, W, H);
    for (let i = 0; i < N; i++) {
      if (nms[i] > lineResp[i]) {
        lineResp[i] = nms[i];
        lineOri[i] = r.orientation[i];
        lineWid[i] = r.widthPx[i];
        lineAni[i] = r.anisotropy[i];
      }
    }
    opts.onProgress?.(0.15 + ((si + 1) / sigmas.length) * 0.35);
  });

  // 裂缝 = 持续偏暗的线状结构。综合 Hessian 线响应与局部暗度,
  // 并通过亮区距离场排除雪块/白冰边界(真裂缝两侧是同类冰,亮度接近)。
  const respQ = quantile(lineResp, 0.9, valid);
  // 只排除强亮雪块边界(阈值高),保留穿过白冰的裂缝
  const brightPixel = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (valid[i] && blurSnow[i] > Math.max(0.7, brightQ)) brightPixel[i] = 1;
  const distToBright = distanceTransform(brightPixel, W, H);
  const brightGapPx = Math.max(1, Math.round(0.06 / gsd));
  // 局部暗度(裂缝水线比周边冰暗),沿小尺度背景计算
  const crackBg = gaussianBlur2D(gray, W, H, 6);
  const traceResp = new Float32Array(N);
  const respFloor = Math.max(0.006, respQ * 0.3);
  for (let i = 0; i < N; i++) {
    if (!valid[i] || snowClean[i]) continue;
    if (distToBright[i] < brightGapPx) continue; // 紧邻强亮雪块 => 雪边界
    const dark = crackBg[i] - gray[i]; // >0 表示比局部背景暗
    if (dark <= 0.002) continue;
    // 综合评分:线状结构 × 暗度;暗度越强对响应要求越宽松
    const score = lineResp[i] * (0.4 + dark * 7);
    traceResp[i] = score;
  }
  const scoreThr = respFloor * 0.5;
  const minCrackPathPx = Math.max(8, Math.round(0.4 / gsd)); // 至少 0.4m 连续路径
  let crackMask = traceLines(traceResp, lineOri, lineAni, W, H, {
    seedThr: scoreThr,
    trackThr: scoreThr * 0.4,
    minAnisotropy: 0.25,
    minLengthPx: minCrackPathPx,
    maxGapPx: 4,
  });
  // 膨胀到 GT 宽度匹配容差,并清理碎片
  crackMask = dilate(crackMask, W, H, 1);
  crackMask = removeSmallComponents(crackMask, W, H, 10);

  // ---------- 3. 暗湿斑块:窟窿/薄冰/泉眼/进水口 ----------
  // 难点:安全黑冰本身也很暗。用色度区分——黑冰显著偏蓝(蓝红差大、饱和高),
  // 而薄冰/泉眼/进水口发灰(蓝红差小、饱和低),明水近黑。
  const bg = gaussianBlur2D(gray, W, H, 15);
  const darkness = new Float32Array(N);
  for (let i = 0; i < N; i++) darkness[i] = bg[i] - gray[i];
  const darkBlobRaw = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (!valid[i] || snowClean[i]) continue;
    if (gray[i] > 0.38) continue; // 只在暗区里找危险
    // 黑冰:强蓝红差且高饱和 => 安全,排除
    const isBlueBlackIce = blueRed[i] > 0.11 && saturation[i] > 0.42;
    if (isBlueBlackIce) continue;
    // 其余暗区:发灰的薄冰/泉眼/进水口,或近黑明水 => 危险
    darkBlobRaw[i] = 1;
  }
  let darkBlob = closeMask(darkBlobRaw, W, H, 2);
  darkBlob = openMask(darkBlob, W, H, 1);
  darkBlob = removeSmallComponents(darkBlob, W, H, Math.max(15, Math.round(0.2 / gsd)));

  // ---------- 4. 压力脊:高亮脊线(碎冰堆) ----------
  const brightQ2 = quantile(gray, 0.9, valid);
  const ridgeRaw = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (!valid[i] || snowClean[i]) continue;
    if (gray[i] > brightQ2 && localStd[i] > 0.06) ridgeRaw[i] = 1;
  }
  let ridgeMask = openMask(ridgeRaw, W, H, 2);
  ridgeMask = closeMask(ridgeMask, W, H, 2);
  ridgeMask = removeSmallComponents(ridgeMask, W, H, 60);
  // 脊与裂缝重叠处归为脊
  for (let i = 0; i < N; i++) if (ridgeMask[i]) crackMask[i] = 0;

  // ---------- 5. 暗斑分类:明水窟窿 vs 薄冰/泉眼/进水口(单次扫描聚合) ----------
  const typeMap = new Uint8Array(N);
  const hazardMask = new Uint8Array(N);
  const blobCC = connectedComponents(darkBlob, W, H);
  const blobStats = new Map<number, { sumG: number; minG: number; minX: number; maxX: number; minY: number; maxY: number; size: number }>();
  for (let i = 0; i < N; i++) {
    const id = blobCC.labels[i];
    if (!id) continue;
    const x = i % W;
    const y = (i / W) | 0;
    let st = blobStats.get(id);
    if (!st) {
      st = { sumG: 0, minG: 1, minX: x, maxX: x, minY: y, maxY: y, size: 0 };
      blobStats.set(id, st);
    }
    st.sumG += gray[i];
    st.minG = Math.min(st.minG, gray[i]);
    st.minX = Math.min(st.minX, x);
    st.maxX = Math.max(st.maxX, x);
    st.minY = Math.min(st.minY, y);
    st.maxY = Math.max(st.maxY, y);
    st.size++;
  }
  const blobKind = new Map<number, IceType>();
  for (const [id, st] of blobStats) {
    const avgG = st.sumG / st.size;
    const touchesBorder = st.minX <= 2 || st.minY <= 2 || st.maxX >= W - 3 || st.maxY >= H - 3;
    let kind: IceType;
    if (touchesBorder && st.size > 1500 && avgG < 0.32) kind = IceType.Inlet;
    else if (avgG < 0.2 && st.minG < 0.12 && st.size > 120) kind = IceType.Water;
    else if (st.size > 1200 && avgG < 0.4) kind = IceType.Spring;
    else kind = IceType.ThinIce;
    blobKind.set(id, kind);
  }
  for (let i = 0; i < N; i++) {
    const id = blobCC.labels[i];
    if (id) {
      typeMap[i] = blobKind.get(id)!;
      hazardMask[i] = 1;
    }
  }
  // 薄冰环带:暗斑外围较暗像素纳入危险(裂缝单独成层,不并入暗斑危险区)
  const hazardExpanded = dilate(hazardMask, W, H, Math.max(2, Math.round(0.6 / gsd)));
  for (let i = 0; i < N; i++) {
    if (hazardExpanded[i] && !hazardMask[i] && !snowClean[i] && gray[i] < 0.38 && !(blueRed[i] > 0.11 && saturation[i] > 0.42)) {
      hazardMask[i] = 1;
      if (!typeMap[i]) typeMap[i] = IceType.ThinIce;
    }
  }

  // ---------- 6. 背景冰型:黑冰/白冰/雪 ----------
  const whiteQ = quantile(gray, 0.55, valid);
  for (let i = 0; i < N; i++) {
    if (!valid[i]) {
      typeMap[i] = 0;
      continue;
    }
    if (snowClean[i]) typeMap[i] = IceType.Snow;
    else if (ridgeMask[i]) typeMap[i] = IceType.PressureRidge;
    else if (crackMask[i]) typeMap[i] = IceType.ThinIce;
    else if (!typeMap[i]) {
      // 白冰:亮且低饱和;黑冰:暗或带蓝色高饱和(带薄雪的黑冰仍可能偏亮,用饱和度假定)
      const looksWhite = gray[i] > whiteQ && saturation[i] < 0.35;
      typeMap[i] = looksWhite ? IceType.WhiteIce : IceType.BlackIce;
    }
  }

  // ---------- 7. 危险距离场(米) ----------
  const dangerSource = new Uint8Array(N);
  for (let i = 0; i < N; i++) dangerSource[i] = hazardMask[i] || crackMask[i] || ridgeMask[i] ? 1 : 0;
  const distPx = distanceTransform(dangerSource, W, H);
  const distToHazardM = new Float32Array(N);
  for (let i = 0; i < N; i++) distToHazardM[i] = distPx[i] * gsd;

  const uncertainMask = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (!valid[i]) uncertainMask[i] = 1;
    else if (snowClean[i]) uncertainMask[i] = 1;
  }

  opts.onProgress?.(1);
  return {
    width: W,
    height: H,
    typeMap,
    crackMask,
    ridgeMask,
    hazardMask,
    uncertainMask,
    snowCoverMask,
    distToHazardM,
    crackWidthPx: lineWid,
    crackLines: [],
    gray,
    localStd,
  };
}
