// 航拍照片渲染:从合成世界按带噪位姿采样,纯 TS 无 Canvas 依赖
import { AerialPhoto, MissionConfig, WorldGT, IceType } from '../core/types';
import { Rng, clamp } from '../core/rng';

interface PhotoFootprint {
  cx: number;
  cy: number;
  footprintM: number;
  heading: number;
  exposure: number;
}

/**
 * 规划飞行网格(分辨率驱动)。
 * 足迹由照片像素数与地面采样距离反推,保证照片 GSD 不粗于拼图 GSD,
 * 这样 5cm 宽裂缝在影像上才有足够像素;网格间距按重叠系数确定。
 */
export function planFlight(cfg: MissionConfig): {
  centers: { x: number; y: number }[];
  spacingX: number;
  spacingY: number;
  footprintM: number;
  overlap: number;
  photoSize: number;
} {
  const overlapFactor = 1.55; // footprint = spacing * 1.55,航向/旁向重叠约 35%
  const photoSize = cfg.photoSize;
  const footprintM = photoSize * cfg.gsd * 0.92; // 照片 GSD ≈ 拼图 GSD/0.92,略细
  const spacing = footprintM / overlapFactor;
  const nX = Math.max(2, Math.ceil(cfg.widthM / spacing));
  const nY = Math.max(2, Math.ceil(cfg.heightM / spacing));
  const spacingX = cfg.widthM / nX;
  const spacingY = cfg.heightM / nY;
  const overlap = 1 - spacing / footprintM;
  const centers: { x: number; y: number }[] = [];
  const rng = new Rng(cfg.seed + 101);
  for (let iy = 0; iy < nY; iy++) {
    for (let ix = 0; ix < nX; ix++) {
      centers.push({
        x: (ix + 0.5) * spacingX + rng.gaussian() * spacingX * 0.04,
        y: (iy + 0.5) * spacingY + rng.gaussian() * spacingY * 0.04,
      });
    }
  }
  return { centers, spacingX, spacingY, footprintM, overlap, photoSize };
}

function bilinearSample(field: Float32Array | Uint8Array, w: number, h: number, x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const xx0 = clamp(x0, 0, w - 1);
  const yy0 = clamp(y0, 0, h - 1);
  const a = field[yy0 * w + xx0];
  const b = field[yy0 * w + x1];
  const c = field[y1 * w + xx0];
  const d = field[y1 * w + x1];
  return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
}

/** 颜色模型(0-255),依据冰型与厚度 */
function iceBaseColor(type: IceType, thickness: number, snow: number, rng: Rng): [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  const grain = rng.gaussian();
  switch (type) {
    case IceType.BlackIce:
      // 黑冰:深蓝黑,透光,越厚越暗
      r = 28 + grain * 4;
      g = 42 + grain * 5;
      b = 58 + grain * 6 + clamp(thickness * 0.25, 0, 14);
      break;
    case IceType.WhiteIce:
      // 白冰:乳白偏灰
      r = 168 + grain * 9;
      g = 178 + grain * 9;
      b = 190 + grain * 10;
      break;
    case IceType.ThinIce:
      // 薄冰:发暗发湿,深灰蓝
      r = 44 + grain * 5;
      g = 54 + grain * 5;
      b = 62 + grain * 6;
      break;
    case IceType.Water:
      // 明水:近黑带蓝
      r = 12 + grain * 3;
      g = 22 + grain * 3;
      b = 32 + grain * 4;
      break;
    case IceType.PressureRidge:
      // 压力脊:碎冰堆叠,亮白夹杂蓝缝
      r = 198 + grain * 14;
      g = 210 + grain * 14;
      b = 222 + grain * 14;
      break;
    case IceType.Spring:
      r = 52 + grain * 6;
      g = 60 + grain * 6;
      b = 58 + grain * 6;
      break;
    case IceType.Inlet:
      r = 40 + grain * 5;
      g = 50 + grain * 5;
      b = 56 + grain * 6;
      break;
    default:
      r = 120;
      g = 130;
      b = 140;
  }
  // 雪覆盖:变白、降低对比;厚雪完全遮蔽
  if (snow > 0.3) {
    const cover = clamp(snow / 6, 0, 1); // 6cm 雪基本全覆盖
    const sr = 232 + grain * 7;
    const sg = 236 + grain * 7;
    const sb = 242 + grain * 8;
    r = r * (1 - cover) + sr * cover;
    g = g * (1 - cover) + sg * cover;
    b = b * (1 - cover) + sb * cover;
  }
  return [r, g, b];
}

