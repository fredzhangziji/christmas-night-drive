import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import type {
  HeadlightMode,
  HudSnapshot,
  InputState,
  LandmarkState,
  PlayMode,
  QualityMode,
  RadioChannel,
  SurfaceType,
  WeatherMode,
} from '../types';
import {
  CABIN_POS,
  LANDMARK_DEFS,
  PIER_BOUNDS,
  getSurfaceType,
  getTerrainHeight,
  getWalkGroundHeight,
  isInsideCabin,
} from '../world/terrain';
import { AtmosphereSystem } from '../world/atmosphere';
import { TownWorld } from '../world/town';
import { loadAllRealisticAssets } from '../world/assets';
import { CinematicGradeShader } from '../world/shaders';
import { SnowCar } from '../vehicle/car';
import { RADIO_FULL_NAMES, SoundEngine } from '../audio/soundEngine';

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
}

export type InitProgressCallback = (percent: number, stageText: string) => void;

function nextPaintFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

export class ChristmasNightEngine {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  atmosphere!: AtmosphereSystem;
  town!: TownWorld;
  car!: SnowCar;
  sound = new SoundEngine();

  private moonLight!: THREE.DirectionalLight;
  private composer: EffectComposer | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private gradePass: ShaderPass | null = null;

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
  landmarks: LandmarkState[] = [];
  pinnedLandmarkId: string | null = null;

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

    // 默认开启电影级画质（含 PBR、PMREM、半分辨率 HDR Bloom 与柔和实时阴影），低端机可在设置里一键切流畅
    this.quality = 'cinematic';

    this.renderer = new THREE.WebGLRenderer({
      canvas: sceneCanvas,
      antialias: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.02;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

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

    onProgress?.(6, '正在初始化物理光照管线与离线 Draco 解码器…');
    await nextPaintFrame();

    // 加载全部真实 HDRI、照片扫描 PBR 纹理与 9 个写实 3D 模型
    const assets = await loadAllRealisticAssets(this.renderer, (pct, stage) => {
      onProgress?.(pct, stage);
    });

    // 真实星空银河 HDRI 驱动全场景物理环境光反射（深蓝校准版）；背景用超锐度午夜星空穹顶
    this.scene.environment = assets.nightEnvMap;
    this.scene.environmentIntensity = 0.92;
    this.scene.background = new THREE.Color(0x040812);

    // 严格物理克制月光（深沉圣诞寒夜基调，突出暖灯与车头大灯戏剧张力）
    const hemi = new THREE.HemisphereLight(0x2a456b, 0x080d16, 0.32);
    this.scene.add(hemi);

    this.moonLight = new THREE.DirectionalLight(0x90b6e4, 0.85);
    this.moonLight.position.set(-48, 66, -70);
    this.moonLight.castShadow = true;
    this.moonLight.shadow.mapSize.set(2048, 2048);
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

    onProgress?.(95, '正在布置 340+ 棵多形态写实冷杉林、北欧立体木屋与冰湖岩岸…');
    await nextPaintFrame();
    this.town = new TownWorld(this.scene, assets);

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
    this.car = new SnowCar(this.scene, assets.models.car, {
      onWiperSweep: () => this.sound.playWiperSweep(),
    });
    this.car.setCockpitVisible(this.cockpitView, true);

    onProgress?.(99, '正在编译物理着色器与后处理管线…');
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

    // 预渲染首帧触发完整着色器编译
    this.camera.position.set(22, 11.5, 92);
    this.camera.lookAt(0, 7.2, 54);
    this.renderCurrentFrame();

    this.initDurationMs = Math.round(performance.now() - t0);
    this.ready = true;
    onProgress?.(100, `3A 写实雪夜场景就绪（耗时 ${(this.initDurationMs / 1000).toFixed(2)}s）`);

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
    };

    return this.initDurationMs;
  }

