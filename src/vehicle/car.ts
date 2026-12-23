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
  createWindshieldFrostTexture,
  DashboardTexture,
} from '../world/textures';
import { createJellycatGingerbreadMan } from '../world/gingerbread';
import type { DynamicLightPool, VirtualPointLight } from '../world/lightPool';

const TRACK_MAX = 180;
const SPRAY_MAX = 72;
const EXHAUST_MAX = 28;
// 出生车头微偏右指向圣诞巨树与神秘红金礼盒黄金中轴（直通 7.6m 广场木拱门，且在手机竖屏 390×844 与桌面横屏皆可完整同框！）
const INITIAL_SPAWN_HEADING = CAR_SPAWN.heading + 0.16;

function applyCappedPointsShader(
  mat: THREE.PointsMaterial,
  maxPx: number,
  fadeNear: number,
  fadeFar: number,
): void {
  const maxStr = maxPx.toFixed(1);
  const nearStr = fadeNear.toFixed(2);
  const farStr = fadeFar.toFixed(2);
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vPtNearFade;')
      .replace(
        '#include <logdepthbuf_vertex>',
        `float ptCamDist = max( 0.0, -mvPosition.z );
        vPtNearFade = smoothstep( ${nearStr}, ${farStr}, ptCamDist );
        gl_PointSize = min( gl_PointSize, ${maxStr} );
        if ( vPtNearFade < 0.01 ) {
          gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
          gl_PointSize = 0.0;
        }
        #include <logdepthbuf_vertex>`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vPtNearFade;')
      .replace(
        '#include <alphatest_fragment>',
        'diffuseColor.a *= vPtNearFade;\n#include <alphatest_fragment>',
      );
  };
  mat.customProgramCacheKey = () => `car-capped-points-${maxStr}-${nearStr}-${farStr}`;
}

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
  heading = INITIAL_SPAWN_HEADING;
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
  private steeringAxis = new THREE.Vector3(0, 1, 0);
  private steeringSpinQuat = new THREE.Quaternion();
  private wheels: THREE.Object3D[] = [];
  private frontWheelSteerPivots: THREE.Group[] = [];
  private headlightBulbMats: THREE.MeshStandardMaterial[] = [];
  private taillightMats: THREE.MeshStandardMaterial[] = [];
  private glassMat: THREE.MeshPhysicalMaterial | null = null;
  private glassUniforms = {
    uInsideFactor: { value: 1.0 },
    uHeadlightPower: { value: 1.0 },
    uTime: { value: 0.0 },
    uFrostMap: { value: null as THREE.Texture | null },
  };
  private dashClusterScreen!: THREE.Mesh;
  private dashboard = new DashboardTexture();
  private forceDashboardRefresh = false;

  // 副驾中控台迷你 Jellycat 姜饼人副驾搭档（开箱后解锁）
  private dashboardGingerbreadMount = new THREE.Group();
  private dashboardGingerbread: ReturnType<typeof createJellycatGingerbreadMan> | null = null;
  private dashboardGingerbreadUnlocked = false;

  // 午夜座舱层次补光（由 DynamicLightPool 统一托管，零直接 PointLight）与低位暖琥珀氛围灯带
  private cabinVirtualLight: VirtualPointLight | null = null;
  private readonly cabinLightLocalPos = new THREE.Vector3(-0.08, 0.94, -0.06);
  private readonly cabinLightWorldPos = new THREE.Vector3();
  private readonly isMobile: boolean;
  private ambientStripGroup = new THREE.Group();
  private ambientStripMat!: THREE.MeshStandardMaterial;

  // 真实 IES 双光束物理大灯 + 柔和体积寒雾光柱
  private mainSpotLight!: THREE.SpotLight;
  private spotTarget = new THREE.Object3D();
  private headlightHalos: THREE.Sprite[] = [];
  private headlightBeams: THREE.Mesh[] = [];
  private headlightBeamMat!: THREE.ShaderMaterial;
  private baseHeadlightBeamOpacity = 0.062;
  private baseHeadlightHaloOpacity = 0.52;
  private headlightNearMul = 1.0;
  private readonly frontBumperLocal = new THREE.Vector3(0, 0.64, -2.22);
  private readonly frontBumperWorld = new THREE.Vector3();
  private readonly haloLocalPositions = [
    new THREE.Vector3(-0.68, 0.64, -2.26),
    new THREE.Vector3(0.68, 0.64, -2.26),
  ];
  private readonly haloWorldTmp = new THREE.Vector3();
  private lastCamPos: THREE.Vector3 | null = null;
  private lastIsInsideCar = true;

  // 复用的世界空间大灯光束参数（供 atmosphere 照亮光柱内雪花，零每帧分配）
  private beamOriginLocal = new THREE.Vector3(0, 0.66, -2.18);
  private beamDirLocal = new THREE.Vector3(0, -0.03, -1).normalize();
  private beamQuatTmp = new THREE.Quaternion();
  private beamInfo = {
    origin: new THREE.Vector3(),
    direction: new THREE.Vector3(0, 0, -1),
    power: 1.0,
  };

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
    lightPool?: DynamicLightPool,
    isMobile = false,
  ) {
    this.onWiperSweep = callbacks?.onWiperSweep;
    this.isMobile = isMobile;
    this.carModel = carAsset;

    this.setupRealisticCarMaterialsAndNodes();
    this.setupClusterDisplay();
    this.buildCockpitLighting(lightPool);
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

    // 副驾中控台上方迷你姜饼人底座（默认隐藏，开箱解锁后贴实落于真皮台面，零悬空）
    const dashPlushX = 0.04;
    const dashPlushZ = -0.64;
    const dashPlushRotY = -0.35;
    const dashPlushScale = 0.175;
    const dashPlushY = this.computeDashboardPlushSeatY(
      dashPlushX,
      dashPlushZ,
      dashPlushRotY,
      dashPlushScale,
    );
    this.dashboardGingerbreadMount.name = 'dashboard_gingerbread_mount';
    this.dashboardGingerbreadMount.position.set(dashPlushX, dashPlushY, dashPlushZ);
    this.dashboardGingerbreadMount.rotation.order = 'YXZ';
    this.dashboardGingerbreadMount.rotation.y = dashPlushRotY;
    this.dashboardGingerbreadMount.visible = false;

    this.root.add(
      this.carModel,
      this.driverEyeAnchor,
      this.hoodEyeAnchor,
      this.dashboardGingerbreadMount,
    );
    this.root.position.copy(this.position);
    this.root.rotation.y = -this.heading;
    this.lastTrackPos.copy(this.position);

    scene.add(this.root);
    this.syncCabinLightPosition();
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

    // 编织碳纤维（克制清漆与环境光反射，避免方向盘 12 点钟方向出现高光过曝与泛光！）
    const carbonFiberMat = new THREE.MeshPhysicalMaterial({
      map: carbonTex.map,
      roughnessMap: carbonTex.roughnessMap,
      color: 0xffffff,
      metalness: 0.24,
      roughness: 0.42,
      clearcoat: 0.64,
      clearcoatRoughness: 0.22,
      envMapIntensity: 0.56,
    });

    // 深邃午夜炭黑真皮（压低环境光强度以体现封闭座舱的深沉质感，拒绝发白灰塑料！）
    const interiorLeatherMat = new THREE.MeshStandardMaterial({
      color: 0x15181f,
      roughness: 0.62,
      metalness: 0.04,
      envMapIntensity: 0.42,
    });

    // 豪华暗酒红超跑缝线真皮饰边
    const crimsonLeatherMat = new THREE.MeshStandardMaterial({
      color: 0x3a1216,
      roughness: 0.64,
      metalness: 0.05,
      envMapIntensity: 0.45,
    });

    // 深炭灰翻毛皮 Alcantara（低环境光反射，让 A 柱、顶棚与门板保持深邃午夜轮廓）
    const alcantaraMat = new THREE.MeshStandardMaterial({
      color: 0x161920,
      roughness: 0.9,
      metalness: 0.02,
      envMapIntensity: 0.35,
    });

    // 植绒深炭黑地毯（修复原先惨白 Carpet [0.8,0.8,0.8]！）
    const carpetMat = new THREE.MeshStandardMaterial({
      color: 0x101217,
      roughness: 0.96,
      metalness: 0.0,
      envMapIntensity: 0.3,
    });

    // 车内低调拉丝钛灰金属（替代过亮发白的 metal_gray）
    const interiorTitaniumMat = new THREE.MeshStandardMaterial({
      color: 0x3e4550,
      metalness: 0.78,
      roughness: 0.36,
      envMapIntensity: 0.65,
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

    // 极通透曲面汽车玻璃（车内视角：四角细霜微晶 + 前挡下沿极微暖琥珀仪表台倒影；车外视角：深色高光贴膜玻璃）
    this.glassUniforms.uFrostMap.value = createWindshieldFrostTexture();
    this.glassMat = new THREE.MeshPhysicalMaterial({
      color: 0xc8ddf2,
      metalness: 0.08,
      roughness: 0.04,
      clearcoat: 1.0,
      transparent: true,
      opacity: 0.06,
      depthWrite: false,
      envMapIntensity: 0.42,
    });
    this.glassMat.onBeforeCompile = (shader) => {
      shader.uniforms.uInsideFactor = this.glassUniforms.uInsideFactor;
      shader.uniforms.uHeadlightPower = this.glassUniforms.uHeadlightPower;
      shader.uniforms.uTime = this.glassUniforms.uTime;
      shader.uniforms.uFrostMap = this.glassUniforms.uFrostMap;

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          attribute vec3 aWindshieldData;
          varying vec3 vWsData;
          varying vec3 vWsToCam;`,
        )
        .replace(
          '#include <worldpos_vertex>',
          `#include <worldpos_vertex>
          vWsData = aWindshieldData;
          vec4 wsWorldPos = modelMatrix * vec4(transformed, 1.0);
          vWsToCam = cameraPosition - wsWorldPos.xyz;`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform float uInsideFactor;
          uniform float uHeadlightPower;
          uniform float uTime;
          uniform sampler2D uFrostMap;
          varying vec3 vWsData;
          varying vec3 vWsToCam;`,
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          float wsMask = smoothstep(0.75, 0.98, vWsData.z) * uInsideFactor;
          vec2 wuv = vWsData.xy;
          float edgeX = abs(wuv.x);
          float edgeY = abs(wuv.y);
          float e2x = edgeX * edgeX;
          float e2y = edgeY * edgeY;
          float perim = pow(max(e2x * e2x + e2y * e2y, 1e-6), 0.25);

          vec2 frostUv = wuv * vec2(1.42, 0.94) + 0.5;
          vec3 frostSample1 = texture2D(uFrostMap, frostUv * 1.35).rgb;
          vec3 frostSample2 = texture2D(uFrostMap, frostUv * 3.05 + vec2(0.37, 0.61)).rgb;
          float crystalNoise = frostSample1.r * 0.65 + frostSample2.r * 0.35;
          float microFacet = frostSample2.g;
          float hazeVar = frostSample1.b;

          // 中央 78% 保持绝对清澈通透，仅极周边与四角自然蔓延冷调冰霜
          float edgeCreep = smoothstep(0.79, 1.03, perim + (crystalNoise - 0.5) * 0.14);
          float cornerCreep = smoothstep(0.56, 0.94, edgeX * edgeY) * (0.45 + 0.55 * crystalNoise);
          float clearDriverZone = smoothstep(0.52, 0.80, length((wuv - vec2(-0.28, 0.02)) * vec2(0.88, 1.08)));
          float wsFrostAmount = clamp((edgeCreep * 0.80 + cornerCreep * 0.66) * clearDriverZone * (0.55 + 0.45 * hazeVar), 0.0, 1.0) * wsMask;

          // 视角相关细微冰晶微闪（平滑正弦 + 严格防 NaN）
          vec3 wsViewDir = vWsToCam / max(length(vWsToCam), 1e-4);
          vec2 glintCell = floor(frostUv * 240.0);
          float cellHash = fract(sin(dot(glintCell, vec2(127.1, 311.7))) * 43758.5453);
          float sparkleWave = 0.5 + 0.5 * sin(cellHash * 6.28318 + dot(wsViewDir, vec3(13.5, 18.2, 10.7)) + uTime * 0.35);
          float wsCrystalGlint = microFacet * pow(max(sparkleWave, 1e-4), 15.0) * wsFrostAmount * (0.35 + 0.45 * uHeadlightPower);

          // 倾斜前挡下沿极淡暖琥珀仪表台与微弱冷蓝表盘倒影
          float dashBand = smoothstep(-0.46, -0.96, wuv.y);
          float gx = (wuv.x + 0.46) * 2.8;
          float sx = (wuv.x - 0.36) * 2.4;
          float gaugeGlow = exp(-(gx * gx));
          float stripGlow = exp(-(sx * sx)) * 0.65;
          float ridgeGlow = 0.26 * (1.0 - smoothstep(0.66, 1.0, edgeX));
          float wsDashRefl = dashBand * (gaugeGlow * 0.62 + stripGlow * 0.44 + ridgeGlow) * wsMask;
          float wsGaugeRefl = dashBand * gaugeGlow * wsMask;

          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.64, 0.78, 0.94), wsFrostAmount * 0.68);`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
          roughnessFactor = mix(roughnessFactor, 0.64, wsFrostAmount * 0.85);`,
        )
        .replace(
          '#include <opaque_fragment>',
          `vec3 frostAmbient = vec3(0.32, 0.44, 0.62) * wsFrostAmount * 0.46 + vec3(0.86, 0.94, 1.0) * wsCrystalGlint * 0.62;
          vec3 dashReflection = vec3(0.95, 0.54, 0.22) * wsDashRefl * 0.16 + vec3(0.42, 0.74, 1.0) * wsGaugeRefl * 0.055;
          outgoingLight += frostAmbient + dashReflection;
          diffuseColor.a = clamp(diffuseColor.a + wsFrostAmount * 0.33 + wsDashRefl * 0.08, 0.0, 0.74);
          #include <opaque_fragment>`,
        );
    };
    this.glassMat.customProgramCacheKey = () => 'ferrari-windshield-frost-v1';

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

    // 先更新模型矩阵以便精确标注挡风玻璃内表面归一化坐标属性
    this.carModel.updateMatrixWorld(true);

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
        this.tagWindshieldAttributes(obj);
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
   * 为玻璃网格写入 `aWindshieldData = (u, v, mask)` 顶点属性：
   * 仅精准命中前挡风玻璃内表面（自动排除车灯罩、侧窗、后机盖玻璃与表盘罩），
   * 并按实际梯形高度分带归一化 u/v ∈ [-1, 1]，确保四角冰霜严丝合缝贴合 A 柱与上下檐！
   */
  private tagWindshieldAttributes(mesh: THREE.Mesh): void {
    const geo = mesh.geometry;
    const posAttr = geo.attributes.position;
    const norAttr = geo.attributes.normal;
    const data = new Float32Array((posAttr ? posAttr.count : 0) * 3);
    if (!posAttr || !norAttr) {
      geo.setAttribute('aWindshieldData', new THREE.BufferAttribute(data, 3));
      return;
    }

    const carInv = this.carModel.matrixWorld.clone().invert();
    const toCar = carInv.multiply(mesh.matrixWorld);
    const normToCar = new THREE.Matrix3().getNormalMatrix(toCar);
    const vPos = new THREE.Vector3();
    const vNor = new THREE.Vector3();

    const hits: Array<{ idx: number; x: number; y: number }> = [];
    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < posAttr.count; i++) {
      vPos.fromBufferAttribute(posAttr, i).applyMatrix4(toCar);
      vNor.fromBufferAttribute(norAttr, i).applyMatrix3(normToCar).normalize();

      // 仅匹配前挡风玻璃内壁（法线朝向座舱内下后方 ny < -0.48, nz > 0.22，完美避开表盘立面玻璃 ny > 0）
      if (vPos.z > -1.28 && vPos.z < -0.18 && vPos.y > 0.82 && vNor.y < -0.48 && vNor.z > 0.22) {
        hits.push({ idx: i, x: vPos.x, y: vPos.y });
        if (vPos.y < minY) minY = vPos.y;
        if (vPos.y > maxY) maxY = vPos.y;
      }
    }

    if (hits.length > 0 && maxY - minY > 0.05) {
      const bands = 10;
      const bandMinX = new Array<number>(bands).fill(Infinity);
      const bandMaxX = new Array<number>(bands).fill(-Infinity);
      const spanY = maxY - minY;

      for (const h of hits) {
        const b = Math.min(bands - 1, Math.max(0, Math.floor(((h.y - minY) / spanY) * bands)));
        if (h.x < bandMinX[b]) bandMinX[b] = h.x;
        if (h.x > bandMaxX[b]) bandMaxX[b] = h.x;
      }

      // 填补潜在空高度带，保证宽度归一化连续平滑
      for (let b = 0; b < bands; b++) {
        if (!Number.isFinite(bandMinX[b])) {
          const fallback = b > 0 && Number.isFinite(bandMinX[b - 1]) ? b - 1 : -1;
          bandMinX[b] = fallback >= 0 ? bandMinX[fallback] : -0.68;
          bandMaxX[b] = fallback >= 0 ? bandMaxX[fallback] : 0.68;
        }
      }
      for (let b = bands - 2; b >= 0; b--) {
        if (bandMaxX[b] - bandMinX[b] < 0.1) {
          bandMinX[b] = bandMinX[b + 1];
          bandMaxX[b] = bandMaxX[b + 1];
        }
      }

      for (const h of hits) {
        const v01 = THREE.MathUtils.clamp((h.y - minY) / spanY, 0, 1);
        const fBand = v01 * (bands - 1);
        const b0 = Math.floor(fBand);
        const b1 = Math.min(bands - 1, b0 + 1);
        const frac = fBand - b0;
        const loX = THREE.MathUtils.lerp(bandMinX[b0], bandMinX[b1], frac);
        const hiX = THREE.MathUtils.lerp(bandMaxX[b0], bandMaxX[b1], frac);
        const u01 = THREE.MathUtils.clamp((h.x - loX) / Math.max(0.1, hiX - loX), 0, 1);

        const o = h.idx * 3;
        data[o] = u01 * 2 - 1;
        data[o + 1] = v01 * 2 - 1;
        data[o + 2] = 1.0;
      }
    }

    geo.setAttribute('aWindshieldData', new THREE.BufferAttribute(data, 3));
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
    this.dashClusterScreen.userData.skipGTAO = true;
    this.root.add(this.dashClusterScreen);
  }

  /**
   * 午夜座舱层次光照：单一虚拟座舱补光接入 DynamicLightPool（仅舱内驾驶时启用，零额外常驻 PointLight）
   * + 贴合下仪表台缝隙的 OEM 纤细暖琥珀氛围灯线
   */
  private buildCockpitLighting(lightPool?: DynamicLightPool): void {
    if (lightPool) {
      this.cabinVirtualLight = lightPool.register({
        id: 'car_cabin_bounce',
        position: this.cabinLightWorldPos.clone(),
        color: 0xffdca8,
        intensity: 0.34,
        distance: 2.5,
        decay: 1.5,
        priority: 12,
        enabled: true,
      });
    }

    // 超纤细 OEM 级嵌入式暖琥珀氛围光导缝线（半径 1.0mm，深嵌下仪表台折缝 -9mm，柔和内敛绝非浮空橘管）
    this.ambientStripMat = new THREE.MeshStandardMaterial({
      color: 0x1e0e06,
      emissive: new THREE.Color('#c96a22'),
      emissiveIntensity: 0.22,
      roughness: 0.4,
      metalness: 0.05,
    });

    const passengerCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.16, 0.752, -0.523),
      new THREE.Vector3(0.26, 0.757, -0.567),
      new THREE.Vector3(0.42, 0.759, -0.572),
      new THREE.Vector3(0.58, 0.757, -0.571),
      new THREE.Vector3(0.64, 0.754, -0.551),
    ]);
    const passengerStrip = new THREE.Mesh(
      new THREE.TubeGeometry(passengerCurve, 24, 0.0010, 6, false),
      this.ambientStripMat,
    );
    passengerStrip.castShadow = false;
    passengerStrip.receiveShadow = false;
    passengerStrip.userData.skipGTAO = true;

    this.ambientStripGroup.add(passengerStrip);
    this.root.add(this.ambientStripGroup);
  }

  private buildHeadlights(): void {
    // 真实汽车 IES 双光束投影大灯（SpotLight.map 呈现 Forza 级左右双核心 + 物理近距衰减 1.72，远看 10–50m 亮丽深邃，近距 3–4m 绝不把姜饼人或木屋冲白！）
    this.mainSpotLight = new THREE.SpotLight(0xffe6be, 134, 78, Math.PI / 3.3, 0.48, 1.72);
    this.mainSpotLight.map = createHeadlightIESTexture();
    this.mainSpotLight.position.set(0, 0.78, -2.05);
    // 始终保持 castShadow = true 固定不变，杜绝运行期着色器重编译；移动端使用 512x512 降低 4 倍阴影填充开销
    this.mainSpotLight.castShadow = true;
    const headlightShadowSize = this.isMobile ? 512 : 1024;
    this.mainSpotLight.shadow.mapSize.set(headlightShadowSize, headlightShadowSize);
    this.mainSpotLight.shadow.camera.near = 1.4;
    this.mainSpotLight.shadow.camera.far = 82;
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

    // 极克制的双光束体积寒雾光柱（Fresnel 柔边 + 近端淡入 + 轴向柔和衰减，无硬边、无 fragment discard、不冲白木屋）
    const beamLength = 18.0;
    const beamGeo = new THREE.CylinderGeometry(
      0.22,
      2.85,
      beamLength,
      this.isMobile ? 16 : 28,
      this.isMobile ? 4 : 8,
      true,
    );
    // 将窄端（uv.y = 1）置于原点并向前沿 -Z 延伸 18m
    beamGeo.translate(0, -beamLength * 0.5, 0);
    beamGeo.rotateX(Math.PI * 0.5);

    this.headlightBeamMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.FrontSide,
      fog: false,
      uniforms: {
        uOpacity: { value: 0.062 },
        uTime: { value: 0.0 },
      },
      vertexShader: /* glsl */ `
        uniform float uOpacity;
        varying vec2 vUv;
        varying vec3 vNormalView;
        varying vec3 vViewPos;
        void main() {
          vUv = uv;
          vNormalView = normalize(normalMatrix * normal);
          vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
          vViewPos = -mvPosition.xyz;
          if (uOpacity <= 0.001) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
          gl_Position = projectionMatrix * mvPosition;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        uniform float uTime;
        varying vec2 vUv;
        varying vec3 vNormalView;
        varying vec3 vViewPos;

        void main() {
          // t = 0 位于大灯口，t = 1 位于 18m 远处末端
          float t = clamp(1.0 - vUv.y, 0.0, 1.0);

          // 视角 Fresnel 柔边衰减（严格防零幂 NaN），彻底消除圆锥几何边界线
          vec3 N = vNormalView / max(length(vNormalView), 1e-4);
          vec3 V = vViewPos / max(length(vViewPos), 1e-4);
          float ndotv = clamp(abs(dot(N, V)), 0.0, 1.0);
          float fresnel = pow(max(ndotv, 1e-4), 2.2) * smoothstep(0.0, 0.04, ndotv);

          // 近端柔和淡入 + 轴向物理散射衰减
          float nearFade = smoothstep(0.0, 0.16, t);
          float invT = clamp(1.0 - t, 0.0, 1.0);
          float farFade = pow(max(invT, 1e-4), 1.9) * smoothstep(0.0, 0.04, invT);

          // 相机极近距离时保护性淡出，避免贴脸闪白
          float camFade = smoothstep(0.9, 3.0, length(vViewPos));

          // 细微流动冬夜冷雾肌理
          float mist = 0.88 + 0.12 * sin(vUv.x * 18.8495 + t * 5.0 - uTime * 0.85) * cos(t * 9.0 + uTime * 0.45);

          float alpha = max(0.0, uOpacity * fresnel * nearFade * farFade * camFade * mist);

          vec3 nearCol = vec3(1.0, 0.90, 0.72);
          vec3 farCol = vec3(0.84, 0.91, 1.0);
          vec3 col = mix(nearCol, farCol, t * 0.35);
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });

    for (const side of [-0.68, 0.68]) {
      const cone = new THREE.Mesh(beamGeo, this.headlightBeamMat);
      cone.position.set(side, 0.62, -2.18);
      cone.rotation.x = -0.032;
      cone.renderOrder = 2;
      cone.castShadow = false;
      cone.receiveShadow = false;
      cone.userData.skipGTAO = true;
      this.root.add(cone);
      this.headlightBeams.push(cone);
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
    applyCappedPointsShader(sprayMat, this.isMobile ? 34 : 52, 0.75, 1.75);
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
    applyCappedPointsShader(exhaustMat, this.isMobile ? 26 : 42, 0.65, 1.55);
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

  setShadowsEnabled(_enabled: boolean): void {
    // 保持 mainSpotLight.castShadow 恒定为 true，严禁运行期切换 castShadow 触发着色器重编译
  }

  /**
   * 保持车灯 castShadow 永久固定为 true，绝不在运行期切换 NUM_SPOT_LIGHT_SHADOWS 导致着色器重编译卡顿！
   */
  setHeadlightShadowsEnabled(_enabled: boolean): void {
    // intentionally fixed true
  }

  syncCabinLightPosition(): void {
    if (!this.cabinVirtualLight) return;
    this.root.updateMatrixWorld(false);
    this.cabinLightWorldPos.copy(this.cabinLightLocalPos).applyMatrix4(this.root.matrixWorld);
    this.cabinVirtualLight.position.copy(this.cabinLightWorldPos);
  }

  /**
   * 在初始化阶段（carModel 处于本地原点）向下射线探测中控台真皮台面高度，
   * 取中心与左右脚掌落点的最低高度再微嵌 4mm，确保双脚严丝合缝贴实仪表台、绝不悬空漏雪。
   */
  private computeDashboardPlushSeatY(
    x: number,
    z: number,
    rotY: number,
    scale: number,
  ): number {
    const fallbackY = 0.828;
    const targets: THREE.Mesh[] = [];
    this.carModel.updateMatrixWorld(true);
    this.carModel.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.material !== this.glassMat) {
        targets.push(obj);
      }
    });
    if (targets.length === 0) return fallbackY;

    const raycaster = new THREE.Raycaster();
    const down = new THREE.Vector3(0, -1, 0);
    const origin = new THREE.Vector3();
    const cosR = Math.cos(rotY);
    const sinR = Math.sin(rotY);
    const footSamples: Array<[number, number]> = [
      [0, 0],
      [-0.114 * scale, 0.022 * scale],
      [0.114 * scale, 0.022 * scale],
      [0, 0.08 * scale],
    ];

    let minDashY = Infinity;
    for (const [lx, lz] of footSamples) {
      const sx = x + lx * cosR + lz * sinR;
      const sz = z - lx * sinR + lz * cosR;
      origin.set(sx, 1.05, sz);
      raycaster.set(origin, down);
      const hits = raycaster.intersectObjects(targets, false);
      for (const hit of hits) {
        if (hit.point.y >= 0.76 && hit.point.y <= 0.92) {
          if (hit.point.y < minDashY) minDashY = hit.point.y;
          break;
        }
      }
    }

    if (!Number.isFinite(minDashY)) return fallbackY;
    return THREE.MathUtils.clamp(minDashY - 0.004, 0.815, 0.855);
  }

  /**
   * 拆开神秘圣诞礼盒后，在法拉利副驾中控台上方安放一只迷你 Jellycat 姜饼人玩偶！
   */
  unlockDashboardGingerbread(): void {
    if (!this.dashboardGingerbread) {
      const plushie = createJellycatGingerbreadMan(0.175);
      plushie.group.traverse((obj: THREE.Object3D) => {
        if (obj instanceof THREE.Mesh) {
          obj.castShadow = false;
          obj.userData.skipGTAO = true;
        }
      });
      this.dashboardGingerbreadMount.add(plushie.group);
      this.dashboardGingerbread = plushie;
    }
    this.dashboardGingerbreadUnlocked = true;
    this.dashboardGingerbreadMount.visible = this.carModel.visible;
  }

  setHeadlightShadowMapSize(size: number): void {
    const clamped = Math.max(256, Math.min(2048, Math.round(size)));
    if (this.mainSpotLight.shadow.mapSize.x === clamped && this.mainSpotLight.shadow.mapSize.y === clamped) {
      return;
    }
    this.mainSpotLight.shadow.mapSize.set(clamped, clamped);
    if (this.mainSpotLight.shadow.map) {
      this.mainSpotLight.shadow.map.dispose();
      this.mainSpotLight.shadow.map = null;
    }
  }

  cycleHeadlight(): HeadlightMode {
    if (this.headlightMode === 'high') this.headlightMode = 'low';
    else if (this.headlightMode === 'low') this.headlightMode = 'off';
    else this.headlightMode = 'high';
    this.applyHeadlightState();
    return this.headlightMode;
  }

  private applyHeadlightState(): void {
    this.mainSpotLight.penumbra = 0.48;
    this.mainSpotLight.decay = 1.72;
    if (this.headlightMode === 'high') {
      this.mainSpotLight.intensity = 134;
      this.mainSpotLight.distance = 78;
      this.mainSpotLight.angle = Math.PI / 3.3;
      for (const m of this.headlightBulbMats) m.emissiveIntensity = 2.8;
      this.baseHeadlightHaloOpacity = 0.52;
      this.baseHeadlightBeamOpacity = 0.062;
      for (const b of this.headlightBeams) {
        b.scale.set(1.0, 1.0, 1.0);
      }
      this.glassUniforms.uHeadlightPower.value = 1.0;
    } else if (this.headlightMode === 'low') {
      this.mainSpotLight.intensity = 76;
      this.mainSpotLight.distance = 56;
      this.mainSpotLight.angle = Math.PI / 4.2;
      for (const m of this.headlightBulbMats) m.emissiveIntensity = 1.5;
      this.baseHeadlightHaloOpacity = 0.42;
      this.baseHeadlightBeamOpacity = 0.03;
      for (const b of this.headlightBeams) {
        b.scale.set(0.86, 0.86, 0.72);
      }
      this.glassUniforms.uHeadlightPower.value = 0.5;
    } else {
      this.mainSpotLight.intensity = 0;
      for (const m of this.headlightBulbMats) m.emissiveIntensity = 0.05;
      this.baseHeadlightHaloOpacity = 0;
      this.baseHeadlightBeamOpacity = 0;
      this.glassUniforms.uHeadlightPower.value = 0.0;
    }

    if (this.lastCamPos) {
      this.updateHeadlightNearCameraFade(this.lastCamPos, this.lastIsInsideCar);
    } else {
      const active = this.headlightMode !== 'off' && this.headlightNearMul >= 0.02;
      this.headlightBeamMat.uniforms.uOpacity.value = active
        ? this.baseHeadlightBeamOpacity * this.headlightNearMul
        : 0;
      for (const h of this.headlightHalos) {
        h.visible = active;
        (h.material as THREE.SpriteMaterial).opacity = active
          ? this.baseHeadlightHaloOpacity * this.headlightNearMul
          : 0;
      }
      for (const b of this.headlightBeams) {
        b.visible = active;
      }
    }
  }

  /**
   * 步行或外部自由镜头靠近法拉利车头（< 3.4m）时平滑淡出大灯光晕精灵与体积光柱锥，
   * 彻底杜绝走近车灯时全屏半透明叠加过绘导致的移动端掉帧（车内驾驶视角保持完整光束）。
   */
  updateHeadlightNearCameraFade(cameraPos: THREE.Vector3, isPlayerInsideCar: boolean): void {
    this.lastCamPos = cameraPos;
    this.lastIsInsideCar = isPlayerInsideCar;

    if (this.headlightMode === 'off') {
      this.headlightNearMul = 0;
      this.headlightBeamMat.uniforms.uOpacity.value = 0;
      for (let i = 0; i < this.headlightHalos.length; i++) {
        this.headlightHalos[i].visible = false;
      }
      for (let i = 0; i < this.headlightBeams.length; i++) {
        this.headlightBeams[i].visible = false;
      }
      return;
    }

    if (isPlayerInsideCar) {
      this.headlightNearMul = 1.0;
      this.headlightBeamMat.uniforms.uOpacity.value = this.baseHeadlightBeamOpacity;
      for (let i = 0; i < this.headlightBeams.length; i++) {
        this.headlightBeams[i].visible = true;
      }
      for (let i = 0; i < this.headlightHalos.length; i++) {
        const h = this.headlightHalos[i];
        h.visible = true;
        h.scale.set(1.5, 1.15, 1);
        (h.material as THREE.SpriteMaterial).opacity = this.baseHeadlightHaloOpacity;
      }
      return;
    }

    this.root.updateMatrixWorld(false);
    this.frontBumperWorld.copy(this.frontBumperLocal).applyMatrix4(this.root.matrixWorld);
    const camDistToFrontBumper = cameraPos.distanceTo(this.frontBumperWorld);

    this.haloWorldTmp.copy(this.haloLocalPositions[0]).applyMatrix4(this.root.matrixWorld);
    const distL = cameraPos.distanceTo(this.haloWorldTmp);
    this.haloWorldTmp.copy(this.haloLocalPositions[1]).applyMatrix4(this.root.matrixWorld);
    const distR = cameraPos.distanceTo(this.haloWorldTmp);

    const minFrontDist = Math.min(camDistToFrontBumper, distL, distR);
    const nearMul = THREE.MathUtils.smoothstep(minFrontDist, 1.2, 3.4);
    this.headlightNearMul = nearMul;

    if (nearMul < 0.02) {
      this.headlightBeamMat.uniforms.uOpacity.value = 0;
      for (let i = 0; i < this.headlightBeams.length; i++) {
        this.headlightBeams[i].visible = false;
      }
      for (let i = 0; i < this.headlightHalos.length; i++) {
        this.headlightHalos[i].visible = false;
      }
      return;
    }

    this.headlightBeamMat.uniforms.uOpacity.value = this.baseHeadlightBeamOpacity * nearMul;
    for (let i = 0; i < this.headlightBeams.length; i++) {
      this.headlightBeams[i].visible = true;
    }

    for (let i = 0; i < this.headlightHalos.length; i++) {
      const h = this.headlightHalos[i];
      const hDist = i === 0 ? distL : distR;
      const haloMul = THREE.MathUtils.smoothstep(hDist, 1.2, 3.4);
      if (haloMul < 0.02) {
        h.visible = false;
      } else {
        h.visible = true;
        const scaleClamp = hDist < 3.4 ? Math.max(0.42, hDist / 3.4) : 1.0;
        h.scale.set(1.5 * scaleClamp, 1.15 * scaleClamp, 1);
        (h.material as THREE.SpriteMaterial).opacity = this.baseHeadlightHaloOpacity * haloMul;
      }
    }
  }

  /**
   * 导出世界空间前大灯光束原点、归一化前向方向与功率（供雪花粒子在光柱内产生暖金散射！）
   */
  getHeadlightBeamInfo(): { origin: THREE.Vector3; direction: THREE.Vector3; power: number } {
    this.root.updateMatrixWorld(false);
    this.beamInfo.origin.copy(this.beamOriginLocal).applyMatrix4(this.root.matrixWorld);
    this.root.getWorldQuaternion(this.beamQuatTmp);
    this.beamInfo.direction.copy(this.beamDirLocal).applyQuaternion(this.beamQuatTmp).normalize();
    this.beamInfo.power =
      this.headlightMode === 'high' ? 1.0 : this.headlightMode === 'low' ? 0.5 : 0.0;
    return this.beamInfo;
  }

  setCockpitVisible(showCockpit: boolean, isPlayerInside: boolean): void {
    const insideCockpit = isPlayerInside && showCockpit;
    const wasDashVisible = this.dashClusterScreen.visible;
    const showCarInterior = !isPlayerInside || showCockpit;
    this.carModel.visible = showCarInterior;
    this.dashClusterScreen.visible = insideCockpit;
    this.ambientStripGroup.visible = showCarInterior;
    this.dashboardGingerbreadMount.visible = this.dashboardGingerbreadUnlocked && showCarInterior;
    if (insideCockpit && !wasDashVisible) {
      this.forceDashboardRefresh = true;
    }

    // 虚拟座舱补光仅在驾驶舱第一人称视角启用，退出舱内时释放 DynamicLightPool 槽位给场景灯光
    if (this.cabinVirtualLight) {
      this.cabinVirtualLight.enabled = insideCockpit;
      this.cabinVirtualLight.intensity = insideCockpit ? 0.34 : 0.0;
    }
    if (this.ambientStripMat) {
      this.ambientStripMat.emissiveIntensity = insideCockpit ? 0.22 : 0.08;
    }

    this.glassUniforms.uInsideFactor.value = insideCockpit ? 1.0 : 0.0;
    if (this.glassMat) {
      this.glassMat.color.setHex(isPlayerInside ? 0xc8ddf2 : 0x1e2b3a);
      this.glassMat.opacity = isPlayerInside ? 0.06 : 0.38;
      this.glassMat.envMapIntensity = isPlayerInside ? 0.42 : 1.55;
    }
  }

  resetToSquare(): void {
    this.position.set(CAR_SPAWN.x, getTerrainHeight(CAR_SPAWN.x, CAR_SPAWN.z), CAR_SPAWN.z);
    this.heading = INITIAL_SPAWN_HEADING;
    this.vx = 0;
    this.vz = 0;
    this.forwardSpeed = 0;
    this.lateralSpeed = 0;
    this.steerAngle = 0;
    this.root.position.copy(this.position);
    this.root.rotation.set(0, -this.heading, 0);
    this.syncCabinLightPosition();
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
    clockText = '23:40',
    cameraPos?: THREE.Vector3,
    isPlayerInsideCar = true,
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
    this.syncCabinLightPosition();

    // ✅ 修复方向盘左右方向：局部 +Y 沿转向柱指向车头前方，正角度为顺时针向右打方向！
    if (this.steeringWheel) {
      this.steeringSpinQuat.setFromAxisAngle(this.steeringAxis, this.steerAngle * 1.45);
      this.steeringWheel.quaternion.copy(this.steeringBaseQuat).multiply(this.steeringSpinQuat);
    }

    // ✅ 中控台迷你 Jellycat 姜饼人稳稳贴合仪表台轻快摇摆 + 过弯可爱惯性微倾（不离地蹦跳）
    if (this.dashboardGingerbread && this.dashboardGingerbreadMount.visible) {
      this.dashboardGingerbread.animate(elapsed, false);
      this.dashboardGingerbreadMount.rotation.z = this.steerAngle * 0.16;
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

    if (this.dashClusterScreen.visible) {
      this.dashboard.update(
        this.forwardSpeed * 3.6,
        this.surface,
        this.headlightMode,
        this.wiperOn,
        radioLabel,
        elapsed,
        this.forwardSpeed < -0.3,
        this.forceDashboardRefresh,
        clockText,
        true,
      );
      this.forceDashboardRefresh = false;
    }

    if (this.position.distanceTo(this.lastTrackPos) > 1.15) {
      this.stampTireTracks();
      this.lastTrackPos.copy(this.position);
    }

    this.glassUniforms.uTime.value = elapsed;
    this.headlightBeamMat.uniforms.uTime.value = elapsed;

    if (cameraPos) {
      this.updateHeadlightNearCameraFade(cameraPos, isPlayerInsideCar);
    }

    this.updateDynamicParticles(dt);
  }
}
