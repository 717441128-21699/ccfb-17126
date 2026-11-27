// 应用控制器:串联合成→照片→拼接→(Worker)识别→插值→分区,更新全局状态
import { store } from '../state/store';
import { generateWorld } from '../synth/world';
import { renderMissionPhotos, planFlight } from '../synth/photos';
import { stitchPhotos } from '../pipeline/stitch';
import { generateSurveySamples } from '../pipeline/samples';
import { buildZones, DEFAULT_ZONE_PARAMS } from '../pipeline/zoning';
import { AnalysisClient } from '../workers/client';

export class AppController {
  private client = new AnalysisClient();

  async runFullPipeline() {
    const cfg = store.state.cfg;
    try {
      // 1. 合成世界
      store.setStage('world', '生成带真值的冰湖世界…', 0.05);
      await this.tick();
      const { gt } = generateWorld(cfg);
      store.update({ gt });

      // 2. 航拍照片
      store.setStage('photos', '渲染航拍照片…', 0.12);
      await this.tick();
      const plan = planFlight(cfg);
      const photos = renderMissionPhotos(gt, cfg);
      store.update({ photos });
      store.setStage('photos', `已生成 ${photos.length} 张照片(重叠 ${(plan.overlap * 100).toFixed(0)}%)`, 0.2);

      // 3. 拼接(主线程,纯栅格加权融合)
      store.setStage('stitch', '图像拼接中…', 0.25);
      await this.tick();
      const t0 = performance.now();
      const mosaic = stitchPhotos(photos, {
        widthPx: gt.widthPx,
        heightPx: gt.heightPx,
        gsd: gt.gsd,
        onProgress: (f) => store.setStage('stitch', `图像拼接中 ${(f * 100).toFixed(0)}%`, 0.25 + f * 0.2),
      });
      store.update({ mosaic, timings: { ...store.state.timings, stitch: performance.now() - t0 } });

      // 4. 识别(Worker)
      store.setStage('detect', '冰情识别中…', 0.5);
      const detection = await this.client.detect(mosaic, gt.gsd, (stage, f) =>
        store.setStage('detect', `${stage} ${(f * 100).toFixed(0)}%`, 0.45 + f * 0.25),
      );
      store.update({ detection });

      // 5. 实测点 + 插值(Worker)
      const samples = generateSurveySamples(gt, 24, cfg.seed);
      store.update({ samples });
      store.setStage('interpolate', '冰厚空间插值中…', 0.78);
      const field = await this.client.interpolate(detection, samples, gt.gsd, (stage, f) =>
        store.setStage('interpolate', `${stage} ${(f * 100).toFixed(0)}%`, 0.72 + f * 0.2),
      );
      store.update({ field });

      // 6. 分区
      store.setStage('zone', '生成安全分区…', 0.97);
      await this.tick();
      const zones = buildZones(detection, field, DEFAULT_ZONE_PARAMS);
      store.update({ zones });

      store.setStage('done', '完成', 1);
    } catch (e) {
      store.update({ error: (e as Error).message });
      store.setStage('error', (e as Error).message, 0);
    }
  }

  /** 仅重新分区(阈值调整时调用,无需重跑识别) */
  rerunZones(params = DEFAULT_ZONE_PARAMS) {
    const { detection, field } = store.state;
    if (!detection || !field) return;
    const zones = buildZones(detection, field, params);
    store.update({ zones });
  }

  private tick() {
    return new Promise((r) => setTimeout(r, 0));
  }

  dispose() {
    this.client.dispose();
  }
}
