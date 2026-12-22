import * as THREE from 'three';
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
import { SnowCar } from '../vehicle/car';
import { RADIO_FULL_NAMES, SoundEngine } from '../audio/soundEngine';

interface WindshieldFlake {
  x: number; // 0..1
  y: number; // 0..1
  r: number;
  alpha: number;
}

export interface EngineCallbacks {
  onHudUpdate: (hud: HudSnapshot) => void;
  onLandmarkDiscovered: (landmark: LandmarkState, isAllDone: boolean) => void;
  onToast: (message: string) => void;
}

export class ChristmasNightEngine {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  atmosphere: AtmosphereSystem;
  town: TownWorld;
  car: SnowCar;
  sound = new SoundEngine();

  private sceneCanvas: HTMLCanvasElement;
  private windshieldCanvas: HTMLCanvasElement;
  private windshieldCtx: CanvasRenderingContext2D | null;
  private windshieldFlakes: WindshieldFlake[] = [];
  private callbacks: EngineCallbacks;

  // 状态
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

  // 视角偏移（开车可自由转头看风景，散步为自由偏航/俯仰）
  private lookYawOffset = 0;
  private lookPitch = -0.02;
  private lookTouchActive = false;
  private lookIdleTimer = 0;

  // 散步状态
  private walkerPos = new THREE.Vector3();
  private walkerYaw = 0;
  private walkerPitch = 0;
  private walkBobPhase = 0;
  private stepDistAccum = 0;
  private walkerSurface: SurfaceType = 'snow';
  private wasInCabin = false;

  // 开屏缓缓环绕展示动画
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

    // 移动端默认自动判断画质：屏幕较小且内存偏低选 smooth，否则精致
    const isSmallMobile = window.innerWidth < 430 && (navigator.hardwareConcurrency || 4) <= 4;
    this.quality = isSmallMobile ? 'smooth' : 'cinematic';

    // Renderer（开启 preserveDrawingBuffer 以便一键拍明信片）
    this.renderer = new THREE.WebGLRenderer({
      canvas: sceneCanvas,
      antialias: this.quality === 'cinematic',
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.18;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    // Scene & 深夜公路雪雾
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x060d19);
    this.scene.fog = new THREE.FogExp2(0x081323, 0.0082);

    this.camera = new THREE.PerspectiveCamera(64, window.innerWidth / window.innerHeight, 0.08, 420);

    // 深夜公路基础环境照明（冷蓝月夜天光 + 微微暖雪地面反射）
    const hemi = new THREE.HemisphereLight(0x3a5b88, 0x101824, 0.88);
    this.scene.add(hemi);

    const moonLight = new THREE.DirectionalLight(0x88b0e6, 0.72);
    moonLight.position.set(-80, 95, -140);
    this.scene.add(moonLight);

    // 构建世界、天空氛围与车辆
    this.town = new TownWorld(this.scene);
    this.atmosphere = new AtmosphereSystem(this.scene, this.quality, {
      onFireworkBurst: (dist) => this.sound.playFireworkBurst(dist),
      onSantaPass: () => {
        this.sound.playSantaBells();
        if (this.started) {
          this.callbacks.onToast('🛷 抬头看！圣诞老人的驯鹿雪橇正掠过夜空');
        }
      },
    });
    this.car = new SnowCar(this.scene, {
      onWiperSweep: () => this.sound.playWiperSweep(),
    });
    this.car.setCockpitVisible(this.cockpitView, true);

    // 初始化 5 处打卡点状态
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

    // 暴露便于本地/线上自动化核验的只读与测试接口
    (window as unknown as Record<string, unknown>).__xmasDrive = {
      getState: () => this.getHudSnapshot(),
      teleportToLandmark: (id: string) => this.fastTravelToLandmark(id),
      setMode: (m: PlayMode) => (m === 'walk' ? this.exitCar() : this.enterCar()),
      discoverNearby: () => this.interactWithNearbyLandmark(),
      launchFirework: () => this.launchFirework(),
      summonSanta: () => this.summonSanta(),
    };
  }