  private setupPostProcessing(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    // 明确使用安全的 HalfFloatType 渲染目标（不叠加 MSAA samples 以确保所有手机/桌面 WebGL 驱动 100% 兼容）
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
    });
    const composer = new EffectComposer(this.renderer, rt);
    composer.addPass(new RenderPass(this.scene, this.camera));

    // 高阈值极克制 HDR Bloom（仅对真正强发光灯泡、炉火芯产生细微真实镜头晕光，画面保持锐利清透）
    const bloom = new UnrealBloomPass(
      new THREE.Vector2(Math.max(1, Math.floor(w * 0.5)), Math.max(1, Math.floor(h * 0.5))),
      0.28, // strength
      0.44, // radius
      0.95, // threshold
    );
    composer.addPass(bloom);

    // 先由 OutputPass 完成 ACESFilmic 色调映射 + sRGB 输出，再由电影调色 Pass 安全做 LDR 冷暖分离与暗角颗粒
    composer.addPass(new OutputPass());
    const grade = new ShaderPass(CinematicGradeShader);
    composer.addPass(grade);

    this.composer = composer;
    this.bloomPass = bloom;
    this.gradePass = grade;
  }

  startLoop(): void {
    this.lastTime = performance.now();
    const tick = (now: number) => {
      this.rafId = requestAnimationFrame(tick);
      if (!this.ready) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTime) / 1000));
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

  applyQuality(q: QualityMode): void {
    this.quality = q;
    const isCinematic = q === 'cinematic';
    const maxDpr = isCinematic ? 1.75 : 1.2;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));

    this.renderer.shadowMap.enabled = isCinematic;
    if (this.moonLight) this.moonLight.castShadow = isCinematic;
    if (this.car) this.car.setShadowsEnabled(isCinematic);
    if (this.town) this.town.setShadowsEnabled(isCinematic);
    if (this.atmosphere) this.atmosphere.setQuality(q);
    this.resize();
  }

  private handleResize = (): void => {
    this.resize();
  };

  resize(): void {
    if (!this.camera || !this.renderer) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(1, h);
    const portrait = h > w;
    this.camera.fov = portrait ? 76 : 62;
    this.camera.updateProjectionMatrix();

    if (this.composer) {
      this.composer.setSize(w, h);
    }
    if (this.bloomPass) {
      this.bloomPass.setSize(Math.max(1, Math.floor(w * 0.5)), Math.max(1, Math.floor(h * 0.5)));
    }

    this.windshieldCanvas.width = Math.min(w, 960);
    this.windshieldCanvas.height = Math.min(h, 960);
  }

  beginLookDrag(): void {
    this.lookTouchActive = true;
    this.lookIdleTimer = 0;
  }

  applyLookDelta(dx: number, dy: number): void {
    const sens = 0.0042;
    if (this.mode === 'drive') {
      this.lookYawOffset = THREE.MathUtils.clamp(this.lookYawOffset - dx * sens, -1.25, 1.25);
      this.lookPitch = THREE.MathUtils.clamp(this.lookPitch - dy * sens * 0.7, -0.35, 0.45);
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
    this.mode = 'walk';
    this.sound.playCarDoor();

    const rightX = Math.cos(this.car.heading);
    const rightZ = Math.sin(this.car.heading);
    const spawnX = this.car.position.x - rightX * 2.45;
    const spawnZ = this.car.position.z - rightZ * 2.45;
    const resolved = this.town.collisions.resolve(spawnX, spawnZ, 0.55, false);

    this.walkerPos.set(resolved.x, getWalkGroundHeight(resolved.x, resolved.z), resolved.z);
    this.walkerYaw = -this.car.heading;
    this.walkerPitch = -0.02;
    this.car.setCockpitVisible(false, false);
    this.clearWindshieldCanvas();
    this.emitHud();
    this.callbacks.onToast('🚶 已下车散步，回头看看亮着双灯的车吧');
  }

  enterCar(): void {
    if (this.mode === 'drive') return;
    this.mode = 'drive';
    this.sound.playCarDoor();
    this.lookYawOffset = 0;
    this.lookPitch = -0.02;
    this.wasInCabin = false;
    this.car.setCockpitVisible(this.cockpitView, true);
    this.emitHud();
    this.callbacks.onToast('🚗 已回到驾驶座，继续雪夜驰行');
  }

  toggleCockpitView(): boolean {
    this.cockpitView = !this.cockpitView;
    if (this.mode === 'drive') {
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

    let tx = lm.x;
    let tz = lm.z;
    let heading = 0;

    if (id === 'square') {
      tx = 19;
      tz = 65;
      heading = Math.atan2(lm.x - tx, -(lm.z - tz));
    } else if (id === 'campfire') {
      tx = 81;
      tz = 15;
      heading = Math.atan2(lm.x - tx, -(lm.z - tz));
    } else if (id === 'pier') {
      tx = -64;
      tz = -12;
      heading = Math.PI * 0.5;
    } else if (id === 'summit') {
      tx = 12;
      tz = -126;
      heading = Math.PI;
    } else if (id === 'cabin') {
      tx = CABIN_POS.x;
      tz = CABIN_POS.z + CABIN_POS.depth * 0.5 + 8.5;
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
    };
  }

  private emitHud(): void {
    this.callbacks.onHudUpdate(this.getHudSnapshot());
  }

  private renderCurrentFrame(): void {
    if (this.quality === 'cinematic' && this.composer) {
      if (this.gradePass) {
        this.gradePass.uniforms.uTime.value = this.elapsed;
      }
      this.composer.render();
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  }

  private step(dt: number): void {
    const radioLabel = RADIO_FULL_NAMES[this.sound.radioChannel];

    this.car.update(
      dt,
      this.elapsed,
      this.input,
      this.started && this.mode === 'drive',
      this.town.collisions,
      radioLabel,
    );

    if (this.started && this.mode === 'walk') {
      this.updateWalker(dt);
    }

    if (!this.started) {
      this.introAngle += dt * 0.11;
      const r = 34;
      const cx = Math.sin(this.introAngle) * r;
      const cz = 62 + Math.cos(this.introAngle) * r;
      const cy = getTerrainHeight(cx, cz) + 9.5;
      this.camera.position.set(cx, cy, cz);
      this.camera.lookAt(0, 7.2, 54);
    } else if (this.mode === 'drive') {
      this.updateDriveCamera(dt);
    } else {
      this.updateWalkCamera();
    }

    const playerPos = this.getCurrentPlayerPos();

    // 让月光实时阴影相机平滑锁定玩家周边 110m 区域，走到山谷哪一处都有清晰树影与建筑影
    if (this.quality === 'cinematic' && this.moonLight) {
      const targetPos = this.started ? playerPos : this.camera.position;
      this.moonLight.position.set(targetPos.x - 42, targetPos.y + 56, targetPos.z - 62);
      this.moonLight.target.position.set(targetPos.x, targetPos.y, targetPos.z);
    }

    this.town.update(dt, this.elapsed, playerPos);
    this.atmosphere.update(dt, this.elapsed, playerPos, this.scene);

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

    if (this.started && this.mode === 'drive' && this.cockpitView) {
      this.updateWindshieldSnow(dt);
    }

    const inCabin = this.mode === 'walk' && isInsideCabin(playerPos.x, playerPos.z);
    if (inCabin && !this.wasInCabin) {
      this.callbacks.onToast('🔥 已步入森林暖炉小屋：窗外大雪，屋内壁炉正暖');
    }
    this.wasInCabin = inCabin;

    const distCampfire = Math.hypot(playerPos.x - 92, playerPos.z - 10);
    const distCabinFire = Math.hypot(playerPos.x - CABIN_POS.x, playerPos.z - (CABIN_POS.z - 2.8));
    const fireProx = Math.max(
      Math.max(0, 1 - distCampfire / 22),
      inCabin ? 1 : Math.max(0, 1 - distCabinFire / 12) * 0.45,
    );
    const distToCar = playerPos.distanceTo(this.car.position);

    this.sound.update(
      dt,
      this.car.forwardSpeed * 3.6,
      this.started && this.mode === 'drive',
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

  private updateWalkCamera(): void {
    const moving = Math.hypot(this.input.moveForward, this.input.moveRight) > 0.05;
    const bobY = moving ? Math.sin(this.walkBobPhase) * 0.055 : Math.sin(this.elapsed * 1.4) * 0.012;
    const bobX = moving ? Math.cos(this.walkBobPhase * 0.5) * 0.025 : 0;

    this.camera.position.set(
      this.walkerPos.x + bobX,
      this.walkerPos.y + 1.66 + bobY,
      this.walkerPos.z,
    );
    this.camera.rotation.order = 'YXZ';
    this.camera.rotation.set(this.walkerPitch, this.walkerYaw, 0);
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
    const maxFlakes = this.atmosphere.weather === 'heavy_snow' ? 110 : 52;

    if (this.windshieldFlakes.length < maxFlakes && Math.random() < snowRate * dt * 24) {
      this.windshieldFlakes.push({
        x: 0.04 + Math.random() * 0.92,
        y: 0.04 + Math.random() * 0.64,
        r: 1.8 + Math.random() * 3.4,
        alpha: 0.24 + Math.random() * 0.42,
      });
    }

    const sweepVal = this.car.getWiperSweepValue();
    const wiperMoving = this.car.wiperOn && sweepVal > -0.96;
    const wiperNormX = 0.5 + sweepVal * 0.46;

    for (let i = this.windshieldFlakes.length - 1; i >= 0; i--) {
      const f = this.windshieldFlakes[i];
      f.alpha -= dt * 0.035;
      if (wiperMoving && f.y > 0.14 && f.y < 0.72) {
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

    // 挡风玻璃四周寒夜薄霜边缘（微妙氛围感，不遮挡中央清晰画面）
    const frostGrad = ctx.createRadialGradient(w * 0.5, h * 0.46, Math.min(w, h) * 0.34, w * 0.5, h * 0.5, Math.max(w, h) * 0.74);
    frostGrad.addColorStop(0, 'rgba(180, 218, 255, 0)');
    frostGrad.addColorStop(0.84, 'rgba(175, 212, 248, 0.02)');
    frostGrad.addColorStop(1, 'rgba(195, 228, 255, 0.14)');
    ctx.fillStyle = frostGrad;
    ctx.fillRect(0, 0, w, h);

    // 融雪冰珠（带微暖下缘折射高光）
    for (let i = 0; i < this.windshieldFlakes.length; i++) {
      const f = this.windshieldFlakes[i];
      const px = f.x * w;
      const py = f.y * h;
      const g = ctx.createRadialGradient(px, py - f.r * 0.25, 0, px, py, f.r * 2.0);
      g.addColorStop(0, `rgba(245, 252, 255, ${f.alpha})`);
      g.addColorStop(0.55, `rgba(196, 226, 255, ${f.alpha * 0.45})`);
      g.addColorStop(1, 'rgba(180, 215, 255, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(px, py, f.r * 2.0, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}
