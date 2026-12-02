// 五指声学模型：每根手指一个对角高斯（在“录音内稳健标准化”的特征空间）。
// 训练数据来自合成语料的真值对齐；推理时 sequence.ts 还会做少量自适应。

import { FEATURE_DIM, FEATURE_NAMES } from './features';
import type { FingerId } from '../core/types';

export const MODEL_VERSION = 'pipa-finger-gmm-v1';

export interface FingerModel {
  version: string;
  featureNames: string[];
  dim: number;
  /** means[finger][feature] */
  means: number[][];
  /** vars[finger][feature]（对角方差，已含下限） */
  vars: number[][];
  /** 各类先验（长度 5，和为 1）。 */
  priors: number[];
  /** 训练元信息。 */
  trainedOn: { recordings: number; strikes: number; trainLabels: string };
}

export interface LabeledVector {
  vec: number[]; // 已标准化
  finger: FingerId;
}

const VAR_FLOOR = 0.22; // z 空间方差下限，防止小样本/过拟合

export function trainFingerModel(samples: LabeledVector[], meta: FingerModel['trainedOn']): FingerModel {
  const dim = FEATURE_DIM;
  const means = Array.from({ length: 5 }, () => new Array<number>(dim).fill(0));
  const vars = Array.from({ length: 5 }, () => new Array<number>(dim).fill(1));
  const counts = new Array<number>(5).fill(0);
  for (const s of samples) counts[s.finger]++;
  for (let f = 0; f < 5; f++) {
    const n = counts[f];
    if (n === 0) continue;
    const acc = new Array<number>(dim).fill(0);
    for (const s of samples) if (s.finger === f) for (let d = 0; d < dim; d++) acc[d] += s.vec[d];
    for (let d = 0; d < dim; d++) means[f][d] = acc[d] / n;
    const vacc = new Array<number>(dim).fill(0);
    for (const s of samples) if (s.finger === f) for (let d = 0; d < dim; d++) {
      const diff = s.vec[d] - means[f][d];
      vacc[d] += diff * diff;
    }
    for (let d = 0; d < dim; d++) vars[f][d] = Math.max(VAR_FLOOR, vacc[d] / n);
  }
  const total = samples.length || 1;
  const priors = counts.map((c) => (c + 1) / (total + 5)); // 拉普拉斯平滑
  const pSum = priors.reduce((a, b) => a + b, 0);
  return {
    version: MODEL_VERSION,
    featureNames: [...FEATURE_NAMES],
    dim,
    means,
    vars,
    priors: priors.map((p) => p / pSum),
    trainedOn: meta,
  };
}

/** 对角高斯对数似然（含先验），返回每根手指的 log 得分。 */
export function emissionLogScores(z: number[], model: FingerModel): number[] {
  const out = new Array<number>(5).fill(0);
  for (let f = 0; f < 5; f++) {
    let ll = Math.log(model.priors[f] + 1e-12);
    for (let d = 0; d < model.dim; d++) {
      const v = model.vars[f][d];
      const diff = z[d] - model.means[f][d];
      ll += -0.5 * (diff * diff / v + Math.log(2 * Math.PI * v));
    }
    out[f] = ll;
  }
  return out;
}

/** 用当前归属路径的样本对模型做收缩式自适应（Viterbi 训练的一步）。 */
export function adaptModel(model: FingerModel, zByFinger: number[][][], iterations?: number): FingerModel {
  void iterations;
  const means = model.means.map((m) => [...m]);
  const vars = model.vars.map((v) => [...v]);
  for (let f = 0; f < 5; f++) {
    const data: number[][] = zByFinger[f] ?? [];
    const n = data.length;
    if (n < 4) continue;
    const empMean = new Array<number>(model.dim).fill(0);
    for (const z of data) for (let d = 0; d < model.dim; d++) empMean[d] += z[d];
    for (let d = 0; d < model.dim; d++) empMean[d] /= n;
    const empVar = new Array<number>(model.dim).fill(0);
    for (const z of data) for (let d = 0; d < model.dim; d++) {
      const diff = z[d] - empMean[d];
      empVar[d] += diff * diff;
    }
    for (let d = 0; d < model.dim; d++) empVar[d] /= n;
    // 收缩强度：样本越多越相信录音自身分布；保留全局先验锚定
    const lambda = n / (n + 10);
    for (let d = 0; d < model.dim; d++) {
      means[f][d] = lambda * empMean[d] + (1 - lambda) * model.means[f][d];
      vars[f][d] = Math.max(VAR_FLOOR, lambda * empVar[d] + (1 - lambda) * model.vars[f][d]);
    }
  }
  return { ...model, means, vars };
}

/** 把模型序列化为可写入 TS 模块的文本。 */
export function serializeModelTs(model: FingerModel): string {
  return `// 由 scripts/train-model.ts 从合成训练语料自动生成，请勿手改。\n` +
    `import type { FingerModel } from '../finger/model';\n\n` +
    `export const FINGER_MODEL: FingerModel = ${JSON.stringify(model, null, 2)};\n`;
}
