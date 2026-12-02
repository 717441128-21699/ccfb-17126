// 琵琶轮指教练 · 应用入口：四块页面的状态编排与事件绑定。
import './styles.css';
import {
  decodeAudioFile,
  pcmToAudioBuffer,
  bufferToMono,
  detectOnsetsInWorklet,
  BufferPlayer,
  type LoadedAudio,
} from './audio/engine';
import { FingerWorkerClient } from './finger/worker-client';
import type { AnalyzeResponse, AssignedOnset } from './core/types';
import { buildDemoSpec, generateRecording, type RecordingTruth } from './synth/pipaSynth';
import { drawWaveform, drawLanes, drawTempo, laneLayouts } from './ui/charts';
import {
  renderFingerLegend,
  renderSegmentStats,
  renderOnsetTable,
  renderSequenceStrip,
  renderRunList,
  renderOnsetDetail,
  renderReportSummary,
  renderSummaries,
  renderFingerCards,
  renderEventLists,
  buildReportText,
  escapeHtml,
} from './ui/views';

type TabId = 'import' | 'segment' | 'assign' | 'report';

interface AppState {
  audio: LoadedAudio | null;
  resp: AnalyzeResponse | null;
  workletUsed: boolean;
  fallbackReason?: string;
  demoTruth: RecordingTruth | null;
  selectedId: number | null;
  zoom: number;
  tab: TabId;
  busy: boolean;
}

const state: AppState = {
  audio: null,
  resp: null,
  workletUsed: false,
  demoTruth: null,
  selectedId: null,
  zoom: 2,
  tab: 'import',
  busy: false,
};

const player = new BufferPlayer();
const worker = new FingerWorkerClient();
let audioCtx: AudioContext | null = null;
function getCtx(): AudioContext {
  if (!audioCtx) audioCtx = new AudioContext();
  if (audioCtx.state === 'suspended') void audioCtx.resume();
  return audioCtx;
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('.tab'));
const panels: Record<TabId, HTMLElement> = {
  import: $('panel-import'),
  segment: $('panel-segment'),
  assign: $('panel-assign'),
  report: $('panel-report'),
};

function toast(msg: string, ms = 2600): void {
  let el = document.querySelector<HTMLDivElement>('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.classList.add('show');
  window.setTimeout(() => el?.classList.remove('show'), ms);
}

function setProgress(pct: number, text: string): void {
  $('progress').hidden = false;
  $('progress-fill').style.width = `${pct}%`;
  $('progress-text').textContent = text;
}
function hideProgress(): void { $('progress').hidden = true; }
function showError(msg: string): void {
  const box = $('error-box');
  box.hidden = false;
  box.textContent = msg;
}
function clearError(): void { $('error-box').hidden = true; $('error-box').textContent = ''; }

function switchTab(tab: TabId): void {
  state.tab = tab;
  for (const t of tabs) {
    const active = t.dataset.tab === tab;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  for (const [id, panel] of Object.entries(panels) as [TabId, HTMLElement][]) {
    panel.hidden = id !== tab;
    panel.classList.toggle('active', id === tab);
  }
  if (tab === 'segment') drawWaveChart();
  if (tab === 'assign') drawLaneChart();
  if (tab === 'report') drawTempoChart();
}

tabs.forEach((t) => t.addEventListener('click', () => {
  if (t.disabled) return;
  switchTab(t.dataset.tab as TabId);
}));

function enableTabs(): void {
  for (const t of tabs) if (t.dataset.tab !== 'import') t.disabled = false;
}

// ---------- 导入 ----------
const fileInput = $<HTMLInputElement>('file-input');
const dropzone = $('dropzone');
$('pick-file-btn').addEventListener('click', () => fileInput.click());
dropzone.addEventListener('click', (e) => { if ((e.target as HTMLElement).tagName !== 'INPUT') fileInput.click(); });
dropzone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') fileInput.click(); });
fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  if (f) void handleFile(f);
  fileInput.value = '';
});
for (const ev of ['dragenter', 'dragover']) dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add('drag'); });
for (const ev of ['dragleave', 'drop']) dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.remove('drag'); });
dropzone.addEventListener('drop', (e) => {
  const f = (e as DragEvent).dataTransfer?.files?.[0];
  if (f) void handleFile(f);
});

