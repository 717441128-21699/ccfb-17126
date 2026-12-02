// 四个面板的 DOM 渲染函数（纯展示 + 回调），事件绑定在 main.ts。
import { FINGER_META, type AnalyzeResponse, type AssignedOnset, type AssignmentResult, type PracticeReport } from '../core/types';

export function fmtTime(t: number): string {
  return `${t.toFixed(2)}s`;
}

export function renderFingerLegend(el: HTMLElement): void {
  el.innerHTML = FINGER_META.map((m) =>
    `<span class="finger-legend-item"><i class="finger-swatch" style="background:${m.color}"></i>${m.name}</span>`).join('');
}

export function renderSegmentStats(el: HTMLElement, resp: AnalyzeResponse, workletUsed: boolean, fallbackReason?: string): void {
  const onsets = resp.assignment.onsets;
  const times = onsets.map((o) => o.time);
  const iois: number[] = [];
  for (let i = 1; i < times.length; i++) iois.push(times[i] - times[i - 1]);
  iois.sort((a, b) => a - b);
  const medIoi = iois[Math.floor(iois.length / 2)] ?? 0;
  const minIoi = iois[0] ?? 0;
  const maxIoi = iois[iois.length - 1] ?? 0;
  const dur = resp.report.duration;
  el.innerHTML = `
    <div class="stat"><div class="k">检测弹奏点</div><div class="v">${onsets.length}<span class="u"> 下</span></div></div>
    <div class="stat"><div class="k">中位间隔</div><div class="v">${Math.round(medIoi * 1000)}<span class="u"> ms</span></div></div>
    <div class="stat"><div class="k">最短 / 最长间隔</div><div class="v">${Math.round(minIoi * 1000)} / ${Math.round(maxIoi * 1000)}<span class="u"> ms</span></div></div>
    <div class="stat"><div class="k">平均速度</div><div class="v">${resp.report.avgStrikesPerSec.toFixed(1)}<span class="u"> 下/秒</span></div></div>
    <div class="stat"><div class="k">分析耗时（Worker 口径）</div><div class="v">${Math.round(resp.timings.totalMs)}<span class="u"> ms</span></div></div>
    <div class="stat"><div class="k">检测链路</div><div class="v" style="font-size:15px;line-height:1.5;padding-top:4px">${workletUsed ? 'AudioWorklet' : '主线程 DSP 回退'}${fallbackReason ? `<div class="small muted">${escapeHtml(fallbackReason.slice(0, 60))}</div>` : ''}</div></div>
    <div class="stat"><div class="k">录音时长</div><div class="v">${dur.toFixed(1)}<span class="u"> s</span></div></div>`;
}

export function renderOnsetTable(tbody: HTMLTableSectionElement, onsets: AssignedOnset[], onSeek: (t: number, id: number) => void): void {
  tbody.innerHTML = onsets.map((o) => `
    <tr data-id="${o.id}" data-time="${o.time}">
      <td class="num">${o.id + 1}</td>
      <td class="num">${o.time.toFixed(3)}</td>
      <td class="num">${o.strength.toFixed(2)}</td>
      <td class="num">${o.energy.toFixed(3)}</td>
      <td><button class="mini-btn" data-seek="${o.id}">定位</button></td>
    </tr>`).join('');
  tbody.querySelectorAll<HTMLTableRowElement>('tr').forEach((tr) => {
    tr.addEventListener('click', () => {
      const id = Number(tr.dataset.id);
      const t = Number(tr.dataset.time);
      onSeek(t, id);
    });
  });
}

export function renderSequenceStrip(el: HTMLElement, assignment: AssignmentResult, selectedId: number | null, onSelect: (id: number) => void): void {
  const parts: string[] = [];
  for (const run of assignment.runs) {
    if (run.index > 0) parts.push('<span class="chip boundary-sep" title="串间边界"></span>');
    // 用缺口把链补成完整槽位序列展示
    const gapByAfter = new Map<number, typeof run.gaps>();
    for (const g of run.gaps) {
      const key = g.afterOnsetId;
      if (!gapByAfter.has(key)) gapByAfter.set(key, []);
      gapByAfter.get(key)!.push(g);
    }
    for (const o of run.onsets) {
      parts.push(chipHtml(o, selectedId, onSelect));
      const gaps = gapByAfter.get(o.id);
      if (gaps) for (const g of gaps) {
        parts.push(`<span class="chip gap" title="漏指：${FINGER_META[g.finger].name} @ ${g.time.toFixed(2)}s">漏·${FINGER_META[g.finger].short}</span>`);
      }
    }
  }
  el.innerHTML = parts.join('');
  el.querySelectorAll<HTMLElement>('.chip[data-id]').forEach((c) => {
    c.addEventListener('click', () => onSelect(Number(c.dataset.id)));
  });
}

