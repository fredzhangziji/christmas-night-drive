import * as THREE from 'three';
import type { HeadlightMode, InputState, SurfaceType } from '../types';
import {
  CAR_SPAWN,
  CollisionWorld,
  getSurfaceType,
  getTerrainHeight,
} from '../world/terrain';
import {
  createContactShadowTexture,
  createGlowTexture,
  createLeatherPBR,
  createWoodPBR,
  DashboardTexture,
} from '../world/textures';

const TRACK_MAX = 150;

/**
 * V3 精工版第一视角雪夜复古旅行越野车：
 * - 真皮荔枝纹 PBR + 深胡桃木饰条 + 金属镀铬细边 + 暖光物理拨杆 + 1024×320 复古指针仪表盘
 * - 车头大灯 SpotLight 支持实时柔和阴影投射（穿过森林/木屋时树影随车头扫动！）
 * - 车漆吃进 PMREM 极光夜空反射 + 车底 Contact AO 接触阴影
 */
export class SnowCar {
  root = new THREE.Group();
  exteriorGroup = new THREE.Group();
  cockpitGroup = new THREE.Group();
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
  private wiperPhase = 2.0; // 开局让雨刮安静停靠在底边，第一眼视野完全通透！
  private pitchVisual = 0;
  private rollVisual = 0;
  private suspensionBob = 0;

  private steeringWheelPivot!: THREE.Group;
  private wiperBladeL!: THREE.Group;
  private wiperBladeR!: THREE.Group;
  private miniTreeOrnament!: THREE.Group;
  private dashboard = new DashboardTexture();

  private mainSpotLight!: THREE.SpotLight;
  private spotTarget = new THREE.Object3D();
  private lightCones: THREE.Mesh[] = [];
  private headlightSprites: THREE.Sprite[] = [];
  private tailLightMeshes: THREE.Mesh[] = [];
  private tailLightGlows: THREE.Sprite[] = [];

  private trackMesh!: THREE.InstancedMesh;
  private trackCursor = 0;
  private lastTrackPos = new THREE.Vector3();
  private trackDummy = new THREE.Object3D();

  private onWiperSweep?: () => void;
  private lastWiperSide = -1;

  constructor(scene: THREE.Scene, callbacks?: { onWiperSweep?: () => void }) {
    this.onWiperSweep = callbacks?.onWiperSweep;

    this.buildExterior();
    this.buildCockpit();
    this.buildHeadlights();
    this.buildTireTracks(scene);

    this.driverEyeAnchor.position.set(-0.34, 1.38, 0.08);
    this.hoodEyeAnchor.position.set(0, 1.56, -1.05);

    this.root.add(this.exteriorGroup, this.cockpitGroup, this.driverEyeAnchor, this.hoodEyeAnchor);
    this.root.position.copy(this.position);
    this.root.rotation.y = -this.heading;
    this.lastTrackPos.copy(this.position);

    scene.add(this.root);
    this.applyHeadlightState();
  }

  setShadowsEnabled(enabled: boolean): void {
    this.mainSpotLight.castShadow = enabled;
  }

