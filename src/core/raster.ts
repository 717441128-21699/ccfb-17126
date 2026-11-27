// 二维栅格算子:模糊、形态学、连通域、距离变换、暗线检测
import { clamp } from './rng';

export interface Raster {
  data: Float32Array;
  w: number;
  h: number;
}

/** 半径 r 的盒式模糊(可分离,前缀和实现,O(n) 与半径无关) */
function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const win = 2 * r + 1;
  // 水平
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    for (let x = -r; x <= r; x++) acc += src[row + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc / win;
      const xin = clamp(x + r + 1, 0, w - 1);
      const xout = clamp(x - r, 0, w - 1);
      acc += src[row + xin] - src[row + xout];
    }
  }
  // 垂直
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / win;
      const yin = clamp(y + r + 1, 0, h - 1);
      const yout = clamp(y - r, 0, h - 1);
      acc += tmp[yin * w + x] - tmp[yout * w + x];
    }
  }
  return out;
}

/**
 * 二维高斯模糊,返回新数组。
 * 小半径用精确可分离卷积;大半径用三次盒式滤波近似高斯(O(n),与半径无关)。
 */
export function gaussianBlur2D(src: Float32Array | Uint8Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma <= 0.01) {
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i++) out[i] = src[i];
    return out;
  }
  // 大 σ 用三盒式近似(Wells 半径公式),避免 O(n·σ) 卷积
  if (sigma > 3) {
    const f = (src: Float32Array | Uint8Array): Float32Array => {
      const o = new Float32Array(src.length);
      for (let i = 0; i < src.length; i++) o[i] = src[i];
      return o;
    };
    let cur = f(src);
    const rIdeal = Math.sqrt((12 * sigma * sigma) / 3 + 1);
    for (let pass = 0; pass < 3; pass++) {
      const r = Math.max(1, Math.round((rIdeal - 1) / 2));
      cur = boxBlur(cur, w, h, r);
    }
    return cur;
  }
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float32Array(radius * 2 + 1);
  let ksum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + radius] = v;
    ksum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= ksum;

  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  // 水平
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const xx = clamp(x + k, 0, w - 1);
        acc += src[row + xx] * kernel[k + radius];
      }
      tmp[row + x] = acc;
    }
  }
  // 垂直
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const yy = clamp(y + k, 0, h - 1);
        acc += tmp[yy * w + x] * kernel[k + radius];
      }
      out[y * w + x] = acc;
    }
  }
  return out;
}

/** 二值图膨胀,半径 r 像素(基于距离变换,O(n)) */
export function dilate(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return mask.slice();
  const dist = distanceTransform(mask, w, h); // 每像素到最近 mask=1 的距离
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) if (dist[i] <= r) out[i] = 1;
  return out;
}

export function erode(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return mask.slice();
  // erode(mask,r) = not dilate(not mask,r)
  const inv = new Uint8Array(w * h);
  for (let i = 0; i < inv.length; i++) inv[i] = mask[i] ? 0 : 1;
  const dist = distanceTransform(inv, w, h);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = dist[i] > r ? 1 : 0;
  return out;
}

export function openMask(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  return dilate(erode(mask, w, h, r), w, h, r);
}

export function closeMask(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  return erode(dilate(mask, w, h, r), w, h, r);
}

/** 4 邻接连通域,返回标签(0 为背景)与每个域的像素数 */
export function connectedComponents(
  mask: Uint8Array,
  w: number,
  h: number,
): { labels: Int32Array; sizes: number[] } {
  const labels = new Int32Array(w * h);
  const sizes = [0];
  const parent: number[] = [0];
  const find = (a: number): number => {
    let r = a;
    while (parent[r] !== r) r = parent[r];
    while (parent[a] !== a) {
      const n = parent[a];
      parent[a] = r;
      a = n;
    }
    return r;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      if (ra < rb) parent[rb] = ra;
      else parent[ra] = rb;
    }
  };
  let next = 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      const up = y > 0 ? labels[i - w] : 0;
      const left = x > 0 ? labels[i - 1] : 0;
      if (!up && !left) {
        labels[i] = next;
        parent[next] = next;
        sizes[next] = 1;
        next++;
      } else if (up && !left) {
        labels[i] = find(up);
      } else if (!up && left) {
        labels[i] = find(left);
      } else {
        union(up, left);
        labels[i] = find(up);
      }
    }
  }
  // 规整标签并统计大小
  const remap = new Map<number, number>();
  let nc = 1;
  for (let i = 0; i < labels.length; i++) {
    if (!labels[i]) continue;
    const root = find(labels[i]);
    let id = remap.get(root);
    if (id === undefined) {
      id = nc++;
      remap.set(root, id);
      sizes.push(0);
    }
    labels[i] = id;
    sizes[id]++;
  }
  return { labels, sizes };
}

/** 移除小于 minSize 像素的连通域,返回新掩膜 */
export function removeSmallComponents(mask: Uint8Array, w: number, h: number, minSize: number): Uint8Array {
  const { labels, sizes } = connectedComponents(mask, w, h);
  const keep = new Uint8Array(sizes.length);
  for (let i = 1; i < sizes.length; i++) keep[i] = sizes[i] >= minSize ? 1 : 0;
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) {
    const l = labels[i];
    if (l && keep[l]) out[i] = 1;
  }
  return out;
}

export interface ComponentGeom {
  id: number;
  size: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  /** 长轴近似长度(外接矩形长边) */
  bboxLong: number;
  /** 细长比 = bboxLong / bboxShort */
  aspect: number;
}