function renderOne(gt: WorldGT, fp: PhotoFootprint, size: number, seed: number): AerialPhoto {
  const rng = new Rng(seed);
  const rgba = new Uint8ClampedArray(size * size * 4);
  const cos = Math.cos(-fp.heading);
  const sin = Math.sin(-fp.heading);
  const half = fp.footprintM / 2;
  const sampleWorld = (wx: number, wy: number, grainScale: number): [number, number, number] | null => {
    const gx = wx / gt.gsd;
    const gy = wy / gt.gsd;
    if (gx < 0 || gy < 0 || gx >= gt.widthPx - 1 || gy >= gt.heightPx - 1) return null;
    const thick = bilinearSample(gt.thicknessCm, gt.widthPx, gt.heightPx, gx, gy);
    const snow = bilinearSample(gt.snowDepthCm, gt.widthPx, gt.heightPx, gx, gy);
    const crackD = bilinearSample(gt.crackDark, gt.widthPx, gt.heightPx, gx, gy);
    const ti = gt.typeMap[clamp(Math.round(gy), 0, gt.heightPx - 1) * gt.widthPx + clamp(Math.round(gx), 0, gt.widthPx - 1)];
    let [r, g, b] = iceBaseColor(ti as IceType, thick, snow, rng);
    // 裂缝充水暗化;薄雪(<3cm)下暗水线仍可透显,厚雪才完全遮蔽
    if (crackD > 0 && snow < 3) {
      const visibility = snow < 1.5 ? 1 : (3 - snow) / 1.5;
      const k = 1 - crackD * 0.78 * visibility;
      r *= k;
      g *= k;
      b *= k * 0.95;
    }
    return [r * grainScale, g * grainScale, b * grainScale];
  };
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const oi = (py * size + px) * 4;
      let rr = 0;
      let gg = 0;
      let bb = 0;
      let validTaps = 0;
      // 2x2 超采样,消除与世界栅格拍频产生的摩尔网格
      for (const [ox, oy] of [
        [0.25, 0.25],
        [0.75, 0.25],
        [0.25, 0.75],
        [0.75, 0.75],
      ]) {
        const lx = ((px + ox) / size - 0.5) * fp.footprintM;
        const ly = ((py + oy) / size - 0.5) * fp.footprintM;
        const wx = fp.cx + lx * cos - ly * sin;
        const wy = fp.cy + lx * sin + ly * cos;
        const tap = sampleWorld(wx, wy, 1);
        if (tap) {
          rr += tap[0];
          gg += tap[1];
          bb += tap[2];
          validTaps++;
        }
      }
      if (!validTaps) {
        rgba[oi + 3] = 0;
        continue;
      }
      rr /= validTaps;
      gg /= validTaps;
      bb /= validTaps;
      // 曝光(每张照片略有差异)
      rr *= fp.exposure;
      gg *= fp.exposure;
      bb *= fp.exposure;
      // 轻度镜头暗角
      const nx = px / size - 0.5;
      const ny = py / size - 0.5;
      const vig = 1 - 0.1 * (nx * nx + ny * ny) * 4;
      rr *= vig;
      gg *= vig;
      bb *= vig;
      // 传感器噪声(超采样后噪声幅度降低)
      const ns = 3;
      rr += rng.gaussian() * ns;
      gg += rng.gaussian() * ns;
      bb += rng.gaussian() * ns;
      rgba[oi] = clamp(rr, 0, 255);
      rgba[oi + 1] = clamp(gg, 0, 255);
      rgba[oi + 2] = clamp(bb, 0, 255);
      rgba[oi + 3] = 255;
    }
  }
  // 世界坐标 = 中心 + R(heading) * 局部坐标
  const c = Math.cos(fp.heading);
  const s = Math.sin(fp.heading);
  const rot = (lx: number, ly: number) => ({ x: fp.cx + c * lx - s * ly, y: fp.cy + s * lx + c * ly });
  const corners = [rot(-half, -half), rot(half, -half), rot(half, half), rot(-half, half)];
  return {
    id: seed,
    rgba,
    width: size,
    height: size,
    cornersM: corners,
    cx: fp.cx,
    cy: fp.cy,
    footprintM: fp.footprintM,
    heading: fp.heading,
    exposure: fp.exposure,
  };
}

/** 生成整次任务的全部照片 */
export function renderMissionPhotos(gt: WorldGT, cfg: MissionConfig): AerialPhoto[] {
  const plan = planFlight(cfg);
  const rng = new Rng(cfg.seed + 777);
  const photos: AerialPhoto[] = [];
  plan.centers.forEach((c, idx) => {
    const fp: PhotoFootprint = {
      cx: c.x,
      cy: c.y,
      footprintM: plan.footprintM,
      heading: rng.gaussian() * 0.06, // 轻微航向抖动
      exposure: clamp(1 + rng.gaussian() * 0.07, 0.82, 1.18),
    };
    photos.push(renderOne(gt, fp, plan.photoSize, cfg.seed * 100003 + idx));
  });
  return photos;
}

export { planFlight as planFlightGrid };
