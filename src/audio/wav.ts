// 极简 PCM WAV 编解码（16-bit PCM 为主，也读 8/24/32-bit PCM 与 float32）。
// 测试语料由本模块写出，浏览器 File 导入则交给 decodeAudioData。

export function encodeWav(samples: Float32Array, sampleRate: number, channels = 1): ArrayBuffer {
  const blockAlign = channels * 2;
  const dataSize = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeStr = (off: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return buffer;
}

export interface DecodedWav {
  samples: Float32Array; // 单声道（多声道已平均 downmix）
  sampleRate: number;
  channels: number;
}

export function decodeWav(buffer: ArrayBuffer | Uint8Array): DecodedWav {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (riff !== 'RIFF') throw new Error('不是 WAV 文件（缺少 RIFF 头）');
  const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (wave !== 'WAVE') throw new Error('不是 WAV 文件（缺少 WAVE 标识）');

  let offset = 12;
  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 44100;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataLength = 0;
  while (offset + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const size = dv.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      audioFormat = dv.getUint16(body, true);
      channels = dv.getUint16(body + 2, true);
      sampleRate = dv.getUint32(body + 4, true);
      bitsPerSample = dv.getUint16(body + 14, true);
    } else if (id === 'data') {
      dataOffset = body;
      dataLength = size;
      break;
    }
    offset = body + size + (size % 2); // chunk 按偶数字节对齐
  }
  if (dataOffset < 0) throw new Error('WAV 中没有 data 块');
  dataLength = Math.min(dataLength, bytes.length - dataOffset);

  const frames = Math.floor(dataLength / (channels * (bitsPerSample / 8)));
  const out = new Float32Array(frames);
  const bytesPerSample = bitsPerSample / 8;
  for (let i = 0; i < frames; i++) {
    let acc = 0;
    for (let c = 0; c < channels; c++) {
      const p = dataOffset + (i * channels + c) * bytesPerSample;
      let v = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        v = dv.getFloat32(p, true);
      } else if (bitsPerSample === 16) {
        v = dv.getInt16(p, true) / 32768;
      } else if (bitsPerSample === 24) {
        const int24 = bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16);
        v = (int24 << 8) / 0x80000000;
      } else if (bitsPerSample === 8) {
        v = (bytes[p] - 128) / 128;
      } else if (bitsPerSample === 32 && audioFormat === 1) {
        v = dv.getInt32(p, true) / 2147483648;
      }
      acc += v;
    }
    out[i] = acc / channels;
  }
  return { samples: out, sampleRate, channels };
}
