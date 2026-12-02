// 音频引擎：文件解码（多声道 downmix）、AudioWorklet 起音检测
// （OfflineAudioContext 快速渲染，检测确实跑在 AudioWorklet 处理器里）、
// 以及波形回放控制。

import type { RawOnset } from '../core/dsp';

export interface LoadedAudio {
  name: string;
  /** 解码后的 AudioBuffer（播放/波形用，保留原始声道）。 */
  buffer: AudioBuffer;
  /** 单声道 PCM（检测与 Worker 用）。 */
  pcm: Float32Array;
  sampleRate: number;
  duration: number;
}

export interface WorkletDetectResult {
  onsets: RawOnset[];
  usedWorklet: boolean;
  fallbackReason?: string;
}

/** 用共享 AudioContext 解码文件并 downmix 为单声道 PCM。 */
export async function decodeAudioFile(file: File, ctx: BaseAudioContext): Promise<LoadedAudio> {
  const arr = await file.arrayBuffer();
  const buffer = await ctx.decodeAudioData(arr);
  return bufferToMono(buffer, file.name);
}

/** 由合成 PCM 构造 AudioBuffer（内置示例用）。 */
export function pcmToAudioBuffer(ctx: BaseAudioContext, pcm: Float32Array, sampleRate: number, name: string): LoadedAudio {
  const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
  buffer.copyToChannel(pcm as Float32Array<ArrayBuffer>, 0);
  return { name, buffer, pcm: pcm.slice(), sampleRate, duration: pcm.length / sampleRate };
}

export function bufferToMono(buffer: AudioBuffer, name: string): LoadedAudio {
  const n = buffer.length;
  const pcm = new Float32Array(n);
  const ch = buffer.numberOfChannels;
  if (ch === 1) {
    pcm.set(buffer.getChannelData(0));
  } else {
    for (let c = 0; c < ch; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < n; i++) pcm[i] += data[i] / ch;
    }
  }
  return { name, buffer, pcm, sampleRate: buffer.sampleRate, duration: buffer.duration };
}

const WORKLET_URL = new URL('worklets/onset-worklet.js', document.baseURI).href;

/**
 * 在 AudioWorklet 中运行起音检测：把单声道 PCM 放进 OfflineAudioContext，
 * 连接 BufferSource → PipaOnsetDetector(Worklet) → destination，离线快渲染。
 * 渲染结束后发 flush 取回延迟确认的尾部峰。Worklet 不可用时回退同一 DSP 核。
 */
