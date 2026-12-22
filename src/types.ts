export type PlayMode = 'drive' | 'walk';

export type WeatherMode = 'light_snow' | 'heavy_snow' | 'aurora_clear';

export type HeadlightMode = 'high' | 'low' | 'off';

export type QualityMode = 'smooth' | 'cinematic';

export type RadioChannel = 0 | 1 | 2 | 3; // 0: 八音盒, 1: 雪夜 Lo-Fi, 2: 圣诞颂歌, 3: 关

export type SurfaceType = 'road' | 'snow' | 'ice' | 'wood';

export interface LandmarkDef {
  id: string;
  name: string;
  shortName: string;
  icon: string;
  x: number;
  z: number;
  radius: number;
  subtitle: string;
  blessing: string;
  walkPreferred?: boolean;
}

export interface LandmarkState extends LandmarkDef {
  discovered: boolean;
  y: number;
}

export interface InputState {
  gas: number;       // 0..1
  brake: number;     // 0..1
  steer: number;     // -1 (left) .. 1 (right)
  moveForward: number; // -1..1 for walking
  moveRight: number;   // -1..1 for walking
  sprint: boolean;
}

export interface HudSnapshot {
  mode: PlayMode;
  speedKmh: number;
  surface: SurfaceType;
  headingRad: number; // 0 = -Z (North), +PI/2 = +X (East)
  playerX: number;
  playerZ: number;
  inCabin: boolean;
  headlight: HeadlightMode;
  wiperOn: boolean;
  cockpitView: boolean;
  weather: WeatherMode;
  radioChannel: RadioChannel;
  nearbyLandmark: LandmarkState | null;
  activeZoneTitle: string | null;
  activeZoneSub: string | null;
  discoveredCount: number;
  totalLandmarks: number;
  driftingOnIce: boolean;
}