  startLoop(): void {
    this.lastTime = performance.now();
    const tick = (now: number) => {
      this.rafId = requestAnimationFrame(tick);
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
    this.callbacks.onToast('💡 沿雪夜环湖路兜风，或随时停下步入雪地探索 5 处圣诞地标');
  }

  applyQuality(q: QualityMode): void {
    this.quality = q;
    const maxDpr = q === 'smooth' ? 1.25 : 1.85;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
    if (this.atmosphere) {
      this.atmosphere.setQuality(q);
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
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(1, h);
    // 竖屏手机适当放宽垂直 FOV，确保仍能看清挡风玻璃与左右雪景
    const portrait = h > w;
    this.camera.fov = portrait ? 76 : 62;
    this.camera.updateProjectionMatrix();

    this.windshieldCanvas.width = Math.min(w, 960);
    this.windshieldCanvas.height = Math.min(h, 960);
  }

  // ===== 视角拖动控制 =====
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

  // ===== 模式与车辆交互 =====
  exitCar(): void {
    if (this.mode === 'walk') return;
    this.mode = 'walk';
    this.sound.playCarDoor();

    // 将玩家温柔放在驾驶座左侧车门外 2.3m 处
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

  /**
   * 打卡手册直达功能：将车辆平稳停放到指定地标的最佳观景入口，保留手动点亮与下车探索的乐趣
   */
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
      heading = Math.PI * 0.5; // 正对冰湖极光木栈桥与湖面
    } else if (id === 'summit') {
      tx = 12;
      tz = -126;
      heading = Math.PI; // 面朝南俯瞰整座冰湖与圣诞广场灯火
    } else if (id === 'cabin') {
      tx = CABIN_POS.x;
      tz = CABIN_POS.z + CABIN_POS.depth * 0.5 + 8.5;
      heading = 0; // 车头双大灯正对暖炉小屋温暖门廊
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

      // 庆祝烟花与和弦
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

  // ===== 主更新循环 =====
  private step(dt: number): void {
    const radioLabel = RADIO_FULL_NAMES[this.sound.radioChannel];

    // 1) 更新车辆物理与动画
    this.car.update(
      dt,
      this.elapsed,
      this.input,
      this.started && this.mode === 'drive',
      this.town.collisions,
      radioLabel,
    );

    // 2) 更新散步玩家移动
    if (this.started && this.mode === 'walk') {
      this.updateWalker(dt);
    }

    // 3) 更新相机位置与姿态
    if (!this.started) {
      // 开屏背景：电影感缓慢环绕圣诞广场与雪路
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

    // 4) 更新世界、天空、飘雪、烟花、雪橇
    const playerPos = this.getCurrentPlayerPos();
    this.town.update(dt, this.elapsed, playerPos);
    this.atmosphere.update(dt, this.elapsed, playerPos, this.scene);

    // 5) 全打卡终极烟花连发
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

    // 6) 挡风玻璃 2D 雪花覆盖与雨刮扫雪效果（仅车内视角生效）
    if (this.started && this.mode === 'drive' && this.cockpitView) {
      this.updateWindshieldSnow(dt);
    }

    // 7) 空间声音更新（篝火/壁炉距离、室内外、车辆距离）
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

    // 8) 渲染 3D 场景
    this.renderer.render(this.scene, this.camera);

    // 9) 12fps 节流推送 HUD 快照，减少 DOM 重排
    if (this.started) {
      this.hudEmitTimer += dt;
      if (this.hudEmitTimer >= 0.085) {
        this.hudEmitTimer = 0;
        this.emitHud();
      }
    }
  }

  private updateDriveCamera(dt: number): void {
    // 松手 2.4 秒后，开车转头视角温和回正前方道路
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

      // 呼吸步行节奏与同步踩雪/木板声
      this.walkBobPhase += dt * (this.input.sprint ? 11.5 : 7.8) * norm;
      this.stepDistAccum += moved;
      const stride = this.input.sprint ? 1.85 : 1.5;
      if (this.stepDistAccum >= stride) {
        this.stepDistAccum = 0;
        this.sound.playFootstep(this.walkerSurface);
      }
    } else {
      this.walkBobPhase = THREE.MathUtils.lerp(this.walkBobPhase, Math.round(this.walkBobPhase / Math.PI) * Math.PI, dt * 5);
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
   * 挡风玻璃 2D 雪花融点 + 与 3D 雨刮臂同步的扇形刮雪动画
   */
  private updateWindshieldSnow(dt: number): void {
    const ctx = this.windshieldCtx;
    if (!ctx) return;
    const w = this.windshieldCanvas.width;
    const h = this.windshieldCanvas.height;

    const snowRate = this.atmosphere.getSnowIntensity() * (1 + Math.abs(this.car.forwardSpeed) * 0.09);
    const maxFlakes = this.atmosphere.weather === 'heavy_snow' ? 115 : 58;

    if (this.windshieldFlakes.length < maxFlakes && Math.random() < snowRate * dt * 26) {
      this.windshieldFlakes.push({
        x: 0.04 + Math.random() * 0.92,
        y: 0.04 + Math.random() * 0.68,
        r: 1.6 + Math.random() * 3.4,
        alpha: 0.25 + Math.random() * 0.42,
      });
    }

    // 若雨刮开启，根据当前雨刮扫描角度清除扇形内的挡风玻璃雪点
    const sweepVal = this.car.getWiperSweepValue(); // -1..1
    const wiperNormX = 0.5 + sweepVal * 0.44;
    for (let i = this.windshieldFlakes.length - 1; i >= 0; i--) {
      const f = this.windshieldFlakes[i];
      f.alpha -= dt * 0.032; // 暖风缓缓融化
      if (this.car.wiperOn && f.y > 0.14 && f.y < 0.78) {
        if (Math.abs(f.x - wiperNormX) < 0.085) {
          this.windshieldFlakes.splice(i, 1);
          continue;
        }
      }
      if (f.alpha <= 0.02) {
        this.windshieldFlakes.splice(i, 1);
      }
    }

    ctx.clearRect(0, 0, w, h);
    for (let i = 0; i < this.windshieldFlakes.length; i++) {
      const f = this.windshieldFlakes[i];
      const px = f.x * w;
      const py = f.y * h;
      const g = ctx.createRadialGradient(px, py, 0, px, py, f.r * 2.1);
      g.addColorStop(0, `rgba(235, 246, 255, ${f.alpha})`);
      g.addColorStop(1, 'rgba(200, 228, 255, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(px, py, f.r * 2.1, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}
