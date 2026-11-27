// 全局应用状态(轻量可观察 store)
import {
  AerialPhoto,
  DetectionResult,
  MissionConfig,
  Mosaic,
  ThicknessField,
  ThicknessSample,
  WorldGT,
  ZoneMap,
} from '../core/types';

export type Stage = 'idle' | 'world' | 'photos' | 'stitch' | 'detect' | 'interpolate' | 'zone' | 'done' | 'error';

export interface AppState {
  cfg: MissionConfig;
  gt: WorldGT | null;
  photos: AerialPhoto[] | null;
  mosaic: Mosaic | null;
  detection: DetectionResult | null;
  samples: ThicknessSample[];
  field: ThicknessField | null;
  zones: ZoneMap | null;
  stage: Stage;
  stageProgress: number;
  stageLabel: string;
  error: string | null;
  timings: Record<string, number>;
}

type Listener = (s: AppState) => void;

const initialCfg: MissionConfig = {
  widthM: 120,
  heightM: 90,
  gsd: 0.025,
  targetPhotoCount: 120,
  photoSize: 200,
  seed: 42,
  snowRegime: 'patchy',
};

class Store {
  state: AppState = {
    cfg: initialCfg,
    gt: null,
    photos: null,
    mosaic: null,
    detection: null,
    samples: [],
    field: null,
    zones: null,
    stage: 'idle',
    stageProgress: 0,
    stageLabel: '',
    error: null,
    timings: {},
  };
  private listeners = new Set<Listener>();

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  update(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn(this.state));
  }

  setStage(stage: Stage, label = '', progress = 0): void {
    this.update({ stage, stageLabel: label, stageProgress: progress });
  }
}

export const store = new Store();
