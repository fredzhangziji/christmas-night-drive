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
  RadioChannel,
  ShareBlessing,
  SurfaceType,
  WeatherMode,
} from '../types';
import {
  CABIN_POS,
  CAMPFIRE_POS,
  LANDMARK_DEFS,
  PIER_BOUNDS,
  SQUARE_POS,
  SUMMIT_POS,
  SURPRISE_GIFT_POS,
  getSurfaceType,
  getTerrainHeight,
  getWalkGroundHeight,
  isInsideCabin,
} from '../world/terrain';
import { AtmosphereSystem, type SnowMotionContext } from '../world/atmosphere';
import { TownWorld } from '../world/town';
import { LivingWorld } from '../world/livingWorld';
import { loadCoreRealisticAssets, loadDeferredPropModels } from '../world/assets';
import { CinematicGradeShader } from '../world/shaders';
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
  onGingerbreadUnboxed?: () => void;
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
  activities!: ActivitiesSystem;
  car!: SnowCar;
  sound = new SoundEngine();

  readonly debugMode: boolean;

  private moonLight!: THREE.DirectionalLight;
  private composer: EffectComposer | null = null;
  private gtaoPass: FilteredGTAOPass | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private gradePass: ShaderPass | null = null;
  private composerMsaaSamples = 0;
  private composerIsMobileProfile = false;
  private deferredAssetsLoaded = false;

  private readonly fpsWindow = new Float32Array(60);
  private fpsWindowIndex = 0;
  private fpsWindowFilled = 0;
  private lastFrameCalls = 0;
  private lastFrameTriangles = 0;
  private latestPerfStats: DebugPerfStats = {
    fps: 0,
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
  pinnedLandmarkId: string | null = null;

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

  private introAngle = 0.25;
  private rafId = 0;
  private lastTime = 0;
  private elapsed = 0;
  private hudEmitTimer = 0;
  private finaleFireworkTimer = 0;
  private finaleFireworksLeft = 0;

  private tmpWorldPos = new THREE.Vector3();
  private tmpQuat = new THREE.Quaternion();
  private tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');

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

    // 默认开启电影级画质（含 PBR、PMREM、半分辨率 HDR Bloom 与柔和实时阴影），低端机可在设置里一键切流畅
    this.quality = 'cinematic';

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
    this.moonLight.shadow.mapSize.set(1024, 1024);
    this.moonLight.shadow.camera.near = 8;
    this.moonLight.shadow.camera.far = 185;
    const d = 58;
    this.moonLight.shadow.camera.left = -d;
    this.moonLight.shadow.camera.right = d;
    this.moonLight.shadow.camera.top = d;
    this.moonLight.shadow.camera.bottom = -d;
    this.moonLight.shadow.bias = -0.0005;
    this.moonLight.shadow.normalBias = 0.035;
    this.scene.add(this.moonLight, this.moonLight.target);

    onProgress?.(95, '正在布置紧凑北欧圣诞广场、市集摊位与冷杉雪林…');
    await nextPaintFrame();
    this.town = new TownWorld(this.scene, coreAssets);
    this.livingWorld = new LivingWorld(this.scene);
    this.activities = new ActivitiesSystem(this.scene, this.town.collisions, {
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
        this.callbacks.onToast(
          '🧸 拆开啦！软萌的 Jellycat 姜饼人玩偶跳了出来，还在中控台放了一只迷你同款！',
        );
        this.callbacks.onGingerbreadUnboxed?.();
        this.emitHud();
      },
      onGingerbreadGreet: () => {
        this.sound.playGingerbreadGiggle();
        this.callbacks.onToast('🧸 姜饼人玩偶开心地向你挥挥手！');
      },
    });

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
    this.car = new SnowCar(this.scene, coreAssets.models.car, {
      onWiperSweep: () => this.sound.playWiperSweep(),
    });
    this.car.setCockpitVisible(this.cockpitView, true);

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

    // 定位开屏镜头并全量预编译所有着色器，杜绝首次靠近冰湖/篝火/木屋时的懒编译卡顿
    const initR = 24;
    const initCx = SQUARE_POS.x + Math.sin(this.introAngle) * initR;
    const initCz = SQUARE_POS.z + Math.cos(this.introAngle) * initR;
    this.camera.position.set(initCx, getTerrainHeight(initCx, initCz) + 8.0, initCz);
    this.camera.lookAt(SQUARE_POS.x, 6.2, SQUARE_POS.z - 4);

    this.town.setAllVisibleForCompile(true);
    this.renderer.compile(this.scene, this.camera);
    this.town.setAllVisibleForCompile(false);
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
      isDeferredLoaded: () => this.deferredAssetsLoaded,
      renderSyncForCapture: () => this.renderSyncForCapture(),
    };

    return this.initDurationMs;
  }

  private computeMaxDpr(q: QualityMode, width: number): number {
    const isMobile = width < 900;
    if (isMobile) {
      return q === 'cinematic' ? 1.25 : 1.0;
    }
    return q === 'cinematic' ? 1.65 : 1.15;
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
    const isMobile = w < 900;
    this.composerIsMobileProfile = isMobile;
    const targetSamples = isMobile ? 2 : 4;
    const samples = isWebGL2
      ? Math.min(targetSamples, this.renderer.capabilities.maxSamples || targetSamples)
      : 0;
    this.composerMsaaSamples = samples;

    // 启用真 WebGL2 MSAA（桌面 4x / 移动 2x）+ HalfFloatType 渲染目标，兼顾移动帧率与锐利抗锯齿
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      samples,
    });
    const composer = new EffectComposer(this.renderer, rt);
    composer.setPixelRatio(this.renderer.getPixelRatio());
    composer.addPass(new RenderPass(this.scene, this.camera));

    // 桌面端电影画质专属 GTAO 接触环境光遮蔽（移动端 <900px 不分配显存，严控帧耗）
    let gtao: FilteredGTAOPass | null = null;
    if (isWebGL2 && !isMobile) {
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

      gtao.enabled = this.quality === 'cinematic' && w >= 900;
      composer.addPass(gtao);
    }

    // 高阈值极克制 HDR Bloom（仅对真正强发光灯泡、炉火芯产生细微真实镜头晕光，并在入口清洗 NaN/Inf 杜绝全屏黑屏）
    const bloom = new UnrealBloomPass(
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

    this.latestPerfStats = {
      fps,
      avgFrameMs: Math.round(avgFrameMs * 100) / 100,
      sampleCount: this.fpsWindowFilled,
      calls: this.lastFrameCalls,
      triangles: this.lastFrameTriangles,
      geometries: this.renderer.info.memory.geometries,
      textures: this.renderer.info.memory.textures,
      pixelRatio: Math.round(this.renderer.getPixelRatio() * 100) / 100,
      msaaSamples: this.quality === 'cinematic' ? this.composerMsaaSamples : 0,
      gtaoEnabled: Boolean(this.gtaoPass?.enabled && this.quality === 'cinematic'),
      quality: this.quality,
    };
  }

  getPerfStats(): DebugPerfStats {
    this.refreshPerfStats();
    return { ...this.latestPerfStats };
  }

  startLoop(): void {
    this.lastTime = performance.now();
    const tick = (now: number) => {
      this.rafId = requestAnimationFrame(tick);
      if (!this.ready) return;
      const rawMs = now - this.lastTime;
      if (rawMs > 0 && rawMs < 500) {
        this.fpsWindow[this.fpsWindowIndex] = rawMs;
        this.fpsWindowIndex = (this.fpsWindowIndex + 1) % this.fpsWindow.length;
        if (this.fpsWindowFilled < this.fpsWindow.length) {
          this.fpsWindowFilled++;
        }
      }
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
    this.emitHud();
    this.callbacks.onToast('💡 沿雪夜环湖路驰行，或随时下车踩雪探索 5 处圣诞地标');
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
    const isCinematic = q === 'cinematic';
    const maxDpr = this.computeMaxDpr(q, window.innerWidth);
    const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    this.renderer.setPixelRatio(dpr);

    this.renderer.shadowMap.enabled = isCinematic;
    if (this.moonLight) this.moonLight.castShadow = isCinematic;
    if (this.car) {
      // 仅在切换画质档位时调整车灯阴影，杜绝游戏过程中变更 NUM_SPOT_LIGHT_SHADOWS 导致着色器重编卡顿
      this.car.setShadowsEnabled(isCinematic);
    }
    if (this.town) {
      this.town.setShadowsEnabled(isCinematic);
      this.town.setQuality(q);
    }
    if (this.atmosphere) this.atmosphere.setQuality(q);
    if (this.gtaoPass) {
      this.gtaoPass.enabled = isCinematic && window.innerWidth >= 900 && this.renderer.capabilities.isWebGL2;
    }
    if (this.bloomPass) {
      this.bloomPass.enabled = isCinematic;
    }
    this.resize();
  }

  private handleResize = (): void => {
    this.resize();
  };

  resize(): void {
    if (!this.camera || !this.renderer) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const isMobile = w < 900;

    const maxDpr = this.computeMaxDpr(this.quality, w);
    const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);

    this.camera.aspect = w / Math.max(1, h);
    this.updateCameraProjectionFov();

    if (this.composer && isMobile !== this.composerIsMobileProfile) {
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
        this.quality === 'cinematic' && w >= 900 && this.renderer.capabilities.isWebGL2;
      const gtaoW = Math.max(1, Math.min(832, Math.floor(w * 0.65)));
      const gtaoH = Math.max(1, Math.floor(h * (gtaoW / Math.max(1, w))));
      this.gtaoPass.setSize(gtaoW, gtaoH);
    }
    if (this.bloomPass) {
      this.bloomPass.enabled = this.quality === 'cinematic';
      this.bloomPass.setSize(Math.max(1, Math.floor(w * 0.5)), Math.max(1, Math.floor(h * 0.5)));
    }

    this.windshieldCanvas.width = Math.min(w, 960);
    this.windshieldCanvas.height = Math.min(h, 960);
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

  pinLandmark(id: string | null): void {
    this.pinnedLandmarkId = id;
    const lm = this.landmarks.find((l) => l.id === id);
    if (lm) {
      this.callbacks.onToast(`🧭 罗盘已优先指引前往「${lm.icon} ${lm.name}」`);
    }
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

    if (this.mode === 'walk') {
      this.enterCar();
    } else {
      this.lookYawOffset = 0;
      this.lookPitch = -0.02;
    }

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

      if (this.pinnedLandmarkId === nearby.id) {
        this.pinnedLandmarkId = null;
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

    let activeZoneTitle: string | null = null;
    let activeZoneSub: string | null = null;

    if (inCabin) {
      activeZoneTitle = '🏠 森林暖炉小屋 · 温暖室内';
      activeZoneSub = '室外大雪纷飞，炉火正暖，透过落地窗看看极光与雪林';
    } else if (nearby) {
      activeZoneTitle = `${nearby.icon} ${nearby.name}`;
      activeZoneSub = nearby.discovered ? `已点亮 · ${nearby.blessing}` : nearby.subtitle;
    } else if (this.mode === 'drive' && this.car.surface === 'ice') {
      activeZoneTitle = '❄️ 极光结冰湖面';
      activeZoneSub = '抓地力降低，轻打方向可体验雪夜冰面漂移';
    }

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
      debugStats: this.debugMode ? this.getPerfStats() : null,
    };
  }

  private emitHud(): void {
    this.callbacks.onHudUpdate(this.getHudSnapshot());
  }

  /**
   * 关闭 preserveDrawingBuffer 后，在截屏/冲印明信片前同步渲染 1 帧，
   * 保证紧随其后的同步 ctx.drawImage(sceneCanvas, ...) 捕获到完整实景画面
   */
  renderSyncForCapture(): void {
    if (!this.ready) return;
    this.renderCurrentFrame();
  }

  private renderCurrentFrame(): void {
    this.renderer.info.reset();
    const useComposer =
      this.composer !== null &&
      (this.quality === 'cinematic' || (this.photoMode && this.photoFilter !== 'none'));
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
    this.refreshPerfStats();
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

    // 让月光实时阴影相机平滑锁定玩家周边 110m 区域，走到山谷哪一处都有清晰树影与建筑影
    if (this.quality === 'cinematic' && this.moonLight) {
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

    if (this.started && this.mode === 'drive' && this.cockpitView && !this.photoMode) {
      this.updateWindshieldSnow(dt);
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

    this.renderCurrentFrame();

    if (this.started) {
      this.hudEmitTimer += dt;
      if (this.hudEmitTimer >= 0.085) {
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
    const lookQ = new THREE.Quaternion().setFromEuler(this.tmpEuler);
    this.camera.quaternion.copy(this.tmpQuat).multiply(lookQ);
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
  }

  /**
   * 挡风玻璃四周微结霜边框 + 带光学高光边的融雪水珠 + 与间歇雨刮同步的刮雪清空
   */
  private updateWindshieldSnow(dt: number): void {
    const ctx = this.windshieldCtx;
    if (!ctx) return;
    const w = this.windshieldCanvas.width;
    const h = this.windshieldCanvas.height;

    const snowRate = this.atmosphere.getSnowIntensity() * (1 + Math.abs(this.car.forwardSpeed) * 0.09);
    const maxFlakes = this.atmosphere.weather === 'heavy_snow' ? 68 : 34;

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

    // 极克制挡风玻璃四周微霜边缘（与 3D 挡风玻璃真实结晶霜层互补，不遮挡后视镜与中央视野）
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
    ctx.fillStyle = frostGrad;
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
