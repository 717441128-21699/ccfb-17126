// 单元/集成测试（零依赖断言 harness，npm test 经 tsx 运行）。
// 覆盖：FFT、WAV 往返、合成器真值与确定性、τ 估计倍频歧义、
// 端到端分析管线在应用示例录音上的归属/漏指/分段/报告。
import { strict as assert } from 'node:assert';
import { FFT } from '../src/core/dsp';
import { encodeWav, decodeWav } from '../src/audio/wav';
import {
  buildDemoSpec,
  buildBenchSpec,
  generateRecording,
  rngFromSeed,
  PIPA_STRINGS,
} from '../src/synth/pipaSynth';
import { estimateTau, forwardDistance } from '../src/finger/sequence';
import { analyzeSamples } from '../src/finger/analyze';
import { FINGER_MODEL } from '../src/finger/finger-model.generated';
import { matchTimes } from '../scripts/lib/pipeline';

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failed++;
    console.error(`  FAIL ${name}\n       ${(e as Error).message}`);
  }
}

console.log('基础 DSP / 编解码 / 合成器:');

test('FFT 能正确检出正弦频率', () => {
  const sr = 44100;
  const N = 1024;
  const f = 220;
  const x = new Float32Array(N);
  for (let i = 0; i < N; i++) x[i] = Math.sin(2 * Math.PI * f * i / sr);
  const fft = new FFT(N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const mag = new Float64Array(N / 2 + 1);
  fft.magnitude(x, null, mag, re, im);
  let peakBin = 1;
  for (let k = 2; k < mag.length; k++) if (mag[k] > mag[peakBin]) peakBin = k;
  const peakF = peakBin * sr / N;
  assert.ok(Math.abs(peakF - f) < sr / N, `峰值频率 ${peakF} 偏离 ${f}`);
});

test('WAV 编码/解码往返保持采样', () => {
  const sr = 22050;
  const samples = new Float32Array(sr * 0.2);
  for (let i = 0; i < samples.length; i++) samples[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / sr);
  const buf = encodeWav(samples, sr);
  const dec = decodeWav(buf);
  assert.equal(dec.sampleRate, sr);
  assert.equal(dec.samples.length, samples.length);
  let maxErr = 0;
  for (let i = 0; i < samples.length; i++) maxErr = Math.max(maxErr, Math.abs(dec.samples[i] - samples[i]));
  assert.ok(maxErr < 2e-4, `16bit 量化误差过大 ${maxErr}`);
});

test('合成器：真值数量、漏指、弦频率与确定性', () => {
  const spec = buildDemoSpec();
  const rec1 = generateRecording(spec);
  const rec2 = generateRecording(spec);
  // 确定性
  assert.deepEqual(Array.from(rec1.samples.slice(0, 1000)), Array.from(rec2.samples.slice(0, 1000)));
  const playedSlots = spec.segments.reduce((a, s) => a + s.slots - s.missingSlots.length, 0);
  assert.equal(rec1.truth.strikes.length, playedSlots);
  assert.equal(rec1.truth.missing.length, spec.segments.reduce((a, s) => a + s.missingSlots.length, 0));
  assert.equal(rec1.truth.boundaries.length, spec.segments.length - 1);
  for (const st of rec1.truth.strikes) {
    assert.ok(st.finger >= 0 && st.finger <= 4);
    assert.equal(st.freq, PIPA_STRINGS[st.stringIndex].freq);
    assert.ok(st.time > 0 && st.time < rec1.truth.duration);
  }
  // 同一 seed 的 RNG 序列一致
  const a = rngFromSeed(123); const b = rngFromSeed(123);
  assert.equal(a(), b());
});

test('estimateTau 不把 120ms 间隔误判成 60ms（倍频歧义）', () => {
  const times: number[] = [0];
  for (let i = 1; i <= 40; i++) times.push(times[i - 1] + 0.12 + (i % 3) * 0.001);
  const tau = estimateTau(times);
  assert.ok(Math.abs(tau - 0.12) < 0.006, `tau=${tau}`);
  // 含一处漏指（2τ）
  const times2: number[] = [0];
  for (let i = 1; i <= 40; i++) {
    const gap = i === 20 ? 0.24 : 0.12;
    times2.push(times2[i - 1] + gap);
  }
  const tau2 = estimateTau(times2);
  assert.ok(Math.abs(tau2 - 0.12) < 0.006, `含漏指 tau=${tau2}`);
});

test('forwardDistance 轮换顺序正确（含跨圈与同指）', () => {
  assert.equal(forwardDistance(0, 1), 1);
  assert.equal(forwardDistance(3, 4), 1);
  assert.equal(forwardDistance(4, 0), 1);
  assert.equal(forwardDistance(1, 3), 2); // 中间漏无名指? 1中→3小 跳2
  assert.equal(forwardDistance(2, 2), 5);
});

test('matchTimes 保序匹配与容差', () => {
  const pairs = matchTimes([0.1, 0.5, 0.9], [0.11, 0.49, 1.5], 0.03);
  assert.equal(pairs.length, 2);
  assert.equal(pairs[0].detIdx, 0);
  assert.equal(pairs[1].detIdx, 1);
});

console.log('\\n端到端管线（应用内置示例录音）:');

test('示例录音：检测→归属≥90%、漏指标出且接回、两段换弦不分漏', () => {
  const spec = buildDemoSpec();
  const rec = generateRecording(spec);
  const out = analyzeSamples(rec.samples, rec.sampleRate, FINGER_MODEL);
  assert.ok(out.onsets.length >= 60, `检测点数过少 ${out.onsets.length}`);
  // 与真值对齐算归属
  const truth = rec.truth;
  const predById = new Map(out.assignment.onsets.map((o) => [o.id, o.finger]));
  const pairs = matchTimes(out.onsets.map((o) => o.time), truth.strikes.map((s) => s.time), 0.025);
  let correct = 0;
  for (const p of pairs) if (predById.get(p.detIdx) === truth.strikes[p.truthIdx].finger) correct++;
  const acc = correct / pairs.length;
  assert.ok(acc >= 0.9, `示例归属正确率 ${(acc * 100).toFixed(1)}% (${correct}/${pairs.length})`);
  // 漏指真值必须被标出（demo 第一段 slot23 漏一指）
  assert.ok(out.assignment.gaps.length >= 1, '应至少标出 1 处漏指');
  const injected = truth.missing[0];
  const gapHit = out.assignment.gaps.some((g) => Math.abs(g.time - injected.expectedTime) < 0.08 && g.finger === injected.finger);
  assert.ok(gapHit, `漏指未正确定位/认指: 期望 t=${injected.expectedTime.toFixed(3)} f=${injected.finger}`);
  // 两段（含换弦）必须分成 2 个 run，边界 1 个，且边界附近不产生漏指
  assert.equal(out.assignment.runs.length, 2, `runs=${out.assignment.runs.length}`);
  assert.equal(out.assignment.boundaries.length, 1);
  const b = out.assignment.boundaries[0];
  const gapNear = out.assignment.gaps.some((g) => Math.abs(g.time - b.time) < 0.25);
  assert.ok(!gapNear, '换弦边界附近不应报漏指');
  // 报告结构完整
  assert.equal(out.report.fingerStats.length, 5);
  assert.ok(out.report.summaries.length >= 3);
  assert.ok(out.report.tempoCurve.length > 0);
  assert.ok(out.timings.totalMs < 5000, `示例分析耗时 ${out.timings.totalMs}ms`);
  console.log(`       （示例归属 ${(acc * 100).toFixed(1)}%，检测 ${out.onsets.length} 下，缺口 ${out.assignment.gaps.length}，总耗时 ${Math.round(out.timings.totalMs)}ms）`);
});

test('120 秒性能集管线 < 3 秒（检测+归属+报告）', () => {
  const rec = generateRecording(buildBenchSpec());
  const t0 = Date.now();
  const out = analyzeSamples(rec.samples, rec.sampleRate, FINGER_MODEL);
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, `120s 分析耗时 ${ms}ms`);
  assert.ok(out.onsets.length > 1200, `bench 检测数 ${out.onsets.length}`);
  console.log(`       （120.7s 录音 ${out.onsets.length} 下，端到端 ${ms}ms）`);
});

console.log(`\\n结果: ${passed} 通过, ${failed} 失败`);
if (failed > 0) process.exit(1);
