import * as THREE from 'three';
import type { HeadlightMode, InputState, SurfaceType } from '../types';
import {
  CAR_SPAWN,
  CollisionWorld,
  getSurfaceType,
  getTerrainHeight,
} from '../world/terrain';
import { createGlowTexture, DashboardTexture } from '../world/textures';

const TRACK_MAX = 140;

/**
 * 第一视角雪夜复古旅行越野车：
 * - 外部完整 3D 车身（下车回头能看到停在雪地里亮着双大灯、车顶绑着迷你圣诞树的实车！）
 * - 车内精细第一视角驾驶舱（真会转的方向盘、动态发光琥珀仪表盘、3D 雨刮臂、副驾迷你发光圣诞树）
 * - 冰湖漂移 / 雪路 / 深雪差异化物理手感 + 持久雪地双车辙印迹
 */
export class SnowCar {
  root = new THREE.Group();
  exteriorGroup = new THREE.Group();
  cockpitGroup = new THREE.Group();
  driverEyeAnchor = new THREE.Object3D();
  hoodEyeAnchor = new THREE.Object3D();

  // 状态
  position = new THREE.Vector3(CAR_SPAWN.x, getTerrainHeight(CAR_SPAWN.x, CAR_SPAWN.z), CAR_SPAWN.z);
  heading = CAR_SPAWN.heading; // 0 => 朝 -Z(北), +PI/2 => 朝 +X(东)
  vx = 0;
  vz = 0;
  forwardSpeed = 0; // m/s
  lateralSpeed = 0; // m/s (冰湖漂移核心量)
  steerAngle = 0;
  surface: SurfaceType = 'road';
  driftingOnIce = false;

  headlightMode: HeadlightMode = 'high';
  wiperOn = true;
  private wiperPhase = 0;
  private pitchVisual = 0;
  private rollVisual = 0;
  private suspensionBob = 0;

  // 车内部件引用
  private steeringWheelPivot!: THREE.Group;
  private wiperBladeL!: THREE.Group;
  private wiperBladeR!: THREE.Group;
  private miniTreeOrnament!: THREE.Group;
  private dashboard = new DashboardTexture();

  // 车灯与体积光锥
  private mainSpotLight!: THREE.SpotLight;
  private spotTarget = new THREE.Object3D();
  private lightCones: THREE.Mesh[] = [];
  private headlightSprites: THREE.Sprite[] = [];
  private tailLightMeshes: THREE.Mesh[] = [];
  private tailLightGlows: THREE.Sprite[] = [];

  // 雪地双车辙痕迹（高性能 InstancedMesh 环形缓冲）
  private trackMesh!: THREE.InstancedMesh;
  private trackCursor = 0;
  private lastTrackPos = new THREE.Vector3();
  private trackDummy = new THREE.Object3D();

  private onWiperSweep?: () => void;
  private lastWiperSide = 1;

  constructor(scene: THREE.Scene, callbacks?: { onWiperSweep?: () => void }) {
    this.onWiperSweep = callbacks?.onWiperSweep;

    this.buildExterior();
    this.buildCockpit();
    this.buildHeadlights();
    this.buildTireTracks(scene);

    // 驾驶员眼睛基准点（坐在驾驶舱左前座，开阔视野看前挡风玻璃）
    this.driverEyeAnchor.position.set(-0.34, 1.38, 0.08);
    this.hoodEyeAnchor.position.set(0, 1.56, -1.05);

    this.root.add(this.exteriorGroup, this.cockpitGroup, this.driverEyeAnchor, this.hoodEyeAnchor);
    this.root.position.copy(this.position);
    this.root.rotation.y = -this.heading;
    this.lastTrackPos.copy(this.position);

    scene.add(this.root);
    this.applyHeadlightState();
  }

