import * as THREE from 'three';
import type { HeadlightMode, InputState, SurfaceType } from '../types';
import {
  CAR_SPAWN,
  CollisionWorld,
  getSurfaceType,
  getTerrainHeight,
} from '../world/terrain';
import { createContactShadowTexture, createGlowTexture, DashboardTexture } from '../world/textures';

const TRACK_MAX = 150;

/**
 * 路线 1 真实 3A 写实汽车（基于 Three.js 官方 MIT Ferrari 458 Italia 3D 模型）
 * - 完整真实碳纤维/真皮驾驶舱、曲面挡风玻璃、A 柱、后视镜、真车漆金属清漆、四轮与刹车卡钳
 * - 彻底摒弃任何“手画塑料盒驾驶舱”与“脸前假灯泡”，严格物理光照！
 * - 真实联动原生 steering_wheel、wheel_fl/fr/rl/rr、wipers 与前后灯组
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

  // 原生 GLB 骨骼/零件引用
  private steeringWheel: THREE.Object3D | null = null;
  private steeringBaseQuat = new THREE.Quaternion();
  private wheels: THREE.Object3D[] = [];
  private frontWheelPivots: THREE.Object3D[] = [];
  private headlightBulbMats: THREE.MeshStandardMaterial[] = [];
  private taillightMats: THREE.MeshStandardMaterial[] = [];
  private glassMat: THREE.MeshPhysicalMaterial | null = null;
  private dashClusterScreen!: THREE.Mesh;
  private dashboard = new DashboardTexture();

  // 真实物理前大灯
  private mainSpotLight!: THREE.SpotLight;
  private spotTarget = new THREE.Object3D();
  private lightCones: THREE.Mesh[] = [];
  private headlightHalos: THREE.Sprite[] = [];

  // 雪地轮胎压痕
  private trackMesh!: THREE.InstancedMesh;
  private trackCursor = 0;
  private lastTrackPos = new THREE.Vector3();
  private trackDummy = new THREE.Object3D();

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

    // 车底柔和物理接触阴影
    const contact = new THREE.Mesh(
      new THREE.PlaneGeometry(2.6, 5.2),
      new THREE.MeshBasicMaterial({
        map: createContactShadowTexture(),
        transparent: true,
        opacity: 0.82,
        depthWrite: false,
      }),
    );
    contact.rotation.x = -Math.PI / 2;
    contact.position.y = 0.04;
    this.root.add(contact);

    // 精确对应 ferrari.glb 真实驾驶座坐姿（steering_wheel 位于 [-0.346, 0.799, -0.346]）
    this.driverEyeAnchor.position.set(-0.346, 1.01, 0.14);
    this.hoodEyeAnchor.position.set(0, 1.18, -0.95);

    this.root.add(this.carModel, this.driverEyeAnchor, this.hoodEyeAnchor);
    this.root.position.copy(this.position);
    this.root.rotation.y = -this.heading;
    this.lastTrackPos.copy(this.position);

    scene.add(this.root);
    this.applyHeadlightState();
  }

  private setupRealisticCarMaterialsAndNodes(): void {
    // 北欧深夜公路高级深钢蓝金属清漆（吃进真实星空 HDRI 反射！）
    const bodyPaintMat = new THREE.MeshPhysicalMaterial({
      color: 0x162430,
      metalness: 0.78,
      roughness: 0.16,
      clearcoat: 1.0,
      clearcoatRoughness: 0.08,
      envMapIntensity: 1.35,
    });

    const interiorLeatherMat = new THREE.MeshStandardMaterial({
      color: 0x1a1818,
      roughness: 0.62,
      metalness: 0.05,
    });

    const detailsDarkMat = new THREE.MeshStandardMaterial({
      color: 0x15181e,
      roughness: 0.52,
      metalness: 0.38,
    });

    // 深炭灰翻毛皮（Alcantara）：替代原车模在深夜里过亮发白的白色内饰饰板！
    const alcantaraMat = new THREE.MeshStandardMaterial({
      color: 0x22262e,
      roughness: 0.88,
      metalness: 0.04,
    });

    const subtleGoldMat = new THREE.MeshStandardMaterial({
      color: 0x8f7738,
      roughness: 0.42,
      metalness: 0.55,
    });

    const chromeMat = new THREE.MeshStandardMaterial({
      color: 0xd5dde6,
      metalness: 0.92,
      roughness: 0.14,
      envMapIntensity: 1.4,
    });

    // 通透防眩光曲面汽车玻璃（车内视角下调至极低不透明度，车外视角展现真实反光）
    this.glassMat = new THREE.MeshPhysicalMaterial({
      color: 0xcce0f5,
      metalness: 0.1,
      roughness: 0.04,
      clearcoat: 1.0,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
      envMapIntensity: 0.75,
    });

    const headlightEmissiveMat = new THREE.MeshStandardMaterial({
      color: 0xfff3d8,
      emissive: new THREE.Color('#ffe2ad'),
      emissiveIntensity: 3.2,
      roughness: 0.15,
    });
    this.headlightBulbMats.push(headlightEmissiveMat);

    const taillightEmissiveMat = new THREE.MeshStandardMaterial({
      color: 0xc91e1e,
      emissive: new THREE.Color('#ff1e1e'),
      emissiveIntensity: 1.4,
      roughness: 0.2,
    });
    this.taillightMats.push(taillightEmissiveMat);

    this.carModel.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const m = obj.material;
        const mName = (Array.isArray(m) ? m[0]?.name : m?.name || '').toLowerCase();
        const oName = obj.name.toLowerCase();

        if (mName.includes('body_color') || oName === 'body') {
          obj.material = bodyPaintMat;
        } else if (mName.includes('glass') && !mName.includes('taillight') && !mName.includes('projector')) {
          obj.material = this.glassMat!;
          obj.castShadow = false;
        } else if (mName.includes('taillight') || oName === 'lights_red') {
          obj.material = taillightEmissiveMat;
        } else if (mName.includes('projector') || oName === 'lights' || oName === 'leds') {
          obj.material = headlightEmissiveMat;
        } else if (
          mName.includes('interior_light') ||
          oName === 'interior_light' ||
          oName === 'steering_trim' ||
          oName === 'trim' ||
          oName === 'plastic_gray' ||
          mName.includes('plastic_gray')
        ) {
          obj.material = alcantaraMat;
        } else if (mName.includes('leather')) {
          obj.material = interiorLeatherMat;
        } else if (oName === 'steering_centre' || mName.includes('yellow')) {
          obj.material = subtleGoldMat;
        } else if (mName.includes('chrome')) {
          obj.material = chromeMat;
        } else if (mName.includes('interior_dark') || mName.includes('plastic')) {
          obj.material = detailsDarkMat;
        } else if (m instanceof THREE.MeshStandardMaterial) {
          // 兜底检查：凡车内非轮毂/车身的刺眼亮白塑料件，统一压成高级深炭灰翻毛皮
          const hsl = { h: 0, s: 0, l: 0 };
          m.color.getHSL(hsl);
          if (hsl.l > 0.62 && !oName.includes('rim') && !oName.includes('wheel') && !oName.includes('brake')) {
            obj.material = alcantaraMat;
          }
        }
      }
    });

    // 绑定真实方向盘和 4 个独立车轮
    const sw = this.carModel.getObjectByName('steering_wheel');
    if (sw) {
      this.steeringWheel = sw;
      this.steeringBaseQuat.copy(sw.quaternion);
    }

    for (const wName of ['wheel_fl', 'wheel_fr', 'wheel_rl', 'wheel_rr']) {
      const w = this.carModel.getObjectByName(wName);
      if (w) {
        this.wheels.push(w);
        if (wName === 'wheel_fl' || wName === 'wheel_fr') {
          this.frontWheelPivots.push(w);
        }
      }
    }
  }

  /**
   * 在真车方向盘后方的真实仪表槽内嵌入一块柔和不过曝的精巧 OLED 仪表（不放任何假灯泡！）
   */
  private setupClusterDisplay(): void {
    const screenMat = new THREE.MeshBasicMaterial({
      map: this.dashboard.texture,
      transparent: true,
      opacity: 0.92,
      toneMapped: true,
    });
    this.dashClusterScreen = new THREE.Mesh(new THREE.PlaneGeometry(0.22, 0.072), screenMat);
    this.dashClusterScreen.position.set(-0.346, 0.892, -0.635);
    this.dashClusterScreen.rotation.x = -0.14;
    this.root.add(this.dashClusterScreen);
  }

  private buildHeadlights(): void {
    // 真实物理衰减车头大灯（带实时阴影投射，木屋实墙会物理遮挡灯光绝不穿墙；移除易穿墙的假圆锥光束）
    this.mainSpotLight = new THREE.SpotLight(0xffe6be, 175, 118, Math.PI / 4.2, 0.78, 1.4);
    this.mainSpotLight.position.set(0, 0.72, -2.12);
    this.mainSpotLight.castShadow = true;
    this.mainSpotLight.shadow.mapSize.set(1024, 1024);
    this.mainSpotLight.shadow.camera.near = 1.4;
    this.mainSpotLight.shadow.camera.far = 96;
    this.mainSpotLight.shadow.bias = -0.0004;
    this.mainSpotLight.shadow.normalBias = 0.035;

    this.spotTarget.position.set(0, -1.35, -28);
    this.root.add(this.mainSpotLight, this.spotTarget);
    this.mainSpotLight.target = this.spotTarget;

    const glowTex = createGlowTexture('#fff0ce', '#ffbd68');
    for (const side of [-0.68, 0.68]) {
      const halo = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: glowTex,
          transparent: true,
          opacity: 0.56,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      halo.position.set(side, 0.64, -2.26);
      halo.scale.set(1.6, 1.2, 1);
      this.root.add(halo);
      this.headlightHalos.push(halo);
    }
  }

  private buildTireTracks(scene: THREE.Scene): void {
    const geo = new THREE.PlaneGeometry(0.32, 1.3);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x0b1420,
      transparent: true,
      opacity: 0.32,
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

  private stampTireTracks(): void {
    const fwdX = Math.sin(this.heading);
    const fwdZ = -Math.cos(this.heading);
    const rightX = Math.cos(this.heading);
    const rightZ = Math.sin(this.heading);

    for (const side of [-0.82, 0.82]) {
      const tx = this.position.x - fwdX * 1.45 + rightX * side;
      const tz = this.position.z - fwdZ * 1.45 + rightZ * side;
      const ty = getTerrainHeight(tx, tz) + 0.09;

      this.trackDummy.position.set(tx, ty, tz);
      this.trackDummy.rotation.set(0, -this.heading, 0);
      this.trackDummy.scale.set(1, 1, 1);
      this.trackDummy.updateMatrix();
      this.trackMesh.setMatrixAt(this.trackCursor % TRACK_MAX, this.trackDummy.matrix);
      this.trackCursor++;
    }
    this.trackMesh.instanceMatrix.needsUpdate = true;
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
      this.mainSpotLight.intensity = 175;
      this.mainSpotLight.distance = 118;
      this.mainSpotLight.angle = Math.PI / 4.2;
      for (const m of this.headlightBulbMats) m.emissiveIntensity = 2.8;
      for (const h of this.headlightHalos) h.visible = true;
    } else if (this.headlightMode === 'low') {
      this.mainSpotLight.intensity = 90;
      this.mainSpotLight.distance = 68;
      this.mainSpotLight.angle = Math.PI / 5.0;
      for (const m of this.headlightBulbMats) m.emissiveIntensity = 1.5;
      for (const h of this.headlightHalos) h.visible = true;
    } else {
      this.mainSpotLight.intensity = 0;
      for (const m of this.headlightBulbMats) m.emissiveIntensity = 0.05;
      for (const h of this.headlightHalos) h.visible = false;
    }
  }

  setCockpitVisible(showCockpit: boolean, isPlayerInside: boolean): void {
    // 永远显示真实 3A 车身（舱内第一视角时调低挡风玻璃不透明度保通透；下车时恢复玻璃实感反光！）
    this.carModel.visible = !isPlayerInside || showCockpit;
    this.dashClusterScreen.visible = isPlayerInside && showCockpit;
    if (this.glassMat) {
      this.glassMat.opacity = isPlayerInside ? 0.08 : 0.36;
      this.glassMat.envMapIntensity = isPlayerInside ? 0.45 : 1.45;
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

    // 真实旋转 ferrari.glb 原生方向盘（绕局部转向柱轴转动）
    if (this.steeringWheel) {
      const spinQ = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        -this.steerAngle * 1.35,
      );
      this.steeringWheel.quaternion.copy(this.steeringBaseQuat).multiply(spinQ);
    }

    // 4 个真实轮胎随车速真实滚动
    this.wheelSpin -= (vFwd / 0.36) * dt;
    for (const w of this.wheels) {
      w.rotation.x = -Math.PI / 2 + this.wheelSpin;
    }

    // 雨刮相位驱动挡风玻璃扫雪与音效
    if (this.wiperOn) {
      this.wiperPhase += dt;
      const sweep = this.getWiperSweepValue();
      const side = sweep > 0 ? 1 : -1;
      if (side !== this.lastWiperSide) {
        this.lastWiperSide = side;
        if (isDriving) this.onWiperSweep?.();
      }
    }

    // 刹车尾灯亮度反馈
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

    if (this.position.distanceTo(this.lastTrackPos) > 1.25) {
      this.stampTireTracks();
      this.lastTrackPos.copy(this.position);
    }
  }
}
