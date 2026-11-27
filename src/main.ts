// 应用入口:四页 SPA 外壳、标签导航、进度与阶段状态
import './styles.css';
import { store } from './state/store';
import { AppController } from './app/controller';
import { el } from './ui/dom';
import { renderImportPage } from './ui/pageImport';
import { renderMosaicPage } from './ui/pageMosaic';
import { renderDetectionPage } from './ui/pageDetection';
import { renderZonePage } from './ui/pageZone';

type TabId = 'import' | 'mosaic' | 'detection' | 'zone';
const TABS: { id: TabId; label: string }[] = [
  { id: 'import', label: '① 航拍导入' },
  { id: 'mosaic', label: '② 湖面拼接' },
  { id: 'detection', label: '③ 冰情识别' },
  { id: 'zone', label: '④ 安全分区' },
];

let currentTab: TabId = 'import';
const controller = new AppController();

function tabEnabled(tab: TabId): boolean {
  const s = store.state;
  if (tab === 'import') return true;
  if (tab === 'mosaic') return !!s.mosaic;
  if (tab === 'detection') return !!s.detection;
  return !!s.zones;
}

function render() {
  const app = document.getElementById('app')!;
  app.innerHTML = '';
  const s = store.state;

  const tabBar = el('nav', { class: 'tabs' });
  for (const t of TABS) {
    const b = el('button', {
      textContent: t.label,
      class: t.id === currentTab ? 'active' : '',
    }) as HTMLButtonElement;
    b.disabled = !tabEnabled(t.id);
    b.onclick = () => {
      currentTab = t.id;
      render();
    };
    tabBar.append(b);
  }

  const badgeClass = s.stage === 'done' ? 'done' : s.stage === 'error' ? 'err' : s.stage === 'idle' ? 'idle' : 'run';
  const header = el('header', { class: 'topbar' }, [
    el('h1', { textContent: '冰湖无人机安全分区系统' }),
    tabBar,
    el('span', { class: `badge ${badgeClass}`, textContent: s.stageLabel || s.stage, style: 'margin-left:auto' }),
  ]);

  const progress = el('div', { class: 'progress-wrap' }, [
    el('div', { class: 'progress-bar', style: `width:${(s.stageProgress * 100).toFixed(0)}%` }),
  ]);

  const main = el('main');
  if (currentTab === 'import') renderImportPage(main, () => controller.runFullPipeline());
  else if (currentTab === 'mosaic') renderMosaicPage(main);
  else if (currentTab === 'detection') renderDetectionPage(main);
  else renderZonePage(main, (params) => controller.rerunZones(params));

  app.append(header, progress, main);

  // 流水线推进时自动跳转到对应页
  if (s.stage === 'done') {
    if (currentTab === 'import') {
      currentTab = 'zone';
      render();
    }
  }
}

store.subscribe(() => render());
render();
