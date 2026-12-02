// 手指归属 Web Worker 的类型化客户端（请求/响应关联，错误透传）。
import type { AnalyzeRequest, AnalyzeResponse, WorkerError } from '../core/types';

interface Pending {
  resolve: (r: AnalyzeResponse) => void;
  reject: (e: Error) => void;
}

export class FingerWorkerClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, Pending>();

  constructor() {
    this.worker = new Worker(new URL('../finger/finger-worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (ev: MessageEvent<AnalyzeResponse | WorkerError>) => {
      const msg = ev.data;
      const p = this.pending.get(msg.requestId);
      if (!p) return;
      this.pending.delete(msg.requestId);
      if (msg.kind === 'error') p.reject(new Error(msg.message));
      else p.resolve(msg);
    };
    this.worker.onerror = (e) => {
      for (const [id, p] of this.pending) {
        p.reject(new Error(e.message || 'Worker 运行错误'));
        this.pending.delete(id);
      }
    };
  }

  analyze(req: Omit<AnalyzeRequest, 'kind' | 'requestId'>, transfer?: Transferable[]): Promise<AnalyzeResponse> {
    const requestId = this.nextId++;
    const full: AnalyzeRequest = { kind: 'analyze', requestId, ...req };
    return new Promise<AnalyzeResponse>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      this.worker.postMessage(full, transfer ?? [req.samples.buffer]);
    });
  }

  terminate(): void {
    this.worker.terminate();
    this.pending.clear();
  }
}