$('demo-btn').addEventListener('click', () => { void loadDemo(); });
$('gen-corpus-hint').addEventListener('click', () => { void loadPublicSample('corpus/sample-fast40.wav', '测试集极速案例（40ms + 漏指 + 换弦）'); });

async function loadPublicSample(url: string, label: string): Promise<void> {
  try {
    setProgress(10, `正在载入 ${label}…`);
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`样本文件加载失败（${resp.status}）`);
    const arr = await resp.arrayBuffer();
    const ctx = getCtx();
    const buffer = await ctx.decodeAudioData(arr);
    const audio = bufferToMono(buffer, label);
    await handleAudio(audio, null);
  } catch (e) {
    hideProgress();
    showError(`载入内置语料样本失败：${(e as Error).message}\n可改用“选择录音文件”，从 test-fixtures/corpus/test/ 挑选 WAV。`);
  }
}

async function handleFile(file: File): Promise<void> {
  clearError();
  try {
    setProgress(8, `解码 ${file.name}…`);
    const ctx = getCtx();
    const audio = await decodeAudioFile(file, ctx);
    await handleAudio(audio, null);
  } catch (e) {
    hideProgress();
    showError(`音频解码失败：${(e as Error).message}\n请换用 WAV/MP3/M4A 等浏览器支持的格式。`);
  }
}

async function loadDemo(): Promise<void> {
  clearError();
  if (state.busy) return;
  try {
    setProgress(12, '正在合成内置示例轮指（含五指差异、漏指与换弦）…');
    await new Promise((r) => setTimeout(r, 30));
    const spec = buildDemoSpec();
    const rec = generateRecording(spec);
    const ctx = getCtx();
    const audio = pcmToAudioBuffer(ctx, rec.samples, rec.sampleRate, '内置合成示例');
    await handleAudio(audio, rec.truth);
  } catch (e) {
    hideProgress();
    showError(`内置示例生成失败：${(e as Error).message}`);
  }
}

async function handleAudio(audio: LoadedAudio, demoTruth: RecordingTruth | null): Promise<void> {
  if (state.busy) return;
  state.busy = true;
  state.audio = audio;
  state.demoTruth = demoTruth;
  state.selectedId = null;
  player.load(audio.buffer);
  $('file-meta').hidden = false;
  $('file-meta').innerHTML = `📄 <b>${escapeHtml(audio.name)}</b> · ${audio.sampleRate} Hz · ${audio.duration.toFixed(1)}s · 单声道分析`;
  const truthBox = $('demo-truth');
  if (demoTruth) {
    truthBox.hidden = false;
    const miss = demoTruth.missing.map((m) => `${m.expectedTime.toFixed(2)}s ${FINGER_NAME(m.finger)}`).join('；');
    truthBox.innerHTML = `✅ 内置示例带真值答案：${demoTruth.strikes.length} 下弹奏，注入漏指 ${demoTruth.missing.length} 处（${miss}），${demoTruth.boundaries.length} 次换弦/分段。分析结果可与该答案对照。`;
  } else {
    truthBox.hidden = true;
  }

  try {
    setProgress(30, 'AudioWorklet 线程检测起音点（能量突变 + 频谱变化）…');
    $('engine-badge').textContent = '检测引擎：AudioWorklet 运行中';
    $('engine-badge').className = 'badge';
    const det = await detectOnsetsInWorklet(audio.pcm, audio.sampleRate);
    state.workletUsed = det.usedWorklet;
    state.fallbackReason = det.fallbackReason;
    $('engine-badge').textContent = det.usedWorklet ? '检测引擎：AudioWorklet ✓' : '检测引擎：主线程回退';
    $('engine-badge').className = `badge ${det.usedWorklet ? 'live' : 'warn'}`;

    setProgress(62, `已切出 ${det.onsets.length} 个起音点，Web Worker 正在整串推断五指归属…`);
    // 传一份 PCM 副本给 Worker 并转移，保留主线程 audio.pcm 供波形绘制
    const pcmCopy = audio.pcm.slice();
    const resp = await worker.analyze(
      { samples: pcmCopy, sampleRate: audio.sampleRate, onsets: det.onsets },
      [pcmCopy.buffer],
    );
    state.resp = resp;
    setProgress(100, `分析完成：${resp.assignment.onsets.length} 下，漏指 ${resp.assignment.gaps.length} 处。`);
    renderAll();
    enableTabs();
    window.setTimeout(hideProgress, 500);
    switchTab('segment');
    toast(`分析完成：${resp.assignment.onsets.length} 下弹奏，归属严格正确率见报告`);
    $('footer-timing').textContent = `Worker 耗时 ${Math.round(resp.timings.totalMs)}ms · 检测 ${Math.round(resp.timings.detectMs)}ms / 归属 ${Math.round(resp.timings.assignMs)}ms`;
  } catch (e) {
    hideProgress();
    showError(`分析失败：${(e as Error).message}`);
    $('engine-badge').textContent = '检测引擎：出错';
    $('engine-badge').className = 'badge warn';
  } finally {
    state.busy = false;
  }
}

