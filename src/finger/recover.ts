// 网格辅助的漏检恢复：
// 首轮整串推断后，每个 GapEvent 对应轮换网格上一个“当前没有检测点”的槽位。
// 它可能是真的漏弹（注入漏指/学生漏指，该时刻没有攻击），也可能是检测器在
// 密集余音里漏掉的弱音头（实测多为小指）。用检测帧新颖度曲线在缺口时刻的
// 局部峰值做声学确认，只给“有明确音头证据”的槽位补点，再重跑特征与推断。

import type { FrameNovelty } from '../core/dsp';
import type { GapEvent } from '../core/types';

/** 帧新颖度确认阈值（校准：≥0.95 时可找回多数弱音头，误恢复注入漏指很少）。 */
export const RECOVER_NOVELTY_THRESHOLD = 0.95;

export interface RecoveryCandidate {
  time: number;
  sample: number;
  score: number;
  gap: GapEvent;
}

/** 取时刻 t 附近 ±4 帧内的最大平滑新颖度（与检测器同一条曲线）。 */
export function noveltyAt(frames: FrameNovelty[], timeSec: number, sampleRate: number, hopSize = 128): number {
  if (frames.length === 0) return 0;
  const hopSec = hopSize / sampleRate;
  const fc = Math.round(timeSec / hopSec);
  let best = 0;
  for (let i = Math.max(0, fc - 4); i <= Math.min(frames.length - 1, fc + 4); i++) {
    if (frames[i].novelty > best) best = frames[i].novelty;
  }
  return best;
}

/**
 * 从首轮缺口里挑出有音头证据的位置作为恢复候选，并对 20ms 内的重复候选去重。
 */
export function findRecoveryCandidates(
  frames: FrameNovelty[],
  sampleRate: number,
  gaps: GapEvent[],
  threshold = RECOVER_NOVELTY_THRESHOLD,
): RecoveryCandidate[] {
  const out: RecoveryCandidate[] = [];
  for (const g of gaps) {
    const score = noveltyAt(frames, g.time, sampleRate);
    if (score >= threshold) {
      out.push({ time: g.time, sample: Math.round(g.time * sampleRate), score, gap: g });
    }
  }
  out.sort((a, b) => a.time - b.time);
  const dedup: RecoveryCandidate[] = [];
  for (const c of out) {
    const last = dedup[dedup.length - 1];
    if (last && Math.abs(c.time - last.time) < 0.02) {
      if (c.score > last.score) dedup[dedup.length - 1] = c;
      continue;
    }
    dedup.push(c);
  }
  return dedup;
}
