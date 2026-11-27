// 页面一:航拍导入 — 任务参数、合成照片导入与覆盖预览
import { store } from '../state/store';
import { el, clear } from './dom';
import { MissionConfig } from '../core/types';
import { planFlight } from '../synth/photos';

function photoThumb(rgba: Uint8ClampedArray, size: number): HTMLCanvasElement {
  const c = el('canvas', { width: size, height: size });
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  // 抽稀到缩略图
  const step = Math.max(1, Math.floor(size / 64));
  for (let y = 0; y < size; y += step) {
    for (let x = 0; x < size; x += step) {
      const si = (y * size + x) * 4;
      for (let dy = 0; dy < step && y + dy < size; dy++) {
        for (let dx = 0; dx < step && x + dx < size; dx++) {
          const di = ((y + dy) * size + (x + dx)) * 4;
          img.data[di] = rgba[si];
          img.data[di + 1] = rgba[si + 1];
          img.data[di + 2] = rgba[si + 2];
          img.data[di + 3] = rgba[si + 3];
        }
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

export function renderImportPage(root: HTMLElement, onRun: () => void) {
  clear(root);
  const s = store.state;
  const cfg = { ...s.cfg };

  const numField = (label: string, key: keyof MissionConfig, min: number, max: number, step = 1) => {
    const input = el('input', { type: 'number', value: String(cfg[key]), min: min as unknown as string, max: max as unknown as string, step: step as unknown as string }) as HTMLInputElement;
    input.onchange = () => {
      (cfg[key] as number) = Number(input.value);
      store.update({ cfg: { ...cfg } });
      refreshPlan();
    };
    return el('div', { class: 'field' }, [el('label', {}, [label]), input]);
  };

  const planInfo = el('div', { class: 'hint' });
  const refreshPlan = () => {
    const p = planFlight(cfg);
    planInfo.textContent = `规划照片 ${p.centers.length} 张 · 单张覆盖 ${p.footprintM.toFixed(1)}m · 航向/旁向重叠 ${(p.overlap * 100).toFixed(0)}% · 照片 GSD ${((p.footprintM / p.photoSize) * 100).toFixed(1)}cm`;
  };
  refreshPlan();

  const regimeSelect = el('select', {}, [
    el('option', { value: 'clear', textContent: '少雪(风吹净、多黑冰)' }),
    el('option', { value: 'patchy', textContent: '斑状积雪' }),
    el('option', { value: 'heavy', textContent: '全域大雪' }),
  ]) as HTMLSelectElement;
  regimeSelect.value = cfg.snowRegime;
  regimeSelect.onchange = () => {
    cfg.snowRegime = regimeSelect.value as MissionConfig['snowRegime'];
    store.update({ cfg: { ...cfg } });
  };

  const runBtn = el('button', { class: 'primary', textContent: '生成航拍照片并开始处理' }) as HTMLButtonElement;
  runBtn.onclick = onRun;

  const side = el('div', { class: 'panel' }, [
    el('h3', { textContent: '飞行任务配置' }),
    numField('湖宽(米)', 'widthM', 40, 2000),
    numField('湖高(米)', 'heightM', 40, 2000),
    numField('地面采样距离 GSD(米)', 'gsd', 0.01, 0.2, 0.005),
    numField('照片像素(边长)', 'photoSize', 96, 512),
    numField('随机种子', 'seed', 1, 99999),
    el('div', { class: 'field' }, [el('label', {}, ['雪况']), regimeSelect]),
    planInfo,
    el('div', { style: 'height:10px' }),
    runBtn,
    el('p', { class: 'hint', textContent: '系统按 GSD 与照片像素自动规划低空飞行网格,保证照片分辨率足以分辨 5cm 裂缝;位姿抖动、曝光差异、镜头暗角与传感器噪声均已模拟。' }),
  ]);

  const viewport = el('div', { class: 'panel' }, [el('h3', { textContent: '航拍照片(合成带真值)' })]);
  const thumbWrap = el('div', { class: 'thumb-grid' });
  viewport.append(thumbWrap);
  if (s.photos) {
    const show = s.photos.slice(0, 48);
    for (const p of show) thumbWrap.append(photoThumb(p.rgba, p.width));
    viewport.append(
      el('p', { class: 'photo-meta', textContent: `共 ${s.photos.length} 张,显示前 ${show.length} 张缩略图。每张含四角世界坐标、航向与曝光参数。` }),
    );
  } else {
    viewport.append(el('p', { class: 'hint', textContent: '尚未生成照片。配置任务后点击左侧按钮。' }));
  }

  root.append(el('div', { class: 'layout' }, [side, viewport]));
}