function FINGER_NAME(f: number): string {
  return ['食指', '中指', '无名指', '小指', '拇指'][f] ?? `指${f}`;
}

// ---------- 渲染 ----------
function renderAll(): void {
  const resp = state.resp!;
  renderFingerLegend($('finger-legend'));
  renderSegmentStats($('segment-stats'), resp, state.workletUsed, state.fallbackReason);
  renderOnsetTable(document.querySelector<HTMLTableSectionElement>('#onset-table tbody')!, resp.assignment.onsets, (t, id) => selectOnset(id, t, false));
  renderSequenceStrip($('sequence-strip'), resp.assignment, state.selectedId, (id) => selectOnset(id, undefined, true));
  renderRunList($('run-list'), resp.assignment);
  renderOnsetDetail($('onset-detail'), null);
  renderReportSummary($('report-summary'), resp.report, resp.timings.totalMs);
  renderSummaries($('report-summaries'), resp.report);
  renderFingerCards($('finger-cards'), resp.report);
  renderEventLists($('gap-list'), $('boundary-list'), resp.assignment);
  $('gap-count').textContent = String(resp.assignment.gaps.length);
  $('boundary-count').textContent = String(resp.assignment.boundaries.length);
  drawWaveChart();
  drawLaneChart();
  drawTempoChart();
}

function wavePxPerSec(): number {
  const scroll = $('wave-scroll');
  const dur = Math.max(0.1, state.audio?.duration ?? 1);
  const fit = Math.max(56, (scroll.clientWidth - 40) / dur);
  return fit * (state.zoom / 2); // zoom=2（默认）恰好适配容器宽度
}

function drawWaveChart(): void {
  if (!state.audio || !state.resp) return;
  const pxPerSec = wavePxPerSec();
  const times = state.resp.assignment.onsets.map((o) => o.time);
  const strong = state.resp.assignment.onsets.filter((o) => o.strength > 2.2).map((o) => o.time);
  drawWaveform($<HTMLCanvasElement>('wave-canvas'), {
    pcm: state.audio.pcm,
    sampleRate: state.audio.sampleRate,
    duration: state.audio.duration,
    onsetTimes: times,
    strongTimes: strong,
    selectedTime: state.selectedId != null ? state.resp.assignment.onsets.find((o) => o.id === state.selectedId)?.time ?? null : null,
    pxPerSec,
  });
  updatePlayUI(player.currentTime);
}

function drawLaneChart(): void {
  if (!state.resp) return;
  drawLanes($<HTMLCanvasElement>('lane-canvas'), state.resp.assignment, state.selectedId);
}

function drawTempoChart(): void {
  if (!state.resp) return;
  drawTempo($<HTMLCanvasElement>('tempo-canvas'), state.resp.report.tempoCurve, state.resp.report.tempoTrend);
  const t = state.resp.report.tempoTrend;
  $('tempo-trend-text').textContent = Math.abs(t) < 0.06
    ? '整串速度平稳，没有明显渐快或渐慢。'
    : t > 0 ? `后段比前段快约 ${Math.round(t * 100)}%，注意收尾不要抢。` : `后段比前段慢约 ${Math.round(Math.abs(t) * 100)}%，注意保持颗粒密度。`;
}

function selectOnset(id: number, time?: number, seek = true): void {
  if (!state.resp) return;
  state.selectedId = id;
  const o = state.resp.assignment.onsets.find((x) => x.id === id) ?? null;
  renderOnsetDetail($('onset-detail'), o);
  renderSequenceStrip($('sequence-strip'), state.resp.assignment, id, (x) => selectOnset(x, undefined, true));
  drawLaneChart();
  drawWaveChart();
  // 表格选中行
  document.querySelectorAll<HTMLTableRowElement>('#onset-table tbody tr').forEach((tr) => {
    tr.classList.toggle('selected', Number(tr.dataset.id) === id);
  });
  if (seek && o) {
    player.seek(o.time);
    updatePlayUI(o.time);
  } else if (time != null) {
    player.seek(time);
    updatePlayUI(time);
  }
}

