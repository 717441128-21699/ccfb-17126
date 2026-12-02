// npm run gen：生成全部合成轮指语料（WAV + 逐下真值 + manifest）。
import { ensureCorpus } from './lib/corpus';

const manifest = ensureCorpus();
const bySplit = (s: string) => manifest.entries.filter((e) => e.split === s);
console.log('语料已生成到 test-fixtures/corpus/');
for (const split of ['train', 'test', 'bench'] as const) {
  const list = bySplit(split);
  const strikes = list.reduce((a, e) => a + e.strikes, 0);
  const missing = list.reduce((a, e) => a + e.missing, 0);
  const dur = list.reduce((a, e) => a + e.durationSec, 0);
  console.log(`  ${split.padEnd(5)} ${list.length} 个录音，${strikes} 下弹奏，${missing} 处漏指真值，总时长 ${dur.toFixed(1)}s`);
}
const bench = manifest.entries.find((e) => e.split === 'bench')!;
console.log(`  性能集 ${bench.name}.wav 时长 ${bench.durationSec.toFixed(1)}s / ${bench.strikes} 下`);
