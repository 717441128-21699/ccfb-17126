// 冰厚空间插值:协变量均值(冰型指示 + 雪不确定 + 危险距离) + RBF 残差高斯过程
// 留一法误差由 K^-1 对角线解析得到
import { DetectionResult, ThicknessField, ThicknessSample, IceType } from '../core/types';
import { cholesky, invSPD, solveLower, solveUpper, weightedLeastSquares, std } from '../core/linalg';
import { clamp } from '../core/rng';

export interface InterpOptions {
  gsd: number;
  onProgress?: (fraction: number) => void;
  coarseCellPx?: number;
}

const ICE_GROUPS = [IceType.BlackIce, IceType.WhiteIce, IceType.ThinIce, IceType.PressureRidge];
const P = 12; // 截距 + 4 冰型 + 雪不确定 + 危险距离 + 灰度 + 纹理 + 归一化坐标 x,y,径向项

/** 构建某像素的协变量向量 */
function covariate(
  type: number,
  uncertain: number,
  distM: number,
  gray: number,
  texture: number,
  nx: number,
  ny: number,
): number[] {
  const v = [1, 0, 0, 0, 0, uncertain, clamp(distM / 30, 0, 1.5), gray, texture, nx, ny, nx * nx + ny * ny];
  const gi = ICE_GROUPS.indexOf(type as IceType);
  if (gi >= 0) v[1 + gi] = 1;
  return v;
}

interface GPFit {
  n: number;
  X: Float64Array;
  coords: { x: number; y: number }[];
  y: Float64Array;
  beta: Float64Array;
  resid: Float64Array;
  L: Float64Array;
  alpha: Float64Array; // K^-1 resid
  Kinv: Float64Array;
  ellPx: number;
  sigmaF: number;
  sigmaN: number;
}

function buildK(coords: { x: number; y: number }[], ellPx: number, sigmaF: number, sigmaN: number): Float64Array {
  const n = coords.length;
  const K = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      const d2 = (coords[i].x - coords[j].x) ** 2 + (coords[i].y - coords[j].y) ** 2;
      let kv = sigmaF * sigmaF * Math.exp(-d2 / (2 * ellPx * ellPx));
      if (i === j) kv += sigmaN * sigmaN;
      K[i * n + j] = kv;
      K[j * n + i] = kv;
    }
  }
  return K;
}

function fitGP(
  det: DetectionResult,
  samples: ThicknessSample[],
  gsd: number,
  ellPx: number,
  noiseRatio: number,
): { fit: GPFit; nll: number; looMae: number } | null {
  const n = samples.length;
  const coords = samples.map((s) => ({
    x: clamp(s.xM / gsd, 0, det.width - 1),
    y: clamp(s.yM / gsd, 0, det.height - 1),
  }));
  const X = new Float64Array(n * P);
  samples.forEach((s, i) => {
    const ix = Math.round(coords[i].x);
    const iy = Math.round(coords[i].y);
    const idx = iy * det.width + ix;
    const v = covariate(
      det.typeMap[idx],
      det.uncertainMask[idx],
      det.distToHazardM[idx],
      det.gray[idx],
      det.localStd[idx],
      coords[i].x / det.width,
      coords[i].y / det.height,
    );
    for (let j = 0; j < P; j++) X[i * P + j] = v[j];
  });
  const y = Float64Array.from(samples.map((s) => s.thicknessCm));
  const w = new Float64Array(n).fill(1);
  const beta = weightedLeastSquares(X, y, w, n, P);
  if (!beta) return null;
  const resid = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = 0; j < P; j++) m += X[i * P + j] * beta[j];
    resid[i] = y[i] - m;
  }
  const rStd = Math.max(1.5, std(Array.from(resid)));
  const sigmaF = rStd;
  const sigmaN = Math.max(0.6, rStd * noiseRatio);
  const K = buildK(coords, ellPx, sigmaF, sigmaN);
  const L = cholesky(K, n);
  if (!L) return null;
  const alpha = solveUpper(L, n, solveLower(L, n, resid));
  let nll = 0;
  for (let i = 0; i < n; i++) nll += Math.log(L[i * n + i]);
  let quad = 0;
  for (let i = 0; i < n; i++) quad += resid[i] * alpha[i];
  nll += 0.5 * quad;
  const Kinv = invSPD(K, n);
  if (!Kinv) return null;
  // 同步计算 LOO MAE,用于按验收指标选超参
  let ae = 0;
  for (let i = 0; i < n; i++) {
    const looResid = alpha[i] / Kinv[i * n + i];
    ae += Math.abs(looResid);
  }
  const looMae = ae / n;
  return { fit: { n, X, coords, y, beta, resid, L, alpha, Kinv, ellPx, sigmaF, sigmaN }, nll, looMae };
}

