// 语料生成与落盘的共享逻辑：训练集 / held-out 测试集 / 120 秒性能集。
// 每个录音写成 <name>.wav（16bit PCM 单声道 44.1k）+ <name>.truth.json，
// 并在 corpus 根目录写 manifest.json。评测与训练都从磁盘 WAV 走真实解码路径。

import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeWav } from '../../src/audio/wav';
import {
  buildBenchSpec,
  buildTestSpecs,
  buildTrainSpecs,
  generateRecording,
  type RecordingSpec,
  type RecordingTruth,
} from '../../src/synth/pipaSynth';

const here = dirname(fileURLToPath(import.meta.url));
export const CORPUS_DIR = resolve(here, '..', '..', 'test-fixtures', 'corpus');

export interface CorpusEntry {
  name: string;
  split: 'train' | 'test' | 'bench';
  wav: string;
  truth: string;
  durationSec: number;
  strikes: number;
  missing: number;
}

export interface CorpusManifest {
  generatedAt: string;
  sampleRate: number;
  entries: CorpusEntry[];
}

function writeRecording(splitDir: string, spec: RecordingSpec, split: CorpusEntry['split'], entries: CorpusEntry[]): void {
  const rec = generateRecording(spec);
  const name = spec.label;
  const wavPath = resolve(splitDir, `${name}.wav`);
  const truthPath = resolve(splitDir, `${name}.truth.json`);
  writeFileSync(wavPath, Buffer.from(encodeWav(rec.samples, rec.sampleRate)), 'binary');
  writeFileSync(truthPath, JSON.stringify(rec.truth as RecordingTruth, null, 2), 'utf8');
  entries.push({
    name,
    split,
    wav: wavPath,
    truth: truthPath,
    durationSec: rec.truth.duration,
    strikes: rec.truth.strikes.length,
    missing: rec.truth.missing.length,
  });
}

/** 生成全部语料并写盘（确定性种子，可重复）。 */
export function ensureCorpus(): CorpusManifest {
  const trainDir = resolve(CORPUS_DIR, 'train');
  const testDir = resolve(CORPUS_DIR, 'test');
  const benchDir = resolve(CORPUS_DIR, 'bench');
  for (const d of [trainDir, testDir, benchDir]) mkdirSync(d, { recursive: true });

  const entries: CorpusEntry[] = [];
  for (const spec of buildTrainSpecs(14)) writeRecording(trainDir, spec, 'train', entries);
  for (const spec of buildTestSpecs()) writeRecording(testDir, spec, 'test', entries);
  writeRecording(benchDir, buildBenchSpec(), 'bench', entries);

  const manifest: CorpusManifest = {
    generatedAt: new Date(2026, 0, 1).toISOString(), // 固定时间戳，保证产物可复现
    sampleRate: 44100,
    entries,
  };
  writeFileSync(resolve(CORPUS_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

export function loadManifest(): CorpusManifest {
  const p = resolve(CORPUS_DIR, 'manifest.json');
  if (!existsSync(p)) return ensureCorpus();
  return JSON.parse(readFileSync(p, 'utf8')) as CorpusManifest;
}

export function loadTruth(entry: CorpusEntry): RecordingTruth {
  return JSON.parse(readFileSync(entry.truth, 'utf8')) as RecordingTruth;
}
