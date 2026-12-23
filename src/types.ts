export type PlayMode = 'drive' | 'walk';

export type WeatherMode = 'light_snow' | 'heavy_snow' | 'aurora_clear';

export type HeadlightMode = 'high' | 'low' | 'off';

export type QualityMode = 'smooth' | 'cinematic';

export type RadioChannel = 0 | 1 | 2 | 3; // 0: 八音盒, 1: 雪夜 Lo-Fi, 2: 圣诞颂歌, 3: 关

export type SurfaceType = 'road' | 'snow' | 'ice' | 'wood';

export type PhotoFilter = 'none' | 'warm_film' | 'nordic_cold' | 'vintage_gold';

export interface ShareBlessing {
  to: string;
  msg: string;
  from?: string;
}

export interface ActivityPrompt {
  id:
    | 'landmark'
    | 'pickup_gifts'
    | 'deliver_gift'
    | 'sit_campfire'
    | 'light_tree'
    | 'build_snowman'
    | 'snow_angel'
    | 'open_surprise_gift'
    | 'greet_gingerbread';
  label: string;
  icon: string;
  targetId?: string;
}

export interface WorldButtonProjection {
  visible: boolean;
  x: number;
  y: number;
  inRange: boolean;
  distanceM: number;
  label: string;
  actionId: 'open_surprise_gift';
}

export interface DebugPerfStats {
  fps: number;
  minFps?: number;
  avgFrameMs: number;
  sampleCount?: number;
  calls: number;
  triangles: number;
  geometries: number;
  textures: number;
  pointLightCount?: number;
  pixelRatio: number;
  msaaSamples: number;
  gtaoEnabled: boolean;
  quality: QualityMode;
}

export interface ActiveQuestGuide {
  id: string;
  icon: string;
  title: string;
  subtitle: string;
  targetX: number;
  targetZ: number;
  distanceM: number;
  progressText?: string;
  kind: 'surprise' | 'gift' | 'house' | 'tree' | 'campfire' | 'landmark' | 'midnight';
}

export interface QuestChecklistItem {
  id: string;
  icon: string;
  title: string;
  subtitle: string;
  done: boolean;
  progressText: string;
  targetX?: number;
  targetZ?: number;
  isPrimary?: boolean;
}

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
  clockText: string;
  countdownSecLeft: number;
  midnightTriggered: boolean;
  giftsCarried: number;
  giftsDelivered: number;
  giftsTotal: number;
  treeLit: boolean;
  sittingCampfire: boolean;
  photoMode: boolean;
  photoFilter: PhotoFilter;
  snowmenCount: number;
  gingerbreadUnboxed: boolean;
  activePrompt: ActivityPrompt | null;
  giftOverlay: WorldButtonProjection | null;
  activeGuide: ActiveQuestGuide | null;
  quests: QuestChecklistItem[];
  pinnedTargetId: string | null;
  debugStats: DebugPerfStats | null;
}
