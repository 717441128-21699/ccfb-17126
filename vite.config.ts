import { defineConfig } from 'vite';

// 琵琶轮指练习工具：纯前端 TS 应用。
// AudioWorklet 处理器由 scripts/build-worklet.mjs 用 esbuild 单独打包到
// public/worklets/onset-worklet.js（与 Node 评测共用 src/core/dsp.ts）。
// 手指归属 Worker 由 Vite 原生按 new Worker(new URL(...)) 打包。
export default defineConfig({
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5173,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
  },
});
