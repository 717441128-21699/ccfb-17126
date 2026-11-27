// 全局共享类型定义

/** 冰面类型 */
export enum IceType {
  BlackIce = 1, // 黑冰:又硬又透的好冰
  WhiteIce = 2, // 白冰:夹气泡与雪,较软
  Snow = 3, // 雪覆盖,看不清冰面 -> 不确定
  ThinIce = 4, // 刚冻上的薄冰/暗湿区域
  Water = 5, // 冰窟窿(明水)
  PressureRidge = 6, // 压力脊
  Spring = 7, // 泉眼
  Inlet = 8, // 进水口
}

/** 裂缝形态 */
export enum CrackKind {
  Thermal = 1, // 热胀冷缩长裂缝
  Pressure = 2, // 压力脊
}

/** 世界坐标中的裂缝折线(米) */
export interface CrackGT {
  kind: CrackKind;
  /** 折线点 [x0,y0,x1,y1,...] */
  points: Float64Array;
  /** 宽度(米),每段一个值 */
  width: number;
}

/** 合成世界的完整真值 */
export interface WorldGT {
  widthM: number;
  heightM: number;
  widthPx: number;
  heightPx: number;
  gsd: number; // 米/像素
  /** 逐像素冰型,Uint8,值取 IceType */
  typeMap: Uint8Array;
  /** 逐像素冰厚(厘米),Float32 */
  thicknessCm: Float32Array;
  /** 逐像素雪厚(厘米),Float32 */
  snowDepthCm: Float32Array;
  /** 逐像素裂缝暗化系数(0=无,1=缝内充水最暗),驱动照片渲染的水线对比 */
  crackDark: Float32Array;
  cracks: CrackGT[];
  /** 危险点中心(米) */
  holes: { x: number; y: number; r: number }[];
  springs: { x: number; y: number; r: number }[];
  inlets: { x: number; y: number; r: number }[];
  seed: number;
}

/** 一张航拍照片(纯数据,不依赖 Canvas) */
export interface AerialPhoto {
  id: number;
  /** RGBA,photoW*photoH */
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  /** 照片四角在世界(米)中的位置,顺序 TL,TR,BR,BL */
  cornersM: { x: number; y: number }[];
  /** 中心(米) */
  cx: number;
  cy: number;
  /** 覆盖世界的边长(米,近似方形) */
  footprintM: number;
  /** 旋转角(弧度) */
  heading: number;
  exposure: number;
}

/** 拼接结果 */
export interface Mosaic {
  width: number;
  height: number;
  gsd: number;
  rgba: Uint8ClampedArray;
  /** 每个像素被多少张照片覆盖 */
  coverage: Float32Array;
  photoCount: number;
}

/** 识别结果 */
export interface DetectionResult {
  width: number;
  height: number;
  /** 冰型分类(含雪/薄冰/水/脊/泉眼/进水口) */
  typeMap: Uint8Array;
  /** 裂缝掩膜(0/1) */
  crackMask: Uint8Array;
  /** 压力脊掩膜 */
  ridgeMask: Uint8Array;
  /** 暗湿危险区(窟窿+薄冰+泉眼+进水口) */
  hazardMask: Uint8Array;
  /** 不确定掩膜(雪覆盖等看不清的地方) */
  uncertainMask: Uint8Array;
  /** 连续雪覆盖掩膜(含薄雪,用于分区保守处理;uncertainMask 是其中完全遮蔽的子集) */
  snowCoverMask: Uint8Array;
  /** 到最近危险区的距离(米),Float32 */
  distToHazardM: Float32Array;
  /** 检测到的裂缝宽度估计(像素),仅 crackMask=1 处有效 */
  crackWidthPx: Float32Array;
  /** 检测裂缝折线(像素坐标,用于召回评估) */
  crackLines: { points: number[]; widthPx: number }[];
  /** 拼接灰度场(0-1),供冰厚插值作协变量 */
  gray: Float32Array;
  /** 局部纹理强度(灰度局部标准差) */
  localStd: Float32Array;
}

/** 巡湖员实测点 */
export interface ThicknessSample {
  xM: number;
  yM: number;
  thicknessCm: number;
}

/** 冰厚插值结果 */
export interface ThicknessField {
  width: number;
  height: number;
  gsd: number;
  /** 逐像素冰厚(厘米) */
  thicknessCm: Float32Array;
  /** 逐像素 GP 后验标准差(厘米) */
  sigmaCm: Float32Array;
  /** 留一法结果 */
  loocv: {
    maeCm: number;
    rmseCm: number;
    maxAbsCm: number;
    perSample: { measured: number; predicted: number; err: number }[];
  };
}

/** 安全分区类别 */
export enum ZoneClass {
  Driving = 1, // 可上车
  Walking = 2, // 可上人
  Forbidden = 3, // 禁止上冰
  Uncertain = 4, // 不确定(雪覆盖/证据不足),按禁止处理并单独标色
}

export interface ZoneMap {
  width: number;
  height: number;
  zone: Uint8Array;
  /** 分区依据的各项阈值 */
  params: ZoneParams;
  stats: {
    drivingKm2: number;
    walkingKm2: number;
    forbiddenKm2: number;
    uncertainKm2: number;
  };
}

export interface ZoneParams {
  /** 可上车最小冰厚(厘米) */
  drivingThicknessCm: number;
  /** 可上人最小冰厚(厘米) */
  walkingThicknessCm: number;
  /** 可上车允许的最大 GP 标准差(厘米) */
  maxSigmaCm: number;
  /** 裂缝缓冲距离(米):缓冲带内禁止 */
  crackBufferM: number;
  /** 暗湿危险区缓冲距离(米) */
  hazardBufferM: number;
}

/** 一次飞行任务配置 */
export interface MissionConfig {
  widthM: number;
  heightM: number;
  gsd: number;
  /** 目标照片数量(网格据此反算重叠率) */
  targetPhotoCount: number;
  photoSize: number;
  seed: number;
  /** 雪况:clear 少雪 / patchy 斑状雪 / heavy 大雪 */
  snowRegime: 'clear' | 'patchy' | 'heavy';
}