function chipHtml(o: AssignedOnset, selectedId: number | null, _onSelect: (id: number) => void): string {
  const m = FINGER_META[o.finger];
  const sel = o.id === selectedId ? ' selected' : '';
  return `<span class="chip${sel}" data-id="${o.id}" data-time="${o.time}" style="background:${m.color}" title="#${o.id + 1} ${m.name} @ ${o.time.toFixed(2)}s 置信${(o.confidence * 100).toFixed(0)}%">${m.short}</span>`;
}

export function renderRunList(el: HTMLElement, assignment: AssignmentResult): void {
  el.innerHTML = assignment.runs.map((r) => {
    const meta = FINGER_META[r.phaseFinger];
    const freq = r.stringFreq > 0 ? `${r.stringFreq.toFixed(0)}Hz` : '未知弦';
    return `<div class="run-card">
      <span><b>第 ${r.index + 1} 串</b></span>
      <span>时间 ${r.start.toFixed(1)}–${r.end.toFixed(1)}s</span>
      <span>槽间隔 τ≈${Math.round(r.tau * 1000)}ms（${(1 / r.tau).toFixed(1)} 槽/秒）</span>
      <span>起始相位：<b style="color:${meta.color}">${meta.name}</b></span>
      <span>弦：${freq}</span>
      <span>弹奏 ${r.onsets.length} 下 · 漏指 ${r.gaps.length} 处</span>
    </div>`;
  }).join('');
}

export function renderOnsetDetail(el: HTMLElement, o: AssignedOnset | null): void {
  if (!o) { el.innerHTML = '<span class="muted">点击上方任意色块或泳道圆点查看详情。</span>'; return; }
  const m = FINGER_META[o.finger];
  const f = o.features;
  el.innerHTML = `
    <div class="detail-grid">
      <div class="stat" style="border-top:3px solid ${m.color}"><div class="k">手指</div><div class="v" style="color:${m.color}">${m.name}</div></div>
      <div class="stat"><div class="k">时间</div><div class="v">${o.time.toFixed(3)}<span class="u"> s</span></div></div>
      <div class="stat"><div class="k">归属置信</div><div class="v">${(o.confidence * 100).toFixed(0)}<span class="u"> %</span></div></div>
      <div class="stat"><div class="k">估计基频</div><div class="v">${f && f.f0 > 0 ? f.f0.toFixed(1) : '—'}<span class="u"> Hz</span></div></div>
      <div class="stat"><div class="k">攻击力量</div><div class="v">${(f?.force ?? o.energy).toFixed(3)}</div></div>
      <div class="stat"><div class="k">起音强度</div><div class="v">${o.strength.toFixed(2)}</div></div>
    </div>`;
}

export function renderReportSummary(el: HTMLElement, r: PracticeReport, timingsMs: number): void {
  el.innerHTML = `
    <div class="stat"><div class="k">总弹奏点</div><div class="v">${r.totalOnsets}<span class="u"> 下</span></div></div>
    <div class="stat"><div class="k">平均速度</div><div class="v">${r.avgStrikesPerSec.toFixed(1)}<span class="u"> 下/秒</span></div></div>
    <div class="stat"><div class="k">速度趋势</div><div class="v" style="font-size:17px;color:${Math.abs(r.tempoTrend) < 0.06 ? 'var(--fg)' : r.tempoTrend > 0 ? '#9fe3c0' : '#f0d28a'}">${Math.abs(r.tempoTrend) < 0.06 ? '稳定' : `${r.tempoTrend > 0 ? '渐快' : '渐慢'} ${Math.round(Math.abs(r.tempoTrend) * 100)}%`}</div></div>
    <div class="stat"><div class="k">轮指串 / 换弦</div><div class="v">${r.totalRuns}<span class="u"> 串 · ${r.totalRuns - 1} 边界</span></div></div>
    <div class="stat"><div class="k">标记漏指</div><div class="v" style="color:${r.totalGaps ? '#f0d28a' : 'var(--ok)'}">${r.totalGaps}<span class="u"> 处</span></div></div>
    <div class="stat"><div class="k">端到端耗时</div><div class="v">${Math.round(timingsMs)}<span class="u"> ms</span></div></div>`;
}

export function renderSummaries(el: HTMLElement, r: PracticeReport): void {
  el.innerHTML = r.summaries.map((s) => `<p>${escapeHtml(s)}</p>`).join('');
}

