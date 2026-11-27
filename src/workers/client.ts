// Worker 客户端封装:主线程调用识别/插值,接收进度
import { DetectionResult, Mosaic, ThicknessField, ThicknessSample } from '../core/types';
import type { WorkerResponse } from './analysis.worker';

export class AnalysisClient {
  private worker: Worker;
  constructor() {
    this.worker = new Worker(new URL('./analysis.worker.ts', import.meta.url), { type: 'module' });
  }

  private call<T>(req: unknown, onProgress?: (stage: string, f: number) => void): Promise<T> {
    return new Promise((resolve, reject) => {
      this.worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
        const r = ev.data;
        if (r.kind === 'progress') onProgress?.(r.stage, r.fraction);
        else if (r.kind === 'detected') resolve(r.detection as unknown as T);
        else if (r.kind === 'interpolated') resolve(r.field as unknown as T);
        else if (r.kind === 'error') reject(new Error(r.message));
      };
      this.worker.onerror = (e) => reject(new Error(e.message));
      this.worker.postMessage(req);
    });
  }

  detect(mosaic: Mosaic, gsd: number, onProgress?: (s: string, f: number) => void): Promise<DetectionResult> {
    return this.call<DetectionResult>({ kind: 'detect', mosaic, gsd }, onProgress);
  }

  interpolate(
    detection: DetectionResult,
    samples: ThicknessSample[],
    gsd: number,
    onProgress?: (s: string, f: number) => void,
  ): Promise<ThicknessField> {
    return this.call<ThicknessField>({ kind: 'interpolate', detection, samples, gsd }, onProgress);
  }

  dispose() {
    this.worker.terminate();
  }
}
