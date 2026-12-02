// AudioWorklet 起音检测处理器：运行在音频渲染线程，使用与 Node 评测
// 完全相同的 StreamingOnsetDetector（src/core/dsp.ts）。
// 本文件由 scripts/build-worklet.mjs 用 esbuild 打包成
// public/worklets/onset-worklet.js，再由主线程 audioWorklet.addModule 加载。

import { StreamingOnsetDetector } from '../core/dsp';

const g = globalThis as unknown as {
  sampleRate: number;
  registerProcessor: (name: string, ctor: unknown) => void;
  AudioWorkletProcessor: new () => {
    port: { postMessage: (msg: unknown) => void; onmessage: ((e: MessageEvent) => void) | null };
  };
};

class PipaOnsetProcessor extends g.AudioWorkletProcessor {
  private readonly detector: StreamingOnsetDetector;

  constructor() {
    super();
    this.detector = new StreamingOnsetDetector(g.sampleRate);
    this.port.onmessage = (e: MessageEvent) => {
      const data = e.data as { type?: string } | null;
      if (data?.type === 'flush') {
        // OfflineAudioContext 渲染结束后，主线程发 flush 取回尾部确认的起音
        const tail = this.detector.flush();
        this.port.postMessage({ type: 'onsets', onsets: tail });
        this.port.postMessage({ type: 'flushed' });
      }
    };
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0]?.[0];
    if (input && input.length > 0) {
      const events = this.detector.push(input);
      if (events.length > 0) {
        this.port.postMessage({ type: 'onsets', onsets: events });
      }
    }
    return true; // 保持处理器存活
  }
}

g.registerProcessor('pipa-onset-detector', PipaOnsetProcessor);
