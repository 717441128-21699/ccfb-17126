// 面向裂缝的线追踪:在 Steger 响应脊线上沿切向生长,跨小间隙,只保留长路径

export interface TraceOptions {
  /** 响应阈值(种子点) */
  seedThr: number;
  /** 追踪过程中允许的最低响应 */
  trackThr: number;
  /** 各向异性最低要求 */
  minAnisotropy: number;
  /** 最小路径长度(像素) */
  minLengthPx: number;
  /** 允许跨越的最大间隙(像素) */
  maxGapPx: number;
}

/**
 * 基于方向响应的线追踪。
 * response: NMS 后的线强度;orientation: 线的法向(弧度);anisotropy: 各向异性比
 * 输出裂缝掩膜(追踪到的路径像素)。
 */
export function traceLines(
  response: Float32Array,
  orientation: Float32Array,
  anisotropy: Float32Array,
  w: number,
  h: number,
  opts: TraceOptions,
): Uint8Array {
  const N = w * h;
  const visited = new Uint8Array(N);
  const out = new Uint8Array(N);
  // 候选种子:响应从高到低处理
  const seeds: { i: number; r: number }[] = [];
  for (let i = 0; i < N; i++) {
    if (response[i] >= opts.seedThr && anisotropy[i] >= opts.minAnisotropy) {
      seeds.push({ i, r: response[i] });
    }
  }
  seeds.sort((a, b) => b.r - a.r);

  const neighborsAlong = (i: number): number[] => {
    // 线的切向 = 法向旋转 90°
    const nx = Math.cos(orientation[i]);
    const ny = Math.sin(orientation[i]);
    const tx = -ny;
    const ty = nx;
    const x = i % w;
    const y = (i / w) | 0;
    const res: number[] = [];
    for (const sign of [1, -1]) {
      for (let step = 1; step <= opts.maxGapPx + 1; step++) {
        const xx = Math.round(x + tx * step * sign);
        const yy = Math.round(y + ty * step * sign);
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) break;
        const ni = yy * w + xx;
        if (visited[ni]) break;
        if (response[ni] >= opts.trackThr && anisotropy[ni] >= opts.minAnisotropy * 0.8) {
          res.push(ni);
          break;
        }
      }
    }
    return res;
  };

  for (const seed of seeds) {
    if (visited[seed.i]) continue;
    // 双向生长收集路径
    const path: number[] = [seed.i];
    visited[seed.i] = 1;
    for (const sign of [1, -1]) {
      let cur = seed.i;
      let moved = true;
      let guard = 0;
      while (moved && guard++ < 4000) {
        moved = false;
        const nx = Math.cos(orientation[cur]);
        const ny = Math.sin(orientation[cur]);
        const tx = -ny;
        const ty = nx;
        const x = cur % w;
        const y = (cur / w) | 0;
        let best = -1;
        let bestR = opts.trackThr;
        for (let step = 1; step <= opts.maxGapPx + 1; step++) {
          const xx = Math.round(x + tx * step * sign);
          const yy = Math.round(y + ty * step * sign);
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) break;
          const ni = yy * w + xx;
          if (visited[ni]) break;
          if (response[ni] >= bestR && anisotropy[ni] >= opts.minAnisotropy * 0.8) {
            best = ni;
            bestR = response[ni];
          }
        }
        if (best >= 0) {
          path.push(best);
          visited[best] = 1;
          cur = best;
          moved = true;
        }
      }
    }
    if (path.length >= opts.minLengthPx) {
      for (const i of path) out[i] = 1;
    }
  }
  return out;
}
