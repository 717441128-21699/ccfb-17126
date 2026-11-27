// 页面二:湖面拼接 — WebGL2 大图显示,支持平移/缩放
import { store } from '../state/store';
import { el, clear } from './dom';
import { IceRenderer, VIEW_MODE_LABELS, ViewMode } from '../webgl/renderer';

let renderer: IceRenderer | null = null;

export function renderMosaicPage(root: HTMLElement) {
  clear(root);
  const s = store.state;
  const side = el('div', { class: 'panel' }, [
    el('h3', { textContent: '拼接结果' }),
    el('p', { class: 'hint', textContent: '所有航拍照片按位姿正向映射到统一世界栅格,2×2 面积分摊消除空洞,边缘羽化加权融合并做曝光归一化。大图着色与浏览由 WebGL2 完成。' }),
  ]);

  if (s.mosaic) {
    const m = s.mosaic;
    let covered = 0;
    for (let i = 0; i < m.coverage.length; i++) if (m.coverage[i] > 0) covered++;
    side.append(
      el('div', { class: 'stat-grid' }, [
        el('div', { class: 'stat' }, [el('div', { class: 'v', textContent: String(m.width) }), el('div', { class: 'k', textContent: '拼图宽(px)' })]),
        el('div', { class: 'stat' }, [el('div', { class: 'v', textContent: String(m.height) }), el('div', { class: 'k', textContent: '拼图高(px)' })]),
        el('div', { class: 'stat' }, [el('div', { class: 'v', textContent: String(m.photoCount) }), el('div', { class: 'k', textContent: '融合照片数' })]),
        el('div', { class: 'stat' }, [el('div', { class: 'v', textContent: ((covered / m.coverage.length) * 100).toFixed(1) + '%' }), el('div', { class: 'k', textContent: '有效覆盖率' })]),
      ]),
    );
    side.append(el('p', { class: 'hint', textContent: '鼠标拖拽平移,滚轮缩放。' }));
  } else {
    side.append(el('p', { class: 'muted', textContent: '尚无拼接结果,请先在导入页运行。' }));
  }

  const viewport = el('div', { class: 'viewport' });
  root.append(el('div', { class: 'layout' }, [side, viewport]));

  if (s.mosaic) {
    // 等待容器获得尺寸后初始化 WebGL
    requestAnimationFrame(() => {
      if (!renderer) {
        const canvas = document.createElement('canvas');
        viewport.append(canvas);
        renderer = new IceRenderer(canvas);
      } else if (!viewport.contains(renderer.canvas)) {
        viewport.append(renderer.canvas);
      }
      renderer.resize();
      renderer.setMosaic(s.mosaic!.rgba, s.mosaic!.width, s.mosaic!.height);
      renderer.setMode('raw');
      window.addEventListener('resize', () => renderer?.resize());
    });
  }
}

export function setViewMode(mode: ViewMode) {
  renderer?.setMode(mode);
}

export function getRenderer(): IceRenderer | null {
  return renderer;
}

export { VIEW_MODE_LABELS };
