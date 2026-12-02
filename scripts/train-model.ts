// npm run train：用训练语料的真值对齐训练五指高斯模型，
// 写出 src/finger/finger-model.generated.ts（浏览器 Worker 直接 import）。
// 训练与评测共用 scripts/lib/pipeline.ts 里的同一对齐/训练逻辑。
import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeModelTs } from '../src/finger/model';
import { ensureCorpus } from './lib/corpus';
import { trainModelFromManifest } from './lib/pipeline';

const here = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(here, '..', 'src', 'finger', 'finger-model.generated.ts');

const manifest = ensureCorpus();
const trainEntries = manifest.entries.filter((e) => e.split === 'train');
const model = trainModelFromManifest(manifest);
writeFileSync(outPath, serializeModelTs(model), 'utf8');
console.log(`训练集 ${trainEntries.length} 个录音，${model.trainedOn.strikes} 个带标签样本，${model.dim} 维特征`);
console.log(`模型已写出: ${outPath}（version=${model.version}）`);
