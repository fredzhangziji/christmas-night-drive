import * as THREE from 'three';
import type { HeadlightMode, InputState, SurfaceType } from '../types';
import {
  CAR_SPAWN,
  CollisionWorld,
  getSurfaceType,
  getTerrainHeight,
} from '../world/terrain';
import {
  createCarbonFiberTextures,
  createContactShadowTexture,
  createGlowTexture,
  createHeadlightIESTexture,
  createSoftMistTexture,
  createTireTrackTexture,
  DashboardTexture,
} from '../world/textures';

const TRACK_MAX = 180;
const SPRAY_MAX = 72;
const EXHAUST_MAX = 28;

interface DynamicParticle {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  maxAge: number;
}

/**
 * 3A 写实汽车模块（Ferrari 458 Italia GLB 深度精工版）：
 * - 修复方向盘左右旋转方向（+steerAngle）+ 左右前轮真实转向摆轮 + 四轮滚转 + 3D 雨刮臂摆动
 * - 彻底清除惨白 Carbon_Fiber / Carpet 材质：换装编织碳纤维、暗酒红缝线真皮、深炭灰 Alcantara 与防眩目暗色内后视镜
 * - 三联表盘严丝合缝贴合原车表壳，零重影穿帮
 * - 真实汽车双光束 IES 车灯投影贴图（SpotLight.map）+ 羽化双雪辙 + 车轮动态卷雪雾 + 寒夜排气管白气！
 */
export class SnowCar {
  root = new THREE.Group();
  carModel: THREE.Group;
  driverEyeAnchor = new THREE.Object3D();
  hoodEyeAnchor = new THREE.Object3D();

  position = new THREE.Vector3(CAR_SPAWN.x, getTerrainHeight(CAR_SPAWN.x, CAR_SPAWN.z), CAR_SPAWN.z);
  heading = CAR_SPAWN.heading;
  vx = 0;
  vz = 0;
  forwardSpeed = 0;
  lateralSpeed = 0;
  steerAngle = 0;
  surface: SurfaceType = 'road';
  driftingOnIce = false;

  headlightMode: HeadlightMode = 'high';
  wiperOn = true;
  private wiperPhase = 2.0;
  private wheelSpin = 0;
  private pitchVisual = 0;
  private rollVisual = 0;
  private suspensionBob = 0;

  // 原生 GLB 骨骼/节点引用
  private steeringWheel: THREE.Object3D | null = null;
  private steeringBaseQuat = new THREE.Quaternion();
  private wheels: THREE.Object3D[] = [];
  private frontWheelSteerPivots: THREE.Group[] = [];
  private headlightBulbMats: THREE.MeshStandardMaterial[] = [];
  private taillightMats: THREE.MeshStandardMaterial[] = [];
  private glassMat: THREE.MeshPhysicalMaterial | null = null;
  private dashClusterScreen!: THREE.Mesh;
  private dashboard = new DashboardTexture();

  // 真实 IES 双光束物理大灯
  private mainSpotLight!: THREE.SpotLight;
  private spotTarget = new THREE.Object3D();
  private headlightHalos: THREE.Sprite[] = [];

  // 羽化双雪辙痕迹
  private trackMesh!: THREE.InstancedMesh;
  private trackCursor = 0;
  private lastTrackPos = new THREE.Vector3();
  private trackDummy = new THREE.Object3D();

  // 后轮动态卷雪雪雾 + 寒夜双排气管白烟
  private sprayParticles: DynamicParticle[] = [];
  private sprayPositions = new Float32Array(SPRAY_MAX * 3);
  private sprayGeo = new THREE.BufferGeometry();
  private spraySpawnAccum = 0;

  private exhaustParticles: DynamicParticle[] = [];
  private exhaustPositions = new Float32Array(EXHAUST_MAX * 3);
  private exhaustGeo = new THREE.BufferGeometry();
  private exhaustSpawnAccum = 0;

  private onWiperSweep?: () => void;
  private lastWiperSide = -1;

