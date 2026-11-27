// 页面四:安全分区 — 冰厚场、LOOCV 精度、分区图与阈值调整
import { store } from '../state/store';
import { el, clear, fmtPct } from './dom';
import { IceRenderer, ViewMode, VIEW_MODE_LABELS, ZONE_LEGEND } from '../webgl/renderer';
import { getRenderer } from './pageMosaic';
import { DEFAULT_ZONE_PARAMS } from '../pipeline/zoning';
import { ZoneClass } from '../core/types';

export function renderZonePage(root: HTMLElement, onRerun: (params: typeof DEFAULT_ZONE_PARAMS) => void) {
  clear(root);
  const s = store.state;
  const field = s.field;
  const zones = s.zones;
  const side = el('div', { class: 'panel' }, [el('h3', { textContent: '冰厚与安全分区' })]);

  const modeRow = el('div', { class: 'mode-row' });
  const modes: ViewMode[] = ['thickness', 'zone'];
  let active: ViewMode = 'zone';
  const btns: Record<string, HTMLButtonElement> = {};
  for (const m of modes) {
    const b = el('button', { class: 'ghost', textContent: VIEW_MODE_LABELS[m] }) as HTMLButtonElement;
    btns[m] = b;
    b.onclick = () => {
      active = m;
      Object.values(btns).forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      getRenderer()?.setMode(m);
    };
    modeRow.append(b);
  }
  btns[active].classList.add('active');
  side.append(modeRow);

  if (field) {
    const loo = field.loocv;
    side.append(
      el('h4', { textContent: '留一法精度(实测点互验)' }),
      el('table', { class: 'metric' }, [
        el('tr', {}, [el('th', { textContent: 'MAE' }), el('td', { class: loo.maeCm <= 3 ? 'pass' : 'fail', textContent: loo.maeCm.toFixed(2) + ' cm(限 3cm)' })]),
        el('tr', {}, [el('th', { textContent: 'RMSE' }), el('td', { textContent: loo.rmseCm.toFixed(2) + ' cm' })]),
        el('tr', {}, [el('th', { textContent: '最大误差' }), el('td', { textContent: loo.maxAbsCm.toFixed(2) + ' cm' })]),
        el('tr', {}, [el('th', { textContent: '实测点数' }), el('td', { textContent: String(s.samples.length) })]),
      ]),
    );
  }

  // 阈值调整
  const params = { ...DEFAULT_ZONE_PARAMS };
  const slider = (label: string, key: keyof typeof params, min: number, max: number, step: number, unit: string) => {
    const out = el('div', { class: 'field' });
    const val = el('span', { textContent: String(params[key]) + unit });
    const input = el('input', { type: 'range', min: min as unknown as string, max: max as unknown as string, step: step as unknown as string, value: String(params[key]) }) as HTMLInputElement;
    input.oninput = () => {
      (params[key] as number) = Number(input.value);
      val.textContent = input.value + unit;
      onRerun(params);
    };
    out.append(el('label', {}, [label, ' ', val]), input);
    return out;
  };
  side.append(
    el('h4', { textContent: '分区阈值(实时重算)' }),
    slider('可上车冰厚', 'drivingThicknessCm', 15, 45, 1, 'cm'),
    slider('可上人冰厚', 'walkingThicknessCm', 5, 25, 1, 'cm'),
    slider('裂缝缓冲距离', 'crackBufferM', 0, 8, 0.5, 'm'),
    slider('危险区缓冲距离', 'hazardBufferM', 1, 15, 0.5, 'm'),
  );

  if (zones) {
    const st = zones.stats;
    side.append(
      el('h4', { textContent: '分区面积' }),
      el('div', { class: 'legend' }, ZONE_LEGEND.map((z) => {
        const area = z.zone === ZoneClass.Driving ? st.drivingKm2 : z.zone === ZoneClass.Walking ? st.walkingKm2 : z.zone === ZoneClass.Forbidden ? st.forbiddenKm2 : st.uncertainKm2;
        return el('div', { class: 'legend-item' }, [
          el('span', { class: 'swatch', style: `background:${z.color}` }),
          el('span', { textContent: `${z.label} ${area.toFixed(4)}km²` }),
        ]);
      })),
    );
  }
  side.append(el('p', { class: 'hint', textContent: '雪覆盖与证据不足区域一律标"不确定"(灰色),按禁止处理,绝不当成安全。GP 后验标准差超阈值的像素也归入不确定。' }));

  const viewport = el('div', { class: 'viewport' });
  root.append(el('div', { class: 'layout' }, [side, viewport]));

  if (field && zones && s.mosaic && s.detection) {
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
      r.setByteLayer('zone', zones.zone);
      r.setThickness(field.thicknessCm);
      r.setMode(active);
      window.addEventListener('resize', () => r?.resize());
    });
  }
}

void fmtPct;