// ---------- 播放器 ----------
const playBtn = $<HTMLButtonElement>('play-btn');
player.onTime = (t, d) => updatePlayUI(t, d);
player.onEnded = () => { playBtn.textContent = '▶ 播放'; };
playBtn.addEventListener('click', () => {
  if (!state.audio) { toast('请先导入录音'); return; }
  player.toggle();
  playBtn.textContent = player.isPlaying ? '⏸ 暂停' : '▶ 播放';
});
$('wave-zoom').addEventListener('input', (e) => {
  state.zoom = Number((e.target as HTMLInputElement).value);
  drawWaveChart();
});

function updatePlayUI(t: number, d?: number): void {
  const dur = d ?? state.audio?.duration ?? 0;
  $('play-time').textContent = `${t.toFixed(2)} / ${dur.toFixed(2)}`;
  const head = $('wave-playhead');
  if (state.resp) {
    head.hidden = false;
    const pxPerSec = wavePxPerSec();
    head.style.left = `${20 + t * pxPerSec}px`;
    // 自动跟随滚动
    const scroll = $('wave-scroll');
    const x = 20 + t * pxPerSec;
    if (x < scroll.scrollLeft + 40 || x > scroll.scrollLeft + scroll.clientWidth - 60) {
      scroll.scrollLeft = Math.max(0, x - scroll.clientWidth * 0.35);
    }
  }
}

// 波形点击定位 + 就近选中
$('wave-canvas').addEventListener('click', (e: MouseEvent) => {
  if (!state.resp) return;
  const canvas = $<HTMLCanvasElement>('wave-canvas');
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const pxPerSec = wavePxPerSec();
  const t = Math.max(0, (x - 20) / pxPerSec);
  let nearest: AssignedOnset | null = null;
  let nd = 0.06;
  for (const o of state.resp.assignment.onsets) {
    const d = Math.abs(o.time - t);
    if (d < nd) { nd = d; nearest = o; }
  }
  player.seek(t);
  updatePlayUI(t);
  if (nearest) selectOnset(nearest.id, undefined, false);
});

// 泳道点击命中
$('lane-canvas').addEventListener('click', (e: MouseEvent) => {
  const canvas = $<HTMLCanvasElement>('lane-canvas');
  const layout = laneLayouts.get(canvas);
  if (!layout || !state.resp) return;
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  let hit: { id: number; dist: number } | null = null;
  for (const d of layout.dots) {
    const dist = Math.hypot(d.x - x, d.y - y);
    if (dist <= d.r + 5 && (!hit || dist < hit.dist)) hit = { id: d.id, dist };
  }
  if (hit) selectOnset(hit.id, undefined, true);
});

// ---------- 报告导出 / 复制 ----------
$('copy-report-btn').addEventListener('click', async () => {
  if (!state.resp || !state.audio) return;
  const text = buildReportText(state.resp.report, state.resp.assignment, state.audio.name);
  try {
    await navigator.clipboard.writeText(text);
    toast('诊断文本已复制到剪贴板');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove();
    toast('诊断文本已复制');
  }
});

$('export-json-btn').addEventListener('click', () => {
  if (!state.resp || !state.audio) return;
  const payload = {
    fileName: state.audio.name,
    exportedAt: new Date().toISOString(),
    engine: { worklet: state.workletUsed, fallbackReason: state.fallbackReason ?? null },
    report: state.resp.report,
    assignment: state.resp.assignment,
    timings: state.resp.timings,
    demoTruth: state.demoTruth ? { strikes: state.demoTruth.strikes.length, missing: state.demoTruth.missing, boundaries: state.demoTruth.boundaries } : null,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `pipa-report-${state.audio.name.replace(/\.[^.]+$/, '')}.json`;
  a.click();
  URL.revokeObjectURL(url);
  toast('JSON 报告已导出');
});

// 窗口尺寸变化重绘当前图
let resizeTimer = 0;
window.addEventListener('resize', () => {
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => switchTab(state.tab), 150);
});

renderFingerLegend($('finger-legend'));