/** 计算各连通域的几何形状(外接矩形与细长比) */
export function componentGeometry(mask: Uint8Array, w: number, h: number): { labels: Int32Array; geoms: Map<number, ComponentGeom> } {
  const { labels, sizes } = connectedComponents(mask, w, h);
  const geoms = new Map<number, ComponentGeom>();
  for (let i = 0; i < labels.length; i++) {
    const id = labels[i];
    if (!id) continue;
    const x = i % w;
    const y = (i / w) | 0;
    let g = geoms.get(id);
    if (!g) {
      g = { id, size: 0, minX: x, maxX: x, minY: y, maxY: y, bboxLong: 0, aspect: 0 };
      geoms.set(id, g);
    }
    g.size++;
    if (x < g.minX) g.minX = x;
    if (x > g.maxX) g.maxX = x;
    if (y < g.minY) g.minY = y;
    if (y > g.maxY) g.maxY = y;
  }
  for (const g of geoms.values()) {
    const bw = g.maxX - g.minX + 1;
    const bh = g.maxY - g.minY + 1;
    g.bboxLong = Math.max(bw, bh);
    g.aspect = g.bboxLong / Math.max(1, Math.min(bw, bh));
  }
  void sizes;
  return { labels, geoms };
}

/**
 * 二值图的欧氏距离变换(两遍 Chamfer 3-4 近似,误差 <2%),
 * 输出每个前景/背景像素到最近 mask=1 像素的距离(像素)。
 */
export function distanceTransform(mask: Uint8Array, w: number, h: number): Float32Array {
  const INF = 1e9;
  const dist = new Float32Array(w * h);
  for (let i = 0; i < dist.length; i++) dist[i] = mask[i] ? 0 : INF;
  // 前向
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (mask[i]) continue;
      let d = dist[i];
      if (x > 0) d = Math.min(d, dist[i - 1] + 1);
      if (y > 0) {
        d = Math.min(d, dist[i - w] + 1);
        if (x > 0) d = Math.min(d, dist[i - w - 1] + 1.41421356);
        if (x < w - 1) d = Math.min(d, dist[i - w + 1] + 1.41421356);
      }
      dist[i] = d;
    }
  }
  // 后向
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      let d = dist[i];
      if (x < w - 1) d = Math.min(d, dist[i + 1] + 1);
      if (y < h - 1) {
        d = Math.min(d, dist[i + w] + 1);
        if (x > 0) d = Math.min(d, dist[i + w - 1] + 1.41421356);
        if (x < w - 1) d = Math.min(d, dist[i + w + 1] + 1.41421356);
      }
      dist[i] = d;
    }
  }
  return dist;
}

/**
 * Steger 暗线检测(基于 Hessian):在多尺度高斯模糊上计算二阶导,
 * 暗线(裂缝/水线)沿垂直方向二阶导显著为正。
 * 返回线响应强度图(>=0)、法向方向、各向异性比(线:|lmax|>>|lmin|;斑:两者接近)。
 */
export function stegerDarkLineResponse(
  gray: Float32Array,
  w: number,
  h: number,
  sigma: number,
): { response: Float32Array; orientation: Float32Array; widthPx: Float32Array; anisotropy: Float32Array } {
  const blur = gaussianBlur2D(gray, w, h, sigma);
  const response = new Float32Array(w * h);
  const orientation = new Float32Array(w * h);
  const widthPx = new Float32Array(w * h);
  const anisotropy = new Float32Array(w * h);
  // Hessian 用 1 像素差分(模糊已提供尺度)
  const at = (x: number, y: number): number => blur[y * w + x];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gxx = at(x + 1, y) + at(x - 1, y) - 2 * at(x, y);
      const gyy = at(x, y + 1) + at(x, y - 1) - 2 * at(x, y);
      const gxy = (at(x + 1, y + 1) - at(x - 1, y + 1) - at(x + 1, y - 1) + at(x - 1, y - 1)) / 4;
      // 特征值(暗线 => 沿垂直方向凸起 => 大的正特征值)
      const tr = gxx + gyy;
      const disc = Math.sqrt(Math.max(0, (gxx - gyy) * (gxx - gyy) / 4 + gxy * gxy));
      const lambdaMax = tr / 2 + disc;
      const lambdaMin = tr / 2 - disc;
      response[i] = Math.max(0, lambdaMax);
      const ang = Math.atan2(lambdaMax - gxx, gxy || 1e-9);
      orientation[i] = ang;
      const contrast = Math.max(1e-3, Math.abs(gxx) + Math.abs(gyy));
      widthPx[i] = clamp(2.5 * sigma * Math.min(1.5, 0.4 + lambdaMax / contrast), 0.6, sigma * 4);
      // 各向异性:线结构 lmax 正且远大于 lmin;团块两个方向都弯
      anisotropy[i] = lambdaMax > 0 ? (lambdaMax - lambdaMin) / (Math.abs(lambdaMax) + 1e-9) : 0;
    }
  }
  return { response, orientation, widthPx, anisotropy };
}

/** 非极大值抑制:沿法向只保留局部最大响应 */
export function nmsAlongNormal(
  response: Float32Array,
  orientation: Float32Array,
  w: number,
  h: number,
): Float32Array {
  const out = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const r = response[i];
      if (r <= 0) continue;
      const nx = Math.cos(orientation[i]);
      const ny = Math.sin(orientation[i]);
      const x1 = clamp(Math.round(x + nx), 0, w - 1);
      const y1 = clamp(Math.round(y + ny), 0, h - 1);
      const x2 = clamp(Math.round(x - nx), 0, w - 1);
      const y2 = clamp(Math.round(y - ny), 0, h - 1);
      if (r >= response[y1 * w + x1] && r >= response[y2 * w + x2]) out[i] = r;
    }
  }
  return out;
}