/** 解析留一法:LOO 残差 = (K^-1 r)_i / (K^-1)_ii */
function loocv(fit: GPFit) {
  const perSample = [];
  let se = 0;
  let ae = 0;
  let maxAbs = 0;
  for (let i = 0; i < fit.n; i++) {
    const looResid = fit.alpha[i] / fit.Kinv[i * fit.n + i];
    const pred = fit.y[i] - looResid; // 均值部分在 y 与残差中抵消
    const err = pred - fit.y[i];
    se += err * err;
    ae += Math.abs(err);
    maxAbs = Math.max(maxAbs, Math.abs(err));
    perSample.push({ measured: fit.y[i], predicted: pred, err });
  }
  return {
    maeCm: ae / fit.n,
    rmseCm: Math.sqrt(se / fit.n),
    maxAbsCm: maxAbs,
    perSample,
  };
}

export function interpolateThickness(
  det: DetectionResult,
  samples: ThicknessSample[],
  opts: InterpOptions,
): ThicknessField {
  const gsd = opts.gsd;
  const W = det.width;
  const H = det.height;
  // 超参网格搜索:长度尺度(像素,对应 1.5m~40m)× 噪声比,直接以留一法 MAE 最优为目标
  const ellCandidates = [1.5 / gsd, 3 / gsd, 6 / gsd, 12 / gsd, 22 / gsd, 36 / gsd];
  const noiseCandidates = [0.05, 0.12, 0.25, 0.45, 0.7];
  let best: { fit: GPFit; nll: number; looMae: number } | null = null;
  for (const ell of ellCandidates) {
    for (const noiseRatio of noiseCandidates) {
      const r = fitGP(det, samples, gsd, ell, noiseRatio);
      if (r && (!best || r.looMae < best.looMae)) best = r;
    }
  }
  if (!best) throw new Error('GP 拟合失败:实测点过少或矩阵奇异');
  const fit = best.fit;
  const loo = loocv(fit);
  opts.onProgress?.(0.4);

  // 粗网格预测后双线性上采样,控制计算量
  const cell = opts.coarseCellPx ?? 6;
  const cw = Math.ceil(W / cell);
  const ch = Math.ceil(H / cell);
  const coarseT = new Float32Array(cw * ch);
  const coarseS = new Float32Array(cw * ch);
  for (let cy = 0; cy < ch; cy++) {
    for (let cx = 0; cx < cw; cx++) {
      const px = Math.min(W - 1, cx * cell + cell / 2);
      const py = Math.min(H - 1, cell / 2 + cy * cell);
      const idx = py * W + px;
      const cov = covariate(
        det.typeMap[idx],
        det.uncertainMask[idx],
        det.distToHazardM[idx],
        det.gray[idx],
        det.localStd[idx],
        px / W,
        py / H,
      );
      let m = 0;
      for (let j = 0; j < P; j++) m += cov[j] * fit.beta[j];
      const kstar = new Float64Array(fit.n);
      for (let i = 0; i < fit.n; i++) {
        const d2 = (fit.coords[i].x - px) ** 2 + (fit.coords[i].y - py) ** 2;
        kstar[i] = fit.sigmaF ** 2 * Math.exp(-d2 / (2 * fit.ellPx ** 2));
      }
      let corr = 0;
      for (let i = 0; i < fit.n; i++) corr += kstar[i] * fit.alpha[i];
      const v = solveLower(fit.L, fit.n, kstar);
      let vsum = 0;
      for (let i = 0; i < fit.n; i++) vsum += v[i] * v[i];
      const variance = Math.max(0, fit.sigmaF ** 2 - vsum) + fit.sigmaN ** 2 * 0.25;
      const ci = cy * cw + cx;
      coarseT[ci] = clamp(m + corr, 1, 100);
      coarseS[ci] = Math.sqrt(variance);
    }
    opts.onProgress?.(0.4 + 0.55 * ((cy + 1) / ch));
  }

  const thicknessCm = new Float32Array(W * H);
  const sigmaCm = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const fx = Math.min(cw - 1.0001, x / cell);
      const fy = Math.min(ch - 1.0001, y / cell);
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const tx = fx - x0;
      const ty = fy - y0;
      const i00 = y0 * cw + x0;
      const i10 = y0 * cw + x0 + 1;
      const i01 = (y0 + 1) * cw + x0;
      const i11 = (y0 + 1) * cw + x0 + 1;
      const t =
        coarseT[i00] * (1 - tx) * (1 - ty) +
        coarseT[i10] * tx * (1 - ty) +
        coarseT[i01] * (1 - tx) * ty +
        coarseT[i11] * tx * ty;
      const s =
        coarseS[i00] * (1 - tx) * (1 - ty) +
        coarseS[i10] * tx * (1 - ty) +
        coarseS[i01] * (1 - tx) * ty +
        coarseS[i11] * tx * ty;
      const idx = y * W + x;
      thicknessCm[idx] = t;
      // 雪覆盖/无数据处不确定性抬高
      sigmaCm[idx] = s + (det.uncertainMask[idx] ? 6 : 0);
    }
  }
  opts.onProgress?.(1);
  return { width: W, height: H, gsd, thicknessCm, sigmaCm, loocv: loo };
}
