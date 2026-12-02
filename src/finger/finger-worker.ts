// 手指归属推断 Web Worker：接收 PCM（可附带 AudioWorklet 检出的起音），
// 在后台线程完成特征提取、五指整串 Viterbi 归属与报告统计，回传结果。
// 该文件由 Vite 按 new Worker(new URL(...)) 原生打包。

import { buildWorkerResponse } from './analyze';
import { FINGER_MODEL } from './finger-model.generated';
import type { AnalyzeRequest, AnalyzeResponse, WorkerError } from '../core/types';

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<AnalyzeRequest>) => void) | null;
  postMessage: (msg: AnalyzeResponse | WorkerError) => void;
};

scope.onmessage = (ev: MessageEvent<AnalyzeRequest>) => {
  const req = ev.data;
  if (!req || req.kind !== 'analyze') return;
  try {
    const workletOnsets = req.onsets ? req.onsets.map((o) => ({
      sample: o.sample,
      time: o.time,
      strength: o.strength,
      energy: o.energy,
      energyJump: o.energyJump,
      spectralFlux: o.spectralFlux,
    })) : undefined;
    const resp = buildWorkerResponse(req.requestId, req.samples, req.sampleRate, FINGER_MODEL, workletOnsets);
    scope.postMessage(resp);
  } catch (err) {
    const e: WorkerError = {
      kind: 'error',
      requestId: req.requestId,
      message: err instanceof Error ? err.stack || err.message : String(err),
    };
    scope.postMessage(e);
  }
};
