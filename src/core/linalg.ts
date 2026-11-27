// 小型线性代数:Cholesky、最小二乘、三角求解(供 GP 插值使用)

/** Cholesky 分解 A = L L^T,A 为正定对称矩阵;失败返回 null */
export function cholesky(A: Float64Array, n: number): Float64Array | null {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = A[i * n + j];
      for (let k = 0; k < j; k++) sum -= L[i * n + k] * L[j * n + k];
      if (i === j) {
        if (sum <= 1e-10) return null;
        L[i * n + j] = Math.sqrt(sum);
      } else {
        L[i * n + j] = sum / L[j * n + j];
      }
    }
  }
  return L;
}

/** 解 L x = b(L 下三角) */
export function solveLower(L: Float64Array, n: number, b: Float64Array): Float64Array {
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = b[i];
    for (let j = 0; j < i; j++) sum -= L[i * n + j] * x[j];
    x[i] = sum / L[i * n + i];
  }
  return x;
}

/** 解 L^T x = b */
export function solveUpper(L: Float64Array, n: number, b: Float64Array): Float64Array {
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let sum = b[i];
    for (let j = i + 1; j < n; j++) sum -= L[j * n + i] * x[j];
    x[i] = sum / L[i * n + i];
  }
  return x;
}

/** 正定矩阵求逆(通过 Cholesky) */
export function invSPD(A: Float64Array, n: number): Float64Array | null {
  const L = cholesky(A, n);
  if (!L) return null;
  const inv = new Float64Array(n * n);
  const col = new Float64Array(n);
  for (let c = 0; c < n; c++) {
    col.fill(0);
    col[c] = 1;
    const y = solveLower(L, n, col);
    const x = solveUpper(L, n, y);
    for (let r = 0; r < n; r++) inv[r * n + c] = x[r];
  }
  return inv;
}

/**
 * 加权最小二乘 min ||W^(1/2)(X b - y)||^2,正规方程 (X'WX) b = X'Wy
 * X: n×p(行主序),返回系数 b
 */
export function weightedLeastSquares(
  X: Float64Array,
  y: Float64Array,
  w: Float64Array,
  n: number,
  p: number,
): Float64Array | null {
  const XtWX = new Float64Array(p * p);
  const XtWy = new Float64Array(p);
  for (let i = 0; i < n; i++) {
    const wi = w[i];
    for (let a = 0; a < p; a++) {
      const xa = X[i * p + a];
      XtWy[a] += wi * xa * y[i];
      for (let b = 0; b < p; b++) XtWX[a * p + b] += wi * xa * X[i * p + b];
    }
  }
  // 岭回归保证可逆
  const ridge = 1e-6;
  for (let a = 0; a < p; a++) XtWX[a * p + a] += ridge;
  const inv = invSPD(XtWX, p);
  if (!inv) return null;
  const beta = new Float64Array(p);
  for (let a = 0; a < p; a++) {
    let s = 0;
    for (let b = 0; b < p; b++) s += inv[a * p + b] * XtWy[b];
    beta[a] = s;
  }
  return beta;
}

export function mean(a: Float64Array | number[]): number {
  let s = 0;
  for (const v of a) s += v;
  return s / a.length;
}

export function std(a: Float64Array | number[]): number {
  const m = mean(a);
  let s = 0;
  for (const v of a) s += (v - m) * (v - m);
  return Math.sqrt(s / a.length);
}