export async function detectOnsetsInWorklet(pcm: Float32Array, sampleRate: number): Promise<WorkletDetectResult> {
  try {
    const OfflineCtor: typeof OfflineAudioContext =
      window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
    if (!OfflineCtor || !('audioWorklet' in OfflineCtor.prototype) && !(window.AudioWorkletNode)) {
      throw new Error('当前浏览器不支持 AudioWorklet');
    }
    const off = new OfflineCtor(1, Math.max(1, pcm.length), sampleRate);
    await off.audioWorklet.addModule(WORKLET_URL);
    const node = new AudioWorkletNode(off, 'pipa-onset-detector');
    const mono = off.createBuffer(1, pcm.length, sampleRate);
    mono.copyToChannel(pcm as Float32Array<ArrayBuffer>, 0);
    const source = off.createBufferSource();
    source.buffer = mono;
    source.connect(node);
    node.connect(off.destination);

    const collected: RawOnset[] = [];
    let flushedResolve: () => void = () => {};
    const flushed = new Promise<void>((resolve) => { flushedResolve = resolve; });
    node.port.onmessage = (e: MessageEvent) => {
      const msg = e.data as { type?: string; onsets?: Array<RawOnset & { id?: number }> } | null;
      if (msg?.type === 'onsets' && Array.isArray(msg.onsets)) {
        for (const o of msg.onsets) {
          const { id: _id, ...r } = o as RawOnset & { id?: number };
          void _id;
          collected.push(r);
        }
      } else if (msg?.type === 'flushed') {
        flushedResolve();
      }
    };

    source.start(0);
    await off.startRendering();
    // 给队列中的 port 消息一个派发窗口，再 flush 尾部
    await new Promise((r) => setTimeout(r, 120));
    node.port.postMessage({ type: 'flush' });
    await Promise.race([
      flushed,
      new Promise<void>((r) => setTimeout(r, 1200)),
    ]);
    await new Promise((r) => setTimeout(r, 60));

    collected.sort((a, b) => a.time - b.time);
    return { onsets: collected, usedWorklet: true };
  } catch (err) {
    console.warn('[engine] AudioWorklet 检测失败，回退主线程 DSP 核：', err);
    const { detectOnsets } = await import('../core/dsp');
    const result = detectOnsets(pcm, sampleRate);
    return {
      onsets: result.onsets,
      usedWorklet: false,
      fallbackReason: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 简单的 AudioBuffer 播放器（带播放头回调）。 */
export class BufferPlayer {
  private ctx: AudioContext | null = null;
  private source: AudioBufferSourceNode | null = null;
  private gain: GainNode | null = null;
  private buffer: AudioBuffer | null = null;
  private startedAt = 0;
  private offset = 0;
  private playing = false;
  private rafId = 0;
  onTime: ((t: number, duration: number) => void) | null = null;
  onEnded: (() => void) | null = null;

  private ensureCtx(): AudioContext {
    if (!this.ctx) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctor();
      this.gain = this.ctx.createGain();
      this.gain.gain.value = 0.9;
      this.gain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }

  load(buffer: AudioBuffer): void {
    this.stop();
    this.buffer = buffer;
    this.offset = 0;
  }

  get duration(): number { return this.buffer?.duration ?? 0; }
  get isPlaying(): boolean { return this.playing; }
  get currentTime(): number {
    if (this.playing && this.ctx) return Math.min(this.duration, this.offset + (this.ctx.currentTime - this.startedAt));
    return this.offset;
  }

  play(from?: number): void {
    if (!this.buffer) return;
    const ctx = this.ensureCtx();
    this.stopSource();
    const start = from ?? this.offset;
    this.source = ctx.createBufferSource();
    this.source.buffer = this.buffer;
    this.source.connect(this.gain!);
    this.source.onended = () => {
      if (this.playing) {
        this.playing = false;
        this.offset = this.duration;
        cancelAnimationFrame(this.rafId);
        this.onTime?.(this.duration, this.duration);
        this.onEnded?.();
      }
    };
    this.source.start(0, Math.max(0, Math.min(start, this.duration - 0.01)));
    this.startedAt = ctx.currentTime;
    this.offset = start;
    this.playing = true;
    this.tick();
  }

  pause(): void {
    if (!this.playing) return;
    this.offset = this.currentTime;
    this.playing = false;
    cancelAnimationFrame(this.rafId);
    this.stopSource();
    this.onTime?.(this.offset, this.duration);
  }

  toggle(): void { if (this.playing) this.pause(); else this.play(); }

  seek(t: number): void {
    const wasPlaying = this.playing;
    this.offset = Math.max(0, Math.min(t, this.duration));
    if (wasPlaying) this.play(this.offset);
    else this.onTime?.(this.offset, this.duration);
  }

  stop(): void {
    this.playing = false;
    cancelAnimationFrame(this.rafId);
    this.stopSource();
    this.offset = 0;
  }

  private stopSource(): void {
    if (this.source) {
      try { this.source.onended = null; this.source.stop(); } catch { /* already stopped */ }
      try { this.source.disconnect(); } catch { /* noop */ }
      this.source = null;
    }
  }

  private tick = (): void => {
    if (!this.playing) return;
    this.onTime?.(this.currentTime, this.duration);
    this.rafId = requestAnimationFrame(this.tick);
  };
}
