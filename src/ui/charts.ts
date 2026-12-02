// 纯 Canvas 图表：波形+起音标记、五指泳道、速度曲线。无第三方依赖。
import { FINGER_META, type AssignmentResult, type TempoPoint } from '../core/types';

export interface CanvasFit {
  ctx: CanvasRenderingContext2D;
  w: number; // CSS 像素宽
  h: number; // CSS 像素高
  dpr: number;
}

/** 按容器宽度与期望 CSS 高度设置画布（处理 devicePixelRatio）。 */
export function fitCanvas(canvas: HTMLCanvasElement, heightCss: number, widthCss?: number): CanvasFit {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(200, Math.floor(widthCss ?? canvas.clientWidth ?? canvas.parentElement?.clientWidth ?? 800));
  const h = heightCss;
  canvas.style.height = `${h}px`;
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h, dpr };
}

function timeToX(t: number, duration: number, w: number, pad = 0): number {
  return pad + (duration > 0 ? (t / duration) * (w - pad * 2) : 0);
}

export interface WaveDrawOptions {
  pcm: Float32Array;
  sampleRate: number;
  duration: number;
  onsetTimes: number[];
  strongTimes?: number[];
  selectedTime?: number | null;
  playTime?: number | null;
  pxPerSec: number;
}

/** 绘制宽幅波形（按 pxPerSec 决定画布宽度，外层滚动）与起音标记。返回画布宽度。 */
export function drawWaveform(canvas: HTMLCanvasElement, o: WaveDrawOptions): number {
  const widthCss = Math.max(canvas.parentElement?.clientWidth ?? 900, o.duration * o.pxPerSec + 40);
  const { ctx, w, h } = fitCanvas(canvas, 150, widthCss);
  canvas.style.width = `${w}px`;
  const mid = h / 2;
  // 背景网格
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#100d0b';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(255,255,255,0.05)';
  ctx.lineWidth = 1;
  for (let s = 0; s <= o.duration; s += 1) {
    const x = s * o.pxPerSec + 20;
    if (x > w) break;
    ctx.beginPath(); ctx.moveTo(x, 8); ctx.lineTo(x, h - 8); ctx.stroke();
    if (o.pxPerSec >= 60) {
      ctx.fillStyle = 'rgba(185,168,148,0.55)';
      ctx.font = '10px sans-serif';
      ctx.fillText(`${s}s`, x + 3, h - 12);
    }
  }
  // 波形 min/max 柱
  const samplesPerPx = Math.max(1, Math.floor(o.sampleRate / o.pxPerSec));
  ctx.strokeStyle = 'rgba(224,164,88,0.85)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x < w; x++) {
    const start = Math.floor(x * samplesPerPx);
    const end = Math.min(o.pcm.length, start + samplesPerPx);
    let mn = 0; let mx = 0;
    for (let i = start; i < end; i += 2) {
      const v = o.pcm[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    const y1 = mid + mn * (h * 0.42);
    const y2 = mid + mx * (h * 0.42);
    ctx.moveTo(x + 0.5, y1);
    ctx.lineTo(x + 0.5, y2);
  }
  ctx.stroke();
  // 起音标记
  const strong = new Set(o.strongTimes ?? []);
  for (const t of o.onsetTimes) {
    const x = t * o.pxPerSec + 20;
    if (x < 0 || x > w) continue;
    const isStrong = strong.has(t);
    ctx.strokeStyle = isStrong ? 'rgba(224,93,93,0.95)' : 'rgba(224,164,88,0.75)';
    ctx.lineWidth = isStrong ? 2 : 1.2;
    ctx.beginPath(); ctx.moveTo(x, 6); ctx.lineTo(x, h - 6); ctx.stroke();
    ctx.fillStyle = isStrong ? '#e05d5d' : '#e0a458';
    ctx.beginPath(); ctx.arc(x, 8, isStrong ? 3.2 : 2.4, 0, Math.PI * 2); ctx.fill();
  }
  if (o.selectedTime != null) {
    const x = o.selectedTime * o.pxPerSec + 20;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(x, 4); ctx.lineTo(x, h - 4); ctx.stroke();
    ctx.setLineDash([]);
  }
  if (o.playTime != null) {
    const x = o.playTime * o.pxPerSec + 20;
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  }
  return w;
}

export interface LaneDot { x: number; y: number; r: number; id: number; time: number; finger: number; }
export interface LaneGap { x: number; y: number; time: number; finger: number; }
export interface LaneLayout { dots: LaneDot[]; gaps: LaneGap[]; rowH: number; padL: number; }

/** 画布 → 最近一次泳道布局（供点击命中）。 */
export const laneLayouts = new WeakMap<HTMLCanvasElement, LaneLayout>();

/** 五指泳道图。返回命中布局。 */
export function drawLanes(canvas: HTMLCanvasElement, assignment: AssignmentResult, selectedId?: number | null): LaneLayout {
  const { ctx, w, h } = fitCanvas(canvas, 300);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#100d0b';
  ctx.fillRect(0, 0, w, h);
  const padL = 46;
  const padR = 16;
  const top = 14;
  const rowH = (h - top - 10) / 5;
  const duration = Math.max(1, assignment.onsets[assignment.onsets.length - 1]?.time ?? 0);
  const xOf = (t: number) => padL + (t / duration) * (w - padL - padR);
  const yOf = (f: number) => top + rowH * f + rowH / 2;
  // 泳道只用单字标签（无名指取“名”，全名见顶部图例）
  const laneShort = ['食', '中', '名', '小', '拇'];

  // 行背景与标签
  for (let f = 0; f < 5; f++) {
    const meta = FINGER_META[f];
    const y = top + rowH * f;
    ctx.fillStyle = f % 2 === 0 ? 'rgba(255,255,255,0.025)' : 'rgba(255,255,255,0.01)';
    ctx.fillRect(0, y, w, rowH);
    ctx.textBaseline = 'middle';
    ctx.fillStyle = meta.color;
    ctx.font = 'bold 15px sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(laneShort[f], padL - 10, y + rowH / 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.beginPath(); ctx.moveTo(0, y + rowH); ctx.lineTo(w, y + rowH); ctx.stroke();
  }
  ctx.textAlign = 'left';
  // 时间刻度
  ctx.fillStyle = 'rgba(185,168,148,0.5)';
  ctx.font = '10px sans-serif';
  for (let s = 0; s <= duration; s += Math.max(1, Math.round(duration / 8))) {
    const x = xOf(s);
    ctx.fillText(`${s.toFixed(0)}s`, x - 8, h - 3);
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, h - 14); ctx.stroke();
  }

  const dots: LaneDot[] = [];
  const forces = assignment.onsets.map((o) => o.features?.force ?? o.energy ?? 0);
  const fMax = Math.max(1e-6, ...forces);
  for (const o of assignment.onsets) {
    const x = xOf(o.time);
    const y = yOf(o.finger);
    const forceNorm = (o.features?.force ?? o.energy ?? 0) / fMax;
    const r = 4 + forceNorm * 7;
    const color = FINGER_META[o.finger].color;
    ctx.globalAlpha = selectedId != null && o.id !== selectedId ? 0.35 : 0.92;
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
    ctx.globalAlpha = 1;
    if (o.id === selectedId) {
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, r + 3, 0, Math.PI * 2); ctx.stroke();
    }
    dots.push({ x, y, r, id: o.id, time: o.time, finger: o.finger });
  }
  // 漏指缺口：空心菱形
  const gaps: LaneGap[] = [];
  for (const g of assignment.gaps) {
    const x = xOf(g.time);
    const y = yOf(g.finger);
    const color = FINGER_META[g.finger].color;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    const r = 7;
    ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y); ctx.closePath();
    ctx.stroke();
    ctx.setLineDash([]);
    gaps.push({ x, y, time: g.time, finger: g.finger });
  }
  // 边界竖线
  for (const b of assignment.boundaries) {
    const x = xOf(b.time);
    ctx.strokeStyle = b.stringChanged ? 'rgba(167,139,250,0.8)' : 'rgba(224,164,88,0.6)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, h - 14); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = b.stringChanged ? '#c9b8f0' : '#e0a458';
    ctx.font = '10px sans-serif';
    ctx.fillText(b.stringChanged ? '换弦' : '分段', x + 4, top + 10);
  }
  laneLayouts.set(canvas, { dots, gaps, rowH, padL });
  return { dots, gaps, rowH, padL };
}