  private buildExterior(): void {
    const paintMat = new THREE.MeshPhysicalMaterial({
      color: 0x162b3a,
      roughness: 0.24,
      metalness: 0.62,
      clearcoat: 0.9,
      clearcoatRoughness: 0.14,
      envMapIntensity: 1.75,
    });
    const trimMat = new THREE.MeshStandardMaterial({ color: 0x151920, roughness: 0.82 });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0x1e354c,
      roughness: 0.08,
      metalness: 0.22,
      clearcoat: 1.0,
      transparent: true,
      opacity: 0.62,
      envMapIntensity: 1.9,
    });
    const chromeMat = new THREE.MeshStandardMaterial({
      color: 0xdce4ee,
      metalness: 0.9,
      roughness: 0.16,
      envMapIntensity: 1.8,
    });

    // 车底柔和接触阴影贴花（下车回头看实车稳稳扎根雪地！）
    const contactPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(3.4, 5.8),
      new THREE.MeshBasicMaterial({
        map: createContactShadowTexture(),
        transparent: true,
        opacity: 0.82,
        depthWrite: false,
      }),
    );
    contactPlane.rotation.x = -Math.PI / 2;
    contactPlane.position.y = 0.08;
    this.exteriorGroup.add(contactPlane);

    const lowerBody = new THREE.Mesh(new THREE.BoxGeometry(2.04, 0.72, 4.48), paintMat);
    lowerBody.position.set(0, 0.76, 0);
    lowerBody.castShadow = true;
    lowerBody.receiveShadow = true;
    this.exteriorGroup.add(lowerBody);

    const cabinUpper = new THREE.Mesh(new THREE.BoxGeometry(1.88, 0.68, 2.34), paintMat);
    cabinUpper.position.set(0, 1.44, 0.35);
    cabinUpper.castShadow = true;
    this.exteriorGroup.add(cabinUpper);

    const glassBand = new THREE.Mesh(new THREE.BoxGeometry(1.92, 0.5, 2.12), glassMat);
    glassBand.position.set(0, 1.42, 0.35);
    this.exteriorGroup.add(glassBand);

    const frontBumper = new THREE.Mesh(new THREE.BoxGeometry(2.14, 0.24, 0.34), trimMat);
    frontBumper.position.set(0, 0.48, -2.26);
    const rearBumper = frontBumper.clone();
    rearBumper.position.z = 2.26;
    const grille = new THREE.Mesh(new THREE.BoxGeometry(1.22, 0.34, 0.08), chromeMat);
    grille.position.set(0, 0.78, -2.24);
    this.exteriorGroup.add(frontBumper, rearBumper, grille);

    // 雪地宽胎 + 金属轮毂
    const wheelGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.32, 18);
    wheelGeo.rotateZ(Math.PI / 2);
    const rimGeo = new THREE.CylinderGeometry(0.24, 0.24, 0.34, 14);
    rimGeo.rotateZ(Math.PI / 2);
    const wheelPositions: [number, number, number][] = [
      [-1.02, 0.42, -1.36],
      [1.02, 0.42, -1.36],
      [-1.02, 0.42, 1.36],
      [1.02, 0.42, 1.36],
    ];
    for (const [wx, wy, wz] of wheelPositions) {
      const tire = new THREE.Mesh(wheelGeo, trimMat);
      tire.position.set(wx, wy, wz);
      const hub = new THREE.Mesh(rimGeo, chromeMat);
      hub.position.set(wx, wy, wz);
      this.exteriorGroup.add(tire, hub);
    }

    // 车顶行李架 + 绑在车顶的迷你积雪圣诞树
    const rack = new THREE.Mesh(new THREE.BoxGeometry(1.48, 0.08, 1.68), trimMat);
    rack.position.set(0, 1.84, 0.35);
    this.exteriorGroup.add(rack);

    const roofTree = new THREE.Mesh(
      new THREE.ConeGeometry(0.46, 1.78, 10),
      new THREE.MeshStandardMaterial({ color: 0x144530, roughness: 0.85 }),
    );
    roofTree.rotation.x = Math.PI / 2;
    roofTree.position.set(0, 2.15, 0.35);
    this.exteriorGroup.add(roofTree);

    // HDR 暖红尾灯
    const redGlowTex = createGlowTexture('#ff9c94', '#ff2d20');
    for (const side of [-0.74, 0.74]) {
      const tailMat = new THREE.MeshStandardMaterial({
        color: 0xff3b3b,
        emissive: new THREE.Color('#ff2222'),
        emissiveIntensity: 1.6,
        roughness: 0.2,
      });
      const tail = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.18, 0.08), tailMat);
      tail.position.set(side, 0.86, 2.25);
      this.exteriorGroup.add(tail);
      this.tailLightMeshes.push(tail);

      const glow = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: redGlowTex,
          transparent: true,
          opacity: 0.48,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      glow.position.set(side, 0.86, 2.4);
      glow.scale.set(1.6, 1.2, 1);
      this.exteriorGroup.add(glow);
      this.tailLightGlows.push(glow);
    }
  }

  private buildCockpit(): void {
    const leatherPbr = createLeatherPBR();
    const walnutPbr = createWoodPBR(0.76, 2, 1);

    // 真皮荔枝纹材质（中控台主面与方向盘包裹）
    const dashLeatherMat = new THREE.MeshStandardMaterial({
      map: leatherPbr.map,
      normalMap: leatherPbr.normalMap,
      normalScale: new THREE.Vector2(1.1, 1.1),
      roughnessMap: leatherPbr.roughnessMap,
      roughness: 0.75,
      metalness: 0.08,
    });
    const steeringLeatherMat = new THREE.MeshStandardMaterial({
      map: leatherPbr.map,
      normalMap: leatherPbr.normalMap,
      normalScale: new THREE.Vector2(1.2, 1.2),
      color: 0x3b2a20, // 复古干邑深棕真皮
      roughness: 0.56,
      metalness: 0.08,
    });
    const walnutMat = new THREE.MeshStandardMaterial({
      map: walnutPbr.map,
      normalMap: walnutPbr.normalMap,
      roughness: 0.34,
      metalness: 0.12,
      envMapIntensity: 1.2,
    });
    const brushedMetalMat = new THREE.MeshStandardMaterial({
      color: 0x768290,
      metalness: 0.72,
      roughness: 0.44,
      envMapIntensity: 0.95,
    });
    const pillarMat = new THREE.MeshStandardMaterial({ color: 0x10141c, roughness: 0.88 });

    // 1) 车头金属漆引擎盖（带中央肌肉隆起线 + 清漆反光吃进极光与车灯光影！）
    const hoodPaintMat = new THREE.MeshPhysicalMaterial({
      color: 0x162e40,
      roughness: 0.2,
      metalness: 0.65,
      clearcoat: 0.95,
      clearcoatRoughness: 0.12,
      envMapIntensity: 1.9,
    });
    const hoodBase = new THREE.Mesh(new THREE.BoxGeometry(1.76, 0.1, 1.42), hoodPaintMat);
    hoodBase.position.set(0, 1.02, -1.56);
    hoodBase.rotation.x = 0.045;
    const hoodBulge = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.05, 1.28), hoodPaintMat);
    hoodBulge.position.set(0, 1.07, -1.52);
    hoodBulge.rotation.x = 0.045;
    // 两侧前翼子板轮廓线
    const fenderL = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.06, 1.32), hoodPaintMat);
    fenderL.position.set(-0.82, 1.06, -1.56);
    fenderL.rotation.x = 0.04;
    const fenderR = fenderL.clone();
    fenderR.position.x = 0.82;
    this.cockpitGroup.add(hoodBase, hoodBulge, fenderL, fenderR);

    // 引擎盖前缘微积雪
    const hoodSnow = new THREE.Mesh(
      new THREE.BoxGeometry(1.56, 0.018, 0.16),
      new THREE.MeshStandardMaterial({ color: 0xd0e4f7, roughness: 0.88 }),
    );
    hoodSnow.position.set(0, 1.09, -2.06);
    this.cockpitGroup.add(hoodSnow);

    // 2) 分层流线真皮中控台 + 深胡桃木饰条 + 镀铬金属边 + 暖光物理按键
    const dashBase = new THREE.Mesh(new THREE.BoxGeometry(1.86, 0.28, 0.56), dashLeatherMat);
    dashBase.position.set(0, 0.89, -0.78);
    this.cockpitGroup.add(dashBase);

    const dashTopLip = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 1.84, 12), dashLeatherMat);
    dashTopLip.rotation.z = Math.PI / 2;
    dashTopLip.position.set(0, 1.01, -0.52);
    this.cockpitGroup.add(dashTopLip);

    const woodTrim = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.055, 0.045), walnutMat);
    woodTrim.position.set(0, 0.96, -0.49);
    const chromeTrim = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.012, 0.052), brushedMetalMat);
    chromeTrim.position.set(0, 0.992, -0.49);
    this.cockpitGroup.add(woodTrim, chromeTrim);

    // 两侧空调出风口格栅 + 副驾暖琥珀中控旋钮群
    const ventMat = new THREE.MeshStandardMaterial({ color: 0x0b0e14, roughness: 0.7 });
    for (const vx of [-0.72, 0.1, 0.24, 0.68]) {
      const vent = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.065, 0.03), ventMat);
      vent.position.set(vx, 0.955, -0.468);
      const ventRim = new THREE.Mesh(new THREE.BoxGeometry(0.124, 0.078, 0.022), brushedMetalMat);
      ventRim.position.set(vx, 0.955, -0.474);
      this.cockpitGroup.add(ventRim, vent);
    }

    const knobGlowMat = new THREE.MeshStandardMaterial({
      color: 0xffcf82,
      emissive: new THREE.Color('#ffaa44'),
      emissiveIntensity: 1.8,
    });
    for (let i = 0; i < 3; i++) {
      const kx = 0.06 + i * 0.075;
      const knob = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.018, 0.022, 12), brushedMetalMat);
      knob.rotation.x = Math.PI / 2;
      knob.position.set(kx, 0.895, -0.465);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.018, 0.003, 6, 16), knobGlowMat);
      ring.position.set(kx, 0.895, -0.474);
      this.cockpitGroup.add(knob, ring);
    }

    // 3) 立体金属包边 + 1024×320 高清复古发光仪表盘
    const dashPod = new THREE.Mesh(new THREE.BoxGeometry(0.61, 0.215, 0.14), dashLeatherMat);
    dashPod.position.set(-0.34, 1.12, -0.68);
    dashPod.rotation.x = -0.18;
    const dashBezel = new THREE.Mesh(new THREE.BoxGeometry(0.585, 0.194, 0.02), brushedMetalMat);
    dashBezel.position.set(-0.34, 1.123, -0.612);
    dashBezel.rotation.x = -0.18;

    const screenMat = new THREE.MeshBasicMaterial({ map: this.dashboard.texture });
    const dashScreen = new THREE.Mesh(new THREE.PlaneGeometry(0.562, 0.176), screenMat);
    dashScreen.position.set(-0.34, 1.125, -0.601);
    dashScreen.rotation.x = -0.18;
    this.cockpitGroup.add(dashPod, dashBezel, dashScreen);

    // 4) 精工真皮三辐复古方向盘（带顶中心金色回正环 + 金属辐条）
    this.steeringWheelPivot = new THREE.Group();
    this.steeringWheelPivot.position.set(-0.34, 0.96, -0.35);
    this.steeringWheelPivot.rotation.x = -0.32;

    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.168, 0.0185, 14, 36), steeringLeatherMat);
    const topMarker = new THREE.Mesh(
      new THREE.TorusGeometry(0.0195, 0.004, 8, 12),
      new THREE.MeshStandardMaterial({ color: 0xf4c370, metalness: 0.6, roughness: 0.3 }),
    );
    topMarker.rotation.y = Math.PI / 2;
    topMarker.position.set(0, 0.168, 0);

    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.048, 0.032, 18), dashLeatherMat);
    hub.rotation.x = Math.PI / 2;
    const hubRing = new THREE.Mesh(new THREE.TorusGeometry(0.044, 0.004, 8, 22), brushedMetalMat);
    hubRing.position.z = 0.016;
    const emblem = new THREE.Mesh(
      new THREE.CircleGeometry(0.018, 16),
      new THREE.MeshStandardMaterial({
        color: 0xffd280,
        emissive: new THREE.Color('#ffaa42'),
        emissiveIntensity: 0.9,
      }),
    );
    emblem.position.z = 0.018;

    const spokeL = new THREE.Mesh(new THREE.BoxGeometry(0.148, 0.024, 0.014), brushedMetalMat);
    spokeL.position.x = -0.084;
    const spokeR = spokeL.clone();
    spokeR.position.x = 0.084;
    const spokeB = new THREE.Mesh(new THREE.BoxGeometry(0.026, 0.14, 0.014), brushedMetalMat);
    spokeB.position.y = -0.08;

    this.steeringWheelPivot.add(rim, topMarker, hub, hubRing, emblem, spokeL, spokeR, spokeB);
    this.cockpitGroup.add(this.steeringWheelPivot);

    // 5) 纤细 A 柱 + 车顶前沿 + 金属反光后视镜 + 精致小金星挂饰
    const pillarGeo = new THREE.BoxGeometry(0.052, 0.92, 0.065);
    const pillarL = new THREE.Mesh(pillarGeo, pillarMat);
    pillarL.position.set(-0.92, 1.44, -0.68);
    pillarL.rotation.x = 0.44;
    pillarL.rotation.z = -0.1;
    const pillarR = pillarL.clone();
    pillarR.position.x = 0.92;
    pillarR.rotation.z = 0.1;

    const roofHeader = new THREE.Mesh(new THREE.BoxGeometry(1.84, 0.08, 0.25), pillarMat);
    roofHeader.position.set(0, 1.84, -0.38);

    const mirrorHousing = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.062, 0.026), pillarMat);
    mirrorHousing.position.set(0.04, 1.74, -0.48);
    const mirrorGlass = new THREE.Mesh(
      new THREE.PlaneGeometry(0.22, 0.048),
      new THREE.MeshStandardMaterial({ color: 0x3b4d63, metalness: 0.95, roughness: 0.05, envMapIntensity: 1.8 }),
    );
    mirrorGlass.position.set(0.04, 1.74, -0.465);

    const charmCord = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0022, 0.0022, 0.08, 5),
      new THREE.MeshBasicMaterial({ color: 0xdab46c }),
    );
    charmCord.position.set(0.04, 1.67, -0.48);
    const charmStar = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.014),
      new THREE.MeshStandardMaterial({
        color: 0xffe49c,
        emissive: new THREE.Color('#ffbe55'),
        emissiveIntensity: 1.8,
        metalness: 0.6,
      }),
    );
    charmStar.position.set(0.04, 1.62, -0.48);
    this.cockpitGroup.add(pillarL, pillarR, roofHeader, mirrorHousing, mirrorGlass, charmCord, charmStar);

    // 6) 副驾台带小彩灯珠的迷你分层圣诞树摆件
    this.miniTreeOrnament = new THREE.Group();
    this.miniTreeOrnament.position.set(0.35, 1.04, -0.66);
    const mtBase = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.038, 0.025, 10), walnutMat);
    mtBase.position.y = 0.012;
    const mtCone1 = new THREE.Mesh(
      new THREE.ConeGeometry(0.058, 0.1, 10),
      new THREE.MeshStandardMaterial({ color: 0x144f35, roughness: 0.78 }),
    );
    mtCone1.position.y = 0.068;
    const mtCone2 = new THREE.Mesh(
      new THREE.ConeGeometry(0.042, 0.085, 10),
      new THREE.MeshStandardMaterial({ color: 0x1b6344, roughness: 0.75 }),
    );
    mtCone2.position.y = 0.125;
    const mtStar = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.015),
      new THREE.MeshStandardMaterial({
        color: 0xfff0a6,
        emissive: new THREE.Color('#ffcb5c'),
        emissiveIntensity: 2.6,
      }),
    );
    mtStar.position.y = 0.175;
    this.miniTreeOrnament.add(mtBase, mtCone1, mtCone2, mtStar);

    // 迷你树上的 5 颗微发光彩灯珠
    const miniCols = [0xff6b6b, 0xffdf7a, 0x7ce8ff, 0xffaa44, 0x7ff5b8];
    for (let i = 0; i < 5; i++) {
      const a = i * 1.3;
      const b = new THREE.Mesh(
        new THREE.SphereGeometry(0.006, 6, 6),
        new THREE.MeshStandardMaterial({
          color: miniCols[i],
          emissive: new THREE.Color(miniCols[i]),
          emissiveIntensity: 2.2,
        }),
      );
      b.position.set(Math.cos(a) * 0.034, 0.065 + i * 0.018, Math.sin(a) * 0.034);
      this.miniTreeOrnament.add(b);
    }
    this.cockpitGroup.add(this.miniTreeOrnament);

    // 7) 纤细双段 3D 雨刮臂（静息水平贴合风挡底缘）
    const wiperMat = new THREE.MeshStandardMaterial({ color: 0x101319, roughness: 0.55, metalness: 0.4 });
    this.wiperBladeL = new THREE.Group();
    this.wiperBladeL.position.set(-0.56, 1.05, -1.02);
    const bladeGeo = new THREE.BoxGeometry(0.0085, 0.36, 0.009);
    const bL = new THREE.Mesh(bladeGeo, wiperMat);
    bL.position.y = 0.18;
    this.wiperBladeL.add(bL);

    this.wiperBladeR = new THREE.Group();
    this.wiperBladeR.position.set(0.06, 1.05, -1.02);
    const bR = new THREE.Mesh(bladeGeo, wiperMat);
    bR.position.y = 0.18;
    this.wiperBladeR.add(bR);

    this.cockpitGroup.add(this.wiperBladeL, this.wiperBladeR);

    // 柔和暖琥珀车内漫反射氛围灯（照出真皮纹路与胡桃木光泽）
    const cabinGlow = new THREE.PointLight(0xffb463, 2.4, 3.4, 1.5);
    cabinGlow.position.set(-0.1, 1.34, -0.2);
    this.cockpitGroup.add(cabinGlow);
  }

  private buildHeadlights(): void {
    // 1) 主真实聚光灯 + 实时柔和阴影（PCFSoftShadowMap）：车头扫过松林/雪人/木屋实时拉出动感树影！
    this.mainSpotLight = new THREE.SpotLight(0xffe5b8, 220, 108, Math.PI / 3.9, 0.62, 1.25);
    this.mainSpotLight.position.set(0, 1.08, -2.05);
    this.mainSpotLight.castShadow = true;
    this.mainSpotLight.shadow.mapSize.set(1024, 1024);
    this.mainSpotLight.shadow.camera.near = 1.2;
    this.mainSpotLight.shadow.camera.far = 90;
    this.mainSpotLight.shadow.bias = -0.0005;
    this.mainSpotLight.shadow.normalBias = 0.04;

    this.spotTarget.position.set(0, -1.7, -25);
    this.root.add(this.mainSpotLight, this.spotTarget);
    this.mainSpotLight.target = this.spotTarget;

    // 2) 左右两道半透明体积光锥（深夜雾气散射层次）
    const coneGeo = new THREE.ConeGeometry(3.3, 25, 20, 1, true);
    coneGeo.translate(0, -12.5, 0);
    coneGeo.rotateX(Math.PI / 2);

    const coneMat = new THREE.MeshBasicMaterial({
      color: 0xffdf9e,
      transparent: true,
      opacity: 0.044,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    const glowTex = createGlowTexture('#fff2d2', '#ffbd59');
    for (const side of [-0.74, 0.74]) {
      const cone = new THREE.Mesh(coneGeo, coneMat.clone());
      cone.position.set(side, 0.82, -2.25);
      cone.rotation.x = -0.05;
      this.root.add(cone);
      this.lightCones.push(cone);

      const lamp = new THREE.Mesh(
        new THREE.BoxGeometry(0.38, 0.2, 0.08),
        new THREE.MeshStandardMaterial({
          color: 0xfff5d8,
          emissive: new THREE.Color('#ffe0a2'),
          emissiveIntensity: 3.5,
        }),
      );
      lamp.position.set(side, 0.82, -2.25);
      this.exteriorGroup.add(lamp);

      const halo = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: glowTex,
          transparent: true,
          opacity: 0.72,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      halo.position.set(side, 0.82, -2.44);
      halo.scale.set(2.8, 2.2, 1);
      this.exteriorGroup.add(halo);
      this.headlightSprites.push(halo);
    }
  }

  private buildTireTracks(scene: THREE.Scene): void {
    const geo = new THREE.PlaneGeometry(0.36, 1.35);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x101c2c,
      transparent: true,
      opacity: 0.42,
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
      const ty = getTerrainHeight(tx, tz) + 0.12;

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
      this.mainSpotLight.intensity = 225;
      this.mainSpotLight.distance = 108;
      this.mainSpotLight.angle = Math.PI / 3.9;
      for (const c of this.lightCones) {
        c.visible = true;
        c.scale.set(1.05, 1.05, 1.15);
        (c.material as THREE.MeshBasicMaterial).opacity = 0.044;
      }
      for (const s of this.headlightSprites) s.visible = true;
    } else if (this.headlightMode === 'low') {
      this.mainSpotLight.intensity = 105;
      this.mainSpotLight.distance = 62;
      this.mainSpotLight.angle = Math.PI / 4.8;
      for (const c of this.lightCones) {
        c.visible = true;
        c.scale.set(0.82, 0.82, 0.72);
        (c.material as THREE.MeshBasicMaterial).opacity = 0.026;
      }
      for (const s of this.headlightSprites) s.visible = true;
    } else {
      this.mainSpotLight.intensity = 0;
      for (const c of this.lightCones) c.visible = false;
      for (const s of this.headlightSprites) s.visible = false;
    }
  }

  setCockpitVisible(showCockpit: boolean, isPlayerInside: boolean): void {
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

    const maxForward = this.surface === 'road' ? 19.5 : this.surface === 'ice' ? 21.5 : 13.8;
    const maxReverse = -7.5;
    const accelPower = this.surface === 'ice' ? 9.2 : this.surface === 'road' ? 11.5 : 8.4;
    const brakePower = this.surface === 'ice' ? 7.5 : 15.5;
    const lateralGrip = this.surface === 'ice' ? 1.45 : this.surface === 'road' ? 8.2 : 6.4;
    const rollingDrag = this.surface === 'ice' ? 0.32 : this.surface === 'road' ? 1.15 : 2.1;

    const gas = isDriving ? input.gas : 0;
    const brake = isDriving ? input.brake : 0;
    const targetSteer = isDriving ? input.steer : 0;

    this.steerAngle = THREE.MathUtils.lerp(this.steerAngle, targetSteer, Math.min(1, dt * 8.5));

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
      vFwd -= slope * 3.2 * dt;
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

    const accelPitch = (gas * 0.018 - brake * 0.025) * (isDriving ? 1 : 0);
    const turnRoll = -this.steerAngle * Math.min(1, Math.abs(vFwd) / 14) * 0.045;
    this.pitchVisual = THREE.MathUtils.lerp(this.pitchVisual, terrainPitch + accelPitch, Math.min(1, dt * 6));
    this.rollVisual = THREE.MathUtils.lerp(this.rollVisual, terrainRoll + turnRoll, Math.min(1, dt * 6));

    const bobAmp = Math.min(1, Math.abs(vFwd) / 15) * (this.surface === 'snow' ? 0.022 : 0.01);
    this.suspensionBob = Math.sin(elapsed * 18) * bobAmp;

    this.root.position.set(this.position.x, this.position.y + this.suspensionBob, this.position.z);
    this.root.rotation.order = 'YXZ';
    this.root.rotation.y = -this.heading;
    this.root.rotation.x = this.pitchVisual;
    this.root.rotation.z = this.rollVisual;

    this.steeringWheelPivot.rotation.z = -this.steerAngle * 1.45;
    this.miniTreeOrnament.rotation.z = THREE.MathUtils.lerp(
      this.miniTreeOrnament.rotation.z,
      -this.steerAngle * 0.22 + Math.sin(elapsed * 4.5) * 0.03,
      dt * 6,
    );

    if (this.wiperOn) {
      this.wiperPhase += dt;
      const sweep = this.getWiperSweepValue();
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

    const braking = isDriving && brake > 0.1;
    for (const m of this.tailLightMeshes) {
      (m.material as THREE.MeshStandardMaterial).emissiveIntensity = braking ? 3.8 : 1.5;
    }
    for (const g of this.tailLightGlows) {
      g.material.opacity = braking ? 0.92 : 0.45;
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
