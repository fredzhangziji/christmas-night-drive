import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import type {
  ActivityPrompt,
  DebugPerfStats,
  HeadlightMode,
  HudSnapshot,
  InputState,
  LandmarkState,
  PhotoFilter,
  PlayMode,
  QualityMode,
  QuestChecklistItem,
  RadioChannel,
  ShareBlessing,
  SurfaceType,
  WeatherMode,
  WorldButtonProjection,
} from '../types';
import {
  CABIN_POS,
  CAMPFIRE_POS,
  LANDMARK_DEFS,
  PIER_BOUNDS,
  SQUARE_POS,
  SUMMIT_POS,
  SURPRISE_GIFT_POS,
  getRoadNetwork,
  getSurfaceType,
  getTerrainHeight,
  getWalkGroundHeight,
  isInsideCabin,
  isOnFrozenLake,
  isOnPier,
} from '../world/terrain';
import { AtmosphereSystem, type SnowMotionContext } from '../world/atmosphere';
import { TownWorld } from '../world/town';
import { LivingWorld } from '../world/livingWorld';
import { DynamicLightPool } from '../world/lightPool';
import { loadCoreRealisticAssets, loadDeferredPropModels } from '../world/assets';
import { CinematicGradeShader, setShaderMobileMode } from '../world/shaders';
import { SnowCar } from '../vehicle/car';
import { RADIO_FULL_NAMES, SoundEngine } from '../audio/soundEngine';
import { ActivitiesSystem } from './activities';

interface WindshieldFlake {
  x: number;
  y: number;
  r: number;
  alpha: number;
}

export interface EngineCallbacks {
  onHudUpdate: (hud: HudSnapshot) => void;
  onLandmarkDiscovered: (landmark: LandmarkState, isAllDone: boolean) => void;
  onToast: (message: string) => void;
  onGiftOverlayFrame?: (proj: WorldButtonProjection | null) => void;
}

export type GameEngineOptions = EngineCallbacks;

const MAX_FOOTPRINTS = 60;
const FOOTPRINT_STRIDE_M = 0.68;
const ZONE_BANNER_DURATION_SEC = 3.8;

/**
 * 步行积雪凹印贴图（柔和冬靴前掌+鞋跟冷蓝凹陷阴影与微亮雪边，64×128，1 Draw Call 复用）
 */
