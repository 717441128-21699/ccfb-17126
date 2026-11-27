// 页面三:冰情识别 — 检测结果叠加显示、冰型图例、裂缝/危险统计
import { store } from '../state/store';
import { el, clear } from './dom';
import { IceRenderer, ViewMode, VIEW_MODE_LABELS, ICE_TYPE_LEGEND } from '../webgl/renderer';
import { getRenderer } from './pageMosaic';
import { IceType } from '../core/types';

function countType(map: Uint8Array, t: IceType): number {
  let n = 0;
  for (const v of map) if (v === t) n++;
  return n;
}

export function renderDetectionPage(root: HTMLElement) {
  clear(root);
  const s = store.state;
  const det = s.detection;
  const side = el('div', { class: 'panel' }, [el('h3', { textContent: '冰情识别结果' })]);

  const modeRow = el('div', { class: 'mode-row' });
  const modes: ViewMode[] = ['raw', 'iceType', 'crack', 'hazard'];
  let active: ViewMode = 'iceType';
  const buttons: Record<string, HTMLButtonElement> = {};
  for (const m of modes) {
    const b = el('button', { class: 'ghost', textContent: VIEW_MODE_LABELS[m] }) as HTMLButtonElement;
    buttons[m] = b;
    b.onclick = () => {
      active = m;
      Object.values(buttons).forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      getRenderer()?.setMode(m);
    };
    modeRow.append(b);
  }
  buttons[active].classList.add('active');

  if (det) {
    const N = det.width * det.height;
    const areaKm2 = (s.gt!.gsd * s.gt!.gsd) / 1e6;
    const countMask = (m: Uint8Array) => {
      let n = 0;
      for (const v of m) if (v) n++;
      return n;
    };
    side.append(
      modeRow,
      el('div', { class: 'stat-grid' }, [
        el('div', { class: 'stat' }, [el('div', { class: 'v', textContent: countMask(det.crackMask).toLocaleString() }), el('div', { class: 'k', textContent: '裂缝像素' })]),
        el('div', { class: 'stat' }, [el('div', { class: 'v', textContent: countMask(det.ridgeMask).toLocaleString() }), el('div', { class: 'k', textContent: '压力脊像素' })]),
        el('div', { class: 'stat' }, [el('div', { class: 'v', textContent: (countMask(det.hazardMask) * areaKm2 * 1e6).toFixed(0) + '㎡' }), el('div', { class: 'k', textContent: '暗湿危险区' })]),
        el('div', { class: 'stat' }, [el('div', { class: 'v', textContent: ((countMask(det.uncertainMask) / N) * 100).toFixed(1) + '%' }), el('div', { class: 'k', textContent: '不确定占比' })]),
      ]),
      el('h4', { textContent: '冰型图例' }),
      el('div', { class: 'legend' }, ICE_TYPE_LEGEND.map((it) => el('div', { class: 'legend-item' }, [
        el('span', { class: 'swatch', style: `background:${it.color}` }),
        el('span', { textContent: `${it.label} ${(countType(det.typeMap, it.type) / N * 100).toFixed(1)}%` }),
      ]))),
      el('p', { class: 'hint', textContent: '识别在 Web Worker 中运行:多尺度 Steger Hessian 暗线 + 线追踪提取裂缝;色度分析区分黑冰与发灰暗湿区;高亮低纹理区域标为雪覆盖不确定。' }),
    );
  } else {
    side.append(modeRow, el('p', { class: 'muted', textContent: '尚无识别结果,请先运行流水线。' }));
  }

  const viewport = el('div', { class: 'viewport' });
  root.append(el('div', { class: 'layout' }, [side, viewport]));

  if (det && s.mosaic) {
    requestAnimationFrame(() => {
      let r = getRenderer();
      if (!r) {
        const canvas = document.createElement('canvas');
        viewport.append(canvas);
        r = new IceRenderer(canvas);
        r.setMosaic(s.mosaic!.rgba, s.mosaic!.width, s.mosaic!.height);
      } else if (!viewport.contains(r.canvas)) {
        viewport.append(r.canvas);
      }
      r.resize();
      r.setByteLayer('type', det.typeMap);
      r.setByteLayer('crack', det.crackMask);
      r.setByteLayer('hazard', det.hazardMask);
      r.setByteLayer('uncertain', det.uncertainMask);
      r.setMode(active);
      window.addEventListener('resize', () => r?.resize());
    });
  }
}