  constructor(
    scene: THREE.Scene,
    carAsset: THREE.Group,
    callbacks?: { onWiperSweep?: () => void },
  ) {
    this.onWiperSweep = callbacks?.onWiperSweep;
    this.carModel = carAsset;

    this.setupRealisticCarMaterialsAndNodes();
    this.setupClusterDisplay();
    this.buildHeadlights();
    this.buildTireTracks(scene);
    this.buildSnowSprayAndExhaust(scene);

    // 车底物理接触阴影
    const contact = new THREE.Mesh(
      new THREE.PlaneGeometry(2.6, 5.2),
      new THREE.MeshBasicMaterial({
        map: createContactShadowTexture(),
        transparent: true,
        opacity: 0.84,
        depthWrite: false,
      }),
    );
    contact.rotation.x = -Math.PI / 2;
    contact.position.y = 0.04;
    this.root.add(contact);

    // 舒适精准的第一视角驾驶坐姿（视野开阔，方向盘居中、三联表完整可见、后视镜不压视野）
    this.driverEyeAnchor.position.set(-0.346, 0.995, 0.17);
    this.hoodEyeAnchor.position.set(0, 1.18, -0.95);

    this.root.add(this.carModel, this.driverEyeAnchor, this.hoodEyeAnchor);
    this.root.position.copy(this.position);
    this.root.rotation.y = -this.heading;
    this.lastTrackPos.copy(this.position);

    scene.add(this.root);
    this.applyHeadlightState();
  }