function createSnowFootprintTexture(): THREE.CanvasTexture {
  const w = 64;
  const h = 128;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, w, h);

    // 外围一圈极柔和被踩出的微亮雪脊
    ctx.save();
    ctx.filter = 'blur(4px)';
    ctx.fillStyle = 'rgba(226, 240, 255, 0.24)';
    ctx.beginPath();
    ctx.ellipse(32, 42, 22, 34, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(32, 95, 16, 22, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 柔和冷蓝凹陷靴底印（前掌偏宽圆 + 足弓微收 + 浑圆靴跟）
    ctx.save();
    ctx.filter = 'blur(2.5px)';
    const soleGrad = ctx.createRadialGradient(32, 62, 6, 32, 64, 58);
    soleGrad.addColorStop(0, 'rgba(24, 46, 78, 0.62)');
    soleGrad.addColorStop(0.68, 'rgba(34, 60, 96, 0.46)');
    soleGrad.addColorStop(1, 'rgba(42, 70, 110, 0.14)');
    ctx.fillStyle = soleGrad;
    ctx.beginPath();
    ctx.ellipse(32, 42, 17, 29, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(32, 95, 12.5, 17.5, 0, 0, Math.PI * 2);
    ctx.fill();
    // 细微足弓连接
    ctx.fillRect(22, 64, 20, 16);
    ctx.restore();

    // 细腻雪地靴防滑沟槽阴影
    ctx.save();
    ctx.filter = 'blur(1px)';
    ctx.fillStyle = 'rgba(18, 34, 60, 0.28)';
    for (const ty of [26, 38, 50, 90, 102]) {
      ctx.fillRect(19, ty, 26, 3.2);
    }
    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export type InitProgressCallback = (percent: number, stageText: string) => void;

function nextPaintFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/**
 * 过滤透明、叠加雾锥、挡风玻璃、雪粒、反光冰湖与镂空针叶卡片的 GTAOPass：
 * - 避免 MeshNormalMaterial 把挡风玻璃/光束锥/雪花/Reflector 渲染进深度缓冲造成误遮蔽或重复渲染
 * - 保留椅子、树桩、岩石、建筑墙角、车内中控台与方向盘的扎实接触环境光遮蔽
 */
class FilteredGTAOPass extends GTAOPass {
  private visibilityBackup = new Map<THREE.Object3D, boolean>();

  override overrideVisibility(): void {
    const cache = this.visibilityBackup;
    cache.clear();
    this.scene.traverse((obj) => {
      cache.set(obj, obj.visible);
      if (!obj.visible) return;
      if (
        (obj as THREE.Points).isPoints ||
        (obj as THREE.Line).isLine ||
        (obj as THREE.Sprite).isSprite ||
        obj.userData?.skipGTAO === true ||
        obj.type === 'Reflector' ||
        'getRenderTarget' in obj
      ) {
        obj.visible = false;
        return;
      }
      if (obj instanceof THREE.Mesh) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        if (mats.length > 0) {
          let skipAll = true;
          for (let i = 0; i < mats.length; i++) {
            const m = mats[i];
            if (!m) continue;
            const isOverlayOrCutout =
              m.transparent ||
              m.depthWrite === false ||
              m.blending === THREE.AdditiveBlending ||
              m.alphaTest > 0;
            if (!isOverlayOrCutout) {
              skipAll = false;
              break;
            }
          }
          if (skipAll) {
            obj.visible = false;
          }
        }
      }
    });
  }

  override restoreVisibility(): void {
    const cache = this.visibilityBackup;
    this.scene.traverse((obj) => {
      const prev = cache.get(obj);
      if (prev !== undefined) {
        obj.visible = prev;
      }
    });
    cache.clear();
  }
}

const PHOTO_FILTER_INDEX: Record<PhotoFilter, number> = {
  none: 0,
  warm_film: 1,
  nordic_cold: 2,
  vintage_gold: 3,
};

export class ChristmasNightEngine {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  atmosphere!: AtmosphereSystem;
  town!: TownWorld;
  livingWorld!: LivingWorld;
  lightPool!: DynamicLightPool;
  activities!: ActivitiesSystem;
  car!: SnowCar;
  sound = new SoundEngine();

  readonly debugMode: boolean;
  readonly isMobile: boolean;

  private moonLight!: THREE.DirectionalLight;
  private composer: EffectComposer | null = null;
  private gtaoPass: FilteredGTAOPass | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private gradePass: ShaderPass | null = null;
  private composerMsaaSamples = 0;
  private composerIsMobileProfile = false;
  private lastUsedComposer = false;
  private deferredAssetsLoaded = false;
  private scenePointLightCount = 0;

  private readonly fpsWindow = new Float32Array(60);
  private fpsWindowIndex = 0;
  private fpsWindowFilled = 0;
  private lastFrameCalls = 0;
  private lastFrameTriangles = 0;
  private activeRuntimeSec = 0;
  private minFpsBucketSec = 0;
  private minFpsBucketFrames = 0;
  private readonly minFpsHistory: Array<{ timeSec: number; fps: number }> = [];

  // 移动端平滑自适应 DPR 保护状态（不触发着色器重编、不改动 castShadow）
  private mobileAdaptiveDprCap: number | null = null;
  private adaptiveAccumSec = 0;
  private adaptiveFrameCount = 0;
  private adaptiveHighFpsStreakSec = 0;

  private latestPerfStats: DebugPerfStats = {
    fps: 0,
    minFps: 0,
    avgFrameMs: 0,
    sampleCount: 0,
    calls: 0,
    triangles: 0,
    geometries: 0,
    textures: 0,
    pixelRatio: 1,
    msaaSamples: 0,
    gtaoEnabled: false,
    quality: 'cinematic',
    pointLightCount: 0,
  };

  private readonly snowCarVelocity = new THREE.Vector3();
  private readonly snowMotionCtx: SnowMotionContext = {
    carVelocity: this.snowCarVelocity,
    headlightPower: 0,
  };

  private sceneCanvas: HTMLCanvasElement;
  private windshieldCanvas: HTMLCanvasElement;
  private windshieldCtx: CanvasRenderingContext2D | null;
  private windshieldFlakes: WindshieldFlake[] = [];
  private windshieldAccum = 0;
  private windshieldDirty = false;
  private windshieldCachedFrostGrad: CanvasGradient | null = null;
  private callbacks: EngineCallbacks;

  ready = false;
  initDurationMs = 0;
  started = false;
  mode: PlayMode = 'drive';
  cockpitView = true;
  quality: QualityMode = 'cinematic';
  photoMode = false;
  photoFilter: PhotoFilter = 'none';
  landmarks: LandmarkState[] = [];
  private pinnedTargetId: string | null = null;
  private pinnedTargetWasDone = false;

  get pinnedLandmarkId(): string | null {
    return this.pinnedTargetId;
  }

  private shareBlessing: ShareBlessing | null = null;
  private photoOrbitYaw = 0;
  private photoOrbitPitch = 0.22;
  private photoOrbitDist = 5.5;
  private photoPivot = new THREE.Vector3();
  private campfireOrbitAngle = 0.6;
  private campfireCamTarget = new THREE.Vector3();
  private savedWalkYawBeforeCampfire = 0;
  private savedWalkPitchBeforeCampfire = 0;
  private snowAngelLookTimer = 0;
  private tmpThrowOrigin = new THREE.Vector3();
  private tmpThrowDir = new THREE.Vector3();
  private tmpThrowRight = new THREE.Vector3();

  input: InputState = {
    gas: 0,
    brake: 0,
    steer: 0,
    moveForward: 0,
    moveRight: 0,
    sprint: false,
  };

  private lookYawOffset = 0;
  private lookPitch = -0.02;
  private lookTouchActive = false;
  private lookIdleTimer = 0;

  private walkerPos = new THREE.Vector3();
  private walkerYaw = 0;
  private walkerPitch = 0;
  private walkBobPhase = 0;
  private stepDistAccum = 0;
  private walkerSurface: SurfaceType = 'snow';
  private wasInCabin = false;

  // 步行雪地脚印环形缓冲（单一 InstancedMesh，1 Draw Call，零阴影与零每帧分配）
  private footprintMesh: THREE.InstancedMesh | null = null;
  private footprintCursor = 0;
  private footprintCount = 0;
  private footprintDistAccum = 0.35;
  private footprintSide = 1;
  private readonly tmpFpDummy = new THREE.Object3D();
  private readonly tmpFpUp = new THREE.Vector3(0, 1, 0);
  private readonly tmpFpNormal = new THREE.Vector3();
  private readonly tmpFpQuatA = new THREE.Quaternion();
  private readonly tmpFpQuatB = new THREE.Quaternion();

  // 60fps 3D 神秘礼盒屏幕投影缓存（零每帧分配）
  private readonly giftAnchorWorld = new THREE.Vector3();
  private readonly giftAnchorNdc = new THREE.Vector3();
  private readonly giftCamToAnchor = new THREE.Vector3();
  private readonly giftCamForward = new THREE.Vector3();
  private readonly giftOverlayScratch: WorldButtonProjection = {
    visible: false,
    x: 0,
    y: 0,
    inRange: false,
    distanceM: 0,
    label: '',
    actionId: 'open_surprise_gift',
  };
  private latestGiftOverlay: WorldButtonProjection | null = null;
  private lastSentGiftOverlayVisible = false;

  // 区域提示横幅 3.8s 自动淡出状态
  private activeZoneId: string | null = null;
  private zoneBannerTimer = 0;

  private introAngle = 0.25;
  private rafId = 0;
  private lastTime = 0;
  private elapsed = 0;
  private hudEmitTimer = 0;
  private finaleFireworkTimer = 0;
  private finaleFireworksLeft = 0;

  private tmpWorldPos = new THREE.Vector3();
  private tmpQuat = new THREE.Quaternion();
  private readonly tmpLookQuat = new THREE.Quaternion();
  private tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly tmpLightFocus = new THREE.Vector3();
  private readonly tmpCamForward = new THREE.Vector3();
  private readonly tmpLightForwardXZ = { x: 0, z: -1 };

  constructor(
    sceneCanvas: HTMLCanvasElement,
    windshieldCanvas: HTMLCanvasElement,
    callbacks: EngineCallbacks,
  ) {
    this.sceneCanvas = sceneCanvas;
    this.windshieldCanvas = windshieldCanvas;
    this.windshieldCtx = windshieldCanvas.getContext('2d');
    this.callbacks = callbacks;
    this.debugMode = new URLSearchParams(window.location.search).get('debug') === '1';
    this.isMobile =
      window.innerWidth < 900 || /MicroMessenger|iPhone|Android/i.test(navigator.userAgent);

    // 移动端默认流畅画质（硬件 MSAA 直出、零 11-pass Bloom），桌面端默认电影级画质
    this.quality = this.isMobile ? 'smooth' : 'cinematic';
    this.latestPerfStats.quality = this.quality;

    this.renderer = new THREE.WebGLRenderer({
      canvas: sceneCanvas,
      antialias: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.02;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.info.autoReset = false;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x040810);
    this.scene.fog = new THREE.FogExp2(0x07101c, 0.0068);

    this.camera = new THREE.PerspectiveCamera(64, window.innerWidth / window.innerHeight, 0.08, 420);
  }

  /**
   * 异步加载全套真实 CC0/MIT HDRI、照片扫描 PBR 贴图与 3A 写实 3D 模型并组装物理光影管线
   */
  async initAsync(onProgress?: InitProgressCallback): Promise<number> {
    const t0 = performance.now();

    // 在任何材质与世界网格构建之前锁定移动端轻量着色器模式
    setShaderMobileMode(this.isMobile);

    onProgress?.(6, '正在极速初始化核心圣诞广场与离线 Draco 解码器…');
    await nextPaintFrame();

    // Stage 1：仅加载核心圣诞广场 PBR 纹理与 3 个高频写实模型，其余场景道具后台静默载入
    const coreAssets = await loadCoreRealisticAssets(this.renderer, (pct, stage) => {
      onProgress?.(pct, stage);
    });

    // 程序化午夜星空 PMREM 驱动全场景物理环境光反射；背景用超锐度午夜星空穹顶
    this.scene.environment = coreAssets.nightEnvMap;
    this.scene.environmentIntensity = 0.95;
    this.scene.background = new THREE.Color(0x040812);

    // 严格物理克制月光（深沉圣诞寒夜基调，突出暖灯与车头大灯戏剧张力）
    const hemi = new THREE.HemisphereLight(0x2a456b, 0x080d16, 0.32);
    this.scene.add(hemi);

    this.moonLight = new THREE.DirectionalLight(0x90b6e4, 0.85);
    this.moonLight.position.set(-48, 66, -70);
    this.moonLight.castShadow = true;
    const moonShadowSize = this.isMobile ? 768 : 1024;
    this.moonLight.shadow.mapSize.set(moonShadowSize, moonShadowSize);
    this.moonLight.shadow.camera.near = 8;
    this.moonLight.shadow.camera.far = 185;
    const d = this.isMobile ? 48 : 58;
    this.moonLight.shadow.camera.left = -d;
    this.moonLight.shadow.camera.right = d;
    this.moonLight.shadow.camera.top = d;
    this.moonLight.shadow.camera.bottom = -d;
    this.moonLight.shadow.bias = -0.0005;
    this.moonLight.shadow.normalBias = 0.035;
    this.scene.add(this.moonLight, this.moonLight.target);

    // 一次性分配固定槽位的动态点光源池（移动端 3 槽紧凑半径防密集灯群 4× PBR 重叠尖峰，桌面端 6 槽全范围）
    this.lightPool = this.isMobile
      ? new DynamicLightPool(this.scene, 3, { distanceScale: 0.84, maxDistance: 19 })
      : new DynamicLightPool(this.scene, 6);

    onProgress?.(95, '正在布置紧凑北欧圣诞广场、市集摊位与冷杉雪林…');
    await nextPaintFrame();
    this.town = new TownWorld(this.scene, coreAssets, this.lightPool, this.isMobile);
    this.livingWorld = new LivingWorld(this.scene, this.lightPool);
    this.activities = new ActivitiesSystem(
      this.scene,
      this.town.collisions,
      {
        onToast: (msg) => this.callbacks.onToast(msg),
        onMidnight: () => {
          this.sound.playChurchBell(6);
          this.town.setChristmasTreeLit(true);
          this.town.triggerCelebration();
          this.atmosphere.triggerFinaleBoost();
          this.finaleFireworksLeft = Math.max(this.finaleFireworksLeft, 22);
          this.finaleFireworkTimer = 0.25;
          this.atmosphere.summonSantaSleigh();
          this.showActiveMidnightSkyBlessing();
          this.callbacks.onToast('🔔 零点钟声敲响！整座圣诞雪谷为你点亮');
          this.emitHud();
        },
        onGiftPickedUp: (total) => {
          this.sound.playGiftChime();
          this.callbacks.onToast(`🎁 已领取 ${total} 份圣诞礼物！步行送往广场周围木屋门口吧`);
          this.emitHud();
        },
        onGiftDelivered: (houseId, houseName, delivered, total) => {
          this.sound.playGiftChime();
          this.town.setHouseGiftLit(houseId);
          if (delivered === total) {
            const pos = this.getCurrentPlayerPos();
            this.atmosphere.launchFirework(pos.x, pos.z, this.getCurrentHeadingRad());
            this.finaleFireworksLeft = Math.max(this.finaleFireworksLeft, 6);
            this.finaleFireworkTimer = 0.35;
            this.callbacks.onToast(`✨ 全部 ${total} 份圣诞礼物已送达！整条木屋街为你亮起暖灯`);
          } else {
            this.callbacks.onToast(`🎁 已在「${houseName}」门口放下礼物（${delivered}/${total}）`);
          }
          this.emitHud();
        },
        onTreeLit: () => {
          this.sound.playLandmarkChime(false);
          this.town.setChristmasTreeLit(true);
          const pos = this.getCurrentPlayerPos();
          this.atmosphere.launchFirework(pos.x, pos.z, this.getCurrentHeadingRad());
          this.callbacks.onToast('🎄 圣诞巨树已由你亲手点亮！暖金灯海照亮雪夜广场');
          this.emitHud();
        },
        onCampfireSitChanged: (sitting) => {
          this.sound.setCampfireAcousticMode(sitting);
          if (sitting) {
            this.savedWalkYawBeforeCampfire = this.walkerYaw;
            this.savedWalkPitchBeforeCampfire = this.walkerPitch;
            this.campfireOrbitAngle = Math.atan2(
              this.walkerPos.x - CAMPFIRE_POS.x,
              this.walkerPos.z - CAMPFIRE_POS.z,
            );
            this.callbacks.onToast('🔥 已坐下烤火，听一曲林间木吉他与柴火噼啪声');
          } else {
            this.walkerYaw = this.savedWalkYawBeforeCampfire;
            this.walkerPitch = this.savedWalkPitchBeforeCampfire;
            this.callbacks.onToast('🚶 已起身离开篝火');
          }
          this.emitHud();
        },
        onSnowBuild: (kind, count) => {
          this.sound.playSnowBuild();
          if (kind === 'angel') {
            this.snowAngelLookTimer = 2.6;
            this.callbacks.onToast('❄️ 躺在松软积雪里印下雪天使，抬头看看漫天星河吧');
          } else {
            this.callbacks.onToast(`⛄ 已堆好第 ${count} 个圣诞雪人！`);
          }
          this.emitHud();
        },
        onSnowballThrow: () => {
          this.sound.playSnowballThrow();
        },
        onSnowballHit: () => {
          this.sound.playSnowballHit();
        },
        onGingerbreadUnboxed: () => {
          this.sound.playGiftUnboxFanfare();
          this.car.unlockDashboardGingerbread();
          this.atmosphere.launchFirework(
            SURPRISE_GIFT_POS.x,
            SURPRISE_GIFT_POS.z,
            this.getCurrentHeadingRad(),
          );
          if (this.pinnedTargetId === 'open_surprise_gift') {
            this.pinnedTargetId = null;
          }
          this.callbacks.onToast('🧸 饼饼跳出来啦！还留了一只迷你同款在中控台陪你～');
          this.updateGiftOverlayProjection();
          this.emitHud();
        },
        onGingerbreadGreet: () => {
          this.sound.playGingerbreadGiggle();
          this.callbacks.onToast('🧸 饼饼开心地向你挥挥手！');
        },
      },
      this.lightPool,
      this.isMobile,
    );

    this.atmosphere = new AtmosphereSystem(this.scene, this.quality, {
      onFireworkBurst: (dist) => this.sound.playFireworkBurst(dist),
      onSantaPass: () => {
        this.sound.playSantaBells();
        if (this.started) {
          this.callbacks.onToast('🛷 抬头看！圣诞老人的驯鹿雪橇正掠过夜空');
        }
      },
    });

    onProgress?.(97, '正在装配 3A 写实汽车驾驶舱与双光束车灯阴影…');
    await nextPaintFrame();
    this.car = new SnowCar(
      this.scene,
      coreAssets.models.car,
      {
        onWiperSweep: () => this.sound.playWiperSweep(),
      },
      this.lightPool,
      this.isMobile,
    );
    this.car.setCockpitVisible(this.cockpitView, true);
    this.buildSnowFootprints();

    // 统计场景组装后的实际 THREE.PointLight 数量（汇报于 debugStats.pointLightCount）
    this.scenePointLightCount = this.countScenePointLights();

    onProgress?.(99, '正在全量预编译物理着色器与后处理管线…');
    await nextPaintFrame();
    this.setupPostProcessing();

    this.landmarks = LANDMARK_DEFS.map((def) => ({
      ...def,
      discovered: false,
      y:
        def.id === 'pier'
          ? PIER_BOUNDS.deckY
          : def.id === 'cabin'
            ? getTerrainHeight(def.x, def.z) + CABIN_POS.floorHeightOffset
            : getTerrainHeight(def.x, def.z),
    }));

    this.applyQuality(this.quality);
    window.addEventListener('resize', this.handleResize);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);

    // 定位开屏镜头并全量预编译所有着色器，杜绝首次靠近冰湖/篝火/木屋时的懒编译卡顿
    const initR = 24;
    const initCx = SQUARE_POS.x + Math.sin(this.introAngle) * initR;
    const initCz = SQUARE_POS.z + Math.cos(this.introAngle) * initR;
    this.camera.position.set(initCx, getTerrainHeight(initCx, initCz) + 8.0, initCz);
    this.camera.lookAt(SQUARE_POS.x, 6.2, SQUARE_POS.z - 4);
    this.updateDynamicLightPool(0);

    this.town.setAllVisibleForCompile(true);
    this.renderer.compile(this.scene, this.camera);
    this.town.setAllVisibleForCompile(false);
    // 开屏导览阶段尚未上车：恢复外观玻璃质感并释放座舱虚拟灯槽位给广场灯光
    if (!this.started) {
      this.car.setCockpitVisible(this.cockpitView, false);
      this.updateDynamicLightPool(0);
    }
    this.syncNearCameraOverdraw();
    this.renderCurrentFrame();

    this.initDurationMs = Math.round(performance.now() - t0);
    this.ready = true;
    onProgress?.(100, `核心圣诞广场就绪（耗时 ${(this.initDurationMs / 1000).toFixed(2)}s）`);

    // Stage 2：延迟 300ms 在后台静默异步加载其余场景装饰模型，确保不与 Stage 1 开屏首帧绘制竞争带宽与 Draco 线程
    this.deferredAssetsLoaded = false;
    window.setTimeout(() => {
      void loadDeferredPropModels(this.renderer)
        .then((deferred) => {
          this.town.attachDeferredModels(deferred);
          this.scenePointLightCount = this.countScenePointLights();
          this.deferredAssetsLoaded = true;
        })
        .catch((err) => {
          console.warn('[xmas-drive] Stage 2 deferred prop load skipped:', err);
        });
    }, 300);

    (window as unknown as Record<string, unknown>).__xmasDrive = {
      getState: () => this.getHudSnapshot(),
      getInitDurationMs: () => this.initDurationMs,
      teleportToLandmark: (id: string) => this.fastTravelToLandmark(id),
      teleportToPoint: (x: number, z: number, label: string) => this.teleportToPoint(x, z, label),
      setPinnedTarget: (id: string | null) => this.setPinnedTarget(id),
      setMode: (m: PlayMode) => (m === 'walk' ? this.exitCar() : this.enterCar()),
      discoverNearby: () => this.interactWithNearbyLandmark(),
      launchFirework: () => this.launchFirework(),
      summonSanta: () => this.summonSanta(),
      setSteer: (s: number) => {
        this.input.steer = s;
      },
      setGas: (g: number) => {
        this.input.gas = g;
      },
      getCarDebug: () => ({
        steerAngle: this.car.steerAngle,
        heading: this.car.heading,
        speed: this.car.forwardSpeed,
        x: this.car.position.x,
        z: this.car.position.z,
      }),
      getPerfStats: () => this.getPerfStats(),
      getPointLightCount: () => this.scenePointLightCount,
      triggerMidnight: () => this.triggerMidnightNow(),
      enterPhotoMode: () => this.enterPhotoMode(),
      enterPhotoModeAtGingerbread: () => this.enterPhotoModeAtGingerbread(),
      exitPhotoMode: () => this.exitPhotoMode(),
      setPhotoFilter: (f: PhotoFilter) => this.setPhotoFilter(f),
      performInteract: () => this.performActiveInteraction(),
      buildSnowman: () => this.buildSnowmanNow(),
      makeSnowAngel: () => this.makeSnowAngelNow(),
      throwSnowball: () => this.throwSnowballNow(),
      exitCampfireSit: () => this.exitCampfireSit(),
      openSurpriseGift: () => this.activities.openSurpriseGiftNow(),
      triggerOpenSurpriseGift: () => this.triggerOpenSurpriseGift(),
      isDeferredLoaded: () => this.deferredAssetsLoaded,
      renderSyncForCapture: () => this.renderSyncForCapture(),
    };

    return this.initDurationMs;
  }

  private countScenePointLights(): number {
    let count = 0;
    this.scene.traverse((obj) => {
      if (obj instanceof THREE.PointLight) {
        count++;
      }
    });
    return count;
  }

  private isMobileProfile(width = window.innerWidth): boolean {
    return this.isMobile || width < 900;
  }

  private computeMaxDpr(q: QualityMode, width: number): number {
    if (this.isMobileProfile(width)) {
      return q === 'cinematic' ? 1.25 : 1.0;
    }
    return q === 'cinematic' ? 1.65 : 1.15;
  }

  private getBaseDpr(width = window.innerWidth): number {
    return Math.min(window.devicePixelRatio || 1, this.computeMaxDpr(this.quality, width));
  }

  private applyRuntimePixelRatio(dpr: number): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    if (this.composer) {
      this.composer.setPixelRatio(dpr);
      this.composer.setSize(w, h);
    }
  }

  private disposePostProcessing(): void {
    this.gtaoPass?.dispose();
    this.bloomPass?.dispose();
    this.composer?.dispose();
    this.composer = null;
    this.gtaoPass = null;
    this.bloomPass = null;
    this.gradePass = null;
  }

  private setupPostProcessing(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const isWebGL2 = this.renderer.capabilities.isWebGL2;
    const mobileProfile = this.isMobileProfile(w);
    this.composerIsMobileProfile = mobileProfile;
    const targetSamples = mobileProfile ? 2 : 4;
    const samples = isWebGL2
      ? Math.min(targetSamples, this.renderer.capabilities.maxSamples || targetSamples)
      : 0;
    this.composerMsaaSamples = samples;

    // 移动端仅在拍照滤镜启用时走轻量 3-Pass 管线（RenderPass -> OutputPass -> CinematicGradeShader，严禁分配 GTAO 与 11-Pass Bloom！）
    // 桌面端电影画质保留完整 FilteredGTAOPass + UnrealBloomPass + OutputPass + CinematicGradeShader
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      samples,
    });
    const composer = new EffectComposer(this.renderer, rt);
    composer.setPixelRatio(this.renderer.getPixelRatio());
    composer.addPass(new RenderPass(this.scene, this.camera));

    let gtao: FilteredGTAOPass | null = null;
    let bloom: UnrealBloomPass | null = null;

    if (!mobileProfile) {
      if (isWebGL2) {
        const gtaoW = Math.max(1, Math.min(832, Math.floor(w * 0.65)));
        const gtaoH = Math.max(1, Math.floor(h * (gtaoW / Math.max(1, w))));
        gtao = new FilteredGTAOPass(this.scene, this.camera, gtaoW, gtaoH);
        gtao.output = GTAOPass.OUTPUT.Default;
        gtao.blendIntensity = 0.68;
        gtao.updateGtaoMaterial({
          radius: 0.48,
          distanceExponent: 1.8,
          thickness: 0.85,
          samples: 8,
          scale: 1.0,
        });
        gtao.updatePdMaterial({
          lumaPhi: 10,
          depthPhi: 2,
          normalPhi: 3,
          radius: 6,
          radiusExponent: 1.8,
          rings: 2,
          samples: 8,
        });

        // 防御性 NaN/定义域钳制：杜绝远距离零向量、0 底数 pow 或 acos 越界在 HalfFloatType + Bloom 中扩散成黑块
        gtao.gtaoMaterial.fragmentShader = gtao.gtaoMaterial.fragmentShader
          .replaceAll(
            'if (abs(viewDelta.z) < thickness) {',
            'if (abs(viewDelta.z) < thickness && dot(viewDelta, viewDelta) > 1e-7) {',
          )
          .replace(
            'vec2 sinHorizons = sqrt(1. - cosHorizons * cosHorizons);',
            'cosHorizons = clamp(cosHorizons, -0.9999, 0.9999);\nvec2 sinHorizons = sqrt(max(vec2(0.0), 1. - cosHorizons * cosHorizons));',
          )
          .replace(
            'ao = pow(ao, scale);',
            'ao = (ao >= 0.0 && ao <= 1.0) ? pow(max(ao, 1e-4), scale) : 1.0;',
          );
        gtao.gtaoMaterial.needsUpdate = true;

        gtao.blendMaterial.fragmentShader = gtao.blendMaterial.fragmentShader.replace(
          'gl_FragColor = vec4(mix(vec3(1.), texel.rgb, intensity), texel.a);',
          `vec3 aoRgb = vec3(
            (texel.r >= 0.0 && texel.r <= 1.0) ? texel.r : 1.0,
            (texel.g >= 0.0 && texel.g <= 1.0) ? texel.g : 1.0,
            (texel.b >= 0.0 && texel.b <= 1.0) ? texel.b : 1.0
          );
          gl_FragColor = vec4(mix(vec3(1.0), aoRgb, intensity), 1.0);`,
        );
        gtao.blendMaterial.needsUpdate = true;

        gtao.enabled = this.quality === 'cinematic';
        composer.addPass(gtao);
      }

      // 高阈值极克制 HDR Bloom（仅桌面端电影画质启用，并在入口清洗 NaN/Inf 杜绝全屏黑屏）
      bloom = new UnrealBloomPass(
        new THREE.Vector2(Math.max(1, Math.floor(w * 0.5)), Math.max(1, Math.floor(h * 0.5))),
        0.28, // strength
        0.44, // radius
        0.95, // threshold
      );
      bloom.materialHighPassFilter.fragmentShader = bloom.materialHighPassFilter.fragmentShader.replace(
        'vec4 texel = texture2D( tDiffuse, vUv );',
        `vec4 texel = texture2D( tDiffuse, vUv );
        texel.rgb = vec3(
          (texel.r >= 0.0 && texel.r <= 65000.0) ? min(texel.r, 12.0) : 0.0,
          (texel.g >= 0.0 && texel.g <= 65000.0) ? min(texel.g, 12.0) : 0.0,
          (texel.b >= 0.0 && texel.b <= 65000.0) ? min(texel.b, 12.0) : 0.0
        );
        texel.a = (texel.a >= 0.0 && texel.a <= 1.0) ? texel.a : 1.0;`,
      );
      bloom.materialHighPassFilter.needsUpdate = true;
      bloom.enabled = this.quality === 'cinematic';
      composer.addPass(bloom);
    }

    // 先由 OutputPass 完成 ACESFilmic 色调映射 + sRGB 输出（同样做 NaN/Inf 安全防护），再由电影调色 Pass 做 LDR 暗角颗粒与胶片滤镜
    const outputPass = new OutputPass();
    outputPass.material.fragmentShader = outputPass.material.fragmentShader.replace(
      'gl_FragColor = texture2D( tDiffuse, vUv );',
      `vec4 rawOut = texture2D( tDiffuse, vUv );
      rawOut.rgb = vec3(
        (rawOut.r >= 0.0 && rawOut.r <= 65000.0) ? min(rawOut.r, 64.0) : 0.0,
        (rawOut.g >= 0.0 && rawOut.g <= 65000.0) ? min(rawOut.g, 64.0) : 0.0,
        (rawOut.b >= 0.0 && rawOut.b <= 65000.0) ? min(rawOut.b, 64.0) : 0.0
      );
      rawOut.a = (rawOut.a >= 0.0 && rawOut.a <= 1.0) ? rawOut.a : 1.0;
      gl_FragColor = rawOut;`,
    );
    outputPass.material.needsUpdate = true;
    composer.addPass(outputPass);
    const grade = new ShaderPass(CinematicGradeShader);
    composer.addPass(grade);

    this.composer = composer;
    this.gtaoPass = gtao;
    this.bloomPass = bloom;
    this.gradePass = grade;
    this.applyPhotoFilterUniform();
  }

  private refreshPerfStats(): void {
    let sumMs = 0;
    for (let i = 0; i < this.fpsWindowFilled; i++) {
      sumMs += this.fpsWindow[i];
    }
    const avgFrameMs = this.fpsWindowFilled > 0 ? sumMs / this.fpsWindowFilled : 0;
    const fps = avgFrameMs > 0 ? Math.round((1000 / avgFrameMs) * 10) / 10 : 0;

    // 10 秒滑动窗口最低帧率（跳过前 2 秒预热，避免首帧尖刺干扰）
    let minFps = fps;
    if (this.minFpsHistory.length > 0) {
      const cutoff = this.activeRuntimeSec - 10.0;
      let lowest = Infinity;
      for (let i = 0; i < this.minFpsHistory.length; i++) {
        const entry = this.minFpsHistory[i];
        if (entry.timeSec >= cutoff && entry.fps < lowest) {
          lowest = entry.fps;
        }
      }
      if (Number.isFinite(lowest)) {
        minFps = fps > 0 ? Math.min(lowest, fps) : lowest;
      }
    }
    minFps = Math.round(minFps * 10) / 10;

    const stats = this.latestPerfStats;
    stats.fps = fps;
    stats.minFps = minFps;
    stats.avgFrameMs = Math.round(avgFrameMs * 100) / 100;
    stats.sampleCount = this.fpsWindowFilled;
    stats.calls = this.lastFrameCalls;
    stats.triangles = this.lastFrameTriangles;
    stats.geometries = this.renderer.info.memory.geometries;
    stats.textures = this.renderer.info.memory.textures;
    stats.pixelRatio = Math.round(this.renderer.getPixelRatio() * 100) / 100;
    stats.msaaSamples = this.lastUsedComposer ? this.composerMsaaSamples : 0;
    stats.gtaoEnabled = Boolean(this.lastUsedComposer && this.gtaoPass?.enabled);
    stats.quality = this.quality;
    stats.pointLightCount = this.scenePointLightCount;
  }

  getPerfStats(): DebugPerfStats {
    this.refreshPerfStats();
    return { ...this.latestPerfStats };
  }

  private updateMobileAdaptiveDpr(frameSec: number): void {
    if (!this.isMobileProfile() || !this.started || this.activeRuntimeSec < 2.0) return;

    this.adaptiveAccumSec += frameSec;
    this.adaptiveFrameCount++;
    if (this.adaptiveAccumSec < 1.5) return;

    const windowSec = this.adaptiveAccumSec;
    const avgFps = this.adaptiveFrameCount / windowSec;
    this.adaptiveAccumSec = 0;
    this.adaptiveFrameCount = 0;

    const baseDpr = this.getBaseDpr(window.innerWidth);
    const currentDpr = this.renderer.getPixelRatio();

    if (avgFps < 24 && currentDpr > 0.86) {
      this.adaptiveHighFpsStreakSec = 0;
      const nextDpr = currentDpr > 1.02 ? 1.0 : 0.85;
      if (Math.abs(nextDpr - currentDpr) > 0.01) {
        this.mobileAdaptiveDprCap = nextDpr;
        this.applyRuntimePixelRatio(nextDpr);
      }
    } else if (avgFps > 42 && currentDpr < baseDpr - 0.01) {
      this.adaptiveHighFpsStreakSec += windowSec;
      if (this.adaptiveHighFpsStreakSec >= 5.0) {
        this.adaptiveHighFpsStreakSec = 0;
        const stepUp = currentDpr < 0.99 ? 1.0 : 1.25;
        const nextDpr = Math.min(baseDpr, stepUp);
        if (Math.abs(nextDpr - currentDpr) > 0.01) {
          this.mobileAdaptiveDprCap = nextDpr >= baseDpr - 0.01 ? null : nextDpr;
          this.applyRuntimePixelRatio(nextDpr);
        }
      }
    } else if (avgFps <= 42) {
      this.adaptiveHighFpsStreakSec = 0;
    }
  }

  private recordDebugFrame(rawMs: number): void {
    const rawDt = rawMs / 1000;
    // 跳过 > 0.25s 的单帧卡顿（切后台、微信最小化或浏览器截屏停顿），确保 minFps 真实反映 GPU 渲染下限
    const validSample = rawMs > 0 && rawDt <= 0.25 && !document.hidden;
    if (validSample) {
      this.fpsWindow[this.fpsWindowIndex] = rawMs;
      this.fpsWindowIndex = (this.fpsWindowIndex + 1) % this.fpsWindow.length;
      if (this.fpsWindowFilled < this.fpsWindow.length) {
        this.fpsWindowFilled++;
      }

      this.activeRuntimeSec += rawDt;

      if (this.activeRuntimeSec >= 2.0) {
        this.minFpsBucketSec += rawDt;
        this.minFpsBucketFrames++;
        if (this.minFpsBucketSec >= 0.25) {
          const bucketFps =
            Math.round((this.minFpsBucketFrames / this.minFpsBucketSec) * 10) / 10;
          this.minFpsHistory.push({ timeSec: this.activeRuntimeSec, fps: bucketFps });
          this.minFpsBucketSec = 0;
          this.minFpsBucketFrames = 0;
          const cutoff = this.activeRuntimeSec - 10.0;
          while (this.minFpsHistory.length > 0 && this.minFpsHistory[0].timeSec < cutoff) {
            this.minFpsHistory.shift();
          }
        }
      }

      this.updateMobileAdaptiveDpr(rawDt);
    } else if (rawDt > 0.25 || document.hidden) {
      this.adaptiveAccumSec = 0;
      this.adaptiveFrameCount = 0;
      this.adaptiveHighFpsStreakSec = 0;
      this.minFpsBucketSec = 0;
      this.minFpsBucketFrames = 0;
    }
  }

  startLoop(): void {
    this.lastTime = performance.now();
    const tick = (now: number) => {
      this.rafId = requestAnimationFrame(tick);
      if (!this.ready) return;
      const rawMs = now - this.lastTime;
      this.recordDebugFrame(rawMs);

      const dt = Math.min(0.05, Math.max(0.001, rawMs / 1000));
      this.lastTime = now;
      this.elapsed += dt;
      this.step(dt);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  enterGame(): void {
    this.sound.unlock();
    this.started = true;
    this.mode = 'drive';
    this.car.setCockpitVisible(this.cockpitView, true);
    this.lookYawOffset = 0;
    this.lookPitch = -0.02;
    this.activeZoneId = null;
    this.zoneBannerTimer = 0;
    this.updateDriveCamera(0);
    this.updateZoneBannerState(0);
    this.updateGiftOverlayProjection();
    this.emitHud();
    this.callbacks.onToast('🎁 圣诞树下有个发光礼盒，靠近点礼盒上的按钮拆开看看吧！');
  }

  setShareBlessing(blessing: ShareBlessing | null): void {
    this.shareBlessing = blessing;
    if (this.activities?.getState().midnightTriggered) {
      this.showActiveMidnightSkyBlessing();
    }
  }

  private showActiveMidnightSkyBlessing(): void {
    if (!this.atmosphere) return;
    if (this.shareBlessing && (this.shareBlessing.to || this.shareBlessing.msg)) {
      const title = this.shareBlessing.to
        ? `致 ${this.shareBlessing.to}：${this.shareBlessing.msg}`
        : this.shareBlessing.msg;
      const sub = this.shareBlessing.from
        ? `来自 ${this.shareBlessing.from} · 圣诞零点快乐`
        : '圣诞零点快乐 · 愿今夜星光温暖你';
      this.atmosphere.showSkyBlessing(title, sub);
    } else {
      this.atmosphere.showSkyBlessing(
        '圣诞零点快乐',
        '愿今夜的雪与星光，温暖你新的一年',
      );
    }
  }

  private updateCameraProjectionFov(): void {
    if (!this.camera) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const portrait = h > w;
    const baseFov = portrait ? 76 : 62;
    if (this.photoMode) {
      const t = THREE.MathUtils.clamp((this.photoOrbitDist - 1.4) / (16.0 - 1.4), 0, 1);
      this.camera.fov = THREE.MathUtils.lerp(baseFov - 16, baseFov - 2, t);
    } else {
      this.camera.fov = baseFov;
    }
    this.camera.updateProjectionMatrix();
  }

  applyQuality(q: QualityMode): void {
    this.quality = q;
    this.mobileAdaptiveDprCap = null;
    this.adaptiveAccumSec = 0;
    this.adaptiveFrameCount = 0;
    this.adaptiveHighFpsStreakSec = 0;

    const isCinematic = q === 'cinematic';
    const mobileProfile = this.isMobileProfile(window.innerWidth);
    const dpr = this.getBaseDpr(window.innerWidth);
    this.renderer.setPixelRatio(dpr);

    // 严禁在运行期切换 shadowMap.enabled / moonLight.castShadow / car mainSpotLight.castShadow，杜绝着色器重编译卡顿
    if (this.town) {
      this.town.setQuality(q);
    }
    if (this.atmosphere) this.atmosphere.setQuality(q);
    if (this.gtaoPass) {
      this.gtaoPass.enabled = isCinematic && !mobileProfile && this.renderer.capabilities.isWebGL2;
    }
    if (this.bloomPass) {
      this.bloomPass.enabled = isCinematic && !mobileProfile;
    }
    this.resize();
  }

  private handleResize = (): void => {
    this.resize();
  };

  private handleVisibilityChange = (): void => {
    if (document.hidden) {
      this.adaptiveAccumSec = 0;
      this.adaptiveFrameCount = 0;
      this.adaptiveHighFpsStreakSec = 0;
      this.minFpsBucketSec = 0;
      this.minFpsBucketFrames = 0;
    } else {
      this.lastTime = performance.now();
    }
  };

  resize(): void {
    if (!this.camera || !this.renderer) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const mobileProfile = this.isMobileProfile(w);

    const baseDpr = this.getBaseDpr(w);
    const dpr =
      mobileProfile && this.mobileAdaptiveDprCap !== null
        ? Math.min(baseDpr, this.mobileAdaptiveDprCap)
        : baseDpr;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);

    this.camera.aspect = w / Math.max(1, h);
    this.updateCameraProjectionFov();

    if (this.composer && mobileProfile !== this.composerIsMobileProfile) {
      this.disposePostProcessing();
      this.setupPostProcessing();
    }

    if (this.composer) {
      this.composer.setPixelRatio(this.renderer.getPixelRatio());
      this.composer.setSize(w, h);
    }
    if (this.town) {
      this.town.setQuality(this.quality);
    }
    if (this.gtaoPass) {
      this.gtaoPass.enabled =
        this.quality === 'cinematic' && !mobileProfile && this.renderer.capabilities.isWebGL2;
      const gtaoW = Math.max(1, Math.min(832, Math.floor(w * 0.65)));
      const gtaoH = Math.max(1, Math.floor(h * (gtaoW / Math.max(1, w))));
      this.gtaoPass.setSize(gtaoW, gtaoH);
    }
    if (this.bloomPass) {
      this.bloomPass.enabled = this.quality === 'cinematic' && !mobileProfile;
      this.bloomPass.setSize(Math.max(1, Math.floor(w * 0.5)), Math.max(1, Math.floor(h * 0.5)));
    }

    // 限制 2D 挡风玻璃覆层最大分辨率（移动端 <= 480，桌面端 <= 640），并保持宽高比
    const maxWsDim = mobileProfile ? 480 : 640;
    const wsScale = Math.min(1, maxWsDim / Math.max(1, w, h));
    const wsW = Math.max(1, Math.round(w * wsScale));
    const wsH = Math.max(1, Math.round(h * wsScale));
    if (this.windshieldCanvas.width !== wsW || this.windshieldCanvas.height !== wsH) {
      this.windshieldCanvas.width = wsW;
      this.windshieldCanvas.height = wsH;
      this.windshieldCachedFrostGrad = null;
      this.windshieldDirty = true;
    }
  }

  private applyPhotoFilterUniform(): void {
    if (this.gradePass?.uniforms?.uFilterMode) {
      this.gradePass.uniforms.uFilterMode.value = PHOTO_FILTER_INDEX[this.photoFilter] ?? 0;
    }
  }

  enterPhotoMode(): void {
    if (!this.ready || !this.started || this.photoMode) return;
    this.photoMode = true;
    this.lookTouchActive = false;

    if (this.mode === 'drive') {
      // 隐藏内座舱覆层并展示完整车体外观，自由相机围绕车辆取景
      this.car.setCockpitVisible(false, false);
      this.clearWindshieldCanvas();
      this.photoPivot.set(this.car.position.x, this.car.position.y + 1.05, this.car.position.z);
      this.photoOrbitYaw = -this.car.heading + 0.48;
      this.photoOrbitPitch = 0.22;
      this.photoOrbitDist = 5.5;
    } else if (this.activities?.getState().sittingCampfire) {
      const cy = getTerrainHeight(CAMPFIRE_POS.x, CAMPFIRE_POS.z);
      this.photoPivot.set(CAMPFIRE_POS.x, cy + 1.0, CAMPFIRE_POS.z);
      this.photoOrbitYaw = this.campfireOrbitAngle;
      this.photoOrbitPitch = 0.22;
      this.photoOrbitDist = 5.5;
    } else {
      this.photoPivot.set(this.walkerPos.x, this.walkerPos.y + 1.25, this.walkerPos.z);
      this.photoOrbitYaw = this.walkerYaw + 0.32;
      this.photoOrbitPitch = 0.2;
      this.photoOrbitDist = 5.5;
    }

    this.applyPhotoFilterUniform();
    this.updateCameraProjectionFov();
    this.updatePhotoCamera();
    this.updateGiftOverlayProjection();
    this.sound.playClick();
    this.emitHud();
  }

  /**
   * 聚焦圣诞广场礼盒处的 Jellycat 姜饼人玩偶进入实景合影模式
   */
  enterPhotoModeAtGingerbread(): void {
    if (!this.ready || !this.started) return;
    this.photoMode = true;
    this.lookTouchActive = false;

    if (this.mode === 'drive') {
      this.car.setCockpitVisible(false, false);
      this.clearWindshieldCanvas();
    }

    const gy = getTerrainHeight(SURPRISE_GIFT_POS.x, SURPRISE_GIFT_POS.z);
    // 礼盒底座高 gy+0.14，开盒后姜饼人站立于局部 y=0.71（身高 0.72m -> 脚 gy+0.85，头顶 gy+1.57），居中对准红蝴蝶结与笑脸
    this.photoPivot.set(SURPRISE_GIFT_POS.x, gy + 1.15, SURPRISE_GIFT_POS.z);
    // 礼盒朝向 rotY=0.25，正面微俯视角将姜饼人与敞开的丝绒礼盒完整收入画面
    this.photoOrbitYaw = 0.25;
    this.photoOrbitPitch = 0.1;
    this.photoOrbitDist = 1.68;

    this.applyPhotoFilterUniform();
    this.updateCameraProjectionFov();
    this.updatePhotoCamera();
    this.updateGiftOverlayProjection();
    this.sound.playClick();
    this.emitHud();
  }

  exitPhotoMode(): void {
    if (!this.photoMode) return;
    this.photoMode = false;
    this.photoFilter = 'none';
    this.applyPhotoFilterUniform();
    this.updateCameraProjectionFov();

    if (this.mode === 'drive') {
      this.car.setCockpitVisible(this.cockpitView, true);
      this.updateDriveCamera(0);
    } else {
      this.car.setCockpitVisible(false, false);
      if (this.activities?.getState().sittingCampfire) {
        this.updateCampfireCamera(0);
      } else {
        this.updateWalkCamera(0);
      }
    }
    this.updateGiftOverlayProjection();
    this.emitHud();
  }

  setPhotoFilter(filter: PhotoFilter): void {
    this.photoFilter = filter;
    this.applyPhotoFilterUniform();
    this.sound.playClick();
    this.emitHud();
  }

  adjustPhotoOrbit(dx: number, dy: number): void {
    if (!this.photoMode) return;
    const sens = 0.0052;
    this.photoOrbitYaw -= dx * sens;
    this.photoOrbitPitch = THREE.MathUtils.clamp(this.photoOrbitPitch + dy * sens * 0.85, -0.14, 1.15);
  }

  adjustPhotoZoom(delta: number): void {
    if (!this.photoMode) return;
    const step =
      Math.abs(delta) > 10 ? Math.sign(delta) * Math.min(2.2, Math.abs(delta) * 0.012) : delta;
    this.photoOrbitDist = THREE.MathUtils.clamp(this.photoOrbitDist + step, 1.4, 16.0);
    this.updateCameraProjectionFov();
  }

  playPhotoShutter(): void {
    this.sound.playShutterClick();
  }

  beginLookDrag(): void {
    this.lookTouchActive = true;
    this.lookIdleTimer = 0;
  }

  applyLookDelta(dx: number, dy: number): void {
    if (this.photoMode) {
      this.adjustPhotoOrbit(dx, dy);
      return;
    }
    const sens = 0.0042;
    if (this.mode === 'drive') {
      this.lookYawOffset = THREE.MathUtils.clamp(this.lookYawOffset - dx * sens, -1.25, 1.25);
      this.lookPitch = THREE.MathUtils.clamp(this.lookPitch - dy * sens * 0.7, -0.35, 0.45);
    } else if (this.activities?.getState().sittingCampfire) {
      this.campfireOrbitAngle -= dx * sens * 0.9;
    } else {
      this.walkerYaw -= dx * sens;
      this.walkerPitch = THREE.MathUtils.clamp(this.walkerPitch - dy * sens * 0.85, -0.78, 0.88);
    }
  }

  endLookDrag(): void {
    this.lookTouchActive = false;
  }

  exitCar(): void {
    if (this.mode === 'walk') return;
    if (this.photoMode) this.exitPhotoMode();
    this.mode = 'walk';
    this.sound.playCarDoor();

    const rightX = Math.cos(this.car.heading);
    const rightZ = Math.sin(this.car.heading);
    const spawnX = this.car.position.x - rightX * 2.45;
    const spawnZ = this.car.position.z - rightZ * 2.45;
    const resolved = this.town.collisions.resolve(spawnX, spawnZ, 0.55, false);

    this.walkerPos.set(resolved.x, getWalkGroundHeight(resolved.x, resolved.z), resolved.z);
    this.walkerSurface = getSurfaceType(resolved.x, resolved.z, true);
    this.walkerYaw = -this.car.heading;
    this.walkerPitch = -0.02;
    this.footprintDistAccum = 0.35;
    this.car.setCockpitVisible(false, false);
    this.clearWindshieldCanvas();
    this.emitHud();
    this.callbacks.onToast('🚶 已下车散步，回头看看亮着双灯的车吧');
  }

  enterCar(): void {
    if (this.mode === 'drive') return;
    if (this.photoMode) this.exitPhotoMode();
    if (this.activities?.getState().sittingCampfire) {
      this.activities.exitCampfireSit();
    }
    this.mode = 'drive';
    this.sound.playCarDoor();
    this.lookYawOffset = 0;
    this.lookPitch = -0.02;
    this.wasInCabin = false;
    this.snowAngelLookTimer = 0;
    this.car.setCockpitVisible(this.cockpitView, true);
    this.emitHud();
    this.callbacks.onToast('🚗 已回到驾驶座，继续雪夜驰行');
  }

  toggleCockpitView(): boolean {
    this.cockpitView = !this.cockpitView;
    if (this.mode === 'drive' && !this.photoMode) {
      this.car.setCockpitVisible(this.cockpitView, true);
    }
    this.sound.playClick();
    this.emitHud();
    return this.cockpitView;
  }

  cycleHeadlight(): HeadlightMode {
    const m = this.car.cycleHeadlight();
    this.sound.playClick();
    this.emitHud();
    return m;
  }

  toggleWiper(): boolean {
    this.car.wiperOn = !this.car.wiperOn;
    this.sound.playClick();
    this.emitHud();
    return this.car.wiperOn;
  }

  honkHorn(): void {
    this.sound.playHorn();
  }

  cycleWeather(): WeatherMode {
    const order: WeatherMode[] = ['light_snow', 'heavy_snow', 'aurora_clear'];
    const idx = (order.indexOf(this.atmosphere.weather) + 1) % order.length;
    const next = order[idx];
    this.atmosphere.setWeather(next);
    this.sound.playClick();
    const msg =
      next === 'light_snow'
        ? '❄️ 已切换：小雪静夜'
        : next === 'heavy_snow'
          ? '🌨️ 已切换：大雪纷飞（打开雨刮器更有感觉！）'
          : '🌌 已切换：极光晴夜（北面天空极光全开）';
    this.callbacks.onToast(msg);
    this.emitHud();
    return next;
  }

  cycleRadio(): RadioChannel {
    const ch = this.sound.cycleRadio();
    this.callbacks.onToast(`📻 车载电台：${RADIO_FULL_NAMES[ch]}`);
    this.emitHud();
    return ch;
  }

  launchFirework(): void {
    const pos = this.getCurrentPlayerPos();
    const heading = this.getCurrentHeadingRad();
    this.atmosphere.launchFirework(pos.x, pos.z, heading);
    this.sound.playClick();
  }

  summonSanta(): void {
    this.atmosphere.summonSantaSleigh();
  }

  resetCarToSquare(): void {
    if (this.photoMode) this.exitPhotoMode();
    if (this.activities?.getState().sittingCampfire) {
      this.activities.exitCampfireSit();
    }
    this.car.resetToSquare();
    if (this.mode === 'walk') {
      this.enterCar();
    }
    this.callbacks.onToast('🔄 车辆已回到圣诞广场主路');
    this.emitHud();
  }

  setPinnedTarget(id: string | null, silent = false): void {
    this.pinnedTargetId = id;
    this.pinnedTargetWasDone = false;

    if (id === null) {
      if (!silent) {
        this.callbacks.onToast('🧭 已恢复自动任务指引');
      }
    } else {
      const lm = this.landmarks.find((l) => l.id === id);
      if (lm) {
        this.pinnedTargetWasDone = lm.discovered;
        if (!silent) {
          this.callbacks.onToast(`🧭 已锁定指引方向：${lm.icon} ${lm.name}，跟随顶部罗盘前进`);
        }
      } else {
        const quests = this.activities ? this.activities.getQuestChecklist(this.landmarks) : [];
        const q = quests.find((item) => item.id === id);
        if (q) {
          this.pinnedTargetWasDone = q.done;
          if (!silent) {
            this.callbacks.onToast(`🧭 已锁定指引方向：${q.icon} ${q.title}，跟随顶部罗盘前进`);
          }
        } else if (!silent) {
          this.callbacks.onToast('🧭 已锁定指引方向，跟随顶部罗盘前进');
        }
      }
    }
    this.emitHud();
  }

  /**
   * 点击 3D 礼盒上方高亮按钮时调用：6.5m 内直接开盒并立即刷新 HUD，远距则静默锁定指引并温馨提示走近
   */
  triggerOpenSurpriseGift(): boolean {
    if (!this.ready || !this.started || !this.activities) return false;
    if (this.activities.getState().gingerbreadUnboxed) return false;

    const pos = this.getCurrentPlayerPos();
    if (this.activities.isSurpriseGiftOpenable(pos.x, pos.z)) {
      const opened = this.activities.openSurpriseGiftDirect();
      if (opened) {
        this.updateGiftOverlayProjection();
        this.emitHud();
        return true;
      }
      return false;
    }

    this.setPinnedTarget('open_surprise_gift', true);
    this.callbacks.onToast('🎁 再靠近一点就能直接拆开礼盒啦（开车过去或点「下车散步」走近）');
    return false;
  }

  pinLandmark(id: string | null): void {
    this.setPinnedTarget(id);
  }

  teleportToLandmark(id: string): void {
    this.fastTravelToLandmark(id);
  }

  private syncPinnedTargetCompletion(quests: QuestChecklistItem[]): void {
    if (!this.pinnedTargetId || this.pinnedTargetWasDone) return;
    const pinnedQuest = quests.find((q) => q.id === this.pinnedTargetId);
    if (pinnedQuest?.done) {
      this.pinnedTargetId = null;
      return;
    }
    const pinnedLm = this.landmarks.find((l) => l.id === this.pinnedTargetId);
    if (pinnedLm?.discovered) {
      this.pinnedTargetId = null;
    }
  }

  /**
   * 安全瞬移至任意任务或互动目标点附近（自动避开碰撞体、暖炉木屋室内与冰湖栈桥窄道），并平滑朝向目标
   */
  teleportToPoint(x: number, z: number, label: string): void {
    if (!this.ready) return;
    if (this.photoMode) this.exitPhotoMode();
    if (this.activities?.getState().sittingCampfire) {
      this.activities.exitCampfireSit();
    }

    const isDrive = this.mode === 'drive';
    const entityRadius = isDrive ? 1.85 : 0.6;

    let px = x;
    let pz = z;
    let placed = false;

    // 特殊禁行区（暖炉木屋室内 / 窄栈桥）：驾驶模式自动落于安全门前/岸边空地
    if (isDrive) {
      if (isInsideCabin(x, z) || Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z) < 5.5) {
        px = CABIN_POS.x + 1;
        pz = CABIN_POS.z + CABIN_POS.depth * 0.5 + 5.8;
        placed = true;
      } else if (isOnPier(x, z)) {
        px = PIER_BOUNDS.minX - 6.5;
        pz = PIER_BOUNDS.centerZ;
        placed = true;
      }
    }

    if (!placed) {
      const distToSquare = Math.hypot(x - SQUARE_POS.x, z - SQUARE_POS.z);
      const nearSurpriseGift = Math.hypot(x - SURPRISE_GIFT_POS.x, z - SURPRISE_GIFT_POS.z) < 1.2;
      const nearTreeCenter = !nearSurpriseGift && distToSquare < 4.5;
      const nearCampfire = Math.hypot(x - CAMPFIRE_POS.x, z - CAMPFIRE_POS.z) < 4.0;

      // 姜饼人惊喜礼盒朝向 rotY = 0.25（正面朝南偏东，盒盖向 -Z 掀开），必须停在礼盒正前方避免被盒盖遮挡
      // 其余广场内部靠近巨树时沿径向朝外退到开阔广场路面，外围建筑/篝火则朝向广场或最近道路退开
      let dirX = 0;
      let dirZ = 1;
      if (nearSurpriseGift) {
        dirX = Math.sin(0.25);
        dirZ = Math.cos(0.25);
      } else if (nearTreeCenter) {
        dirX = 0.85;
        dirZ = -0.52;
      } else if (distToSquare < 14) {
        dirX = x - SQUARE_POS.x;
        dirZ = z - SQUARE_POS.z;
      } else {
        const road = getRoadNetwork();
        let bestRoadDistSq = Infinity;
        let rx: number = SQUARE_POS.x;
        let rz: number = SQUARE_POS.z;
        for (let i = 0; i < road.samples.length; i++) {
          const s = road.samples[i];
          const d2 = (s.x - x) * (s.x - x) + (s.z - z) * (s.z - z);
          if (d2 < bestRoadDistSq) {
            bestRoadDistSq = d2;
            rx = s.x;
            rz = s.z;
          }
        }
        if (bestRoadDistSq > 4 && bestRoadDistSq < 36 * 36) {
          dirX = rx - x;
          dirZ = rz - z;
        } else {
          dirX = SQUARE_POS.x - x;
          dirZ = SQUARE_POS.z - z;
        }
      }
      const dirLen = Math.hypot(dirX, dirZ);
      const baseAngle = dirLen > 1e-3 ? Math.atan2(dirX, dirZ) : 0;

      const baseOffset = isDrive
        ? nearTreeCenter
          ? 8.8
          : nearCampfire
            ? 6.2
            : nearSurpriseGift
              ? 4.6
              : 3.5
        : nearTreeCenter
          ? 4.8
          : nearCampfire
            ? 3.2
            : 2.2;

      const angleOffsets = [
        0,
        0.28,
        -0.28,
        0.56,
        -0.56,
        1.05,
        -1.05,
        1.57,
        -1.57,
        2.09,
        -2.09,
        2.62,
        -2.62,
        Math.PI,
      ];
      const radii = [baseOffset, baseOffset + 2.2, baseOffset + 4.4];

      outer: for (let rIdx = 0; rIdx < radii.length; rIdx++) {
        const dist = radii[rIdx];
        for (let aIdx = 0; aIdx < angleOffsets.length; aIdx++) {
          const ang = baseAngle + angleOffsets[aIdx];
          const cx = x + Math.sin(ang) * dist;
          const cz = z + Math.cos(ang) * dist;
          if (isDrive && (isInsideCabin(cx, cz) || isOnPier(cx, cz))) continue;
          const res = this.town.collisions.resolve(cx, cz, entityRadius, isDrive);
          if (!res.hit && (!isDrive || (!isInsideCabin(res.x, res.z) && !isOnPier(res.x, res.z)))) {
            px = res.x;
            pz = res.z;
            placed = true;
            break outer;
          }
        }
      }

      if (!placed) {
        const fbX = x + Math.sin(baseAngle) * baseOffset;
        const fbZ = z + Math.cos(baseAngle) * baseOffset;
        const res = this.town.collisions.resolve(fbX, fbZ, entityRadius, isDrive);
        px = res.x;
        pz = res.z;
      }
    }

    const dx = x - px;
    const dz = z - pz;
    if (isDrive) {
      const heading = Math.hypot(dx, dz) > 0.1 ? Math.atan2(dx, -dz) : this.car.heading;
      this.car.position.set(px, getTerrainHeight(px, pz), pz);
      this.car.vx = 0;
      this.car.vz = 0;
      this.car.forwardSpeed = 0;
      this.car.lateralSpeed = 0;
      this.car.steerAngle = 0;
      this.car.heading = heading;
      this.car.root.position.copy(this.car.position);
      this.car.root.rotation.set(0, -this.car.heading, 0);
      this.car.syncCabinLightPosition();
      this.lookYawOffset = 0;
      this.lookPitch = -0.02;
      this.updateDriveCamera(0);
    } else {
      this.walkerPos.set(px, getWalkGroundHeight(px, pz), pz);
      this.walkerSurface = getSurfaceType(px, pz, true);
      if (Math.hypot(dx, dz) > 0.1) {
        this.walkerYaw = Math.atan2(-dx, -dz);
      }
      this.walkerPitch = -0.03;
      this.snowAngelLookTimer = 0;
      this.updateWalkCamera(0);
    }

    this.updateZoneBannerState(0);
    this.updateGiftOverlayProjection();
    this.sound.playClick();
    this.callbacks.onToast(`🚗 已抵达「${label}」附近`);
    this.emitHud();
  }

  fastTravelToLandmark(id: string): void {
    const lm = this.landmarks.find((l) => l.id === id);
    if (!lm) return;
    if (this.photoMode) this.exitPhotoMode();
    if (this.activities?.getState().sittingCampfire) {
      this.activities.exitCampfireSit();
    }

    let tx = lm.x;
    let tz = lm.z;
    let heading = 0;

    if (id === 'square') {
      tx = SQUARE_POS.x + 18;
      tz = SQUARE_POS.z - 1;
      heading = Math.atan2(SQUARE_POS.x - tx, -(SQUARE_POS.z - tz));
    } else if (id === 'campfire') {
      tx = CAMPFIRE_POS.x - 8;
      tz = CAMPFIRE_POS.z + 2;
      heading = Math.atan2(CAMPFIRE_POS.x - tx, -(CAMPFIRE_POS.z - tz));
    } else if (id === 'pier') {
      tx = PIER_BOUNDS.minX - 7;
      tz = PIER_BOUNDS.centerZ;
      heading = Math.PI * 0.5;
    } else if (id === 'summit') {
      tx = SUMMIT_POS.x;
      tz = SUMMIT_POS.z - 0.5;
      heading = Math.PI;
    } else if (id === 'cabin') {
      tx = CABIN_POS.x + 1;
      tz = CABIN_POS.z + CABIN_POS.depth * 0.5 + 5.8;
      heading = 0;
    }

    this.car.position.set(tx, getTerrainHeight(tx, tz), tz);
    this.car.vx = 0;
    this.car.vz = 0;
    this.car.forwardSpeed = 0;
    this.car.lateralSpeed = 0;
    this.car.heading = heading;
    this.car.root.position.copy(this.car.position);
    this.car.root.rotation.set(0, -this.car.heading, 0);
    this.car.syncCabinLightPosition();

    if (this.mode === 'walk') {
      this.enterCar();
    } else {
      this.lookYawOffset = 0;
      this.lookPitch = -0.02;
    }

    this.updateZoneBannerState(0);
    this.updateGiftOverlayProjection();
    this.sound.playClick();
    this.callbacks.onToast(`🚗 已驶抵「${lm.icon} ${lm.name}」附近${lm.walkPreferred ? '，建议下车步行进去看看！' : ''}`);
    this.emitHud();
  }

  private getCurrentActivePrompt(): ActivityPrompt | null {
    if (!this.activities) return null;
    const nearby = this.findNearbyLandmark();
    const nearbyUndiscovered =
      nearby && !nearby.discovered ? { name: nearby.name, icon: nearby.icon } : null;
    return this.activities.getActivePrompt(
      this.mode,
      this.getCurrentPlayerPos(),
      nearbyUndiscovered,
    );
  }

  performActiveInteraction(): void {
    if (!this.ready || !this.started || this.photoMode) return;
    const prompt = this.getCurrentActivePrompt();
    if (!prompt) {
      this.interactWithNearbyLandmark();
      return;
    }
    if (prompt.id === 'landmark') {
      this.interactWithNearbyLandmark();
      return;
    }
    if (this.activities?.executePrompt(prompt)) {
      this.emitHud();
    }
  }

  buildSnowmanNow(): void {
    if (!this.ready || !this.started || this.photoMode || !this.activities) return;
    if (this.mode !== 'walk') {
      this.callbacks.onToast('🚶 请先下车到积雪地上再堆雪人');
      return;
    }
    this.activities.buildSnowman(this.walkerPos, this.walkerYaw);
    this.emitHud();
  }

  makeSnowAngelNow(): void {
    if (!this.ready || !this.started || this.photoMode || !this.activities) return;
    if (this.mode !== 'walk') {
      this.callbacks.onToast('🚶 请先下车到积雪地上再做雪天使');
      return;
    }
    this.activities.makeSnowAngel(this.walkerPos, this.walkerYaw);
    this.emitHud();
  }

  throwSnowballNow(): void {
    if (!this.ready || !this.started || this.photoMode || !this.activities) return;
    if (this.mode !== 'walk') {
      this.callbacks.onToast('🚶 下车步行时才可以丢雪球哦');
      return;
    }
    if (isInsideCabin(this.walkerPos.x, this.walkerPos.z)) {
      this.callbacks.onToast('🏠 去室外雪地再丢雪球吧');
      return;
    }
    this.camera.getWorldDirection(this.tmpThrowDir);
    this.tmpThrowRight.crossVectors(this.tmpThrowDir, this.camera.up).normalize();
    this.tmpThrowOrigin
      .copy(this.camera.position)
      .addScaledVector(this.tmpThrowDir, 0.75)
      .addScaledVector(this.tmpThrowRight, 0.22);
    this.tmpThrowOrigin.y -= 0.14;
    this.tmpThrowDir.y += 0.14;
    this.tmpThrowDir.normalize();
    this.activities.throwSnowball(this.tmpThrowOrigin, this.tmpThrowDir);
  }

  exitCampfireSit(): void {
    if (!this.activities) return;
    this.activities.exitCampfireSit();
    this.emitHud();
  }

  triggerMidnightNow(): void {
    if (!this.activities) return;
    this.activities.triggerMidnightNow();
    this.emitHud();
  }

  interactWithNearbyLandmark(): LandmarkState | null {
    const nearby = this.findNearbyLandmark();
    if (!nearby) return null;
    if (!nearby.discovered) {
      nearby.discovered = true;
      this.town.markLandmarkDiscovered(nearby.id);
      const count = this.landmarks.filter((l) => l.discovered).length;
      const isAllDone = count === this.landmarks.length;

      this.sound.playLandmarkChime(isAllDone);
      const pos = this.getCurrentPlayerPos();
      const heading = this.getCurrentHeadingRad();
      this.atmosphere.launchFirework(pos.x, pos.z, heading);
      if (isAllDone) {
        this.town.triggerCelebration();
        this.atmosphere.triggerFinaleBoost();
        this.finaleFireworksLeft = 18;
        this.finaleFireworkTimer = 0.2;
      }

      if (this.pinnedTargetId === nearby.id) {
        this.pinnedTargetId = null;
      }

      this.callbacks.onLandmarkDiscovered(nearby, isAllDone);
      this.emitHud();
    }
    return nearby;
  }

  private findNearbyLandmark(): LandmarkState | null {
    const pos = this.getCurrentPlayerPos();
    let best: LandmarkState | null = null;
    let bestDist = Infinity;
    for (const lm of this.landmarks) {
      const d = Math.hypot(pos.x - lm.x, pos.z - lm.z);
      if (d <= lm.radius && d < bestDist) {
        best = lm;
        bestDist = d;
      }
    }
    return best;
  }

  getCurrentPlayerPos(): THREE.Vector3 {
    return this.mode === 'drive' ? this.car.position : this.walkerPos;
  }

  getCurrentHeadingRad(): number {
    if (this.mode === 'drive') {
      return this.car.heading - this.lookYawOffset;
    }
    return -this.walkerYaw;
  }

  getActiveZoneMeta(): { title: string; blessing: string } {
    const pos = this.getCurrentPlayerPos();
    if (this.mode === 'walk' && isInsideCabin(pos.x, pos.z)) {
      const lm = this.landmarks.find((l) => l.id === 'cabin')!;
      return { title: '森林暖炉小屋 · 室内', blessing: lm.blessing };
    }
    const near = this.findNearbyLandmark();
    if (near) {
      return { title: near.name, blessing: near.blessing };
    }
    if (this.car.surface === 'ice' && this.mode === 'drive') {
      return {
        title: '极光结冰湖面',
        blessing: '冰面折射着星光与车灯，愿今晚所有烦恼都随雪尘飘散。',
      };
    }
    return {
      title: '北欧圣诞雪谷公路',
      blessing: '平安夜的车灯照亮前方积雪，漫天风雪里，圣诞快乐。',
    };
  }

  private resolveCurrentZone(
    inCabin: boolean,
    nearby: LandmarkState | null,
  ): { id: string | null; title: string | null; sub: string | null } {
    if (inCabin) {
      return {
        id: 'cabin_interior',
        title: '🏠 森林暖炉小屋 · 温暖室内',
        sub: '室外大雪纷飞，炉火正暖，透过落地窗看看极光与雪林',
      };
    }
    if (nearby) {
      return {
        id: `landmark:${nearby.id}`,
        title: `${nearby.icon} ${nearby.name}`,
        sub: nearby.discovered ? `已点亮 · ${nearby.blessing}` : nearby.subtitle,
      };
    }
    if (this.mode === 'drive' && this.car.surface === 'ice') {
      return {
        id: 'frozen_lake',
        title: '❄️ 极光结冰湖面',
        sub: '抓地力降低，轻打方向可体验雪夜冰面漂移',
      };
    }
    return { id: null, title: null, sub: null };
  }

  private updateZoneBannerState(dt: number): void {
    if (!this.started) return;
    const pos = this.getCurrentPlayerPos();
    const inCabin = this.mode === 'walk' && isInsideCabin(pos.x, pos.z);
    const nearby = this.findNearbyLandmark();
    const zone = this.resolveCurrentZone(inCabin, nearby);

    if (zone.id !== this.activeZoneId) {
      this.activeZoneId = zone.id;
      this.zoneBannerTimer = zone.id ? ZONE_BANNER_DURATION_SEC : 0;
    } else if (dt > 0 && this.zoneBannerTimer > 0) {
      this.zoneBannerTimer = Math.max(0, this.zoneBannerTimer - dt);
    }
  }

  private updateGiftOverlayProjection(): void {
    const unboxed = !this.activities || this.activities.getState().gingerbreadUnboxed;
    if (!this.started || this.photoMode || unboxed) {
      this.giftOverlayScratch.visible = false;
      this.latestGiftOverlay = null;
      if (this.lastSentGiftOverlayVisible) {
        this.lastSentGiftOverlayVisible = false;
        this.callbacks.onGiftOverlayFrame?.(null);
      }
      return;
    }

    this.camera.updateMatrixWorld();
    const anchor = this.activities.getSurpriseGiftAnchorWorld(this.giftAnchorWorld);
    const playerPos = this.getCurrentPlayerPos();
    const dist = Math.hypot(anchor.x - playerPos.x, anchor.z - playerPos.z);

    this.camera.getWorldDirection(this.giftCamForward);
    this.giftCamToAnchor.subVectors(anchor, this.camera.position);
    const inFront = this.giftCamToAnchor.dot(this.giftCamForward) > 0.05;

    this.giftAnchorNdc.copy(anchor).project(this.camera);
    const width = this.sceneCanvas.clientWidth || window.innerWidth;
    const height = this.sceneCanvas.clientHeight || window.innerHeight;
    const x = (this.giftAnchorNdc.x * 0.5 + 0.5) * width;
    const y = (-this.giftAnchorNdc.y * 0.5 + 0.5) * height;
    const pad = 24;

    const inBounds =
      inFront &&
      this.giftAnchorNdc.z >= -1 &&
      this.giftAnchorNdc.z <= 1 &&
      dist <= 28 &&
      x >= pad &&
      x <= width - pad &&
      y >= pad &&
      y <= height - pad;

    if (!inBounds) {
      this.giftOverlayScratch.visible = false;
      this.giftOverlayScratch.x = x;
      this.giftOverlayScratch.y = y;
      this.giftOverlayScratch.inRange = false;
      this.giftOverlayScratch.distanceM = Math.round(dist);
      this.giftOverlayScratch.label = '';
      this.latestGiftOverlay = null;
      if (this.lastSentGiftOverlayVisible) {
        this.lastSentGiftOverlayVisible = false;
        this.callbacks.onGiftOverlayFrame?.(null);
      }
      return;
    }

    const inRange = this.activities.isSurpriseGiftOpenable(playerPos.x, playerPos.z);
    const distanceM = Math.round(dist);
    this.giftOverlayScratch.visible = true;
    this.giftOverlayScratch.x = x;
    this.giftOverlayScratch.y = y;
    this.giftOverlayScratch.inRange = inRange;
    this.giftOverlayScratch.distanceM = distanceM;
    this.giftOverlayScratch.label = inRange
      ? '✨ 打开神秘礼物'
      : `🎁 神秘礼盒 · ${distanceM}m`;
    this.giftOverlayScratch.actionId = 'open_surprise_gift';

    this.latestGiftOverlay = this.giftOverlayScratch;
    this.lastSentGiftOverlayVisible = true;
    this.callbacks.onGiftOverlayFrame?.(this.giftOverlayScratch);
  }

  private buildSnowFootprints(): void {
    const geo = new THREE.PlaneGeometry(0.18, 0.34);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      map: createSnowFootprintTexture(),
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, MAX_FOOTPRINTS);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    mesh.userData.skipGTAO = true;
    mesh.count = 0;
    this.footprintMesh = mesh;
    this.scene.add(mesh);
  }

  private stampSnowFootprint(walkYaw: number): void {
    if (!this.footprintMesh) return;
    this.footprintSide = -this.footprintSide;

    const rightX = Math.cos(walkYaw);
    const rightZ = -Math.sin(walkYaw);
    const fx = this.walkerPos.x + rightX * (0.14 * this.footprintSide);
    const fz = this.walkerPos.z + rightZ * (0.14 * this.footprintSide);
    const fy = getTerrainHeight(fx, fz) + 0.025;

    const dhx = getTerrainHeight(fx + 0.25, fz) - getTerrainHeight(fx - 0.25, fz);
    const dhz = getTerrainHeight(fx, fz + 0.25) - getTerrainHeight(fx, fz - 0.25);
    this.tmpFpNormal.set(-dhx / 0.5, 1, -dhz / 0.5).normalize();

    this.tmpFpQuatA.setFromUnitVectors(this.tmpFpUp, this.tmpFpNormal);
    this.tmpFpQuatB.setFromAxisAngle(this.tmpFpUp, walkYaw - this.footprintSide * 0.08);

    this.tmpFpDummy.position.set(fx, fy, fz);
    this.tmpFpDummy.quaternion.copy(this.tmpFpQuatA).multiply(this.tmpFpQuatB);
    this.tmpFpDummy.scale.set(1, 1, 1);
    this.tmpFpDummy.updateMatrix();

    const slot = this.footprintCursor % MAX_FOOTPRINTS;
    this.footprintMesh.setMatrixAt(slot, this.tmpFpDummy.matrix);
    this.footprintCursor++;
    if (this.footprintCount < MAX_FOOTPRINTS) {
      this.footprintCount++;
      this.footprintMesh.count = this.footprintCount;
    }
    this.footprintMesh.instanceMatrix.needsUpdate = true;
  }

  getHudSnapshot(): HudSnapshot {
    const pos = this.getCurrentPlayerPos();
    const inCabin = this.mode === 'walk' && isInsideCabin(pos.x, pos.z);
    const nearby = this.findNearbyLandmark();
    const actState = this.activities?.getState() ?? {
      clockText: '23:40',
      countdownSecLeft: 720,
      midnightTriggered: false,
      giftsCarried: 0,
      giftsDelivered: 0,
      giftsTotal: 4,
      treeLit: false,
      sittingCampfire: false,
      snowmenCount: 0,
      gingerbreadUnboxed: false,
      midnightWaveProgress: 0,
    };
    const activePrompt = this.photoMode ? null : this.getCurrentActivePrompt();
    const quests = this.activities ? this.activities.getQuestChecklist(this.landmarks) : [];
    this.syncPinnedTargetCompletion(quests);
    const activeGuide = this.activities
      ? this.activities.getActiveGuide(pos.x, pos.z, this.landmarks, this.pinnedTargetId)
      : null;

    this.updateZoneBannerState(0);
    const zone = this.resolveCurrentZone(inCabin, nearby);
    const showZoneBanner = zone.id !== null && this.zoneBannerTimer > 0;
    const activeZoneTitle = showZoneBanner ? zone.title : null;
    const activeZoneSub = showZoneBanner ? zone.sub : null;

    return {
      mode: this.mode,
      speedKmh: Math.round(Math.abs(this.car.forwardSpeed * 3.6)),
      surface: this.mode === 'drive' ? this.car.surface : this.walkerSurface,
      headingRad: this.getCurrentHeadingRad(),
      playerX: pos.x,
      playerZ: pos.z,
      inCabin,
      headlight: this.car.headlightMode,
      wiperOn: this.car.wiperOn,
      cockpitView: this.cockpitView,
      weather: this.atmosphere.weather,
      radioChannel: this.sound.radioChannel,
      nearbyLandmark: nearby,
      activeZoneTitle,
      activeZoneSub,
      discoveredCount: this.landmarks.filter((l) => l.discovered).length,
      totalLandmarks: this.landmarks.length,
      driftingOnIce: this.car.driftingOnIce,
      clockText: actState.clockText,
      countdownSecLeft: actState.countdownSecLeft,
      midnightTriggered: actState.midnightTriggered,
      giftsCarried: actState.giftsCarried,
      giftsDelivered: actState.giftsDelivered,
      giftsTotal: actState.giftsTotal,
      treeLit: actState.treeLit,
      sittingCampfire: actState.sittingCampfire,
      photoMode: this.photoMode,
      photoFilter: this.photoFilter,
      snowmenCount: actState.snowmenCount,
      gingerbreadUnboxed: actState.gingerbreadUnboxed,
      activePrompt,
      giftOverlay: this.latestGiftOverlay ? { ...this.latestGiftOverlay } : null,
      activeGuide,
      quests,
      pinnedTargetId: this.pinnedTargetId,
      debugStats: this.debugMode ? this.getPerfStats() : null,
    };
  }

  private emitHud(): void {
    this.callbacks.onHudUpdate(this.getHudSnapshot());
  }

  private updateDynamicLightPool(dt: number): void {
    if (!this.lightPool) return;
    if (!this.started) {
      this.tmpLightFocus.set(SQUARE_POS.x, 2.0, SQUARE_POS.z);
    } else if (this.photoMode) {
      this.tmpLightFocus.copy(this.photoPivot);
    } else {
      this.tmpLightFocus.copy(this.getCurrentPlayerPos());
    }

    this.camera.getWorldDirection(this.tmpCamForward);
    const fx = this.tmpCamForward.x;
    const fz = this.tmpCamForward.z;
    const fLen = Math.hypot(fx, fz);
    if (fLen > 1e-4) {
      this.tmpLightForwardXZ.x = fx / fLen;
      this.tmpLightForwardXZ.z = fz / fLen;
    } else {
      const yaw = this.getCurrentHeadingRad();
      this.tmpLightForwardXZ.x = Math.sin(yaw);
      this.tmpLightForwardXZ.z = -Math.cos(yaw);
    }

    this.lightPool.update(dt, this.tmpLightFocus, this.tmpLightForwardXZ);
  }

  private syncNearCameraOverdraw(): void {
    if (!this.car || !this.activities) return;
    const isInsideCar = this.started && this.mode === 'drive' && !this.photoMode;
    this.car.updateHeadlightNearCameraFade(this.camera.position, isInsideCar);
    this.activities.updateCameraProximity(this.camera.position);
  }

  /**
   * 关闭 preserveDrawingBuffer 后，在截屏/冲印明信片前同步渲染 1 帧，
   * 保证紧随其后的同步 ctx.drawImage(sceneCanvas, ...) 捕获到完整实景画面
   */
  renderSyncForCapture(): void {
    if (!this.ready) return;
    this.syncNearCameraOverdraw();
    this.renderCurrentFrame();
  }

  private renderCurrentFrame(): void {
    this.renderer.info.reset();
    const mobileProfile = this.isMobileProfile();
    // 移动端游玩期永久直出硬件 MSAA（零 11-Pass Bloom），仅拍照滤镜走轻量 3-Pass Composer
    const useComposer =
      this.composer !== null &&
      (mobileProfile
        ? this.photoMode && this.photoFilter !== 'none'
        : this.quality === 'cinematic' || (this.photoMode && this.photoFilter !== 'none'));
    this.lastUsedComposer = useComposer;

    if (useComposer && this.composer) {
      if (this.gradePass) {
        this.gradePass.uniforms.uTime.value = this.elapsed;
      }
      this.composer.render();
    } else {
      this.renderer.render(this.scene, this.camera);
    }
    this.lastFrameCalls = this.renderer.info.render.calls;
    this.lastFrameTriangles = this.renderer.info.render.triangles;
  }

  private step(dt: number): void {
    const radioLabel = RADIO_FULL_NAMES[this.sound.radioChannel];
    const prePlayerPos = this.getCurrentPlayerPos();

    this.activities.update(dt, this.elapsed, this.started && !this.photoMode, prePlayerPos);
    const actState = this.activities.getState();

    this.car.update(
      dt,
      this.elapsed,
      this.input,
      this.started && this.mode === 'drive' && !this.photoMode,
      this.town.collisions,
      radioLabel,
      actState.clockText,
    );

    if (this.started && this.mode === 'walk' && !this.photoMode) {
      if (actState.sittingCampfire) {
        if (Math.hypot(this.input.moveForward, this.input.moveRight) > 0.15) {
          this.exitCampfireSit();
        }
      } else {
        this.updateWalker(dt);
      }
    }

    if (!this.started) {
      this.introAngle += dt * 0.11;
      const r = 24;
      const cx = SQUARE_POS.x + Math.sin(this.introAngle) * r;
      const cz = SQUARE_POS.z + Math.cos(this.introAngle) * r;
      const cy = getTerrainHeight(cx, cz) + 8.0;
      this.camera.position.set(cx, cy, cz);
      this.camera.lookAt(SQUARE_POS.x, 6.2, SQUARE_POS.z - 4);
    } else if (this.photoMode) {
      this.updatePhotoCamera();
    } else if (this.mode === 'drive') {
      this.updateDriveCamera(dt);
    } else if (this.activities.getState().sittingCampfire) {
      this.updateCampfireCamera(dt);
    } else {
      this.updateWalkCamera(dt);
    }

    const playerPos = this.getCurrentPlayerPos();
    const distToCar = playerPos.distanceTo(this.car.position);

    // 让月光实时阴影相机平滑锁定玩家周边区域，无论流畅/电影模式都保持柔和树影与建筑影
    if (this.moonLight && this.moonLight.castShadow) {
      const targetPos = this.started ? playerPos : this.camera.position;
      this.moonLight.position.set(targetPos.x - 42, targetPos.y + 56, targetPos.z - 62);
      this.moonLight.target.position.set(targetPos.x, targetPos.y, targetPos.z);
    }

    const hl = this.car.getHeadlightBeamInfo();
    if (this.started && this.mode === 'drive' && !this.photoMode) {
      this.snowCarVelocity.set(this.car.vx, 0, this.car.vz);
    } else {
      this.snowCarVelocity.set(0, 0, 0);
    }
    this.snowMotionCtx.carVelocity = this.snowCarVelocity;
    this.snowMotionCtx.headlightOrigin = hl.origin;
    this.snowMotionCtx.headlightDir = hl.direction;
    this.snowMotionCtx.headlightPower = hl.power;

    this.town.setMidnightVillageWave(actState.midnightWaveProgress);
    this.town.update(dt, this.elapsed, playerPos);
    this.livingWorld.update(dt, this.elapsed, playerPos, this.car.position);
    this.atmosphere.update(dt, this.elapsed, playerPos, this.scene, this.snowMotionCtx);

    if (this.finaleFireworksLeft > 0) {
      this.finaleFireworkTimer -= dt;
      if (this.finaleFireworkTimer <= 0) {
        this.finaleFireworksLeft--;
        this.finaleFireworkTimer = 0.65 + Math.random() * 0.55;
        this.atmosphere.launchFirework(
          playerPos.x,
          playerPos.z,
          this.getCurrentHeadingRad() + (Math.random() - 0.5) * 0.9,
        );
      }
    }

    const showWindshield =
      this.started && this.mode === 'drive' && this.cockpitView && !this.photoMode;
    if (showWindshield) {
      this.windshieldAccum += dt;
      if (this.windshieldAccum >= 0.05) {
        const wsDt = Math.min(0.15, this.windshieldAccum);
        this.windshieldAccum = 0;
        this.updateWindshieldSnow(wsDt);
        this.windshieldDirty = true;
      }
    } else if (this.windshieldDirty) {
      this.clearWindshieldCanvas();
    }

    const inCabin = this.mode === 'walk' && isInsideCabin(playerPos.x, playerPos.z);
    if (inCabin && !this.wasInCabin) {
      this.callbacks.onToast('🔥 已步入森林暖炉小屋：窗外大雪，屋内壁炉正暖');
    }
    this.wasInCabin = inCabin;

    const distCampfire = Math.hypot(playerPos.x - CAMPFIRE_POS.x, playerPos.z - CAMPFIRE_POS.z);
    const distCabinFire = Math.hypot(playerPos.x - CABIN_POS.x, playerPos.z - (CABIN_POS.z - 2.8));
    const fireProx = Math.max(
      Math.max(0, 1 - distCampfire / 22),
      inCabin ? 1 : Math.max(0, 1 - distCabinFire / 12) * 0.45,
    );

    this.sound.update(
      dt,
      this.car.forwardSpeed * 3.6,
      this.started && this.mode === 'drive' && !this.photoMode,
      inCabin,
      distToCar,
      fireProx,
      this.atmosphere.getSnowIntensity(),
    );

    this.updateDynamicLightPool(dt);
    this.syncNearCameraOverdraw();
    this.renderCurrentFrame();

    if (this.started && !this.photoMode) {
      this.updateZoneBannerState(dt);
    }
    this.updateGiftOverlayProjection();

    if (this.started) {
      this.hudEmitTimer += dt;
      const hudInterval = this.isMobile ? 0.11 : 0.085;
      if (this.hudEmitTimer >= hudInterval) {
        this.hudEmitTimer = 0;
        this.emitHud();
      }
    }
  }

  private updatePhotoCamera(): void {
    const cosP = Math.cos(this.photoOrbitPitch);
    const ox = Math.sin(this.photoOrbitYaw) * cosP * this.photoOrbitDist;
    const oy = Math.sin(this.photoOrbitPitch) * this.photoOrbitDist;
    const oz = Math.cos(this.photoOrbitYaw) * cosP * this.photoOrbitDist;
    const cx = this.photoPivot.x + ox;
    const cz = this.photoPivot.z + oz;
    const minY = getTerrainHeight(cx, cz) + 0.45;
    const cy = Math.max(minY, this.photoPivot.y + oy);
    this.camera.position.set(cx, cy, cz);
    this.camera.lookAt(this.photoPivot);
  }

  private updateCampfireCamera(dt: number): void {
    this.campfireOrbitAngle += dt * 0.14;
    const fireX = CAMPFIRE_POS.x;
    const fireZ = CAMPFIRE_POS.z;
    const fireY = getTerrainHeight(fireX, fireZ);
    const radius = 4.35;
    const targetX = fireX + Math.sin(this.campfireOrbitAngle) * radius;
    const targetZ = fireZ + Math.cos(this.campfireOrbitAngle) * radius;
    const targetY = getTerrainHeight(targetX, targetZ) + 1.38;

    this.campfireCamTarget.set(targetX, targetY, targetZ);
    const alpha = dt > 0 ? Math.min(1, dt * 3.4) : 1;
    this.camera.position.lerp(this.campfireCamTarget, alpha);
    this.camera.lookAt(fireX, fireY + 0.92, fireZ);
  }

  private updateDriveCamera(dt: number): void {
    if (!this.lookTouchActive) {
      this.lookIdleTimer += dt;
      if (this.lookIdleTimer > 2.2) {
        this.lookYawOffset = THREE.MathUtils.lerp(this.lookYawOffset, 0, Math.min(1, dt * 3.2));
        this.lookPitch = THREE.MathUtils.lerp(this.lookPitch, -0.02, Math.min(1, dt * 3.2));
      }
    }

    const anchor = this.cockpitView ? this.car.driverEyeAnchor : this.car.hoodEyeAnchor;
    this.car.root.updateMatrixWorld(true);
    anchor.getWorldPosition(this.tmpWorldPos);
    this.car.root.getWorldQuaternion(this.tmpQuat);

    this.camera.position.copy(this.tmpWorldPos);
    this.tmpEuler.set(this.lookPitch, this.lookYawOffset, 0, 'YXZ');
    this.tmpLookQuat.setFromEuler(this.tmpEuler);
    this.camera.quaternion.copy(this.tmpQuat).multiply(this.tmpLookQuat);
  }

  private updateWalker(dt: number): void {
    const speed = this.input.sprint ? 7.2 : 4.2;
    const fwdX = -Math.sin(this.walkerYaw);
    const fwdZ = -Math.cos(this.walkerYaw);
    const rightX = Math.cos(this.walkerYaw);
    const rightZ = -Math.sin(this.walkerYaw);

    let mx = fwdX * this.input.moveForward + rightX * this.input.moveRight;
    let mz = fwdZ * this.input.moveForward + rightZ * this.input.moveRight;
    const len = Math.hypot(mx, mz);
    if (len > 0.01) {
      const norm = Math.min(1, len);
      mx = (mx / len) * speed * norm;
      mz = (mz / len) * speed * norm;

      const nextX = this.walkerPos.x + mx * dt;
      const nextZ = this.walkerPos.z + mz * dt;
      const res = this.town.collisions.resolve(nextX, nextZ, 0.52, false);
      const moved = Math.hypot(res.x - this.walkerPos.x, res.z - this.walkerPos.z);

      this.walkerPos.x = res.x;
      this.walkerPos.z = res.z;
      this.walkerPos.y = THREE.MathUtils.lerp(
        this.walkerPos.y,
        getWalkGroundHeight(this.walkerPos.x, this.walkerPos.z),
        Math.min(1, dt * 16),
      );
      this.walkerSurface = getSurfaceType(this.walkerPos.x, this.walkerPos.z, true);

      this.walkBobPhase += dt * (this.input.sprint ? 11.5 : 7.8) * norm;
      this.stepDistAccum += moved;
      const stride = this.input.sprint ? 1.85 : 1.5;
      if (this.stepDistAccum >= stride) {
        this.stepDistAccum = 0;
        this.sound.playFootstep(this.walkerSurface);
      }

      // 步行踩雪留印（仅户外非木屋/非栈桥/非冰湖的深雪地，每 0.68m 左右脚交替印下）
      const onStampableSnow =
        this.walkerSurface === 'snow' &&
        !isInsideCabin(this.walkerPos.x, this.walkerPos.z) &&
        !isOnPier(this.walkerPos.x, this.walkerPos.z) &&
        !isOnFrozenLake(this.walkerPos.x, this.walkerPos.z);
      if (onStampableSnow && moved > 0.0001) {
        this.footprintDistAccum += moved;
        const moveYaw = Math.atan2(-mx, -mz);
        while (this.footprintDistAccum >= FOOTPRINT_STRIDE_M) {
          this.footprintDistAccum -= FOOTPRINT_STRIDE_M;
          this.stampSnowFootprint(moveYaw);
        }
      } else if (!onStampableSnow) {
        this.footprintDistAccum = Math.min(this.footprintDistAccum, 0.35);
      }
    } else {
      this.walkBobPhase = THREE.MathUtils.lerp(
        this.walkBobPhase,
        Math.round(this.walkBobPhase / Math.PI) * Math.PI,
        dt * 5,
      );
    }
  }

  private updateWalkCamera(dt: number): void {
    const moving = Math.hypot(this.input.moveForward, this.input.moveRight) > 0.05;
    const bobY = moving ? Math.sin(this.walkBobPhase) * 0.055 : Math.sin(this.elapsed * 1.4) * 0.012;
    const bobX = moving ? Math.cos(this.walkBobPhase * 0.5) * 0.025 : 0;

    let eyeHeight = 1.66 + bobY;
    let pitch = this.walkerPitch;
    if (this.snowAngelLookTimer > 0) {
      this.snowAngelLookTimer = Math.max(0, this.snowAngelLookTimer - dt);
      const p = 1 - this.snowAngelLookTimer / 2.6;
      const angelLift = Math.sin(p * Math.PI);
      eyeHeight = THREE.MathUtils.lerp(1.66 + bobY, 0.58, angelLift * 0.85);
      pitch = THREE.MathUtils.lerp(this.walkerPitch, 1.08, angelLift);
    }

    this.camera.position.set(
      this.walkerPos.x + bobX,
      this.walkerPos.y + eyeHeight,
      this.walkerPos.z,
    );
    this.camera.rotation.order = 'YXZ';
    this.camera.rotation.set(pitch, this.walkerYaw, 0);
  }

  private clearWindshieldCanvas(): void {
    if (!this.windshieldCtx) return;
    this.windshieldCtx.clearRect(0, 0, this.windshieldCanvas.width, this.windshieldCanvas.height);
    this.windshieldFlakes.length = 0;
    this.windshieldAccum = 0;
    this.windshieldDirty = false;
  }

  /**
   * 挡风玻璃四周微结霜边框 + 带光学高光边的融雪水珠 + 与间歇雨刮同步的刮雪清空（节流至 20Hz）
   */
  private updateWindshieldSnow(dt: number): void {
    const ctx = this.windshieldCtx;
    if (!ctx) return;
    const w = this.windshieldCanvas.width;
    const h = this.windshieldCanvas.height;

    const snowRate = this.atmosphere.getSnowIntensity() * (1 + Math.abs(this.car.forwardSpeed) * 0.09);
    const maxFlakes = this.isMobileProfile()
      ? this.atmosphere.weather === 'heavy_snow'
        ? 40
        : 22
      : this.atmosphere.weather === 'heavy_snow'
        ? 68
        : 34;

    if (this.windshieldFlakes.length < maxFlakes && Math.random() < snowRate * dt * 20) {
      const fx = 0.16 + Math.random() * 0.74;
      const fy = 0.12 + Math.random() * 0.44;
      // 避开右上后视镜遮挡区域与左侧 A 柱，只在前挡风玻璃透视区内生成细腻融雪水珠
      const overMirror = fx > 0.56 && fx < 0.87 && fy < 0.27;
      const overLeftPillar = fx < 0.19 && fy < 0.34;
      if (!overMirror && !overLeftPillar) {
        this.windshieldFlakes.push({
          x: fx,
          y: fy,
          r: 1.15 + Math.random() * 2.0,
          alpha: 0.15 + Math.random() * 0.26,
        });
      }
    }

    const sweepVal = this.car.getWiperSweepValue();
    const wiperMoving = this.car.wiperOn && sweepVal > -0.96;
    const wiperNormX = 0.5 + sweepVal * 0.46;

    for (let i = this.windshieldFlakes.length - 1; i >= 0; i--) {
      const f = this.windshieldFlakes[i];
      f.alpha -= dt * 0.04;
      if (wiperMoving && f.y > 0.12 && f.y < 0.62) {
        if (Math.abs(f.x - wiperNormX) < 0.12) {
          this.windshieldFlakes.splice(i, 1);
          continue;
        }
      }
      if (f.alpha <= 0.02) {
        this.windshieldFlakes.splice(i, 1);
      }
    }

    ctx.clearRect(0, 0, w, h);

    // 极克制挡风玻璃四周微霜边缘（按分辨率缓存渐变，避免每帧重建 CanvasGradient）
    if (!this.windshieldCachedFrostGrad) {
      const frostGrad = ctx.createRadialGradient(
        w * 0.5,
        h * 0.44,
        Math.min(w, h) * 0.38,
        w * 0.5,
        h * 0.5,
        Math.max(w, h) * 0.76,
      );
      frostGrad.addColorStop(0, 'rgba(180, 218, 255, 0)');
      frostGrad.addColorStop(0.88, 'rgba(175, 212, 248, 0.015)');
      frostGrad.addColorStop(1, 'rgba(195, 228, 255, 0.08)');
      this.windshieldCachedFrostGrad = frostGrad;
    }
    ctx.fillStyle = this.windshieldCachedFrostGrad;
    ctx.fillRect(0, 0, w, h);

    // 仅在透明玻璃区域绘制细腻融雪微珠
    for (let i = 0; i < this.windshieldFlakes.length; i++) {
      const f = this.windshieldFlakes[i];
      const px = f.x * w;
      const py = f.y * h;
      const g = ctx.createRadialGradient(px, py - f.r * 0.25, 0, px, py, f.r * 1.75);
      g.addColorStop(0, `rgba(245, 252, 255, ${f.alpha})`);
      g.addColorStop(0.55, `rgba(196, 226, 255, ${f.alpha * 0.42})`);
      g.addColorStop(1, 'rgba(180, 215, 255, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(px, py, f.r * 1.75, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

export type GameEngine = ChristmasNightEngine;