function tagsHtml(tags: string[]): string {
  const label: Record<string, string> = { heavy: '偏重', light: '偏轻', slow: '偏慢', uneven: '不匀', steady: '均匀' };
  return tags.map((t) => `<span class="tag ${t}">${label[t] ?? t}</span>`).join(' ');
}

export function renderFingerCards(el: HTMLElement, r: PracticeReport): void {
  const maxForceDev = Math.max(10, ...r.fingerStats.map((s) => Math.abs(s.forceDeviationPct)));
  const maxTempoDev = Math.max(6, ...r.fingerStats.map((s) => Math.abs(s.tempoDeviationPct)));
  el.innerHTML = r.fingerStats.map((s) => {
    const m = FINGER_META[s.finger];
    const forceBar = 50 + (s.forceDeviationPct / maxForceDev) * 50; // 偏离映射到条宽
    const tempoBar = 50 + (s.tempoDeviationPct / maxTempoDev) * 50;
    return `<div class="finger-card" style="--fc:${m.color}">
      <h4><span class="finger-swatch" style="background:${m.color}"></span>${m.name}
        <span class="count">${s.count} 下 · ${tagsHtml(s.tags)}</span></h4>
      <div class="metric-row"><span>相对力量</span><span class="metric-bar"><i style="width:${Math.max(4, Math.min(100, forceBar))}%;background:${m.color}"></i></span><span class="metric-val">${s.forceDeviationPct >= 0 ? '+' : ''}${Math.round(s.forceDeviationPct)}%</span></div>
      <div class="metric-row"><span>落点间隔</span><span class="metric-bar"><i style="width:${Math.max(4, Math.min(100, tempoBar))}%;background:${m.color}"></i></span><span class="metric-val">${Math.round(s.meanLeadInterval * 1000)}ms</span></div>
      <div class="metric-row"><span>间隔变异</span><span class="metric-bar"><i style="width:${Math.min(100, s.intervalCv * 220)}%;background:${m.color}"></i></span><span class="metric-val">CV ${(s.intervalCv * 100).toFixed(0)}%</span></div>
      <div class="advice">${escapeHtml(s.advice)}</div>
    </div>`;
  }).join('');
}

export function renderEventLists(gapEl: HTMLElement, boundaryEl: HTMLElement, a: AssignmentResult): void {
  gapEl.innerHTML = a.gaps.length
    ? a.gaps.map((g) => `<li><span class="ev-time">${g.time.toFixed(2)}s</span><span class="ev-finger" style="color:${FINGER_META[g.finger].color}">漏·${FINGER_META[g.finger].name}</span><span>第 ${g.runIndex + 1} 串 · 跳过 ${g.missingSlots} 槽</span></li>`).join('')
    : '<li>未发现漏指，轮换链完整。</li>';
  boundaryEl.innerHTML = a.boundaries.length
    ? a.boundaries.map((b) => `<li><span class="ev-time">${b.time.toFixed(2)}s</span><span>${b.stringChanged ? '换弦' : '停顿分段'}</span><span class="muted">间隔 ${(b.gapSeconds * 1000).toFixed(0)}ms</span></li>`).join('')
    : '<li>只有一串轮指，无串间边界。</li>';
}

export function buildReportText(r: PracticeReport, a: AssignmentResult, fileName: string): string {
  const lines: string[] = [];
  lines.push(`琵琶轮指练习报告 · ${fileName}`);
  lines.push(`时长 ${r.duration.toFixed(1)}s，识别 ${r.totalOnsets} 下，平均 ${r.avgStrikesPerSec.toFixed(1)} 下/秒。`);
  lines.push('');
  lines.push('总体结论：');
  for (const s of r.summaries) lines.push(`- ${s}`);
  lines.push('');
  lines.push('各手指：');
  for (const s of r.fingerStats) {
    lines.push(`- ${FINGER_META[s.finger].name}：${s.count} 下，力量偏差 ${s.forceDeviationPct >= 0 ? '+' : ''}${Math.round(s.forceDeviationPct)}%，平均落点间隔 ${Math.round(s.meanLeadInterval * 1000)}ms（偏差 ${s.tempoDeviationPct >= 0 ? '+' : ''}${Math.round(s.tempoDeviationPct)}%），间隔CV ${(s.intervalCv * 100).toFixed(0)}%。${s.advice}`);
  }
  lines.push('');
  lines.push(`漏指 ${a.gaps.length} 处：` + a.gaps.map((g) => `${g.time.toFixed(2)}s ${FINGER_META[g.finger].name}`).join('；'));
  lines.push(`换弦/分段边界 ${a.boundaries.length} 处。`);
  return lines.join('\n');
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
