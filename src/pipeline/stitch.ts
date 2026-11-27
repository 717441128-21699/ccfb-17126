// 图像拼接:把每张航拍照片按位姿正向映射到统一世界栅格,羽化加权融合
import { AerialPhoto, Mosaic } from '../core/types';
import { clamp } from '../core/rng';

export interface StitchOptions {
  widthPx: number;
  heightPx: number;
  gsd: number;
  onProgress?: (fraction: number) => void;
}

export function stitchPhotos(photos: AerialPhoto[], opts: StitchOptions): Mosaic {
  const { widthPx: W, heightPx: H, gsd } = opts;
  const accR = new Float32Array(W * H);
  const accG = new Float32Array(W * H);
  const accB = new Float32Array(W * H);
  const accW = new Float32Array(W * H);
  const coverage = new Float32Array(W * H);

  for (let pi = 0; pi < photos.length; pi++) {
    const p = photos[pi];
    const c = Math.cos(p.heading);
    const s = Math.sin(p.heading);
    for (let py = 0; py < p.height; py++) {
      const ly = (py / p.height - 0.5) * p.footprintM;
      for (let px = 0; px < p.width; px++) {
        const lx = (px / p.width - 0.5) * p.footprintM;
        const wx = p.cx + c * lx - s * ly;
        const wy = p.cy + s * lx + c * ly;
        const fmx = wx / gsd;
        const fmy = wy / gsd;
        const oi = (py * p.width + px) * 4;
        if (p.rgba[oi + 3] === 0) continue;
        // 羽化权重:距照片边缘越远权重越高
        const ex = Math.min(px, p.width - 1 - px) / (p.width * 0.5);
        const ey = Math.min(py, p.height - 1 - py) / (p.height * 0.5);
        const edge = clamp(Math.min(ex, ey), 0, 1);
        const w = edge * edge;
        // 2x2 splat:把照片像素按面积分摊到相邻 4 个拼图格,消除规则空洞
        const x0 = Math.floor(fmx);
        const y0 = Math.floor(fmy);
        const tx = fmx - x0;
        const ty = fmy - y0;
        const r = p.rgba[oi] * p.exposure;
        const g = p.rgba[oi + 1] * p.exposure;
        const b = p.rgba[oi + 2] * p.exposure;
        for (let dy = 0; dy <= 1; dy++) {
          for (let dx = 0; dx <= 1; dx++) {
            const mx = x0 + dx;
            const my = y0 + dy;
            if (mx < 0 || my < 0 || mx >= W || my >= H) continue;
            const ww = w * (dx === 0 ? 1 - tx : tx) * (dy === 0 ? 1 - ty : ty);
            const mi = my * W + mx;
            accR[mi] += r * ww;
            accG[mi] += g * ww;
            accB[mi] += b * ww;
            accW[mi] += ww;
            coverage[mi] += ww;
          }
        }
      }
    }
    opts.onProgress?.((pi + 1) / photos.length);
  }

  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    if (accW[i] > 1e-6) {
      rgba[o] = clamp(accR[i] / accW[i], 0, 255);
      rgba[o + 1] = clamp(accG[i] / accW[i], 0, 255);
      rgba[o + 2] = clamp(accB[i] / accW[i], 0, 255);
      rgba[o + 3] = 255;
    } else {
      rgba[o] = 90;
      rgba[o + 1] = 90;
      rgba[o + 2] = 90;
      rgba[o + 3] = 0;
    }
  }
  return { width: W, height: H, gsd, rgba, coverage, photoCount: photos.length };
}

/** 从拼接图提取灰度(0-1) */
export function mosaicToGray(m: Mosaic): Float32Array {
  const gray = new Float32Array(m.width * m.height);
  for (let i = 0; i < m.width * m.height; i++) {
    const o = i * 4;
    gray[i] = (0.299 * m.rgba[o] + 0.587 * m.rgba[o + 1] + 0.114 * m.rgba[o + 2]) / 255;
  }
  return gray;
}
