// 把 AudioWorklet 处理器及其 DSP 依赖打包成自包含 ESM 到 public/worklets/。
// npm run dev / build 前会自动执行（见 package.json 的 pre 钩子）。
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = resolve(root, 'public/worklets/onset-worklet.js');
mkdirSync(dirname(outfile), { recursive: true });

await build({
  entryPoints: [resolve(root, 'src/audio/onset-worklet.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  sourcemap: false,
  minify: false,
  logLevel: 'info',
});

console.log('[build-worklet] ->', outfile);
