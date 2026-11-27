// Web Worker:冰情识别与冰厚插值在后台线程运行,避免阻塞主线程渲染
import { detectIceConditions } from '../pipeline/detection';
import { interpolateThickness } from '../pipeline/interpolate';
import { Mosaic, ThicknessSample } from '../core/types';

export type WorkerRequest =
  | {
      kind: 'detect';
      mosaic: Mosaic;
      gsd: number;
    }
  | {
      kind: 'interpolate';
      detection: import('../core/types').DetectionResult;
      samples: ThicknessSample[];
      gsd: number;
    };

export type WorkerResponse =
  | { kind: 'progress'; stage: string; fraction: number }
  | { kind: 'detected'; detection: import('../core/types').DetectionResult }
  | { kind: 'interpolated'; field: import('../core/types').ThicknessField }
  | { kind: 'error'; message: string };

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.kind === 'detect') {
      const detection = detectIceConditions(req.mosaic, {
        gsd: req.gsd,
        onProgress: (f) => {
          const r: WorkerResponse = { kind: 'progress', stage: '冰情识别', fraction: f };
          (self as unknown as Worker).postMessage(r);
        },
      });
      const r: WorkerResponse = { kind: 'detected', detection };
      (self as unknown as Worker).postMessage(r);
    } else if (req.kind === 'interpolate') {
      const field = interpolateThickness(req.detection, req.samples, {
        gsd: req.gsd,
        onProgress: (f) => {
          const r: WorkerResponse = { kind: 'progress', stage: '冰厚插值', fraction: f };
          (self as unknown as Worker).postMessage(r);
        },
      });
      const r: WorkerResponse = { kind: 'interpolated', field };
      (self as unknown as Worker).postMessage(r);
    }
  } catch (e) {
    const r: WorkerResponse = { kind: 'error', message: (e as Error).message };
    (self as unknown as Worker).postMessage(r);
  }
};
