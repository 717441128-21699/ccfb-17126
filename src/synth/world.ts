// 带真值的冰湖世界合成
import { CrackGT, CrackKind, IceType, MissionConfig, WorldGT } from '../core/types';
import { Rng, ValueNoise2D, clamp, lerp } from '../core/rng';

export interface GeneratedWorld {
  gt: WorldGT;
}

/** 依据任务配置生成一个完整冰湖世界 */
export function generateWorld(cfg: MissionConfig): GeneratedWorld {
  const widthPx = Math.round(cfg.widthM / cfg.gsd);
  const heightPx = Math.round(cfg.heightM / cfg.gsd);
  const n = widthPx * heightPx;
  const rng = new Rng(cfg.seed);
  const coarse = new ValueNoise2D(new Rng(cfg.seed * 7 + 13), 64, 64);
  const detail = new ValueNoise2D(new Rng(cfg.seed * 13 + 29), 128, 128);

  const typeMap = new Uint8Array(n);
  const thicknessCm = new Float32Array(n);
  const snowDepthCm = new Float32Array(n);
  const crackDark = new Float32Array(n);

  // ---------- 1. 基础冰厚场(物理合理:米级平滑渐变,岸边薄湖心厚),单位厘米 ----------
  // 真实湖冰厚度由水深/水温/累积冻融决定,是大尺度平滑场,相邻米级距离变化通常 <2cm
  const broad = new ValueNoise2D(new Rng(cfg.seed * 3 + 101), 8, 8);
  const gentle = new ValueNoise2D(new Rng(cfg.seed * 5 + 202), 16, 16);
  for (let y = 0; y < heightPx; y++) {
    for (let x = 0; x < widthPx; x++) {
      const i = y * widthPx + x;
      const nx = x / widthPx;
      const ny = y / heightPx;
      // 低频主趋势(变化尺度数十米)+ 很弱的中频扰动
      const b = broad.fbm(nx * 2.2 + 10, ny * 2.2 + 10, 3);
      const g = gentle.fbm(nx * 4 + 40, ny * 4 + 40, 2);
      // 湖中央冰厚,岸边偏薄
      const edge = Math.min(nx, 1 - nx, ny, 1 - ny); // 0 岸边 .. 0.5 中心
      const edgeFactor = 0.6 + 0.8 * clamp(edge * 2, 0, 1);
      let t = (30 + 34 * b + 4 * (g - 0.5)) * edgeFactor;
      thicknessCm[i] = clamp(t, 10, 80);
      // 黑冰/白冰:白冰对应气泡与雪混入,偏软
      const whiteScore = detail.fbm(nx * 9 + 80, ny * 9 + 80, 3);
      typeMap[i] = whiteScore > 0.52 ? IceType.WhiteIce : IceType.BlackIce;
    }
  }

  // ---------- 2. 雪深场(按雪况) ----------
  const snowNoise = new ValueNoise2D(new Rng(cfg.seed * 17 + 5), 96, 96);
  const regime = cfg.snowRegime;
  for (let y = 0; y < heightPx; y++) {
    for (let x = 0; x < widthPx; x++) {
      const i = y * widthPx + x;
      const nx = x / widthPx;
      const ny = y / heightPx;
      const s = snowNoise.fbm(nx * 7 + 120, ny * 7 + 120, 4);
      let depth = 0;
      if (regime === 'clear') {
        depth = s > 0.78 ? (s - 0.78) * 18 : 0; // 零星薄雪斑
      } else if (regime === 'patchy') {
        depth = s > 0.55 ? (s - 0.55) * 42 : 0; // 斑状积雪
      } else {
        depth = 1.5 + s * 22; // 全域厚雪,局部风吹雪变薄
        const wind = detail.fbm(nx * 16 + 200, ny * 16 + 200, 2);
        if (wind > 0.72) depth *= 0.25; // 风吹净的区域露出冰面
      }
      snowDepthCm[i] = depth;
    }
  }

  const holes: WorldGT['holes'] = [];
  const springs: WorldGT['springs'] = [];
  const inlets: WorldGT['inlets'] = [];

  // 在世界坐标中随机撒危险点,并栅格化
  const placeCircularHazard = (
    cxM: number,
    cyM: number,
    rM: number,
    kind: IceType,
    isOpenWater: boolean,
    thinning: number,
  ) => {
    const cx = cxM / cfg.gsd;
    const cy = cyM / cfg.gsd;
    const r = rM / cfg.gsd;
    const x0 = Math.max(0, Math.floor(cx - r - 2));
    const x1 = Math.min(widthPx - 1, Math.ceil(cx + r + 2));
    const y0 = Math.max(0, Math.floor(cy - r - 2));
    const y1 = Math.min(heightPx - 1, Math.ceil(cy + r + 2));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d > r + 1.5) continue;
        const i = y * widthPx + x;
        const falloff = clamp(1 - d / (r + 1.5), 0, 1);
        if (isOpenWater && d <= r) {
          typeMap[i] = IceType.Water;
          thicknessCm[i] = 0;
          snowDepthCm[i] = 0;
        } else {
          // 周边薄冰/暗湿环带
          if (typeMap[i] !== IceType.Water) typeMap[i] = kind;
          thicknessCm[i] = Math.max(2, thicknessCm[i] - thinning * falloff);
          if (kind === IceType.ThinIce) snowDepthCm[i] = Math.min(snowDepthCm[i], 0.4);
        }
      }
    }
  };

  // 冰窟窿(明水 + 周边薄冰环)
  const holeCount = rng.int(3, 5);
  for (let k = 0; k < holeCount; k++) {
    const cxM = rng.range(cfg.widthM * 0.12, cfg.widthM * 0.88);
    const cyM = rng.range(cfg.heightM * 0.12, cfg.heightM * 0.88);
    const rM = rng.range(0.7, 2.2);
    holes.push({ x: cxM, y: cyM, r: rM });
    placeCircularHazard(cxM, cyM, rM, IceType.Water, true, 0);
    placeCircularHazard(cxM, cyM, rM + rng.range(1.2, 2.6), IceType.ThinIce, false, 14);
  }
  // 泉眼
  const springCount = rng.int(2, 4);
  for (let k = 0; k < springCount; k++) {
    const cxM = rng.range(cfg.widthM * 0.1, cfg.widthM * 0.9);
    const cyM = rng.range(cfg.heightM * 0.1, cfg.heightM * 0.9);
    const rM = rng.range(1.0, 2.8);
    springs.push({ x: cxM, y: cyM, r: rM });
    placeCircularHazard(cxM, cyM, rM, IceType.Spring, false, 18);
  }
  // 进水口(贴着边界)
  const inletCount = rng.int(1, 2);
  for (let k = 0; k < inletCount; k++) {
    const side = rng.int(0, 3);
    let cxM = 0;
    let cyM = 0;
    const rM = rng.range(2.5, 4.5);
    if (side === 0) {
      cxM = rng.range(cfg.widthM * 0.2, cfg.widthM * 0.8);
      cyM = 1.5;
    } else if (side === 1) {
      cxM = rng.range(cfg.widthM * 0.2, cfg.widthM * 0.8);
      cyM = cfg.heightM - 1.5;
    } else if (side === 2) {
      cxM = 1.5;
      cyM = rng.range(cfg.heightM * 0.2, cfg.heightM * 0.8);
    } else {
      cxM = cfg.widthM - 1.5;
      cyM = rng.range(cfg.heightM * 0.2, cfg.heightM * 0.8);
    }
    inlets.push({ x: cxM, y: cyM, r: rM });
    placeCircularHazard(cxM, cyM, rM, IceType.Inlet, false, 22);
  }

  // ---------- 3. 裂缝 ----------
  const cracks: CrackGT[] = [];
  const carveCrack = (crack: CrackGT) => {
    const halfWPx = crack.width / 2 / cfg.gsd;
    const pts = crack.points;
    // 视觉水湿痕迹明显宽于物理缝:固定 ~0.5m 的暗化影响带(物理宽度真值仍为 crack.width)
    const influencePx = Math.max(halfWPx + 2.5, 0.5 / cfg.gsd);
    for (let s = 0; s < pts.length - 2; s += 2) {
      const ax = pts[s] / cfg.gsd;
      const ay = pts[s + 1] / cfg.gsd;
      const bx = pts[s + 2] / cfg.gsd;
      const by = pts[s + 3] / cfg.gsd;
      const segLen = Math.hypot(bx - ax, by - ay);
      const steps = Math.max(2, Math.ceil(segLen * 2));
      for (let st = 0; st <= steps; st++) {
        const t = st / steps;
        const cx = lerp(ax, bx, t);
        const cy = lerp(ay, by, t);
        const r = influencePx;
        const x0 = Math.max(0, Math.floor(cx - r));
        const x1 = Math.min(widthPx - 1, Math.ceil(cx + r));
        const y0 = Math.max(0, Math.floor(cy - r));
        const y1 = Math.min(heightPx - 1, Math.ceil(cy + r));
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const d = Math.hypot(x - cx, y - cy);
            if (d > influencePx) continue;
            const i = y * widthPx + x;
            if (crack.kind === CrackKind.Pressure) {
              typeMap[i] = IceType.PressureRidge;
              thicknessCm[i] = Math.max(3, thicknessCm[i] - 6);
            } else {
              // 热裂缝:缝内充水显著变暗,边缘水湿渐暗,附近冰略薄
              const dark = clamp(1 - d / influencePx, 0, 1);
              crackDark[i] = Math.max(crackDark[i], d <= halfWPx ? 0.85 : dark * 0.5);
              if (d <= halfWPx) {
                thicknessCm[i] = Math.max(2, thicknessCm[i] - 10);
                if (typeMap[i] === IceType.BlackIce || typeMap[i] === IceType.WhiteIce) {
                  typeMap[i] = IceType.ThinIce;
                }
              }
            }
          }
        }
      }
    }
  };

  // 热胀冷缩长裂缝:带抖动的随机游走,大致直线
  const thermalCount = rng.int(7, 10);
  for (let k = 0; k < thermalCount; k++) {
    const horizontal = rng.next() < 0.5;
    const start = rng.range(0.05, 0.95);
    const angle = rng.range(-0.25, 0.25) + (horizontal ? 0 : Math.PI / 2);
    const length = rng.range(cfg.widthM * 0.45, cfg.widthM * 0.95);
    const segs = rng.int(14, 22);
    const pts = new Float64Array((segs + 1) * 2);
    let px = horizontal ? cfg.widthM * 0.03 : start * cfg.widthM;
    let py = horizontal ? start * cfg.heightM : cfg.heightM * 0.03;
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    for (let s = 0; s <= segs; s++) {
      pts[s * 2] = clamp(px, 0, cfg.widthM);
      pts[s * 2 + 1] = clamp(py, 0, cfg.heightM);
      px += (dx * length) / segs + rng.gaussian() * 0.35;
      py += (dy * length) / segs + rng.gaussian() * 0.35;
    }
    // 宽度 3cm ~ 25cm 混合,保证部分 >5cm 也有少量细缝
    const width = rng.next() < 0.25 ? rng.range(0.03, 0.05) : rng.range(0.06, 0.25);
    const crack: CrackGT = { kind: CrackKind.Thermal, points: pts as unknown as Float64Array, width };
    cracks.push(crack);
    carveCrack(crack);
  }
  // 压力脊:折线更曲折,更宽
  const ridgeCount = rng.int(2, 3);
  for (let k = 0; k < ridgeCount; k++) {
    const segs = rng.int(8, 14);
    const pts = new Float64Array((segs + 1) * 2);
    let px = rng.range(cfg.widthM * 0.1, cfg.widthM * 0.9);
    let py = rng.range(cfg.heightM * 0.05, cfg.heightM * 0.2);
    let ang = rng.range(-0.6, 0.6) + Math.PI / 2;
    for (let s = 0; s <= segs; s++) {
      pts[s * 2] = clamp(px, 0, cfg.widthM);
      pts[s * 2 + 1] = clamp(py, 0, cfg.heightM);
      ang += rng.gaussian() * 0.35;
      const step = (cfg.heightM * 0.7) / segs;
      px += Math.cos(ang) * step;
      py += Math.sin(ang) * step;
    }
    const crack: CrackGT = {
      kind: CrackKind.Pressure,
      points: pts as unknown as Float64Array,
      width: rng.range(0.35, 0.9),
    };
    cracks.push(crack);
    carveCrack(crack);
  }

  const gt: WorldGT = {
    widthM: cfg.widthM,
    heightM: cfg.heightM,
    widthPx,
    heightPx,
    gsd: cfg.gsd,
    typeMap,
    thicknessCm,
    snowDepthCm,
    crackDark,
    cracks,
    holes,
    springs,
    inlets,
    seed: cfg.seed,
  };
  return { gt };
}