  private buildExterior(): void {
    const paintMat = new THREE.MeshStandardMaterial({
      color: 0x1a303f, // 深夜北欧墨青蓝车漆
      roughness: 0.36,
      metalness: 0.48,
    });
    const trimMat = new THREE.MeshStandardMaterial({ color: 0x181c22, roughness: 0.8 });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0x263b52,
      roughness: 0.15,
      metalness: 0.2,
      transparent: true,
      opacity: 0.55,
    });
    const chromeMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e0, metalness: 0.7, roughness: 0.25 });

    // 下车身与机盖（朝向 -Z）
    const lowerBody = new THREE.Mesh(new THREE.BoxGeometry(2.04, 0.72, 4.45), paintMat);
    lowerBody.position.set(0, 0.76, 0);
    this.exteriorGroup.add(lowerBody);

    // 乘员舱顶棚（保留通透感，外部看是一台复古北欧旅行越野车）
    const cabinUpper = new THREE.Mesh(new THREE.BoxGeometry(1.88, 0.68, 2.3), paintMat);
    cabinUpper.position.set(0, 1.44, 0.35);
    this.exteriorGroup.add(cabinUpper);

    const glassBand = new THREE.Mesh(new THREE.BoxGeometry(1.92, 0.5, 2.1), glassMat);
    glassBand.position.set(0, 1.42, 0.35);
    this.exteriorGroup.add(glassBand);

    // 前后保险杠与格栅
    const frontBumper = new THREE.Mesh(new THREE.BoxGeometry(2.12, 0.24, 0.34), trimMat);
    frontBumper.position.set(0, 0.48, -2.26);
    const rearBumper = frontBumper.clone();
    rearBumper.position.z = 2.26;
    const grille = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.34, 0.08), chromeMat);
    grille.position.set(0, 0.78, -2.23);
    this.exteriorGroup.add(frontBumper, rearBumper, grille);

    // 四个宽胎雪地轮
    const wheelGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.32, 14);
    wheelGeo.rotateZ(Math.PI / 2);
    const wheelPositions: [number, number, number][] = [
      [-1.02, 0.42, -1.36],
      [1.02, 0.42, -1.36],
      [-1.02, 0.42, 1.36],
      [1.02, 0.42, 1.36],
    ];
    for (const [wx, wy, wz] of wheelPositions) {
      const tire = new THREE.Mesh(wheelGeo, trimMat);
      tire.position.set(wx, wy, wz);
      this.exteriorGroup.add(tire);
    }

    // 车顶行李架 + 绑在车顶的一棵迷你积雪圣诞树（下车回头看超有圣诞电影味！）
    const rack = new THREE.Mesh(new THREE.BoxGeometry(1.45, 0.08, 1.65), trimMat);
    rack.position.set(0, 1.84, 0.35);
    this.exteriorGroup.add(rack);

    const roofTree = new THREE.Mesh(
      new THREE.ConeGeometry(0.46, 1.75, 8),
      new THREE.MeshStandardMaterial({ color: 0x164a34, roughness: 0.85 }),
    );
    roofTree.rotation.x = Math.PI / 2;
    roofTree.position.set(0, 2.15, 0.35);
    this.exteriorGroup.add(roofTree);

    // 车尾红色尾灯与暖红光晕
    const redGlowTex = createGlowTexture('#ff9c94', '#ff2d20');
    for (const side of [-0.74, 0.74]) {
      const tailMat = new THREE.MeshBasicMaterial({ color: 0xc92a2a });
      const tail = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.18, 0.08), tailMat);
      tail.position.set(side, 0.86, 2.24);
      this.exteriorGroup.add(tail);
      this.tailLightMeshes.push(tail);

      const glow = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: redGlowTex,
          transparent: true,
          opacity: 0.55,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      glow.position.set(side, 0.86, 2.38);
      glow.scale.set(1.6, 1.2, 1);
      this.exteriorGroup.add(glow);
      this.tailLightGlows.push(glow);
    }
  }

  private buildCockpit(): void {
    const dashMat = new THREE.MeshStandardMaterial({ color: 0x141820, roughness: 0.85, metalness: 0.15 });
    const leatherMat = new THREE.MeshStandardMaterial({ color: 0x26201c, roughness: 0.75 });
    const trimAccentMat = new THREE.MeshStandardMaterial({ color: 0x4b3322, roughness: 0.65 });
    const pillarMat = new THREE.MeshStandardMaterial({ color: 0x11151d, roughness: 0.9 });

    // 车头引擎盖轮廓（从驾驶舱望出去可见前方微反光雪夜引擎盖，极大增强第一视角车感！）
    const hoodVisible = new THREE.Mesh(
      new THREE.BoxGeometry(1.78, 0.12, 1.38),
      new THREE.MeshStandardMaterial({ color: 0x1d3444, roughness: 0.38, metalness: 0.45 }),
    );
    hoodVisible.position.set(0, 1.03, -1.52);
    hoodVisible.rotation.x = 0.04;
    this.cockpitGroup.add(hoodVisible);

    // 引擎盖边缘微积雪装饰条
    const hoodSnow = new THREE.Mesh(
      new THREE.BoxGeometry(1.66, 0.02, 0.22),
      new THREE.MeshStandardMaterial({ color: 0xd0e4f7, roughness: 0.9 }),
    );
    hoodSnow.position.set(0, 1.1, -2.02);
    this.cockpitGroup.add(hoodSnow);

    // 宽敞低矮的中控台（不遮挡前方雪路风景）
    const dashBase = new THREE.Mesh(new THREE.BoxGeometry(1.82, 0.28, 0.54), dashMat);
    dashBase.position.set(0, 0.9, -0.78);
    this.cockpitGroup.add(dashBase);

    const woodTrim = new THREE.Mesh(new THREE.BoxGeometry(1.76, 0.04, 0.06), trimAccentMat);
    woodTrim.position.set(0, 1.03, -0.52);
    this.cockpitGroup.add(woodTrim);

    // 发光动态琥珀仪表盘屏幕（稳坐中控台上方，从方向盘上沿清晰可见）
    const dashPod = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.21, 0.14), dashMat);
    dashPod.position.set(-0.34, 1.12, -0.68);
    dashPod.rotation.x = -0.18;
    this.cockpitGroup.add(dashPod);

    const screenMat = new THREE.MeshBasicMaterial({ map: this.dashboard.texture });
    const dashScreen = new THREE.Mesh(new THREE.PlaneGeometry(0.56, 0.175), screenMat);
    dashScreen.position.set(-0.34, 1.125, -0.605);
    dashScreen.rotation.x = -0.18;
    this.cockpitGroup.add(dashScreen);

    // 真实转动的复古三辐方向盘（位置略低，绝不挡住发光仪表盘）
    this.steeringWheelPivot = new THREE.Group();
    this.steeringWheelPivot.position.set(-0.34, 0.96, -0.35);
    this.steeringWheelPivot.rotation.x = -0.32;

    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.168, 0.018, 10, 28), leatherMat);
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.046, 0.046, 0.03, 14), dashMat);
    hub.rotation.x = Math.PI / 2;
    const emblem = new THREE.Mesh(
      new THREE.CircleGeometry(0.02, 12),
      new THREE.MeshBasicMaterial({ color: 0xffc873 }),
    );
    emblem.position.z = 0.018;

    const spokeL = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.022, 0.018), trimAccentMat);
    spokeL.position.x = -0.084;
    const spokeR = spokeL.clone();
    spokeR.position.x = 0.084;
    const spokeB = new THREE.Mesh(new THREE.BoxGeometry(0.024, 0.14, 0.018), trimAccentMat);
    spokeB.position.y = -0.08;

    this.steeringWheelPivot.add(rim, hub, emblem, spokeL, spokeR, spokeB);
    this.cockpitGroup.add(this.steeringWheelPivot);

    // 纤细 A 柱 + 车顶前沿 + 后视镜（构图边框感极强，不挡视野）
    const pillarGeo = new THREE.BoxGeometry(0.055, 0.92, 0.065);
    const pillarL = new THREE.Mesh(pillarGeo, pillarMat);
    pillarL.position.set(-0.92, 1.44, -0.68);
    pillarL.rotation.x = 0.44;
    pillarL.rotation.z = -0.1;
    const pillarR = pillarL.clone();
    pillarR.position.x = 0.92;
    pillarR.rotation.z = 0.1;

    const roofHeader = new THREE.Mesh(new THREE.BoxGeometry(1.84, 0.08, 0.25), pillarMat);
    roofHeader.position.set(0, 1.84, -0.38);

    // 精巧后视镜 + 迷你圣诞金星小挂件
    const mirror = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.062, 0.026), dashMat);
    mirror.position.set(0.04, 1.74, -0.48);
    const charmCord = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0025, 0.0025, 0.08, 5),
      new THREE.MeshBasicMaterial({ color: 0xdab46c }),
    );
    charmCord.position.set(0.04, 1.67, -0.48);
    const charmStar = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.015),
      new THREE.MeshBasicMaterial({ color: 0xffd778 }),
    );
    charmStar.position.set(0.04, 1.62, -0.48);
    this.cockpitGroup.add(pillarL, pillarR, roofHeader, mirror, charmCord, charmStar);

    // 副驾中控台上的迷你发光圣诞树摆件（随转向与路面微微晃动！）
    this.miniTreeOrnament = new THREE.Group();
    this.miniTreeOrnament.position.set(0.32, 1.05, -0.66);
    const mtCone = new THREE.Mesh(
      new THREE.ConeGeometry(0.055, 0.14, 8),
      new THREE.MeshStandardMaterial({ color: 0x1c6646, emissive: 0x0b2e1e, roughness: 0.7 }),
    );
    mtCone.position.y = 0.07;
    const mtStar = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.017),
      new THREE.MeshBasicMaterial({ color: 0xffe48c }),
    );
    mtStar.position.y = 0.155;
    this.miniTreeOrnament.add(mtCone, mtStar);
    this.cockpitGroup.add(this.miniTreeOrnament);

    // 纤细 3D 挡风玻璃双雨刮臂（贴合挡风玻璃底缘，间歇扫雪，绝不挡视野）
    const wiperMat = new THREE.MeshStandardMaterial({ color: 0x101319, roughness: 0.65 });
    this.wiperBladeL = new THREE.Group();
    this.wiperBladeL.position.set(-0.56, 1.05, -1.02);
    const bladeGeo = new THREE.BoxGeometry(0.009, 0.36, 0.01);
    const bL = new THREE.Mesh(bladeGeo, wiperMat);
    bL.position.y = 0.18;
    this.wiperBladeL.add(bL);

    this.wiperBladeR = new THREE.Group();
    this.wiperBladeR.position.set(0.06, 1.05, -1.02);
    const bR = new THREE.Mesh(bladeGeo, wiperMat);
    bR.position.y = 0.18;
    this.wiperBladeR.add(bR);

    this.cockpitGroup.add(this.wiperBladeL, this.wiperBladeR);

    // 温暖微弱车内仪表氛围灯（让方向盘与中控台在深夜中有柔和反光）
    const cabinGlow = new THREE.PointLight(0xffb463, 1.8, 3.2, 1.6);
    cabinGlow.position.set(-0.1, 1.32, -0.2);
    this.cockpitGroup.add(cabinGlow);
  }

  private buildHeadlights(): void {
    // 1) 主真实聚光灯（真实照亮前方雪地、路边雪桩和森林树干）
    this.mainSpotLight = new THREE.SpotLight(0xffe4b3, 145, 92, Math.PI / 4.2, 0.58, 1.25);
    this.mainSpotLight.position.set(0, 1.05, -2.1);
    this.spotTarget.position.set(0, -1.6, -24);
    this.root.add(this.mainSpotLight, this.spotTarget);
    this.mainSpotLight.target = this.spotTarget;

    // 2) 左右两道半透明暖光体积光锥（深夜雪雾中极其惊艳的电影感！）
    const coneGeo = new THREE.ConeGeometry(3.2, 24, 18, 1, true);
    coneGeo.translate(0, -12, 0);
    coneGeo.rotateX(Math.PI / 2);

    const coneMat = new THREE.MeshBasicMaterial({
      color: 0xffdf9e,
      transparent: true,
      opacity: 0.055,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    const glowTex = createGlowTexture('#fff0cc', '#ffbd59');
    for (const side of [-0.74, 0.74]) {
      const cone = new THREE.Mesh(coneGeo, coneMat.clone());
      cone.position.set(side, 0.8, -2.25);
      cone.rotation.x = -0.05;
      this.root.add(cone);
      this.lightCones.push(cone);

      // 车头灯具亮片 + 外部看时刺眼柔和的车灯光晕
      const lamp = new THREE.Mesh(
        new THREE.BoxGeometry(0.36, 0.2, 0.08),
        new THREE.MeshBasicMaterial({ color: 0xfff3d4 }),
      );
      lamp.position.set(side, 0.82, -2.24);
      this.exteriorGroup.add(lamp);

      const halo = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: glowTex,
          transparent: true,
          opacity: 0.88,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      halo.position.set(side, 0.82, -2.42);
      halo.scale.set(2.8, 2.2, 1);
      this.exteriorGroup.add(halo);
      this.headlightSprites.push(halo);
    }
  }

  private buildTireTracks(scene: THREE.Scene): void {
    const geo = new THREE.PlaneGeometry(0.34, 1.35);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x162436,
      transparent: true,
      opacity: 0.36,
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

    for (const side of [-0.88, 0.88]) {
      const tx = this.position.x - fwdX * 1.35 + rightX * side;
      const tz = this.position.z - fwdZ * 1.35 + rightZ * side;
      const ty = getTerrainHeight(tx, tz) + 0.13;

      this.trackDummy.position.set(tx, ty, tz);
      this.trackDummy.rotation.set(0, -this.heading, 0);
      this.trackDummy.scale.set(1, 1, 1);
      this.trackDummy.updateMatrix();
      this.trackMesh.setMatrixAt(this.trackCursor % TRACK_MAX, this.trackDummy.matrix);
      this.trackCursor++;
    }
    this.trackMesh.instanceMatrix.needsUpdate = true;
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
      this.mainSpotLight.intensity = 155;
      this.mainSpotLight.distance = 96;
      this.mainSpotLight.angle = Math.PI / 4.0;
      for (const c of this.lightCones) {
        c.visible = true;
        c.scale.set(1.05, 1.05, 1.15);
        (c.material as THREE.MeshBasicMaterial).opacity = 0.052;
      }
      for (const s of this.headlightSprites) s.visible = true;
    } else if (this.headlightMode === 'low') {
      this.mainSpotLight.intensity = 78;
      this.mainSpotLight.distance = 58;
      this.mainSpotLight.angle = Math.PI / 4.8;
      for (const c of this.lightCones) {
        c.visible = true;
        c.scale.set(0.82, 0.82, 0.72);
        (c.material as THREE.MeshBasicMaterial).opacity = 0.032;
      }
      for (const s of this.headlightSprites) s.visible = true;
    } else {
      this.mainSpotLight.intensity = 0;
      for (const c of this.lightCones) c.visible = false;
      for (const s of this.headlightSprites) s.visible = false;
    }
  }

  setCockpitVisible(showCockpit: boolean, isPlayerInside: boolean): void {
    // 在车内且开启舱内视角：显示精细驾驶舱，隐藏外部铁壳免穿帮
    // 下车散步时：显示完整外部实车，隐藏驾驶舱内部
    this.cockpitGroup.visible = isPlayerInside && showCockpit;
    this.exteriorGroup.visible = !isPlayerInside;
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
    // 周期 4.2 秒：前 1.6 秒完整来回扫一次，后 2.6 秒乖乖横卧底边不挡风景
    const cycle = this.wiperPhase % 4.2;
    if (cycle < 1.6) {
      return -Math.cos((cycle / 1.6) * Math.PI * 2); // -1 -> +1 -> -1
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

    // 车辆前向/右向单位向量（heading=0 时前向为 (0, -1)）
    const fwdX = Math.sin(this.heading);
    const fwdZ = -Math.cos(this.heading);
    const rightX = Math.cos(this.heading);
    const rightZ = Math.sin(this.heading);

    // 当前速度投影到车身坐标系
    let vFwd = this.vx * fwdX + this.vz * fwdZ;
    let vLat = this.vx * rightX + this.vz * rightZ;

    // 路面差异化物理参数：冰湖漂移 / 压实雪路 / 深雪
    const maxForward = this.surface === 'road' ? 19.5 : this.surface === 'ice' ? 21.5 : 13.8;
    const maxReverse = -7.5;
    const accelPower = this.surface === 'ice' ? 9.2 : this.surface === 'road' ? 11.5 : 8.4;
    const brakePower = this.surface === 'ice' ? 7.5 : 15.5;
    const lateralGrip = this.surface === 'ice' ? 1.45 : this.surface === 'road' ? 8.2 : 6.4;
    const rollingDrag = this.surface === 'ice' ? 0.32 : this.surface === 'road' ? 1.15 : 2.1;

    const gas = isDriving ? input.gas : 0;
    const brake = isDriving ? input.brake : 0;
    const targetSteer = isDriving ? input.steer : 0;

    // 平滑转向输入
    this.steerAngle = THREE.MathUtils.lerp(this.steerAngle, targetSteer, Math.min(1, dt * 8.5));

    // 动力与刹车/倒车逻辑
    if (gas > 0.01) {
      vFwd += accelPower * gas * dt;
    }
    if (brake > 0.01) {
      if (vFwd > 0.6) {
        vFwd = Math.max(0, vFwd - brakePower * brake * dt);
      } else {
        vFwd -= accelPower * 0.62 * brake * dt;
      }
    }

    // 未驾驶（下车停泊）自动拉起温和电子手刹
    if (!isDriving) {
      vFwd *= Math.max(0, 1 - dt * 5.2);
      vLat *= Math.max(0, 1 - dt * 6.0);
    } else if (gas < 0.01 && brake < 0.01) {
      vFwd *= Math.max(0, 1 - rollingDrag * dt);
    }

    // 柔和坡度重力影响（确保上雪山观景台动力充足不溜坡）
    const hAhead = getTerrainHeight(this.position.x + fwdX * 2.2, this.position.z + fwdZ * 2.2);
    const hBehind = getTerrainHeight(this.position.x - fwdX * 2.2, this.position.z - fwdZ * 2.2);
    const slope = (hAhead - hBehind) / 4.4;
    if (Math.abs(vFwd) > 0.1 || gas > 0.05) {
      vFwd -= slope * 3.2 * dt;
    }

    vFwd = THREE.MathUtils.clamp(vFwd, maxReverse, maxForward);

    // 转向角速度（速度越高转向越稳，倒车反打方向）
    const speedFactor = Math.min(1, Math.abs(vFwd) / 3.4);
    const dirSign = vFwd >= -0.05 ? 1 : -1;
    const turnRate = (this.surface === 'ice' ? 1.72 : 1.48) * speedFactor * dirSign;
    this.heading += this.steerAngle * turnRate * dt;

    // 横向抓地力（冰湖上横向抓地力低 → 甩尾漂移！）
    vLat *= Math.max(0, 1 - lateralGrip * dt);
    this.driftingOnIce = this.surface === 'ice' && Math.abs(vLat) > 1.8 && Math.abs(vFwd) > 5.0;

    // 合成新世界速度
    const nFwdX = Math.sin(this.heading);
    const nFwdZ = -Math.cos(this.heading);
    const nRightX = Math.cos(this.heading);
    const nRightZ = Math.sin(this.heading);
    this.vx = nFwdX * vFwd + nRightX * vLat;
    this.vz = nFwdZ * vFwd + nRightZ * vLat;

    // 推进位置并解算碰撞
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

    // 车辆贴地俯仰与左右坡度滚转 + 加减速/转向机身微倾斜
    const hLeft = getTerrainHeight(this.position.x - nRightX * 1.1, this.position.z - nRightZ * 1.1);
    const hRight = getTerrainHeight(this.position.x + nRightX * 1.1, this.position.z + nRightZ * 1.1);
    const terrainPitch = Math.atan2(hAhead - hBehind, 4.4);
    const terrainRoll = Math.atan2(hLeft - hRight, 2.2);

    const accelPitch = (gas * 0.018 - brake * 0.025) * (isDriving ? 1 : 0);
    const turnRoll = -this.steerAngle * Math.min(1, Math.abs(vFwd) / 14) * 0.045;
    this.pitchVisual = THREE.MathUtils.lerp(this.pitchVisual, terrainPitch + accelPitch, Math.min(1, dt * 6));
    this.rollVisual = THREE.MathUtils.lerp(this.rollVisual, terrainRoll + turnRoll, Math.min(1, dt * 6));

    // 行驶细微路面起伏震动
    const bobAmp = Math.min(1, Math.abs(vFwd) / 15) * (this.surface === 'snow' ? 0.024 : 0.011);
    this.suspensionBob = Math.sin(elapsed * 18) * bobAmp;

    this.root.position.set(this.position.x, this.position.y + this.suspensionBob, this.position.z);
    this.root.rotation.order = 'YXZ';
    this.root.rotation.y = -this.heading;
    this.root.rotation.x = this.pitchVisual;
    this.root.rotation.z = this.rollVisual;

    // 方向盘真实旋转 + 迷你圣诞树摆件惯性微晃
    this.steeringWheelPivot.rotation.z = -this.steerAngle * 1.45;
    this.miniTreeOrnament.rotation.z = THREE.MathUtils.lerp(
      this.miniTreeOrnament.rotation.z,
      -this.steerAngle * 0.22 + Math.sin(elapsed * 4.5) * 0.03,
      dt * 6,
    );

    // 3D 间歇式雨刮器摆动动画（扫完一次自动停卧在风挡底端，通透不挡视野）
    if (this.wiperOn) {
      this.wiperPhase += dt;
      const sweep = this.getWiperSweepValue(); // -1 (底边休眠) .. +1 (扫到左侧顶点)
      // -1.46 rad 几乎水平贴在风挡最底边；+0.68 rad 划过挡风玻璃
      const angle = THREE.MathUtils.lerp(-1.46, 0.68, (sweep + 1) * 0.5);
      this.wiperBladeL.rotation.z = angle;
      this.wiperBladeR.rotation.z = angle;

      const side = sweep > 0 ? 1 : -1;
      if (side !== this.lastWiperSide) {
        this.lastWiperSide = side;
        if (isDriving) this.onWiperSweep?.();
      }
    } else {
      this.wiperBladeL.rotation.z = THREE.MathUtils.lerp(this.wiperBladeL.rotation.z, -1.48, dt * 6);
      this.wiperBladeR.rotation.z = THREE.MathUtils.lerp(this.wiperBladeR.rotation.z, -1.48, dt * 6);
    }

    // 刹车尾灯高亮反馈
    const braking = isDriving && brake > 0.1;
    for (const m of this.tailLightMeshes) {
      (m.material as THREE.MeshBasicMaterial).color.setHex(braking ? 0xff4646 : 0xb02424);
    }
    for (const g of this.tailLightGlows) {
      (g.material as THREE.SpriteMaterial).opacity = braking ? 0.95 : 0.45;
    }

    // 刷新发光仪表盘 Canvas 纹理
    this.dashboard.update(
      this.forwardSpeed * 3.6,
      this.surface,
      this.headlightMode,
      this.wiperOn,
      radioLabel,
      elapsed,
      this.forwardSpeed < -0.3,
    );

    // 雪地/冰面留痕（每行驶 1.25m 印一次双车辙）
    if (this.position.distanceTo(this.lastTrackPos) > 1.25) {
      this.stampTireTracks();
      this.lastTrackPos.copy(this.position);
    }
  }
}