/** 速度曲线（每秒槽位数）。 */
export function drawTempo(canvas: HTMLCanvasElement, curve: TempoPoint[], trend: number): void {
  const { ctx, w, h } = fitCanvas(canvas, 190);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#100d0b'; ctx.fillRect(0, 0, w, h);
  const padL = 44; const padR = 14; const padT = 16; const padB = 26;
  const plotW = w - padL - padR; const plotH = h - padT - padB;
  if (curve.length < 2) return;
  const tMax = curve[curve.length - 1].time || 1;
  const rates = curve.map((p) => p.slotsPerSec);
  let rMin = Math.min(...rates); let rMax = Math.max(...rates);
  if (rMax - rMin < 1) { rMin -= 0.5; rMax += 0.5; }
  const xOf = (t: number) => padL + (t / tMax) * plotW;
  const yOf = (r: number) => padT + (1 - (r - rMin) / (rMax - rMin)) * plotH;
  // 网格 + y 轴标签
  ctx.strokeStyle = 'rgba(255,255,255,0.07)'; ctx.fillStyle = 'rgba(185,168,148,0.7)'; ctx.font = '11px sans-serif';
  for (let i = 0; i <= 4; i++) {
    const r = rMin + (rMax - rMin) * i / 4;
    const y = yOf(r);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.textAlign = 'right'; ctx.fillText(r.toFixed(1), padL - 8, y + 4);
  }
  ctx.textAlign = 'center';
  for (let s = 0; s <= tMax; s += Math.max(1, Math.round(tMax / 6))) {
    ctx.fillText(`${s.toFixed(0)}s`, xOf(s), h - 8);
  }
  // 面积 + 线
  const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
  grad.addColorStop(0, 'rgba(224,164,88,0.35)');
  grad.addColorStop(1, 'rgba(224,164,88,0.02)');
  ctx.beginPath();
  ctx.moveTo(xOf(curve[0].time), yOf(curve[0].slotsPerSec));
  for (const p of curve) ctx.lineTo(xOf(p.time), yOf(p.slotsPerSec));
  ctx.lineTo(xOf(curve[curve.length - 1].time), padT + plotH);
  ctx.lineTo(xOf(curve[0].time), padT + plotH);
  ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
  ctx.beginPath();
  curve.forEach((p, i) => { const x = xOf(p.time); const y = yOf(p.slotsPerSec); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.strokeStyle = '#e0a458'; ctx.lineWidth = 2; ctx.stroke();
  // 趋势标注
  ctx.fillStyle = Math.abs(trend) < 0.06 ? '#b9a894' : trend > 0 ? '#9fe3c0' : '#f0d28a';
  ctx.font = 'bold 13px sans-serif'; ctx.textAlign = 'left';
  ctx.fillText(Math.abs(trend) < 0.06 ? '速度平稳' : trend > 0 ? `渐快 +${Math.round(trend * 100)}%` : `渐慢 ${Math.round(trend * 100)}%`, padL + 8, padT + 16);
}