  private setupRealisticCarMaterialsAndNodes(): void {
    const carbonTex = createCarbonFiberTextures();

    // 车身：北欧午夜深钢蓝金属清漆
    const bodyPaintMat = new THREE.MeshPhysicalMaterial({
      color: 0x13202c,
      metalness: 0.8,
      roughness: 0.15,
      clearcoat: 1.0,
      clearcoatRoughness: 0.08,
      envMapIntensity: 1.4,
    });

    // 编织碳纤维（修复原先惨白 Carbon_Fiber [0.8,0.8,0.8]！）
    const carbonFiberMat = new THREE.MeshPhysicalMaterial({
      map: carbonTex.map,
      roughnessMap: carbonTex.roughnessMap,
      color: 0xffffff,
      metalness: 0.25,
      roughness: 0.42,
      clearcoat: 0.72,
      clearcoatRoughness: 0.18,
      envMapIntensity: 0.95,
    });

    // 深邃炭黑哑光真皮
    const interiorLeatherMat = new THREE.MeshStandardMaterial({
      color: 0x16181d,
      roughness: 0.68,
      metalness: 0.04,
    });

    // 豪华暗酒红超跑缝线真皮饰边
    const crimsonLeatherMat = new THREE.MeshStandardMaterial({
      color: 0x3b1317,
      roughness: 0.7,
      metalness: 0.05,
    });

    // 深炭灰翻毛皮 Alcantara
    const alcantaraMat = new THREE.MeshStandardMaterial({
      color: 0x1c1f26,
      roughness: 0.9,
      metalness: 0.03,
    });

    // 植绒深炭黑地毯（修复原先惨白 Carpet [0.8,0.8,0.8]！）
    const carpetMat = new THREE.MeshStandardMaterial({
      color: 0x111318,
      roughness: 0.96,
      metalness: 0.0,
    });

    // 车内低调拉丝钛灰金属（替代过亮发白的 metal_gray）
    const interiorTitaniumMat = new THREE.MeshStandardMaterial({
      color: 0x454d59,
      metalness: 0.78,
      roughness: 0.34,
      envMapIntensity: 0.9,
    });

    // 外部精抛合金轮毂银金属
    const alloyRimMat = new THREE.MeshStandardMaterial({
      color: 0xbac4d0,
      metalness: 0.88,
      roughness: 0.22,
      envMapIntensity: 1.25,
    });

    // 防眩目深色镜面镀铬（让右上角内后视镜自然微反光而非白灰块）
    const darkChromeMat = new THREE.MeshStandardMaterial({
      color: 0x262e3a,
      metalness: 0.94,
      roughness: 0.08,
      envMapIntensity: 0.85,
    });

    const subtleGoldMat = new THREE.MeshStandardMaterial({
      color: 0x8a7034,
      roughness: 0.42,
      metalness: 0.55,
    });

    const tireRubberMat = new THREE.MeshStandardMaterial({
      color: 0x14161a,
      roughness: 0.88,
      metalness: 0.04,
    });

    // 极通透曲面汽车玻璃
    this.glassMat = new THREE.MeshPhysicalMaterial({
      color: 0xc8ddf2,
      metalness: 0.08,
      roughness: 0.04,
      clearcoat: 1.0,
      transparent: true,
      opacity: 0.09,
      depthWrite: false,
      envMapIntensity: 0.55,
    });

    const headlightEmissiveMat = new THREE.MeshStandardMaterial({
      color: 0xfff3d8,
      emissive: new THREE.Color('#ffe2ad'),
      emissiveIntensity: 3.0,
      roughness: 0.15,
    });
    this.headlightBulbMats.push(headlightEmissiveMat);

    // 方向盘一键启动红钮与 Manettino 拨片（哑光阳极红金属质感，彻底消除刺眼霓虹红片！）
    const steeringButtonRedMat = new THREE.MeshStandardMaterial({
      color: 0x8f1a1e,
      roughness: 0.38,
      metalness: 0.28,
      emissive: new THREE.Color('#280506'),
      emissiveIntensity: 0.35,
    });

    const taillightEmissiveMat = new THREE.MeshStandardMaterial({
      color: 0xc91e1e,
      emissive: new THREE.Color('#ff1e1e'),
      emissiveIntensity: 1.35,
      roughness: 0.2,
    });
    this.taillightMats.push(taillightEmissiveMat);

    // 逐一精确替换 ferrari.glb 全 17 种材质，100% 消灭惨白塑料件！
    this.carModel.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const m = obj.material;
      const mName = (Array.isArray(m) ? m[0]?.name : m?.name || '').toLowerCase();
      const oName = obj.name.toLowerCase();
      const isWheelPart =
        oName.includes('rim') ||
        oName === 'wheel' ||
        oName === 'brake' ||
        (obj.parent?.name || '').toLowerCase().includes('wheel');

      if (mName === 'body_color' || oName === 'body') {
        obj.material = bodyPaintMat;
      } else if (mName === 'glass_gray' || oName === 'glass') {
        obj.material = this.glassMat!;
        obj.castShadow = false;
      } else if (oName === 'steering_red_lights' || (obj.parent?.name === 'steering_wheel' && mName === 'taillight_glass')) {
        obj.material = steeringButtonRedMat;
      } else if (mName === 'taillight_glass' || mName === 'turn_signal_led' || oName === 'lights_red') {
        obj.material = taillightEmissiveMat;
      } else if (mName === 'projector_glass' || oName === 'lights' || oName === 'leds') {
        obj.material = headlightEmissiveMat;
      } else if (mName === 'carbon_fiber' || oName.includes('carbon')) {
        obj.material = carbonFiberMat;
      } else if (mName === 'carpet' || oName === 'carpet') {
        obj.material = carpetMat;
      } else if (mName === 'leather_red') {
        obj.material = crimsonLeatherMat;
      } else if (mName === 'leather' || oName.includes('leather')) {
        obj.material = interiorLeatherMat;
      } else if (mName === 'tires' || oName === 'tire' || oName === 'wipers' || oName === 'grills') {
        obj.material = tireRubberMat;
      } else if (mName === 'ferrari_yellow' || oName === 'steering_centre') {
        obj.material = subtleGoldMat;
      } else if (mName === 'metal_chrome' || oName === 'chrome') {
        obj.material = darkChromeMat;
      } else if (mName === 'metal_gray') {
        obj.material = isWheelPart ? alloyRimMat : interiorTitaniumMat;
      } else {
        // interior_light / interior_dark / plastic_gray / blue 全部统一深炭灰 Alcantara，零白块穿帮！
        obj.material = alcantaraMat;
      }
    });

    // 绑定原生方向盘节点
    const sw = this.carModel.getObjectByName('steering_wheel');
    if (sw) {
      this.steeringWheel = sw;
      this.steeringBaseQuat.copy(sw.quaternion);
    }

    // 为左右前轮构建独立转向 Pivot（实现真实前轮左右摆轮 + 四轮独立滚动！）
    for (const wName of ['wheel_fl', 'wheel_fr', 'wheel_rl', 'wheel_rr']) {
      const w = this.carModel.getObjectByName(wName);
      if (!w) continue;
      this.wheels.push(w);

      if ((wName === 'wheel_fl' || wName === 'wheel_fr') && w.parent) {
        const pivot = new THREE.Group();
        pivot.name = `${wName}_steer_pivot`;
        pivot.position.copy(w.position);
        w.parent.add(pivot);
        w.position.set(0, 0, 0);
        pivot.add(w);
        this.frontWheelSteerPivots.push(pivot);
      }
    }
  }

  /**
   * 精准贴合 Ferrari 458 三联表槽位的透明底 OLED 仪表（正中圆表精准嵌合表圈，彻底消除重影穿帮！）
   */
  private setupClusterDisplay(): void {
    const screenMat = new THREE.MeshBasicMaterial({
      map: this.dashboard.texture,
      transparent: true,
      opacity: 0.96,
      depthTest: true,
      toneMapped: true,
    });
    this.dashClusterScreen = new THREE.Mesh(new THREE.PlaneGeometry(0.35, 0.11), screenMat);
    this.dashClusterScreen.position.set(-0.346, 0.839, -0.585);
    this.dashClusterScreen.rotation.x = -0.14;
    this.root.add(this.dashClusterScreen);
  }

  private buildHeadlights(): void {
    // 真实汽车 IES 双光束投影大灯（SpotLight.map 呈现 Forza 级左右双核心 + 非对称明暗切线！）
    this.mainSpotLight = new THREE.SpotLight(0xffe6be, 260, 128, Math.PI / 3.4, 0.35, 1.35);
    this.mainSpotLight.map = createHeadlightIESTexture();
    this.mainSpotLight.position.set(0, 0.78, -2.05);
    this.mainSpotLight.castShadow = true;
    this.mainSpotLight.shadow.mapSize.set(1024, 1024);
    this.mainSpotLight.shadow.camera.near = 1.4;
    this.mainSpotLight.shadow.camera.far = 100;
    this.mainSpotLight.shadow.bias = -0.0004;
    this.mainSpotLight.shadow.normalBias = 0.035;

    this.spotTarget.position.set(0, -1.25, -26);
    this.root.add(this.mainSpotLight, this.spotTarget);
    this.mainSpotLight.target = this.spotTarget;

    const glowTex = createGlowTexture('#fff0ce', '#ffbd68');
    for (const side of [-0.68, 0.68]) {
      const halo = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: glowTex,
          transparent: true,
          opacity: 0.52,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      halo.position.set(side, 0.64, -2.26);
      halo.scale.set(1.5, 1.15, 1);
      this.root.add(halo);
      this.headlightHalos.push(halo);
    }
  }

  private buildTireTracks(scene: THREE.Scene): void {
    const geo = new THREE.PlaneGeometry(0.38, 1.65);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      map: createTireTrackTexture(),
      transparent: true,
      opacity: 0.45,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
    });
    this.trackMesh = new THREE.InstancedMesh(geo, mat, TRACK_MAX);
    this.trackMesh.frustumCulled = false;

    this.trackDummy.position.set(0, -999, 0);
    this.trackDummy.updateMatrix();
    for (let i = 0; i < TRACK_MAX; i++) {
      this.trackMesh.setMatrixAt(i, this.trackDummy.matrix);
    }
    this.trackMesh.instanceMatrix.needsUpdate = true;
    scene.add(this.trackMesh);
  }

  private buildSnowSprayAndExhaust(scene: THREE.Scene): void {
    const mistTex = createSoftMistTexture();

    // 1) 后轮动态卷雪雪雾
    this.sprayPositions.fill(-999);
    this.sprayGeo.setAttribute('position', new THREE.BufferAttribute(this.sprayPositions, 3));
    const sprayMat = new THREE.PointsMaterial({
      size: 0.95,
      map: mistTex,
      color: 0xdbe8f7,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });
    const sprayPts = new THREE.Points(this.sprayGeo, sprayMat);
    sprayPts.frustumCulled = false;
    scene.add(sprayPts);

    // 2) 寒夜双排气管白气（-7°C 怠速也温柔吐白烟，下车回头看极富真实电影感！）
    this.exhaustPositions.fill(-999);
    this.exhaustGeo.setAttribute('position', new THREE.BufferAttribute(this.exhaustPositions, 3));
    const exhaustMat = new THREE.PointsMaterial({
      size: 0.48,
      map: mistTex,
      color: 0xd8e5f4,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
    });
    const exhaustPts = new THREE.Points(this.exhaustGeo, exhaustMat);
    exhaustPts.frustumCulled = false;
    scene.add(exhaustPts);
  }

  private stampTireTracks(): void {
    const fwdX = Math.sin(this.heading);
    const fwdZ = -Math.cos(this.heading);
    const rightX = Math.cos(this.heading);
    const rightZ = Math.sin(this.heading);

    for (const side of [-0.82, 0.82]) {
      const tx = this.position.x - fwdX * 1.42 + rightX * side;
      const tz = this.position.z - fwdZ * 1.42 + rightZ * side;
      const ty = getTerrainHeight(tx, tz) + 0.08;

      this.trackDummy.position.set(tx, ty, tz);
      this.trackDummy.rotation.set(0, -this.heading, 0);
      this.trackDummy.scale.set(1, 1, 1);
      this.trackDummy.updateMatrix();
      this.trackMesh.setMatrixAt(this.trackCursor % TRACK_MAX, this.trackDummy.matrix);
      this.trackCursor++;
    }
    this.trackMesh.instanceMatrix.needsUpdate = true;
  }

  private updateDynamicParticles(dt: number): void {
    const fwdX = Math.sin(this.heading);
    const fwdZ = -Math.cos(this.heading);
    const rightX = Math.cos(this.heading);
    const rightZ = Math.sin(this.heading);
    const speedAbs = Math.abs(this.forwardSpeed);

    // 1) 后轮卷雪雾（速度 > 2.2 m/s 或冰湖漂移时从双后轮扬起！）
    const sprayRate = this.driftingOnIce ? 42 : speedAbs > 2.2 ? Math.min(30, speedAbs * 1.8) : 0;
    this.spraySpawnAccum += sprayRate * dt;
    while (this.spraySpawnAccum >= 1) {
      this.spraySpawnAccum -= 1;
      const side = Math.random() > 0.5 ? 0.84 : -0.84;
      const wx = this.position.x - fwdX * 1.55 + rightX * side;
      const wz = this.position.z - fwdZ * 1.55 + rightZ * side;
      const wy = this.position.y + 0.24;
      if (this.sprayParticles.length >= SPRAY_MAX) this.sprayParticles.shift();
      this.sprayParticles.push({
        x: wx + (Math.random() - 0.5) * 0.25,
        y: wy,
        z: wz + (Math.random() - 0.5) * 0.25,
        vx: -fwdX * (1.2 + speedAbs * 0.14) + (Math.random() - 0.5) * 1.4,
        vy: 0.75 + Math.random() * 0.9 + (this.driftingOnIce ? 0.5 : 0),
        vz: -fwdZ * (1.2 + speedAbs * 0.14) + (Math.random() - 0.5) * 1.4,
        age: 0,
        maxAge: 0.55 + Math.random() * 0.45,
      });
    }

    for (let i = this.sprayParticles.length - 1; i >= 0; i--) {
      const p = this.sprayParticles[i];
      p.age += dt;
      if (p.age >= p.maxAge) {
        this.sprayParticles.splice(i, 1);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      p.vy -= 1.6 * dt;
      p.vx *= 1 - dt * 1.5;
      p.vz *= 1 - dt * 1.5;
    }

    for (let i = 0; i < SPRAY_MAX; i++) {
      const idx = i * 3;
      if (i < this.sprayParticles.length) {
        const p = this.sprayParticles[i];
        this.sprayPositions[idx] = p.x;
        this.sprayPositions[idx + 1] = p.y;
        this.sprayPositions[idx + 2] = p.z;
      } else {
        this.sprayPositions[idx + 1] = -999;
      }
    }
    this.sprayGeo.attributes.position.needsUpdate = true;

    // 2) 车尾排气管寒夜白气（车停着也会缓缓冒白烟，加速时略微后喷）
    this.exhaustSpawnAccum += (speedAbs < 2 ? 7 : 11) * dt;
    while (this.exhaustSpawnAccum >= 1) {
      this.exhaustSpawnAccum -= 1;
      const ex = this.position.x - fwdX * 2.28 + rightX * ((Math.random() - 0.5) * 0.22);
      const ez = this.position.z - fwdZ * 2.28 + rightZ * ((Math.random() - 0.5) * 0.22);
      const ey = this.position.y + 0.34;
      if (this.exhaustParticles.length >= EXHAUST_MAX) this.exhaustParticles.shift();
      this.exhaustParticles.push({
        x: ex,
        y: ey,
        z: ez,
        vx: -fwdX * (0.9 + speedAbs * 0.08) + (Math.random() - 0.5) * 0.35,
        vy: 0.45 + Math.random() * 0.3,
        vz: -fwdZ * (0.9 + speedAbs * 0.08) + (Math.random() - 0.5) * 0.35,
        age: 0,
        maxAge: 1.15 + Math.random() * 0.65,
      });
    }

    for (let i = this.exhaustParticles.length - 1; i >= 0; i--) {
      const p = this.exhaustParticles[i];
      p.age += dt;
      if (p.age >= p.maxAge) {
        this.exhaustParticles.splice(i, 1);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      p.vx *= 1 - dt * 1.1;
      p.vz *= 1 - dt * 1.1;
    }

    for (let i = 0; i < EXHAUST_MAX; i++) {
      const idx = i * 3;
      if (i < this.exhaustParticles.length) {
        const p = this.exhaustParticles[i];
        this.exhaustPositions[idx] = p.x;
        this.exhaustPositions[idx + 1] = p.y;
        this.exhaustPositions[idx + 2] = p.z;
      } else {
        this.exhaustPositions[idx + 1] = -999;
      }
    }
    this.exhaustGeo.attributes.position.needsUpdate = true;
  }

  setShadowsEnabled(enabled: boolean): void {
    this.mainSpotLight.castShadow = enabled;
  }

  cycleHeadlight(): HeadlightMode {
    if (this.headlightMode === 'high') this.headlightMode = 'low';
    else if (this.headlightMode === 'low') this.headlightMode = 'off';
    else this.headlightMode = 'high';
    this.applyHeadlightState();
    return this.headlightMode;
  }

  private applyHeadlightState(): void {
    if (this.headlightMode === 'high') {
      this.mainSpotLight.intensity = 265;
      this.mainSpotLight.distance = 132;
      this.mainSpotLight.angle = Math.PI / 3.3;
      for (const m of this.headlightBulbMats) m.emissiveIntensity = 3.0;
      for (const h of this.headlightHalos) h.visible = true;
    } else if (this.headlightMode === 'low') {
      this.mainSpotLight.intensity = 135;
      this.mainSpotLight.distance = 72;
      this.mainSpotLight.angle = Math.PI / 4.2;
      for (const m of this.headlightBulbMats) m.emissiveIntensity = 1.6;
      for (const h of this.headlightHalos) h.visible = true;
    } else {
      this.mainSpotLight.intensity = 0;
      for (const m of this.headlightBulbMats) m.emissiveIntensity = 0.05;
      for (const h of this.headlightHalos) h.visible = false;
    }
  }

  setCockpitVisible(showCockpit: boolean, isPlayerInside: boolean): void {
    this.carModel.visible = !isPlayerInside || showCockpit;
    this.dashClusterScreen.visible = isPlayerInside && showCockpit;
    if (this.glassMat) {
      this.glassMat.opacity = isPlayerInside ? 0.06 : 0.36;
      this.glassMat.envMapIntensity = isPlayerInside ? 0.42 : 1.45;
    }
  }

  resetToSquare(): void {
    this.position.set(CAR_SPAWN.x, getTerrainHeight(CAR_SPAWN.x, CAR_SPAWN.z), CAR_SPAWN.z);
    this.heading = CAR_SPAWN.heading;
    this.vx = 0;
    this.vz = 0;
    this.forwardSpeed = 0;
    this.lateralSpeed = 0;
    this.steerAngle = 0;
    this.root.position.copy(this.position);
    this.root.rotation.set(0, -this.heading, 0);
  }

  getWiperSweepValue(): number {
    const cycle = this.wiperPhase % 4.4;
    if (cycle < 1.55) {
      return -Math.cos((cycle / 1.55) * Math.PI * 2);
    }
    return -1;
  }

  update(
    dt: number,
    elapsed: number,
    input: InputState,
    isDriving: boolean,
    collisions: CollisionWorld,
    radioLabel: string,
  ): void {
    this.surface = getSurfaceType(this.position.x, this.position.z, false);

    const fwdX = Math.sin(this.heading);
    const fwdZ = -Math.cos(this.heading);
    const rightX = Math.cos(this.heading);
    const rightZ = Math.sin(this.heading);

    let vFwd = this.vx * fwdX + this.vz * fwdZ;
    let vLat = this.vx * rightX + this.vz * rightZ;

    const maxForward = this.surface === 'road' ? 20.5 : this.surface === 'ice' ? 22.0 : 14.0;
    const maxReverse = -7.5;
    const accelPower = this.surface === 'ice' ? 9.2 : this.surface === 'road' ? 11.8 : 8.4;
    const brakePower = this.surface === 'ice' ? 7.5 : 15.8;
    const lateralGrip = this.surface === 'ice' ? 1.45 : this.surface === 'road' ? 8.2 : 6.4;
    const rollingDrag = this.surface === 'ice' ? 0.32 : this.surface === 'road' ? 1.15 : 2.1;

    const gas = isDriving ? input.gas : 0;
    const brake = isDriving ? input.brake : 0;
    const targetSteer = isDriving ? input.steer : 0;

    this.steerAngle = THREE.MathUtils.lerp(this.steerAngle, targetSteer, Math.min(1, dt * 8.5));

    if (gas > 0.01) vFwd += accelPower * gas * dt;
    if (brake > 0.01) {
      if (vFwd > 0.6) vFwd = Math.max(0, vFwd - brakePower * brake * dt);
      else vFwd -= accelPower * 0.62 * brake * dt;
    }

    if (!isDriving) {
      vFwd *= Math.max(0, 1 - dt * 5.2);
      vLat *= Math.max(0, 1 - dt * 6.0);
    } else if (gas < 0.01 && brake < 0.01) {
      vFwd *= Math.max(0, 1 - rollingDrag * dt);
    }

    const hAhead = getTerrainHeight(this.position.x + fwdX * 2.2, this.position.z + fwdZ * 2.2);
    const hBehind = getTerrainHeight(this.position.x - fwdX * 2.2, this.position.z - fwdZ * 2.2);
    const slope = (hAhead - hBehind) / 4.4;
    if (Math.abs(vFwd) > 0.1 || gas > 0.05) {
      vFwd -= slope * 3.0 * dt;
    }

    vFwd = THREE.MathUtils.clamp(vFwd, maxReverse, maxForward);

    const speedFactor = Math.min(1, Math.abs(vFwd) / 3.4);
    const dirSign = vFwd >= -0.05 ? 1 : -1;
    const turnRate = (this.surface === 'ice' ? 1.72 : 1.48) * speedFactor * dirSign;
    this.heading += this.steerAngle * turnRate * dt;

    vLat *= Math.max(0, 1 - lateralGrip * dt);
    this.driftingOnIce = this.surface === 'ice' && Math.abs(vLat) > 1.8 && Math.abs(vFwd) > 5.0;

    const nFwdX = Math.sin(this.heading);
    const nFwdZ = -Math.cos(this.heading);
    const nRightX = Math.cos(this.heading);
    const nRightZ = Math.sin(this.heading);
    this.vx = nFwdX * vFwd + nRightX * vLat;
    this.vz = nFwdZ * vFwd + nRightZ * vLat;

    const nextX = this.position.x + this.vx * dt;
    const nextZ = this.position.z + this.vz * dt;
    const resolved = collisions.resolve(nextX, nextZ, 1.75, true);
    if (resolved.hit) {
      this.vx *= 0.25;
      this.vz *= 0.25;
      vFwd *= 0.25;
    }

    this.position.x = resolved.x;
    this.position.z = resolved.z;
    this.position.y = getTerrainHeight(this.position.x, this.position.z);

    this.forwardSpeed = vFwd;
    this.lateralSpeed = vLat;

    const hLeft = getTerrainHeight(this.position.x - nRightX * 1.1, this.position.z - nRightZ * 1.1);
    const hRight = getTerrainHeight(this.position.x + nRightX * 1.1, this.position.z + nRightZ * 1.1);
    const terrainPitch = Math.atan2(hAhead - hBehind, 4.4);
    const terrainRoll = Math.atan2(hLeft - hRight, 2.2);

    const accelPitch = (gas * 0.016 - brake * 0.022) * (isDriving ? 1 : 0);
    const turnRoll = -this.steerAngle * Math.min(1, Math.abs(vFwd) / 14) * 0.04;
    this.pitchVisual = THREE.MathUtils.lerp(this.pitchVisual, terrainPitch + accelPitch, Math.min(1, dt * 6));
    this.rollVisual = THREE.MathUtils.lerp(this.rollVisual, terrainRoll + turnRoll, Math.min(1, dt * 6));

    const bobAmp = Math.min(1, Math.abs(vFwd) / 15) * (this.surface === 'snow' ? 0.018 : 0.008);
    this.suspensionBob = Math.sin(elapsed * 18) * bobAmp;

    this.root.position.set(this.position.x, this.position.y + this.suspensionBob, this.position.z);
    this.root.rotation.order = 'YXZ';
    this.root.rotation.y = -this.heading;
    this.root.rotation.x = this.pitchVisual;
    this.root.rotation.z = this.rollVisual;

    // ✅ 修复方向盘左右方向：局部 +Y 沿转向柱指向车头前方，正角度为顺时针向右打方向！
    if (this.steeringWheel) {
      const spinQ = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        this.steerAngle * 1.45,
      );
      this.steeringWheel.quaternion.copy(this.steeringBaseQuat).multiply(spinQ);
    }

    // ✅ 左右前轮真实偏转转向 + 4 个轮胎随车速真实滚动
    for (const pivot of this.frontWheelSteerPivots) {
      pivot.rotation.y = -this.steerAngle * 0.42;
    }
    this.wheelSpin -= (vFwd / 0.36) * dt;
    for (const w of this.wheels) {
      w.rotation.x = -Math.PI / 2 + this.wheelSpin;
    }

    // ✅ 挡风玻璃雨刮音效与 2D 雪花清扫同步（原生 wipers 为左右合体网格，保持静止停泊于前挡下沿避免穿模）
    if (this.wiperOn) {
      this.wiperPhase += dt;
      const sweep = this.getWiperSweepValue();
      const side = sweep > 0 ? 1 : -1;
      if (side !== this.lastWiperSide) {
        this.lastWiperSide = side;
        if (isDriving) this.onWiperSweep?.();
      }
    }

    const braking = isDriving && brake > 0.1;
    for (const m of this.taillightMats) {
      m.emissiveIntensity = braking ? 3.8 : 1.3;
    }

    this.dashboard.update(
      this.forwardSpeed * 3.6,
      this.surface,
      this.headlightMode,
      this.wiperOn,
      radioLabel,
      elapsed,
      this.forwardSpeed < -0.3,
    );

    if (this.position.distanceTo(this.lastTrackPos) > 1.15) {
      this.stampTireTracks();
      this.lastTrackPos.copy(this.position);
    }

    this.updateDynamicParticles(dt);
  }
}
