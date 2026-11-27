// WebGL2 大图渲染器:纹理上载、平移缩放、多模式着色(原始/冰型/裂缝/危险/冰厚/分区)
import { DetectionResult, IceType, ThicknessField, ZoneClass, ZoneMap } from '../core/types';

export type ViewMode = 'raw' | 'iceType' | 'crack' | 'hazard' | 'thickness' | 'zone';

const VERT = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
uniform vec2 u_viewport;
uniform vec2 u_center;
uniform float u_scale;
uniform vec2 u_texSize;
void main() {
  vec2 world = a_pos * u_texSize;
  vec2 rel = (world - u_center) * u_scale;
  vec2 ndc = vec2(rel.x / u_viewport.x, -rel.y / u_viewport.y) * 2.0;
  v_uv = a_pos;
  gl_Position = vec4(ndc, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_image;
uniform sampler2D u_type;
uniform sampler2D u_crack;
uniform sampler2D u_hazard;
uniform sampler2D u_uncertain;
uniform sampler2D u_zone;
uniform sampler2D u_thick;
uniform int u_mode;
uniform float u_gsd;

vec3 typeColor(float t) {
  if (t < 0.5) return vec3(0.35);
  if (t < 1.5) return vec3(0.10, 0.16, 0.26);   // 黑冰 深蓝黑
  if (t < 2.5) return vec3(0.72, 0.75, 0.80);   // 白冰 乳白灰
  if (t < 3.5) return vec3(0.85, 0.85, 0.90);   // 雪
  if (t < 4.5) return vec3(0.30, 0.36, 0.42);   // 薄冰
  if (t < 5.5) return vec3(0.02, 0.05, 0.10);   // 明水
  if (t < 6.5) return vec3(0.85, 0.90, 0.96);   // 压力脊
  if (t < 7.5) return vec3(0.45, 0.42, 0.30);   // 泉眼
  return vec3(0.30, 0.40, 0.45);                // 进水口
}

vec3 zoneColor(float z) {
  if (z < 1.5) return vec3(0.15, 0.75, 0.25);   // 可上车 绿
  if (z < 2.5) return vec3(0.85, 0.85, 0.20);   // 可上人 黄
  if (z < 3.5) return vec3(0.85, 0.20, 0.20);   // 禁止 红
  return vec3(0.55, 0.55, 0.60);                // 不确定 灰
}

void main() {
  vec3 base = texture(u_image, v_uv).rgb;
  float typeV = texture(u_type, v_uv).r;
  float crackV = texture(u_crack, v_uv).r;
  float hazV = texture(u_hazard, v_uv).r;
  float uncV = texture(u_uncertain, v_uv).r;
  float zoneV = texture(u_zone, v_uv).r;
  float thickV = texture(u_thick, v_uv).r;

  if (u_mode == 0) {
    outColor = vec4(base, 1.0);
  } else if (u_mode == 1) {
    outColor = vec4(typeColor(typeV), 1.0);
  } else if (u_mode == 2) {
    vec3 col = base * 0.55;
    if (crackV > 0.5) col = vec3(1.0, 0.15, 0.15);
    if (uncV > 0.5) col = mix(col, vec3(0.6, 0.6, 0.85), 0.6);
    outColor = vec4(col, 1.0);
  } else if (u_mode == 3) {
    vec3 col = base * 0.5;
    if (hazV > 0.5) col = vec3(1.0, 0.55, 0.1);
    if (uncV > 0.5) col = mix(col, vec3(0.6, 0.6, 0.85), 0.6);
    outColor = vec4(col, 1.0);
  } else if (u_mode == 4) {
    // 冰厚:蓝(薄)-> 青 -> 绿 -> 黄 -> 红(厚),范围 0~70cm
    float t = clamp(thickV / 70.0, 0.0, 1.0);
    vec3 lo = vec3(0.1, 0.2, 0.9);
    vec3 hi = vec3(0.95, 0.2, 0.1);
    vec3 col = mix(lo, hi, smoothstep(0.0, 1.0, t));
    outColor = vec4(col, 1.0);
  } else {
    outColor = vec4(zoneColor(zoneV), 1.0);
  }
}`;

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error('着色器编译失败: ' + gl.getShaderInfoLog(sh));
  }
  return sh;
}

/** 把单通道 Uint8/Float32 栅格转成 R8 或 R16F 纹理数据 */
function uploadByteTexture(gl: WebGL2RenderingContext, data: Uint8Array, slot: number): WebGLTexture {
  const tex = gl.createTexture()!;
  gl.activeTexture(gl.TEXTURE0 + slot);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

export class IceRenderer {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private textures: Record<string, WebGLTexture> = {};
  private w = 0;
  private h = 0;
  center = { x: 0, y: 0 };
  scale = 1;
  mode: ViewMode = 'raw';

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { antialias: false });
    if (!gl) throw new Error('当前浏览器不支持 WebGL2');
    this.gl = gl;
    const vs = compile(gl, gl.VERTEX_SHADER, VERT);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('链接失败: ' + gl.getProgramInfoLog(prog));
    this.program = prog;
    // 全屏四边形(纹理坐标 0..1)
    const quad = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.vao = vao;
    this.bindPanZoom();
  }

  private bindPanZoom() {
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    this.canvas.addEventListener('mousedown', (e) => {
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
    });
    window.addEventListener('mouseup', () => (dragging = false));
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      this.center.x -= (e.clientX - lastX) / this.scale;
      this.center.y -= (e.clientY - lastY) / this.scale;
      lastX = e.clientX;
      lastY = e.clientY;
      this.draw();
    });
    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        this.scale = Math.max(0.05, Math.min(40, this.scale * factor));
        this.draw();
      },
      { passive: false },
    );
  }

  private slotFor(name: string): number {
    return { image: 0, type: 1, crack: 2, hazard: 3, uncertain: 4, zone: 5, thick: 6 }[name] ?? 0;
  }

  setMosaic(rgba: Uint8ClampedArray, w: number, h: number) {
    const gl = this.gl;
    this.w = w;
    this.h = h;
    this.center = { x: w / 2, y: h / 2 };
    const tex = this.textures.image || gl.createTexture()!;
    this.textures.image = tex;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    this.scale = Math.min(this.canvas.width / w, this.canvas.height / h);
  }

  setByteLayer(name: 'type' | 'crack' | 'hazard' | 'uncertain' | 'zone', data: Uint8Array) {
    const gl = this.gl;
    const slot = this.slotFor(name);
    const tex = this.textures[name] || uploadByteTexture(gl, data, slot);
    this.textures[name] = tex;
    gl.activeTexture(gl.TEXTURE0 + slot);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, this.w, this.h, 0, gl.RED, gl.UNSIGNED_BYTE, data);
  }

  /** 冰厚(厘米 Float32)经归一化后存为字节纹理(0..255 对应 0..85cm) */
  setThickness(data: Float32Array) {
    const gl = this.gl;
    const bytes = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) bytes[i] = Math.max(0, Math.min(255, Math.round((data[i] / 85) * 255)));
    const slot = this.slotFor('thick');
    const tex = this.textures.thick || uploadByteTexture(gl, bytes, slot);
    this.textures.thick = tex;
    gl.activeTexture(gl.TEXTURE0 + slot);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, this.w, this.h, 0, gl.RED, gl.UNSIGNED_BYTE, bytes);
  }

  setMode(mode: ViewMode) {
    this.mode = mode;
    this.draw();
  }

  draw() {
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.08, 0.09, 0.11, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    const u = (n: string) => gl.getUniformLocation(this.program, n);
    gl.uniform2f(u('u_viewport'), this.canvas.width, this.canvas.height);
    gl.uniform2f(u('u_center'), this.center.x, this.center.y);
    gl.uniform1f(u('u_scale'), this.scale);
    gl.uniform2f(u('u_texSize'), this.w, this.h);
    gl.uniform1i(u('u_mode'), { raw: 0, iceType: 1, crack: 2, hazard: 3, thickness: 4, zone: 5 }[this.mode]);
    for (const [name, slot] of Object.entries({ image: 0, type: 1, crack: 2, hazard: 3, uncertain: 4, zone: 5, thick: 6 })) {
      gl.activeTexture(gl.TEXTURE0 + slot);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[name] || null);
      gl.uniform1i(u('u_' + name), slot);
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(rect.width * dpr));
    this.canvas.height = Math.max(1, Math.round(rect.height * dpr));
    this.draw();
  }
}

export const VIEW_MODE_LABELS: Record<ViewMode, string> = {
  raw: '原始拼图',
  iceType: '冰型分类',
  crack: '裂缝/不确定',
  hazard: '危险暗湿区',
  thickness: '冰厚分布',
  zone: '安全分区',
};

export const ICE_TYPE_LEGEND: { label: string; type: IceType; color: string }[] = [
  { label: '黑冰(好冰)', type: IceType.BlackIce, color: '#1a2942' },
  { label: '白冰(偏软)', type: IceType.WhiteIce, color: '#b8c0cc' },
  { label: '雪(不确定)', type: IceType.Snow, color: '#d9d9e6' },
  { label: '新冻薄冰', type: IceType.ThinIce, color: '#4d5c6b' },
  { label: '冰窟窿明水', type: IceType.Water, color: '#050d1a' },
  { label: '压力脊', type: IceType.PressureRidge, color: '#d9e6f5' },
  { label: '泉眼', type: IceType.Spring, color: '#736b4d' },
  { label: '进水口', type: IceType.Inlet, color: '#4d6673' },
];

export const ZONE_LEGEND: { label: string; zone: ZoneClass; color: string }[] = [
  { label: '可上车', zone: ZoneClass.Driving, color: '#26bf40' },
  { label: '可上人', zone: ZoneClass.Walking, color: '#d9d933' },
  { label: '禁止上冰', zone: ZoneClass.Forbidden, color: '#d93333' },
  { label: '不确定', zone: ZoneClass.Uncertain, color: '#8c8c99' },
];

export type { DetectionResult, ThicknessField, ZoneMap };
