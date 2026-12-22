import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Reflector } from 'three/examples/jsm/objects/Reflector.js';
import type { QualityMode } from '../types';
import type { LoadedAssets, PhotoPBRSet } from './assets';
import {
  CABIN_POS,
  CollisionWorld,
  LAKE_CENTER,
  LAKE_RX,
  LAKE_RZ,
  PIER_BOUNDS,
  WORLD_SIZE,
  getRoadNetwork,
  getTerrainHeight,
  isInsideCabin,
  isOnFrozenLake,
  lakeNormalizedDist,
} from './terrain';
import { createContactShadowTexture, createGlowTexture, createSoftMistTexture } from './textures';
import {
  addSnowDustingToMaterial,
  createProceduralAsphaltMaterial,
  createProceduralBarkMaterial,
  createProceduralSnowMaterial,
  createProceduralStoneMaterial,
  createVolumetricBeamMaterial,
  createVolumetricFlameMaterial,
  enhanceFrozenLakeMaterial,
  enhanceWindFoliageMaterial,
} from './shaders';

interface AnimatedFlame {
  light?: THREE.PointLight;
  baseIntensity?: number;
  sparks?: {
    points: THREE.Points;
    positions: Float32Array;
    origin: THREE.Vector3;
    maxRise: number;
  };
}

interface SmokePlume {
  points: THREE.Points;
  positions: Float32Array;
  origin: THREE.Vector3;
  maxRise: number;
}

function makePhotoPBRMaterial(
  set: PhotoPBRSet,
  opts?: {
    color?: number;
    normalScale?: number;
    roughness?: number;
    metalness?: number;
    envMapIntensity?: number;
    aoMapIntensity?: number;
    transparent?: boolean;
  },
): THREE.MeshStandardMaterial {
  const ns = opts?.normalScale ?? 0.7;
  return new THREE.MeshStandardMaterial({
    color: opts?.color ?? 0xffffff,
    map: set.map,
    normalMap: set.normalMap,
    normalScale: new THREE.Vector2(ns, ns),
    aoMap: set.armMap,
    aoMapIntensity: opts?.aoMapIntensity ?? 0.85,
    roughnessMap: set.armMap,
    roughness: opts?.roughness ?? 1.0,
    metalnessMap: set.armMap,
    metalness: opts?.metalness ?? 0.04,
    envMapIntensity: opts?.envMapIntensity ?? 0.85,
    transparent: opts?.transparent ?? false,
  });
}

function ensureUv2(geo: THREE.BufferGeometry): void {
  const uv = geo.attributes.uv;
  if (uv && !geo.attributes.uv2) {
    geo.setAttribute('uv2', uv);
  }
}

/**
 * 有机雕塑感积雪坡顶生成器：
 * - 用高细分 BoxGeometry 配合确定性多频雪浪位移，在屋檐边缘塑出柔和波浪悬挑与微鼓风蚀雪脊，彻底消除直尺硬边！
 * - eaveSide: -1 表示左坡（-X 为外屋檐，+X 为屋脊）；+1 表示右坡（+X 为外屋檐，-X 为屋脊）
 */
function buildSculptedSnowRoofGeometry(
  slopeWidth: number,
  thickness: number,
  length: number,
  eaveSide: -1 | 1,
  seed: number,
): THREE.BufferGeometry {
  const geo = new THREE.BoxGeometry(slopeWidth, thickness, length, 10, 3, 22);
  const pos = geo.attributes.position;
  const halfW = Math.max(0.01, slopeWidth * 0.5);
  const halfH = Math.max(0.01, thickness * 0.5);
  const halfL = Math.max(0.01, length * 0.5);

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    let z = pos.getZ(i);

    const uSlope = (x * eaveSide) / halfW; // -1(屋脊) .. +1(外屋檐)
    const vLen = z / halfL; // -1 .. +1
    const yNorm = y / halfH; // -1(底面) .. +1(顶面)

    const eaveMask = THREE.MathUtils.smoothstep(uSlope, 0.25, 1.0);
    const endMask = THREE.MathUtils.smoothstep(Math.abs(vLen), 0.78, 1.0);

    const w1 = Math.sin(z * 1.45 + seed * 3.17);
    const w2 = Math.cos(z * 2.95 - seed * 1.83) * 0.55;
    const w3 = Math.sin(z * 5.2 + x * 1.8 + seed * 5.4) * 0.25;
    const wave = (w1 + w2 + w3) / 1.8;

    // 1) 屋檐自然波浪悬挑
    const overhang = eaveMask * (0.09 + 0.085 * (0.5 + 0.5 * wave));
    x += eaveSide * overhang;

    // 2) 顶面柔和风雪丘起伏 + 四周柔润倒角
    if (yNorm > -0.2) {
      const topFactor = THREE.MathUtils.clamp((yNorm + 0.2) / 1.2, 0, 1);
      const pillow = Math.sin(x * 1.6 + seed) * Math.cos(z * 1.15 - seed * 0.7) * 0.045;
      const eaveLip = eaveMask * (0.045 + 0.045 * wave);
      const edgeBevel = eaveMask * eaveMask * 0.055 + endMask * endMask * 0.065;
      y += topFactor * (pillow + eaveLip - edgeBevel);
    }

    // 3) 屋檐下沿厚雪垂唇（圆润包覆木封檐并衔接冰棱）
    if (yNorm < 0.2) {
      const botFactor = THREE.MathUtils.clamp((0.2 - yNorm) / 1.2, 0, 1);
      const droop = eaveMask * eaveMask * (0.065 + 0.055 * (0.5 + 0.5 * Math.sin(z * 2.1 + seed * 2.3)));
      y -= botFactor * droop;
    }

    // 4) 前后山墙端面边缘轻微自然波动
    z += Math.sign(z || 1) * endMask * 0.035 * Math.sin(x * 2.4 + seed * 4.1);

    pos.setXYZ(i, x, y, z);
  }

  pos.needsUpdate = true;
  geo.computeVertexNormals();
  ensureUv2(geo);
  return geo;
}

/**
 * 门廊小雨棚积雪雕塑顶（前后沿自然波浪垂雪）
 */
function buildSculptedCanopySnowGeometry(width: number, thickness: number, depth: number, seed: number): THREE.BufferGeometry {
  const geo = new THREE.BoxGeometry(width, thickness, depth, 12, 2, 8);
  const pos = geo.attributes.position;
  const halfW = Math.max(0.01, width * 0.5);
  const halfH = Math.max(0.01, thickness * 0.5);
  const halfD = Math.max(0.01, depth * 0.5);

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    let z = pos.getZ(i);

    const uX = x / halfW;
    const vZ = z / halfD; // +1 为前檐
    const yNorm = y / halfH;

    const frontMask = THREE.MathUtils.smoothstep(vZ, 0.2, 1.0);
    const sideMask = THREE.MathUtils.smoothstep(Math.abs(uX), 0.72, 1.0);
    const wave = Math.sin(x * 3.1 + seed * 2.7) * 0.6 + Math.cos(x * 6.4 - seed) * 0.4;

    z += frontMask * (0.045 + 0.04 * (0.5 + 0.5 * wave));
    if (yNorm > 0) {
      y += 0.03 * Math.cos(uX * 1.4) - (frontMask * frontMask * 0.03 + sideMask * sideMask * 0.035);
    } else {
      y -= frontMask * frontMask * (0.035 + 0.025 * (0.5 + 0.5 * wave));
    }
    pos.setXYZ(i, x, y, z);
  }

  pos.needsUpdate = true;
  geo.computeVertexNormals();
  ensureUv2(geo);
  return geo;
}

/**
 * SpeedTree 工业级写实雪松树冠生成器（零 NaN 根治版）：
 * - 修复浮点误差导致的 Math.pow(负极小值, 1.8) -> NaN 问题，彻底消除 computeBoundingSphere NaN 报错！
 * - 支持多种层数、枝展与起枝高度，生成挺拔高山云杉、丰满覆雪冷杉、低矮灌木幼松三种自然树形！
 */
function buildPhotorealSpruceCrownGeometry(
  tiers: number,
  branchesPerTierBase: number,
  baseY: number,
  topY: number,
  maxRadius: number,
  droopStrength = 0.24,
  seedOffset = 0,
): THREE.BufferGeometry {
  const cards: THREE.BufferGeometry[] = [];
  const goldenAngle = 2.39996323;
  let branchIdx = seedOffset;

  for (let t = 0; t < tiers; t++) {
    const f = Math.max(0, t / Math.max(1, tiers - 1)); // 0(树底) .. 1(树顶)
    const y = THREE.MathUtils.lerp(baseY, topY, Math.pow(f, 0.94));
    const tierCount = Math.max(3, Math.round(branchesPerTierBase * (1 - f * 0.55)));
    const bLen = THREE.MathUtils.lerp(maxRadius, maxRadius * 0.24, Math.pow(f, 0.85));
    const bWidth = bLen * 0.88;

    for (let k = 0; k < tierCount; k++) {
      branchIdx++;
      const angle = (k / tierCount) * Math.PI * 2 + t * goldenAngle + (branchIdx % 3) * 0.14;

      const card = new THREE.PlaneGeometry(bWidth, bLen, 2, 3);
      card.translate(0, bLen * 0.5, 0);
      const pos = card.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        const lx = pos.getX(i);
        const ly = pos.getY(i);
        // 严格钳制 uNorm >= 0，彻底杜绝浮点微负值传入 Math.pow 产生 NaN！
        const uNorm = Math.max(0, ly / Math.max(0.01, bLen));
        const droop = -Math.pow(uNorm, 1.8) * bLen * droopStrength - Math.abs(lx) * 0.14;
        pos.setZ(i, droop);
      }

      const tiltX = THREE.MathUtils.lerp(1.24, 0.7, f) + ((branchIdx % 5) - 2) * 0.04;
      const rollZ = ((branchIdx % 3) - 1) * 0.16;
      const mat = new THREE.Matrix4();
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(tiltX, angle, rollZ, 'YXZ'));
      const offsetR = Math.max(0.06, 0.24 * (1 - f));
      const p = new THREE.Vector3(
        Math.sin(angle) * offsetR,
        y + ((branchIdx % 3) - 1) * 0.11,
        Math.cos(angle) * offsetR,
      );
      mat.compose(p, q, new THREE.Vector3(1, 1, 1));
      card.applyMatrix4(mat);
      card.computeVertexNormals();
      cards.push(card);
    }
  }

  // 树顶竖直交叉两片雪松顶梢（自然嵌入顶部枝轮，彻底杜绝顶梢浮空脱节！）
  for (let s = 0; s < 2; s++) {
    const tip = new THREE.PlaneGeometry(maxRadius * 0.42, maxRadius * 0.58, 1, 2);
    tip.translate(0, topY - maxRadius * 0.06, 0);
    tip.rotateY((s * Math.PI) / 2);
    tip.computeVertexNormals();
    cards.push(tip);
  }

  const merged = mergeGeometries(cards, false);
  for (const c of cards) c.dispose();
  if (!merged) throw new Error('Failed to merge spruce foliage geometry');

  // 3A SpeedTree 核心技法：球形向外法线传输（Spherical Normal Transfer）
  const posAttr = merged.attributes.position;
  const norAttr = merged.attributes.normal;
  const midY = (baseY + topY) * 0.44;
  const tmpN = new THREE.Vector3();
  const sphereN = new THREE.Vector3();

  for (let i = 0; i < posAttr.count; i++) {
    let vx = posAttr.getX(i);
    let vy = posAttr.getY(i);
    let vz = posAttr.getZ(i);
    if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) {
      vx = 0;
      vy = midY;
      vz = 0;
      posAttr.setXYZ(i, vx, vy, vz);
    }
    sphereN.set(vx, (vy - midY) * 0.35 + 1.4, vz);
    if (sphereN.lengthSq() < 1e-5) sphereN.set(0, 1, 0);
    else sphereN.normalize();

    tmpN.set(norAttr.getX(i), norAttr.getY(i), norAttr.getZ(i));
    if (!Number.isFinite(tmpN.x) || tmpN.lengthSq() < 1e-5) tmpN.copy(sphereN);
    else tmpN.lerp(sphereN, 0.88).normalize();
    norAttr.setXYZ(i, tmpN.x, tmpN.y, tmpN.z);
  }
  posAttr.needsUpdate = true;
  norAttr.needsUpdate = true;
  merged.computeBoundingSphere();
  merged.computeBoundingBox();
  return merged;
}

export class TownWorld {
  group = new THREE.Group();
  collisions = new CollisionWorld();
  timeUniform = { value: 0 };

  private assets: LoadedAssets;
  private treeLights: { mesh: THREE.Mesh; baseColor: THREE.Color; phase: number }[] = [];
  private flames: AnimatedFlame[] = [];
  private steamParticles: { points: THREE.Points; positions: Float32Array; origin: THREE.Vector3 }[] = [];
  private smokePlumes: SmokePlume[] = [];
  private cabinDoorPivot!: THREE.Group;
  private cabinDoorOpen = 0;
  private celebrationBoost = 0;
  private cabinFireLight?: THREE.PointLight;
  private lakeReflector?: Reflector;
  private lakeIceMat?: THREE.MeshPhysicalMaterial;
  private shadowsEnabled = true;
  private reflectorAllowed = true;
  private lastPlayerPos = new THREE.Vector3(27, 0, 61);

  private snowMat!: THREE.MeshStandardMaterial;
  private stoneMat!: THREE.MeshStandardMaterial;
  private barkMat!: THREE.MeshStandardMaterial;
  private streetLampConeGeo = new THREE.ConeGeometry(2.1, 4.4, 16, 1, true);
  private streetLampBeamMat!: THREE.ShaderMaterial;
  private streetLampGlowMat!: THREE.SpriteMaterial;

  private warmGlowTex = createGlowTexture('#ffdf9e', '#ff9633');
  private softMistTex = createSoftMistTexture();
  private contactShadowTex = createContactShadowTexture();
  private flameMat = createVolumetricFlameMaterial(this.timeUniform);
  private icicleMat = new THREE.MeshPhysicalMaterial({
    color: 0xcbe4f8,
    roughness: 0.08,
    metalness: 0.06,
    transparent: true,
    opacity: 0.72,
    clearcoat: 1.0,
    envMapIntensity: 1.35,
  });

  constructor(scene: THREE.Scene, assets: LoadedAssets) {
    this.assets = assets;

    // 共享程序化世界空间 PBR 材质（零平铺重复，统一全场景雪/石/树皮光感）
    this.snowMat = createProceduralSnowMaterial(this.timeUniform);
    this.stoneMat = createProceduralStoneMaterial();
    this.barkMat = createProceduralBarkMaterial();
    this.streetLampBeamMat = createVolumetricBeamMaterial('#ffc978', 0.12);
    this.streetLampGlowMat = new THREE.SpriteMaterial({
      map: this.warmGlowTex,
      transparent: true,
      opacity: 0.22,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    this.buildTerrain();
    this.buildFrozenLake();
    this.buildRoadsAndStreetLamps();
    this.buildChristmasSquare();
    this.buildCampfireSite();
    this.buildLakePier();
    this.buildSummitOverlook();
    this.buildWalkInCabin();
    this.buildLakeshoreRocksAndStumps();
    this.buildCuratedScenicVignettes();
    this.buildPhotorealSpruceForest();

    scene.add(this.group);
  }

  setShadowsEnabled(enabled: boolean): void {
    this.shadowsEnabled = enabled;
    this.syncCabinShadow(this.lastPlayerPos);
  }

  setQuality(q: QualityMode): void {
    const isCinematic = q === 'cinematic';
    this.setShadowsEnabled(isCinematic);
    this.reflectorAllowed = isCinematic && (typeof window === 'undefined' || window.innerWidth >= 768);
    this.syncLakeReflector(this.lastPlayerPos);
  }

  private syncCabinShadow(playerPos: THREE.Vector3): void {
    if (!this.cabinFireLight) return;
    const distToCabin = Math.hypot(playerPos.x - CABIN_POS.x, playerPos.z - CABIN_POS.z);
    this.cabinFireLight.castShadow = this.shadowsEnabled && distToCabin < 26;
  }

  private syncLakeReflector(playerPos: THREE.Vector3): void {
    const showReflector =
      this.reflectorAllowed &&
      lakeNormalizedDist(playerPos.x, playerPos.z) < 2.2 &&
      !isInsideCabin(playerPos.x, playerPos.z);
    if (this.lakeReflector) {
      this.lakeReflector.visible = showReflector;
    }
    if (this.lakeIceMat) {
      // 开启实时平面反射时中心黑冰通透 (0.38) 呈现清晰倒影；远离/室内/流畅模式关闭反射并加厚至 0.92 保持深邃镜面感
      this.lakeIceMat.opacity = showReflector ? 0.38 : 0.92;
      this.lakeIceMat.envMapIntensity = showReflector ? 1.15 : 1.42;
    }
  }

  private addContactShadow(x: number, y: number, z: number, radiusX: number, radiusZ = radiusX, opacity = 0.58): void {
    const geo = new THREE.PlaneGeometry(radiusX * 2, radiusZ * 2);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      map: this.contactShadowTex,
      transparent: true,
      opacity,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y + 0.05, z);
    m.userData.skipGTAO = true;
    this.group.add(m);
  }

  private buildTerrain(): void {
    const segs = 160;
    const geo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, segs, segs);
    geo.rotateX(-Math.PI / 2);
    ensureUv2(geo);

    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      let h = getTerrainHeight(x, z);
      const lakeD = lakeNormalizedDist(x, z);
      // 湖盆及近岸平滑下沉，杜绝粗糙地形三角面刺破 y=0.03 反射层与 y=0.055 冰面层形成锯齿切缝！
      if (lakeD < 1.08) {
        const basinDip = 1 - THREE.MathUtils.smoothstep(lakeD, 0.92, 1.08);
        h -= 0.24 * basinDip;
      }
      pos.setY(i, h);
    }
    geo.computeVertexNormals();

    const mesh = new THREE.Mesh(geo, this.snowMat);
    mesh.receiveShadow = true;
    this.group.add(mesh);
  }

  /**
   * 物理写实深邃黑冰湖面 + 实时平面镜面 Reflector + 碎裂冰纹与径向有机白霜岸线渐变
   * - 下沉湖床 y=-0.24 -> 平面反射层 y=0.030 (renderOrder=-2, depthWrite=false) -> 半透黑冰裂纹层 y=0.055 (renderOrder=-1)
   * - 三层严格错开高度、渲染顺序与 polygonOffset，彻底杜绝锯齿地形穿插与远近掠射角 Z-fighting！
   */
  private buildFrozenLake(): void {
    const reflRx = LAKE_RX * 0.96;
    const reflRz = LAKE_RZ * 0.96;
    const reflectorGeo = new THREE.CircleGeometry(1, 56);
    reflectorGeo.scale(reflRx, reflRz, 1);

    const lakeReflectorShader = {
      name: 'ArcticLakeReflectorShader',
      uniforms: {
        color: { value: null },
        tDiffuse: { value: null },
        textureMatrix: { value: null },
        uSemiAxis: { value: new THREE.Vector2(reflRx, reflRz) },
      },
      vertexShader: /* glsl */ `
        uniform mat4 textureMatrix;
        uniform vec2 uSemiAxis;
        varying vec4 vUv;
        varying vec2 vEllipseNorm;
        #include <common>
        #include <logdepthbuf_pars_vertex>
        void main() {
          vUv = textureMatrix * vec4(position, 1.0);
          vEllipseNorm = position.xy / uSemiAxis;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          #include <logdepthbuf_vertex>
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 color;
        uniform sampler2D tDiffuse;
        varying vec4 vUv;
        varying vec2 vEllipseNorm;
        #include <logdepthbuf_pars_fragment>
        void main() {
          #include <logdepthbuf_fragment>
          if (vUv.w <= 1e-4) discard;
          float r = length(vEllipseNorm);
          float edgeMask = 1.0 - smoothstep(0.80, 0.99, r);
          if (edgeMask < 0.01) discard;
          vec2 projUv = clamp(vUv.xy / vUv.w, vec2(0.001), vec2(0.999));
          vec4 base = texture2D(tDiffuse, projUv);
          vec3 raw = base.rgb;
          #if __VERSION__ >= 300
          if (any(isnan(raw)) || any(isinf(raw))) raw = vec3(0.0);
          #endif
          vec3 refl = vec3(
            (raw.r >= 0.0 && raw.r <= 1e4) ? min(raw.r, 4.5) : 0.0,
            (raw.g >= 0.0 && raw.g <= 1e4) ? min(raw.g, 4.5) : 0.0,
            (raw.b >= 0.0 && raw.b <= 1e4) ? min(raw.b, 4.5) : 0.0
          );
          float peak = max(refl.r, max(refl.g, refl.b));
          // 深暗夜空染成冷冽极夜冰蓝，同时忠实保留栈桥暖灯、极光与暖窗的清晰倒影
          vec3 iceTint = clamp(color * 4.5 + vec3(0.12, 0.17, 0.25), vec3(0.0), vec3(1.0));
          vec3 tinted = refl * mix(iceTint, vec3(0.98, 0.99, 1.0), smoothstep(0.14, 1.05, peak));
          tinted += vec3(0.005, 0.012, 0.024);
          gl_FragColor = vec4(tinted, edgeMask);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    };

    const reflector = new Reflector(reflectorGeo, {
      color: 0x3b4d68,
      textureWidth: 384,
      textureHeight: 384,
      clipBias: 0.003,
      multisample: 0,
      shader: lakeReflectorShader,
    });
    reflector.rotation.x = -Math.PI / 2;
    reflector.position.set(LAKE_CENTER.x, 0.03, LAKE_CENTER.z);
    reflector.renderOrder = -2;
    reflector.userData.skipGTAO = true;

    const reflMat = reflector.material as THREE.ShaderMaterial;
    reflMat.transparent = true;
    reflMat.depthWrite = false;
    reflMat.polygonOffset = true;
    reflMat.polygonOffsetFactor = -1;
    reflMat.polygonOffsetUnits = -2;

    // 防止 GTAOPass 的 overrideMaterial 预通道重复触发 Reflector 整场二次渲染！
    const baseBeforeRender = reflector.onBeforeRender;
    reflector.onBeforeRender = (renderer, scene, camera, geometry, material, group) => {
      if (scene.overrideMaterial) return;
      baseBeforeRender.call(reflector, renderer, scene, camera, geometry, material, group);
    };

    this.lakeReflector = reflector;
    this.group.add(reflector);

    const iceGeo = new THREE.PlaneGeometry(LAKE_RX * 2.18, LAKE_RZ * 2.18, 56, 56);
    iceGeo.rotateX(-Math.PI / 2);
    ensureUv2(iceGeo);

    const iceMat = new THREE.MeshPhysicalMaterial({
      color: 0x050d18,
      roughness: 0.06,
      metalness: 0.22,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      envMapIntensity: 1.15,
      transparent: true,
      opacity: 0.38,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
    enhanceFrozenLakeMaterial(iceMat, LAKE_CENTER.x, LAKE_CENTER.z, LAKE_RX * 1.04, LAKE_RZ * 1.04, this.timeUniform);
    this.lakeIceMat = iceMat;

    const lake = new THREE.Mesh(iceGeo, iceMat);
    lake.position.set(LAKE_CENTER.x, 0.055, LAKE_CENTER.z);
    lake.receiveShadow = true;
    lake.renderOrder = -1;
    this.group.add(lake);
  }

  private createRoadRibbon(
    curve: THREE.CatmullRomCurve3,
    segments: number,
    width: number,
    closed: boolean,
    roadMat: THREE.MeshStandardMaterial,
  ): THREE.Mesh {
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    let distAcc = 0;
    let prevPt: THREE.Vector3 | null = null;

    for (let i = 0; i <= segments; i++) {
      const t = closed && i === segments ? 0 : i / segments;
      const pt = curve.getPointAt(t);
      const tan = curve.getTangentAt(t);
      const len = Math.hypot(tan.x, tan.z) || 1;
      const nx = -tan.z / len;
      const nz = tan.x / len;

      if (prevPt) distAcc += Math.hypot(pt.x - prevPt.x, pt.z - prevPt.z);
      prevPt = pt;

      const lx = pt.x + nx * width * 0.5;
      const lz = pt.z + nz * width * 0.5;
      const rx = pt.x - nx * width * 0.5;
      const rz = pt.z - nz * width * 0.5;

      const ly = getTerrainHeight(lx, lz) + 0.08;
      const ry = getTerrainHeight(rx, rz) + 0.08;

      positions.push(lx, ly, lz, rx, ry, rz);
      uvs.push(0, distAcc / 10, 1, distAcc / 10);

      if (i < segments) {
        const base = i * 2;
        indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setAttribute('uv2', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();

    const mesh = new THREE.Mesh(geo, roadMat);
    mesh.receiveShadow = true;
    return mesh;
  }

  private buildRoadsAndStreetLamps(): void {
    const net = getRoadNetwork();

    const roadMat = createProceduralAsphaltMaterial(this.timeUniform);
    roadMat.polygonOffset = true;
    roadMat.polygonOffsetFactor = -2;
    roadMat.polygonOffsetUnits = -2;

    this.group.add(this.createRoadRibbon(net.mainLoop, 220, 9.8, true, roadMat));
    this.group.add(this.createRoadRibbon(net.summitBranch, 76, 8.6, false, roadMat));
    this.group.add(this.createRoadRibbon(net.cabinSpur, 26, 7.8, false, roadMat));

    // 预配置 Poly Haven 真实欧式路灯 street_lamp_01（灯罩玻璃散发出柔和温暖 2700K 钨丝琥珀光）
    const lampTemplate = this.assets.models.streetLamp;
    lampTemplate.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const m = obj.material as THREE.MeshStandardMaterial;
        const mn = (m?.name || '').toLowerCase();
        if (mn.includes('bulb') || mn.includes('glass')) {
          obj.material = new THREE.MeshStandardMaterial({
            color: 0xffe8c2,
            emissive: new THREE.Color('#ffbd62'),
            emissiveIntensity: 2.35,
            roughness: 0.18,
            transparent: true,
            opacity: 0.86,
          });
        }
      }
    });

    const lampSamples = net.mainLoopSamples;
    for (let i = 0; i < lampSamples.length; i += 10) {
      const s = lampSamples[i];
      const side = (i / 10) % 2 === 0 ? 1 : -1;
      const nx = -s.tz;
      const nz = s.tx;
      const lx = s.x + nx * 5.6 * side;
      const lz = s.z + nz * 5.6 * side;
      if (isOnFrozenLake(lx, lz)) continue;

      this.placeRealisticStreetLamp(lx, lz, Math.atan2(-nx * side, -nz * side), i % 30 === 0);
    }

    // 盘山雪路精致红白反光雪桩 + 间隔真实路灯
    const markerPostMat = new THREE.MeshStandardMaterial({ color: 0xcbd4de, roughness: 0.55 });
    const reflectorMat = new THREE.MeshStandardMaterial({
      color: 0xd94326,
      emissive: new THREE.Color('#cc3318'),
      emissiveIntensity: 1.4,
      roughness: 0.25,
    });
    for (let i = 5; i < net.summitSamples.length; i += 6) {
      const s = net.summitSamples[i];
      const nx = -s.tz;
      const nz = s.tx;
      for (const side of [-1, 1]) {
        const px = s.x + nx * 4.7 * side;
        const pz = s.z + nz * 4.7 * side;
        const py = getTerrainHeight(px, pz);
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.065, 1.35, 8), markerPostMat);
        post.position.set(px, py + 0.65, pz);
        post.castShadow = true;
        this.group.add(post);

        const tip = new THREE.Mesh(new THREE.CylinderGeometry(0.062, 0.062, 0.2, 8), reflectorMat);
        tip.position.set(px, py + 1.24, pz);
        this.group.add(tip);
      }
      if (i % 18 === 5) {
        this.placeRealisticStreetLamp(s.x + nx * 5.3, s.z + nz * 5.3, Math.atan2(-nx, -nz), false);
      }
    }
  }

  private placeRealisticStreetLamp(x: number, z: number, rotY: number, addRealPointLight: boolean): void {
    const y = getTerrainHeight(x, z);
    const lamp = this.assets.models.streetLamp.clone();
    lamp.position.set(x, y - 0.05, z);
    lamp.rotation.y = rotY;
    lamp.scale.setScalar(1.32);
    this.group.add(lamp);

    // 柔和下洒雪夜丁达尔体积雾光锥（灯头下方柔和散射寒夜薄雾）
    const mistCone = new THREE.Mesh(this.streetLampConeGeo, this.streetLampBeamMat);
    mistCone.position.set(x, y + 2.48, z);
    mistCone.castShadow = false;
    mistCone.receiveShadow = false;
    mistCone.userData.skipGTAO = true;
    this.group.add(mistCone);

    const glow = new THREE.Sprite(this.streetLampGlowMat);
    glow.position.set(x, y + 4.7, z);
    glow.scale.set(2.5, 2.5, 1);
    this.group.add(glow);

    if (addRealPointLight) {
      const pl = new THREE.PointLight(0xffbe74, 24, 26, 1.8);
      pl.position.set(x, y + 4.6, z);
      this.group.add(pl);
    }
  }

  private buildChristmasSquare(): void {
    const cx = 0;
    const cz = 62;
    const baseY = getTerrainHeight(cx, cz);

    const plazaGeo = new THREE.CylinderGeometry(18.5, 19.2, 0.22, 48);
    ensureUv2(plazaGeo);
    const plaza = new THREE.Mesh(plazaGeo, this.stoneMat);
    plaza.position.set(cx, baseY + 0.04, cz);
    plaza.receiveShadow = true;
    this.group.add(plaza);

    this.addContactShadow(cx, baseY + 0.14, cz, 7.6, 7.6, 0.72);

    // 15.5m 照片级写实圣诞巨树（枝裙低垂至 1.15m 更丰满挺拔，配寒夜微风枝叶摇曳！）
    const treeGroup = new THREE.Group();
    treeGroup.position.set(cx, baseY + 0.15, cz);

    const barkGeo = new THREE.CylinderGeometry(0.22, 0.78, 12.5, 14);
    ensureUv2(barkGeo);
    const trunk = new THREE.Mesh(barkGeo, this.barkMat);
    trunk.position.y = 6.2;
    trunk.castShadow = true;
    trunk.receiveShadow = true;
    treeGroup.add(trunk);

    const xmasCrownGeo = buildPhotorealSpruceCrownGeometry(11, 12, 1.15, 14.3, 5.4, 0.25, 11);
    const xmasFoliageMat = new THREE.MeshStandardMaterial({
      map: this.assets.textures.xmasBranch,
      alphaTest: 0.34,
      side: THREE.DoubleSide,
      roughness: 0.84,
      metalness: 0.04,
      emissive: new THREE.Color('#0c1712'),
      emissiveIntensity: 0.45,
      envMapIntensity: 0.72,
    });
    enhanceWindFoliageMaterial(xmasFoliageMat, this.timeUniform);
    const crownMesh = new THREE.Mesh(xmasCrownGeo, xmasFoliageMat);
    crownMesh.castShadow = true;
    crownMesh.receiveShadow = true;
    treeGroup.add(crownMesh);

    const warmCols = [new THREE.Color('#ffda8c'), new THREE.Color('#ffb85c'), new THREE.Color('#fff0cc')];
    const bulbGeo = new THREE.SphereGeometry(0.068, 6, 6);
    for (let i = 0; i < 72; i++) {
      const f = i / 72;
      const angle = f * Math.PI * 17;
      const y = 1.7 + f * 12.3;
      const r = (1 - f) * 4.75 + 0.32;
      const col = warmCols[i % warmCols.length];
      const mat = new THREE.MeshStandardMaterial({
        color: col,
        emissive: col,
        emissiveIntensity: 2.2,
        roughness: 0.2,
      });
      const bulb = new THREE.Mesh(bulbGeo, mat);
      bulb.position.set(Math.cos(angle) * r, y, Math.sin(angle) * r);
      treeGroup.add(bulb);
      this.treeLights.push({ mesh: bulb, baseColor: col, phase: i * 0.55 });
    }

    const starGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.72,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    starGlow.position.y = 15.2;
    starGlow.scale.set(4.2, 4.2, 1);
    treeGroup.add(starGlow);

    const treeWarmLight = new THREE.PointLight(0xffba6a, 46, 38, 1.65);
    treeWarmLight.position.set(0, 6.2, 0);
    treeGroup.add(treeWarmLight);

    this.group.add(treeGroup);
    this.collisions.addCircle(cx, cz, 4.2, true, true);

    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      this.placeRealisticStreetLamp(cx + Math.cos(a) * 14.5, cz + Math.sin(a) * 14.5, a + Math.PI, true);
    }

    const houses = [
      { x: -24, z: 54, rot: 0.55, scale: 1.05 },
      { x: -22, z: 75, rot: -0.65, scale: 0.95 },
      { x: 24, z: 46, rot: -2.4, scale: 1.0 },
      { x: 18, z: 86, rot: -2.75, scale: 1.1 },
      { x: -4, z: 96, rot: 3.1, scale: 0.92 },
    ];
    for (const h of houses) {
      this.addPhotorealNordicHouse(h.x, h.z, h.rot, h.scale);
    }
  }

  /**
   * 立体凹陷北欧木窗组件（四边外凸深木框 + 中央窗棂 + 外挑雪覆窗台 + 内凹冰霜暖光玻璃！）
   */
  private addRecessedNordicWindow(
    parent: THREE.Object3D,
    x: number,
    y: number,
    z: number,
    rotY: number,
    w: number,
    h: number,
    trimMat: THREE.Material,
    snowMat: THREE.Material,
    winMat: THREE.Material,
  ): void {
    const wg = new THREE.Group();
    wg.position.set(x, y, z);
    wg.rotation.y = rotY;

    // 1) 内凹暖光冰霜玻璃（略嵌在窗框深处，呈现真实建筑进深阴影！）
    const pane = new THREE.Mesh(new THREE.PlaneGeometry(w, h), winMat);
    pane.position.z = 0.035;
    wg.add(pane);

    // 2) 外凸四边厚实木窗套
    const frameThick = 0.11;
    const frameDepth = 0.16;
    const topBar = new THREE.Mesh(new THREE.BoxGeometry(w + frameThick * 2.2, frameThick, frameDepth), trimMat);
    topBar.position.set(0, h * 0.5 + frameThick * 0.45, frameDepth * 0.45);
    const botBar = new THREE.Mesh(new THREE.BoxGeometry(w + frameThick * 2.6, frameThick * 1.15, frameDepth + 0.1), trimMat);
    botBar.position.set(0, -h * 0.5 - frameThick * 0.5, frameDepth * 0.55);
    const leftBar = new THREE.Mesh(new THREE.BoxGeometry(frameThick, h, frameDepth), trimMat);
    leftBar.position.set(-w * 0.5 - frameThick * 0.45, 0, frameDepth * 0.45);
    const rightBar = leftBar.clone();
    rightBar.position.x = w * 0.5 + frameThick * 0.45;
    wg.add(topBar, botBar, leftBar, rightBar);

    // 3) 窗内十字立体木窗棂
    const mullV = new THREE.Mesh(new THREE.BoxGeometry(0.055, h, 0.05), trimMat);
    mullV.position.z = 0.06;
    const mullH = new THREE.Mesh(new THREE.BoxGeometry(w, 0.055, 0.05), trimMat);
    mullH.position.set(0, 0.08, 0.06);
    wg.add(mullV, mullH);

    // 4) 窗台外沿圆润积雪条
    const sillSnow = new THREE.Mesh(new THREE.BoxGeometry(w + frameThick * 2.4, 0.085, 0.19), snowMat);
    sillSnow.position.set(0, -h * 0.5 + 0.02, frameDepth * 0.68);
    wg.add(sillSnow);

    parent.add(wg);
  }

  /**
   * 屋檐悬挂晶莹冰棱集群（每侧檐口合并为单一 Draw Call）
   */
  private addEaveIcicles(
    parent: THREE.Object3D,
    spanLength: number,
    xPos: number,
    yPos: number,
    zPos: number,
    alongZ: boolean,
    seed: number,
  ): void {
    const count = Math.max(4, Math.floor(spanLength * 2.2));
    const geos: THREE.BufferGeometry[] = [];
    for (let i = 0; i < count; i++) {
      const frac = (i + 0.5) / count - 0.5;
      const hash = Math.abs(Math.sin((i + 1) * 19.37 + seed * 7.13));
      if (hash < 0.34) continue; // 自然错落留白，不呆板等距
      const icicleH = 0.22 + hash * 0.36;
      const icicleR = 0.02 + hash * 0.014;
      const coneGeo = new THREE.ConeGeometry(icicleR, icicleH, 5);
      coneGeo.rotateX(Math.PI); // 尖端朝下
      const offset = frac * (spanLength - 0.5);
      coneGeo.translate(
        alongZ ? xPos : xPos + offset,
        yPos - icicleH * 0.45,
        alongZ ? zPos + offset : zPos,
      );
      geos.push(coneGeo);
    }
    if (geos.length > 0) {
      const merged = mergeGeometries(geos, false);
      for (const g of geos) g.dispose();
      if (merged) {
        const mesh = new THREE.Mesh(merged, this.icicleMat);
        mesh.userData.skipGTAO = true;
        parent.add(mesh);
      }
    }
  }

  /**
   * 烟囱袅袅炊烟粒子（寒夜温暖人间烟火气）
   */
  private createSmokePlume(origin: THREE.Vector3, count: number, maxRise: number): SmokePlume {
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const t = i / count;
      positions[i * 3] = origin.x + t * 1.4 + (Math.random() - 0.5) * 0.35;
      positions[i * 3 + 1] = origin.y + t * maxRise;
      positions[i * 3 + 2] = origin.z + t * 0.65 + (Math.random() - 0.5) * 0.35;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      size: 1.35,
      map: this.softMistTex,
      color: 0xcbd8e8,
      transparent: true,
      opacity: 0.17,
      depthWrite: false,
    });
    const points = new THREE.Points(geo, mat);
    this.group.add(points);
    const plume = { points, positions, origin, maxRise };
    this.smokePlumes.push(plume);
    return plume;
  }

  private addPhotorealNordicHouse(x: number, z: number, rotY: number, scale: number): void {
    const y = getTerrainHeight(x, z);
    this.addContactShadow(x, y, z, 5.6 * scale, 5.2 * scale, 0.72);

    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.rotation.y = rotY;
    g.scale.setScalar(scale);

    const wallMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0xb8a694,
      normalScale: 0.78,
      roughness: 0.9,
    });
    const trimMat = new THREE.MeshStandardMaterial({
      color: 0x2a1d14,
      roughness: 0.86,
      metalness: 0.04,
    });
    const roofSnowMat = this.snowMat;
    const stoneMat = this.stoneMat;
    const winMat = new THREE.MeshStandardMaterial({
      map: this.assets.textures.nordicWindow,
      emissiveMap: this.assets.textures.nordicWindow,
      emissive: new THREE.Color('#ffcf8c'),
      emissiveIntensity: 1.15,
      roughness: 0.22,
    });

    // 1) 天然片岩石砌地基勒脚（稳扎入雪坡，斜坡零悬空！）
    const plinthGeo = new THREE.BoxGeometry(7.52, 0.9, 6.32);
    ensureUv2(plinthGeo);
    const plinth = new THREE.Mesh(plinthGeo, stoneMat);
    plinth.position.y = 0.25;
    plinth.castShadow = true;
    plinth.receiveShadow = true;
    g.add(plinth);

    // 2) 原木墙体
    const bodyGeo = new THREE.BoxGeometry(7.2, 4.15, 6.0);
    ensureUv2(bodyGeo);
    const body = new THREE.Mesh(bodyGeo, wallMat);
    body.position.y = 2.62;
    body.castShadow = true;
    body.receiveShadow = true;
    g.add(body);

    // 3) 合并全屋深色木构细节（四角立柱、咬合原木角端、檐带、封檐板、外露椽尾、脊梁与雕头）为单一 Draw Call！
    const trimGeos: THREE.BufferGeometry[] = [];
    const pushTrimBox = (bw: number, bh: number, bd: number, px: number, py: number, pz: number, rotZ = 0) => {
      const box = new THREE.BoxGeometry(bw, bh, bd);
      if (rotZ !== 0) box.rotateZ(rotZ);
      box.translate(px, py, pz);
      trimGeos.push(box);
    };

    for (const cx of [-3.58, 3.58]) {
      for (const cz of [-2.98, 2.98]) {
        pushTrimBox(0.32, 4.25, 0.32, cx, 2.65, cz);
        for (let lv = 0; lv < 4; lv++) {
          const ly = 1.15 + lv * 0.95;
          pushTrimBox(0.46, 0.16, 0.16, cx + Math.sign(cx) * 0.14, ly, cz);
          pushTrimBox(0.16, 0.16, 0.46, cx, ly + 0.16, cz + Math.sign(cz) * 0.14);
        }
      }
    }
    pushTrimBox(7.46, 0.16, 0.14, 0, 0.72, 3.04);
    pushTrimBox(7.46, 0.16, 0.14, 0, 0.72, -3.04);

    // 4) 山墙 + 双层雕塑感覆雪屋顶（外露深木椽尾 + 山墙脊梁雕头 + 有机波浪雪檐 + 晶莹冰棱！）
    const gableShape = new THREE.Shape();
    gableShape.moveTo(-3.65, 0);
    gableShape.lineTo(3.65, 0);
    gableShape.lineTo(0, 2.42);
    gableShape.closePath();
    const gableGeo = new THREE.ExtrudeGeometry(gableShape, { depth: 6.0, bevelEnabled: false });
    ensureUv2(gableGeo);
    const gable = new THREE.Mesh(gableGeo, wallMat);
    gable.position.set(0, 4.66, -3.0);
    gable.castShadow = true;
    g.add(gable);

    pushTrimBox(4.92, 0.16, 7.12, -2.0, 5.74, 0, 0.56);
    pushTrimBox(4.92, 0.16, 7.12, 2.0, 5.74, 0, -0.56);

    // 外露深色木椽尾（沿左右屋檐错落探出雪檐下方）
    for (let rz = -3.2; rz <= 3.21; rz += 0.8) {
      pushTrimBox(0.95, 0.14, 0.11, -3.82, 4.5, rz, 0.56);
      pushTrimBox(0.95, 0.14, 0.11, 3.82, 4.5, rz, -0.56);
    }

    // 贯穿前后山墙的外挑大脊梁 + 斯堪的纳维亚脊头木雕顶饰 + 山墙横枋与立柱 + 侧檩探头
    pushTrimBox(0.24, 0.28, 8.02, 0, 6.92, 0);
    for (const zSign of [-1, 1]) {
      pushTrimBox(0.3, 0.34, 0.22, 0, 6.92, zSign * 4.02);
      pushTrimBox(0.14, 0.64, 0.14, 0, 7.18, zSign * 3.62);
      pushTrimBox(2.65, 0.14, 0.14, 0, 5.82, zSign * 3.06);
      for (const xSign of [-1, 1]) {
        pushTrimBox(0.18, 0.22, 0.68, xSign * 1.85, 5.7, zSign * 3.45);
      }
    }

    const mergedTrim = mergeGeometries(trimGeos, false);
    for (const tg of trimGeos) tg.dispose();
    if (mergedTrim) {
      const trimMesh = new THREE.Mesh(mergedTrim, trimMat);
      trimMesh.castShadow = true;
      trimMesh.receiveShadow = true;
      g.add(trimMesh);
    }

    const houseSeed = x * 0.37 + z * 0.23;
    const slopeGeoL = buildSculptedSnowRoofGeometry(5.08, 0.36, 7.3, -1, houseSeed);
    const slopeGeoR = buildSculptedSnowRoofGeometry(5.08, 0.36, 7.3, 1, houseSeed + 13.7);
    const roofL = new THREE.Mesh(slopeGeoL, roofSnowMat);
    roofL.position.set(-1.98, 5.96, 0);
    roofL.rotation.z = 0.56;
    roofL.castShadow = true;
    roofL.receiveShadow = true;
    const roofR = new THREE.Mesh(slopeGeoR, roofSnowMat);
    roofR.position.set(1.98, 5.96, 0);
    roofR.rotation.z = -0.56;
    roofR.castShadow = true;
    roofR.receiveShadow = true;
    g.add(roofL, roofR);

    // 屋脊厚雪条
    const ridgeSnow = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 7.34, 10), roofSnowMat);
    ridgeSnow.rotation.x = Math.PI / 2;
    ridgeSnow.position.set(0, 7.25, 0);
    g.add(ridgeSnow);

    // 两侧低檐悬挂晶莹冰棱
    this.addEaveIcicles(g, 6.8, -4.08, 4.46, 0, true, x + z);
    this.addEaveIcicles(g, 6.8, 4.08, 4.46, 0, true, x - z + 3);

    // 5) 天然石砌烟囱 + 烟囱石盖 + 袅袅炊烟！
    const chimneyGeo = new THREE.BoxGeometry(0.96, 2.75, 0.96);
    ensureUv2(chimneyGeo);
    const chimney = new THREE.Mesh(chimneyGeo, stoneMat);
    chimney.position.set(1.75, 6.75, -1.1);
    chimney.castShadow = true;
    const chimneyCap = new THREE.Mesh(new THREE.BoxGeometry(1.16, 0.16, 1.16), stoneMat);
    chimneyCap.position.set(1.75, 8.15, -1.1);
    g.add(chimney, chimneyCap);

    // 6) 立体凹陷北欧木窗（含深木窗套、十字窗棂与雪覆窗台！）
    const placements: [number, number, number, number][] = [
      [-2.02, 2.75, 3.0, 0],
      [2.02, 2.75, 3.0, 0],
      [0, 2.75, -3.0, Math.PI],
      [3.6, 2.75, 0, Math.PI / 2],
      [-3.6, 2.75, 0, -Math.PI / 2],
    ];
    for (const [wx, wy, wz, ry] of placements) {
      this.addRecessedNordicWindow(g, wx, wy, wz, ry, 1.48, 1.52, trimMat, roofSnowMat, winMat);
    }

    // 7) 门廊雨棚、木立柱、石阶、带边框实木门 + 悬挂黄铜灯笼
    const doorFrame = new THREE.Mesh(new THREE.BoxGeometry(1.48, 2.52, 0.22), trimMat);
    doorFrame.position.set(0, 1.88, 3.04);
    const door = new THREE.Mesh(new THREE.BoxGeometry(1.22, 2.34, 0.16), wallMat);
    door.position.set(0, 1.84, 3.09);
    const step = new THREE.Mesh(new THREE.BoxGeometry(2.15, 0.45, 1.25), stoneMat);
    step.position.set(0, 0.22, 3.65);
    step.receiveShadow = true;

    const canopyTimber = new THREE.Mesh(new THREE.BoxGeometry(2.35, 0.12, 1.38), trimMat);
    canopyTimber.position.set(0, 3.32, 3.65);
    canopyTimber.rotation.x = 0.24;
    const canopySnow = new THREE.Mesh(buildSculptedCanopySnowGeometry(2.44, 0.22, 1.46, houseSeed + 4.1), roofSnowMat);
    canopySnow.position.set(0, 3.46, 3.66);
    canopySnow.rotation.x = 0.24;
    canopySnow.castShadow = true;
    canopySnow.receiveShadow = true;

    const postL = new THREE.Mesh(new THREE.BoxGeometry(0.14, 2.9, 0.14), trimMat);
    postL.position.set(-0.98, 1.75, 4.18);
    postL.castShadow = true;
    const postR = postL.clone();
    postR.position.x = 0.98;
    // 门廊立柱斜撑雀替木托架
    const braceGeo = new THREE.BoxGeometry(0.1, 0.56, 0.1);
    const braceL = new THREE.Mesh(braceGeo, trimMat);
    braceL.position.set(-0.82, 2.96, 4.14);
    braceL.rotation.z = -0.78;
    const braceR = new THREE.Mesh(braceGeo, trimMat);
    braceR.position.set(0.82, 2.96, 4.14);
    braceR.rotation.z = 0.78;
    g.add(doorFrame, door, step, canopyTimber, canopySnow, postL, postR, braceL, braceR);

    const lantern = this.cloneLitLantern(1.42);
    lantern.position.set(0.84, 2.72, 3.42);
    g.add(lantern);

    this.group.add(g);
    this.collisions.addCircle(x, z, 5.0 * scale, true, true);

    // 计算世界坐标烟囱口并挂上升腾炊烟
    g.updateMatrixWorld(true);
    const smokeWorld = new THREE.Vector3(1.75, 8.35, -1.1).applyMatrix4(g.matrixWorld);
    this.createSmokePlume(smokeWorld, 14, 7.5);
  }

  private cloneLitLantern(scale = 1.5): THREE.Group {
    const wrap = new THREE.Group();
    const model = this.assets.models.lantern.clone();
    model.scale.setScalar(scale);
    model.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const mn = ((obj.material as THREE.Material)?.name || '').toLowerCase();
        if (mn.includes('glass')) {
          obj.material = new THREE.MeshStandardMaterial({
            color: 0xffe4b0,
            emissive: new THREE.Color('#ffae48'),
            emissiveIntensity: 2.2,
            transparent: true,
            opacity: 0.85,
            roughness: 0.2,
          });
        }
      }
    });
    wrap.add(model);
    return wrap;
  }

  private addVolumetricFire(parent: THREE.Object3D, pos: THREE.Vector3, width: number, height: number): void {
    const planeGeo = new THREE.PlaneGeometry(width, height, 6, 10);
    for (let i = 0; i < 3; i++) {
      const m = new THREE.Mesh(planeGeo, this.flameMat);
      m.position.set(pos.x, pos.y + height * 0.45, pos.z);
      m.rotation.y = (i / 3) * Math.PI;
      m.userData.skipGTAO = true;
      parent.add(m);
    }
  }

  private buildCampfireSite(): void {
    const cx = 92;
    const cz = 10;
    const baseY = getTerrainHeight(cx, cz);

    const fireGroup = new THREE.Group();
    fireGroup.position.set(cx, baseY, cz);

    const pit = this.assets.models.firePit.clone();
    pit.position.y = 0.2;
    pit.scale.setScalar(1.05);
    fireGroup.add(pit);

    const fireLight = new THREE.PointLight(0xff8432, 32, 32, 1.65);
    fireLight.position.set(0, 1.35, 0);
    fireGroup.add(fireLight);

    this.addVolumetricFire(fireGroup, new THREE.Vector3(0, 0.22, 0), 1.05, 1.45);
    const sparks = this.createRisingParticles(new THREE.Vector3(cx, baseY + 0.6, cz), 26, 2.0, 0.14, '#ffcf7a');
    this.flames.push({ light: fireLight, baseIntensity: 32, sparks });

    const table = this.assets.models.woodTable.clone();
    table.scale.setScalar(1.85);
    table.position.set(2.9, 0, 1.5);
    fireGroup.add(table);

    const lantern = this.cloneLitLantern(1.4);
    lantern.position.set(2.9, 0.78, 1.5);
    fireGroup.add(lantern);

    for (let i = 0; i < 2; i++) {
      const chair = this.assets.models.rockingChair.clone();
      chair.scale.setScalar(1.16);
      const ang = i === 0 ? -2.25 : 1.05;
      chair.position.set(Math.cos(ang) * 2.85, -0.06, Math.sin(ang) * 2.85);
      chair.rotation.y = -ang - Math.PI / 2;
      fireGroup.add(chair);
    }

    this.group.add(fireGroup);
    this.collisions.addCircle(cx, cz, 1.6, true, true);
  }

  private createRisingParticles(
    origin: THREE.Vector3,
    count: number,
    maxRise: number,
    size: number,
    tintHex: string,
  ) {
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = origin.x + (Math.random() - 0.5) * 0.75;
      positions[i * 3 + 1] = origin.y + Math.random() * maxRise;
      positions[i * 3 + 2] = origin.z + (Math.random() - 0.5) * 0.75;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      size,
      color: new THREE.Color(tintHex),
      map: this.warmGlowTex,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const points = new THREE.Points(geo, mat);
    this.group.add(points);
    return { points, positions, origin, maxRise };
  }

  private buildLakePier(): void {
    const deckMat = makePhotoPBRMaterial(this.assets.textures.oakFloor, {
      color: 0xa89684,
      normalScale: 0.65,
      roughness: 0.88,
    });
    const postMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0x8e7c6c,
      normalScale: 0.7,
      roughness: 0.92,
    });

    const len = PIER_BOUNDS.maxX - PIER_BOUNDS.minX;
    const cx = (PIER_BOUNDS.minX + PIER_BOUNDS.maxX) * 0.5;
    const deckGeo = new THREE.BoxGeometry(len, 0.24, PIER_BOUNDS.halfWidth * 2);
    ensureUv2(deckGeo);
    const deck = new THREE.Mesh(deckGeo, deckMat);
    deck.position.set(cx, PIER_BOUNDS.deckY - 0.12, PIER_BOUNDS.centerZ);
    deck.receiveShadow = true;
    deck.castShadow = true;
    this.group.add(deck);

    const pierPostGeo = new THREE.BoxGeometry(0.18, 2.18, 0.18);
    let pierIdx = 0;
    for (let x = PIER_BOUNDS.minX + 3; x <= PIER_BOUNDS.maxX - 1; x += 6.5) {
      pierIdx++;
      for (const side of [-1, 1]) {
        const z = PIER_BOUNDS.centerZ + side * (PIER_BOUNDS.halfWidth - 0.22);
        // 桩脚深入冰面之下（y=-0.115），倒影中木桩与冰面严丝合缝零悬空
        const post = new THREE.Mesh(pierPostGeo, postMat);
        post.position.set(x, PIER_BOUNDS.deckY + 0.255, z);
        post.castShadow = true;
        this.group.add(post);

        const lantern = this.cloneLitLantern(1.48);
        lantern.position.set(x, PIER_BOUNDS.deckY + 1.35, z);
        this.group.add(lantern);

        const lGlow = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: this.warmGlowTex,
            transparent: true,
            opacity: 0.36,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          }),
        );
        lGlow.position.set(x, PIER_BOUNDS.deckY + 1.54, z);
        lGlow.scale.set(2.2, 2.2, 1);
        this.group.add(lGlow);
      }
      if (pierIdx % 2 === 1) {
        const pl = new THREE.PointLight(0xffb562, 18, 22, 1.65);
        pl.position.set(x, PIER_BOUNDS.deckY + 1.7, PIER_BOUNDS.centerZ);
        this.group.add(pl);
      }
    }

    const pierLight = new THREE.PointLight(0xffb866, 22, 28, 1.6);
    pierLight.position.set(PIER_BOUNDS.maxX - 1.5, PIER_BOUNDS.deckY + 2.0, PIER_BOUNDS.centerZ);
    this.group.add(pierLight);

    const chair = this.assets.models.rockingChair.clone();
    chair.position.set(PIER_BOUNDS.maxX - 1.8, PIER_BOUNDS.deckY - 0.05, PIER_BOUNDS.centerZ);
    chair.rotation.y = Math.PI / 2;
    this.group.add(chair);

    this.collisions.addBox(cx, PIER_BOUNDS.centerZ, len + 1.5, PIER_BOUNDS.halfWidth * 2 + 1.2, true, false);
  }

  private buildSummitOverlook(): void {
    const sx = 12;
    const sz = -128;
    const baseY = getTerrainHeight(sx, sz);

    const deckMat = makePhotoPBRMaterial(this.assets.textures.oakFloor, {
      color: 0xa2907e,
      normalScale: 0.65,
      roughness: 0.88,
    });
    const railMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0x867464,
      normalScale: 0.7,
      roughness: 0.92,
    });

    const deckGeo = new THREE.BoxGeometry(15, 0.36, 7.5);
    ensureUv2(deckGeo);
    const deck = new THREE.Mesh(deckGeo, deckMat);
    deck.position.set(sx, baseY + 0.16, sz + 6.8);
    deck.receiveShadow = true;
    this.group.add(deck);

    const rail = new THREE.Mesh(new THREE.BoxGeometry(15, 0.12, 0.14), railMat);
    rail.position.set(sx, baseY + 1.3, sz + 10.4);
    rail.castShadow = true;
    this.group.add(rail);

    for (let i = -3; i <= 3; i++) {
      const px = sx + i * 2.3;
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.16, 1.25, 0.16), railMat);
      post.position.set(px, baseY + 0.7, sz + 10.4);
      post.castShadow = true;
      this.group.add(post);

      if (i % 2 === 0) {
        const lantern = this.cloneLitLantern(1.3);
        lantern.position.set(px, baseY + 1.36, sz + 10.4);
        this.group.add(lantern);
      }
    }

    this.placeRealisticStreetLamp(sx - 6.8, sz + 6.2, Math.PI * 0.3, true);
    this.placeRealisticStreetLamp(sx + 6.8, sz + 6.2, -Math.PI * 0.3, false);

    this.collisions.addBox(sx, sz + 10.6, 16, 1.2, true, true);
  }

  /**
   * 3A 写实森林暖炉木屋（新增石砌地基、四角木柱、檐下冰棱、屋顶烟囱与升腾炊烟！）
   */
  private buildWalkInCabin(): void {
    const cx = CABIN_POS.x;
    const cz = CABIN_POS.z;
    const w = CABIN_POS.width;
    const d = CABIN_POS.depth;
    const baseY = getTerrainHeight(cx, cz);
    const floorY = baseY + CABIN_POS.floorHeightOffset;
    const wallH = 3.6;

    this.addContactShadow(cx, baseY, cz, w * 0.72, d * 0.74, 0.72);

    const cabin = new THREE.Group();
    cabin.position.set(cx, floorY, cz);

    const wallMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0xb6a492,
      normalScale: 0.72,
      roughness: 0.9,
      envMapIntensity: 0.5,
    });
    const floorMat = makePhotoPBRMaterial(this.assets.textures.oakFloor, {
      color: 0xbba894,
      normalScale: 0.55,
      roughness: 0.84,
      envMapIntensity: 0.36,
    });
    const roofSnowMat = this.snowMat;
    const stoneMat = this.stoneMat;
    const frameMat = new THREE.MeshStandardMaterial({ color: 0x2a1d15, roughness: 0.85 });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0xc2daf0,
      transparent: true,
      opacity: 0.12,
      roughness: 0.05,
      metalness: 0.1,
      envMapIntensity: 1.1,
      side: THREE.DoubleSide,
    });

    // 石砌地基勒脚
    const foundationGeo = new THREE.BoxGeometry(w + 0.3, 0.55, d + 0.3);
    ensureUv2(foundationGeo);
    const foundation = new THREE.Mesh(foundationGeo, stoneMat);
    foundation.position.y = -0.35;
    cabin.add(foundation);

    const floorGeo = new THREE.BoxGeometry(w, 0.36, d);
    ensureUv2(floorGeo);
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.position.y = -0.18;
    floor.receiveShadow = true;
    cabin.add(floor);

    const porchGeo = new THREE.BoxGeometry(4.6, 0.32, 2.2);
    ensureUv2(porchGeo);
    const porch = new THREE.Mesh(porchGeo, floorMat);
    porch.position.set(0, -0.2, d * 0.5 + 1.05);
    porch.receiveShadow = true;
    cabin.add(porch);

    // 四角深色结构木柱
    for (const px of [-w * 0.5, w * 0.5]) {
      for (const pz of [-d * 0.5, d * 0.5]) {
        const cornerPost = new THREE.Mesh(new THREE.BoxGeometry(0.36, wallH + 0.1, 0.36), frameMat);
        cornerPost.position.set(px, wallH * 0.5, pz);
        cornerPost.castShadow = true;
        cabin.add(cornerPost);
      }
    }

    // 北墙
    const backWallGeo = new THREE.BoxGeometry(w, wallH, 0.34);
    ensureUv2(backWallGeo);
    const backWall = new THREE.Mesh(backWallGeo, wallMat);
    backWall.position.set(0, wallH * 0.5, -d * 0.5);
    backWall.castShadow = true;
    backWall.receiveShadow = true;
    cabin.add(backWall);

    // 东侧全景透明玻璃落地窗
    const eastLower = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.85, d), wallMat);
    eastLower.position.set(w * 0.5, 0.425, 0);
    const eastUpper = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.65, d), wallMat);
    eastUpper.position.set(w * 0.5, wallH - 0.325, 0);
    const eastGlass = new THREE.Mesh(new THREE.PlaneGeometry(d - 1.2, 2.15), glassMat);
    eastGlass.position.set(w * 0.5, 1.92, 0);
    eastGlass.rotation.y = Math.PI / 2;
    cabin.add(eastLower, eastUpper, eastGlass);

    for (const wz of [-d * 0.5 + 0.3, -1.3, 1.3, d * 0.5 - 0.3]) {
      const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.34, wallH, 0.18), frameMat);
      mullion.position.set(w * 0.5, wallH * 0.5, wz);
      cabin.add(mullion);
    }

    // 西侧全景玻璃窗
    const westLower = eastLower.clone();
    westLower.position.x = -w * 0.5;
    const westUpper = eastUpper.clone();
    westUpper.position.x = -w * 0.5;
    const westGlass = eastGlass.clone();
    westGlass.position.x = -w * 0.5;
    cabin.add(westLower, westUpper, westGlass);
    for (const wz of [-d * 0.5 + 0.3, 0, d * 0.5 - 0.3]) {
      const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.34, wallH, 0.18), frameMat);
      mullion.position.set(-w * 0.5, wallH * 0.5, wz);
      cabin.add(mullion);
    }

    // 南墙 + 自动推开实木门
    const sideW = (w - CABIN_POS.doorHalfWidth * 2) * 0.5;
    const frontL = new THREE.Mesh(new THREE.BoxGeometry(sideW, wallH, 0.34), wallMat);
    frontL.position.set(-w * 0.5 + sideW * 0.5, wallH * 0.5, d * 0.5);
    frontL.castShadow = true;
    frontL.receiveShadow = true;
    const frontR = frontL.clone();
    frontR.position.x = w * 0.5 - sideW * 0.5;
    const lintel = new THREE.Mesh(new THREE.BoxGeometry(CABIN_POS.doorHalfWidth * 2 + 0.2, 0.9, 0.36), wallMat);
    lintel.position.set(0, wallH - 0.45, d * 0.5);
    lintel.castShadow = true;
    cabin.add(frontL, frontR, lintel);

    // 立体深木门套 + 门廊承重立柱 + 门侧两扇温馨北欧冰霜小窗（全面提升暖炉小屋正面建筑精致度！）
    const doorFrameTop = new THREE.Mesh(new THREE.BoxGeometry(CABIN_POS.doorHalfWidth * 2 + 0.26, 0.18, 0.44), frameMat);
    doorFrameTop.position.set(0, wallH - 0.88, d * 0.5 + 0.04);
    const doorFrameL = new THREE.Mesh(new THREE.BoxGeometry(0.18, wallH - 0.82, 0.44), frameMat);
    doorFrameL.position.set(-CABIN_POS.doorHalfWidth - 0.04, (wallH - 0.82) * 0.5, d * 0.5 + 0.04);
    const doorFrameR = doorFrameL.clone();
    doorFrameR.position.x = CABIN_POS.doorHalfWidth + 0.04;
    cabin.add(doorFrameTop, doorFrameL, doorFrameR);

    // 门廊前檐双木立柱 + 纵横门廊承重梁 + 斜撑雀替木托架
    const porchBraceGeo = new THREE.BoxGeometry(0.14, 0.82, 0.14);
    const porchSideBeamGeo = new THREE.BoxGeometry(0.18, 0.2, 2.02);
    for (const px of [-2.12, 2.12]) {
      const porchCol = new THREE.Mesh(new THREE.BoxGeometry(0.2, wallH + 0.18, 0.2), frameMat);
      porchCol.position.set(px, wallH * 0.5, d * 0.5 + 1.85);
      porchCol.castShadow = true;
      cabin.add(porchCol);

      const sideBeam = new THREE.Mesh(porchSideBeamGeo, frameMat);
      sideBeam.position.set(px, wallH + 0.02, d * 0.5 + 0.92);
      sideBeam.castShadow = true;

      const kneeX = new THREE.Mesh(porchBraceGeo, frameMat);
      kneeX.position.set(px - Math.sign(px) * 0.3, wallH - 0.28, d * 0.5 + 1.85);
      kneeX.rotation.z = Math.sign(px) * 0.78;
      const kneeZ = new THREE.Mesh(porchBraceGeo, frameMat);
      kneeZ.position.set(px, wallH - 0.28, d * 0.5 + 1.55);
      kneeZ.rotation.x = -0.78;
      cabin.add(sideBeam, kneeX, kneeZ);
    }
    const porchBeam = new THREE.Mesh(new THREE.BoxGeometry(4.6, 0.2, 0.22), frameMat);
    porchBeam.position.set(0, wallH + 0.02, d * 0.5 + 1.85);
    cabin.add(porchBeam);

    // 正面门两侧带雪窗台的暖光冰霜小窗
    const cabinFrontWinMat = new THREE.MeshStandardMaterial({
      map: this.assets.textures.nordicWindow,
      emissiveMap: this.assets.textures.nordicWindow,
      emissive: new THREE.Color('#ffcf8c'),
      emissiveIntensity: 1.05,
      roughness: 0.24,
    });
    this.addRecessedNordicWindow(cabin, -2.92, 2.02, d * 0.5 + 0.16, 0, 1.05, 1.08, frameMat, roofSnowMat, cabinFrontWinMat);
    this.addRecessedNordicWindow(cabin, 2.92, 2.02, d * 0.5 + 0.16, 0, 1.05, 1.08, frameMat, roofSnowMat, cabinFrontWinMat);

    this.cabinDoorPivot = new THREE.Group();
    this.cabinDoorPivot.position.set(-CABIN_POS.doorHalfWidth + 0.08, 0, d * 0.5);
    const doorW = CABIN_POS.doorHalfWidth * 2 - 0.16;
    const doorMesh = new THREE.Mesh(new THREE.BoxGeometry(doorW, wallH - 0.95, 0.14), wallMat);
    doorMesh.position.set(doorW * 0.5, (wallH - 0.95) * 0.5, 0);
    doorMesh.castShadow = true;
    const handle = new THREE.Mesh(
      new THREE.SphereGeometry(0.055, 10, 10),
      new THREE.MeshStandardMaterial({ color: 0xd4aa62, metalness: 0.85, roughness: 0.25 }),
    );
    handle.position.set(doorW - 0.24, 1.12, 0.12);
    this.cabinDoorPivot.add(doorMesh, handle);
    cabin.add(this.cabinDoorPivot);

    // 三角山墙 + 雕塑感双坡厚雪顶 + 外露椽尾与大脊梁雕头 + 深色内顶板与木梁 + 檐下冰棱
    const gableShape = new THREE.Shape();
    gableShape.moveTo(-w * 0.5 - 0.1, 0);
    gableShape.lineTo(w * 0.5 + 0.1, 0);
    gableShape.lineTo(0, 2.4);
    gableShape.closePath();
    const gableGeo = new THREE.ExtrudeGeometry(gableShape, { depth: 0.34, bevelEnabled: false });
    ensureUv2(gableGeo);
    const gableBack = new THREE.Mesh(gableGeo, wallMat);
    gableBack.position.set(0, wallH - 0.05, -d * 0.5 - 0.17);
    const gableFront = new THREE.Mesh(gableGeo, wallMat);
    gableFront.position.set(0, wallH - 0.05, d * 0.5 - 0.17);
    cabin.add(gableBack, gableFront);

    const cabinRoofGeoL = buildSculptedSnowRoofGeometry(w * 0.68, 0.34, d + 2.74, -1, 41.2);
    const cabinRoofGeoR = buildSculptedSnowRoofGeometry(w * 0.68, 0.34, d + 2.74, 1, 57.9);
    const roofSlopeL = new THREE.Mesh(cabinRoofGeoL, roofSnowMat);
    roofSlopeL.position.set(-w * 0.27, wallH + 1.12, 0.4);
    roofSlopeL.rotation.z = 0.46;
    roofSlopeL.castShadow = true;
    roofSlopeL.receiveShadow = true;
    const roofSlopeR = new THREE.Mesh(cabinRoofGeoR, roofSnowMat);
    roofSlopeR.position.set(w * 0.27, wallH + 1.12, 0.4);
    roofSlopeR.rotation.z = -0.46;
    roofSlopeR.castShadow = true;
    roofSlopeR.receiveShadow = true;
    cabin.add(roofSlopeL, roofSlopeR);

    // 暖炉木屋屋脊厚雪条
    const cabinRidgeSnow = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, d + 2.78, 10), roofSnowMat);
    cabinRidgeSnow.rotation.x = Math.PI / 2;
    cabinRidgeSnow.position.set(0, wallH + 2.44, 0.4);
    cabin.add(cabinRidgeSnow);

    // 暖炉木屋两侧外露深木椽尾 + 前后山墙挑出脊梁雕头
    const cabinRafterGeo = new THREE.BoxGeometry(1.15, 0.15, 0.12);
    for (let rz = -d * 0.5 - 0.5; rz <= d * 0.5 + 1.45; rz += 0.96) {
      const rL = new THREE.Mesh(cabinRafterGeo, frameMat);
      rL.position.set(-4.92, wallH - 0.18, rz);
      rL.rotation.z = 0.46;
      rL.castShadow = true;
      const rR = new THREE.Mesh(cabinRafterGeo, frameMat);
      rR.position.set(4.92, wallH - 0.18, rz);
      rR.rotation.z = -0.46;
      rR.castShadow = true;
      cabin.add(rL, rR);
    }

    const cabinRidgeBeam = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.3, d + 3.65), frameMat);
    cabinRidgeBeam.position.set(0, wallH + 2.14, 0.4);
    cabinRidgeBeam.castShadow = true;
    cabin.add(cabinRidgeBeam);

    const cabinFinialGeo = new THREE.BoxGeometry(0.34, 0.36, 0.24);
    const cabinKingGeo = new THREE.BoxGeometry(0.16, 0.7, 0.16);
    const cabinCollarGeo = new THREE.BoxGeometry(3.4, 0.16, 0.16);
    for (const [zFinial, zKing, zCollar] of [
      [-d * 0.5 - 1.44, -d * 0.5 - 1.0, -d * 0.5 - 0.2],
      [d * 0.5 + 2.24, d * 0.5 + 1.8, d * 0.5 + 0.2],
    ]) {
      const fin = new THREE.Mesh(cabinFinialGeo, frameMat);
      fin.position.set(0, wallH + 2.14, zFinial);
      const kp = new THREE.Mesh(cabinKingGeo, frameMat);
      kp.position.set(0, wallH + 2.4, zKing);
      const col = new THREE.Mesh(cabinCollarGeo, frameMat);
      col.position.set(0, wallH + 1.12, zCollar);
      cabin.add(fin, kp, col);
    }

    this.addEaveIcicles(cabin, d + 1.8, -w * 0.55, wallH - 0.12, 0.35, true, 77);
    this.addEaveIcicles(cabin, d + 1.8, w * 0.55, wallH - 0.12, 0.35, true, 88);

    const innerCeilingL = new THREE.Mesh(new THREE.BoxGeometry(w * 0.64, 0.14, d + 0.1), wallMat);
    innerCeilingL.position.set(-w * 0.26, wallH + 0.95, 0);
    innerCeilingL.rotation.z = 0.46;
    const innerCeilingR = innerCeilingL.clone();
    innerCeilingR.position.x = w * 0.26;
    innerCeilingR.rotation.z = -0.46;
    cabin.add(innerCeilingL, innerCeilingR);

    for (const bz of [-2.4, 0, 2.4]) {
      const tieBeam = new THREE.Mesh(new THREE.BoxGeometry(w - 0.3, 0.22, 0.22), frameMat);
      tieBeam.position.set(0, wallH - 0.08, bz);
      cabin.add(tieBeam);
    }

    // 屋顶室外石砌烟囱（精准对准室内暖炉铸铁烟管）+ 暖屋炊烟！
    const extChimney = new THREE.Mesh(new THREE.BoxGeometry(0.9, 1.9, 0.9), stoneMat);
    extChimney.position.set(-0.98, wallH + 2.45, -d * 0.5 + 0.88);
    extChimney.castShadow = true;
    const extCap = new THREE.Mesh(new THREE.BoxGeometry(1.12, 0.16, 1.12), stoneMat);
    extCap.position.set(-0.98, wallH + 3.44, -d * 0.5 + 0.88);
    cabin.add(extChimney, extCap);
    this.createSmokePlume(new THREE.Vector3(cx - 0.98, floorY + wallH + 3.65, cz - d * 0.5 + 0.88), 16, 8.5);

    // 室内斯堪的纳维亚砖石暖炉 + 铸铁排烟管
    const heater = this.assets.models.heater.clone();
    heater.position.set(-0.95, 0.0, -d * 0.5 + 1.05);
    heater.scale.setScalar(1.22);
    cabin.add(heater);

    const fluePipe = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.11, 2.3, 14),
      new THREE.MeshStandardMaterial({ color: 0x1b1e23, metalness: 0.72, roughness: 0.52 }),
    );
    fluePipe.position.set(-0.98, 3.85, -d * 0.5 + 0.88);
    fluePipe.castShadow = true;
    cabin.add(fluePipe);

    const cabinFireLight = new THREE.PointLight(0xff9244, 15, 16, 1.75);
    cabinFireLight.position.set(-0.92, 1.25, -d * 0.5 + 2.35);
    // 严格限制点光源 6 面阴影相机距离为 16m，并在 update() 中仅玩家距小屋 < 26m 时开启，节省 6x 整场渲染开销！
    cabinFireLight.castShadow = false;
    cabinFireLight.shadow.camera.near = 0.25;
    cabinFireLight.shadow.camera.far = 16;
    cabinFireLight.shadow.mapSize.set(512, 512);
    cabinFireLight.shadow.bias = -0.002;
    cabin.add(cabinFireLight);
    this.cabinFireLight = cabinFireLight;

    this.addVolumetricFire(cabin, new THREE.Vector3(-0.96, 0.44, -d * 0.5 + 1.72), 0.36, 0.42);
    this.flames.push({ light: cabinFireLight, baseIntensity: 15 });

    const wallBracket = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.12, 0.42), frameMat);
    wallBracket.position.set(1.9, 2.25, -d * 0.5 + 0.36);
    const wallLantern = this.cloneLitLantern(1.45);
    wallLantern.position.set(1.9, 1.88, -d * 0.5 + 0.48);
    cabin.add(wallBracket, wallLantern);

    const woodTable = this.assets.models.woodTable.clone();
    woodTable.scale.setScalar(1.8);
    woodTable.position.set(1.45, 0, -1.55);
    cabin.add(woodTable);

    const oilLamp = this.assets.models.oilLamp.clone();
    oilLamp.scale.setScalar(0.56);
    oilLamp.position.set(1.32, 0.75, -1.62);
    oilLamp.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const mn = ((obj.material as THREE.Material)?.name || '').toLowerCase();
        if (mn.includes('flame')) {
          obj.material = new THREE.MeshStandardMaterial({
            color: 0xffe6a8,
            emissive: new THREE.Color('#ffaa3d'),
            emissiveIntensity: 3.0,
          });
        }
      }
    });
    cabin.add(oilLamp);

    const lampLight = new THREE.PointLight(0xffb562, 8.5, 10, 1.75);
    lampLight.position.set(1.32, 1.15, -1.62);
    cabin.add(lampLight);

    const mug = this.assets.models.coffeeMug.clone();
    mug.scale.setScalar(0.022);
    mug.position.set(1.62, 0.81, -1.48);
    cabin.add(mug);

    const steamOrigin = new THREE.Vector3(cx + 1.62, floorY + 0.9, cz - 1.48);
    const steam = this.createRisingParticles(steamOrigin, 8, 0.45, 0.08, '#dce8f5');
    (steam.points.material as THREE.PointsMaterial).opacity = 0.2;
    this.steamParticles.push(steam);

    const chair1 = this.assets.models.rockingChair.clone();
    chair1.position.set(0.55, -0.08, -0.45);
    chair1.rotation.y = 2.65;
    cabin.add(chair1);

    const chair2 = this.assets.models.rockingChair.clone();
    chair2.position.set(2.55, -0.08, -0.55);
    chair2.rotation.y = -2.35;
    cabin.add(chair2);

    const porchLantern = this.cloneLitLantern(1.55);
    porchLantern.position.set(1.45, 2.4, d * 0.5 + 0.35);
    cabin.add(porchLantern);

    const porchLight = new THREE.PointLight(0xffb562, 20, 22, 1.7);
    porchLight.position.set(0, 2.75, d * 0.5 + 1.6);
    cabin.add(porchLight);

    this.group.add(cabin);

    this.collisions.addBox(cx, cz, w + 1.2, d + 1.4, true, false);
    this.collisions.addBox(cx, cz - d * 0.5, w, 0.6, false, true);
    this.collisions.addBox(cx + w * 0.5, cz, 0.6, d, false, true);
    this.collisions.addBox(cx - w * 0.5, cz, 0.6, d, false, true);
    this.collisions.addBox(cx - w * 0.5 + sideW * 0.5, cz + d * 0.5, sideW, 0.6, false, true);
    this.collisions.addBox(cx + w * 0.5 - sideW * 0.5, cz + d * 0.5, sideW, 0.6, false, true);
    this.collisions.addBox(cx - 0.95, cz - d * 0.5 + 1.05, 1.6, 1.6, false, true);
  }

  /**
   * 冰湖岩岸与林间自然点缀（Poly Haven 扫描天然岩石 rock_07 + 古树桩 tree_stump_01 + 顶面世界法线积雪覆霜！）
   */
  private buildLakeshoreRocksAndStumps(): void {
    const net = getRoadNetwork();

    // 给 rock_07 和 tree_stump_01 模板材质注入顶面自然覆雪 Shader
    const applyDust = (root: THREE.Group, strength: number) => {
      root.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const m of mats) {
            if (m instanceof THREE.MeshStandardMaterial) {
              addSnowDustingToMaterial(m, strength);
            }
          }
        }
      });
    };
    applyDust(this.assets.models.rock, 0.85);
    applyDust(this.assets.models.stump, 0.78);

    let seed = 91827364;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    // 1) 沿冰湖岸线自然错落散布 28 块覆雪花岗岩巨石（严格避开栈桥区域与南岸入湖漂移斜坡！）
    let placedRocks = 0;
    for (let i = 0; i < 64 && placedRocks < 28; i++) {
      const ang = (i / 64) * Math.PI * 2 + (rand() - 0.5) * 0.14;
      const radialFactor = 0.95 + rand() * 0.17;
      const rx = LAKE_CENTER.x + Math.cos(ang) * LAKE_RX * radialFactor;
      const rz = LAKE_CENTER.z + Math.sin(ang) * LAKE_RZ * radialFactor;

      // 避开木栈桥通道
      if (rx < -24 && rx > -66 && Math.abs(rz - PIER_BOUNDS.centerZ) < 10) continue;
      // 避开南岸平缓入湖通道，确保玩家可丝滑把法拉利开上冰湖漂移！
      if (rz > 10 && rx > -22 && rx < 26) continue;
      if (net.distanceToRoad(rx, rz) < 6.8) continue;

      const ry = getTerrainHeight(rx, rz);
      const rock = this.assets.models.rock.clone();
      const s = 4.6 + rand() * 4.8; // 原始 0.32m -> 1.5m..3.0m 真实湖岸巨岩
      rock.scale.set(s * (0.9 + rand() * 0.22), s * (0.76 + rand() * 0.28), s * (0.9 + rand() * 0.22));
      rock.rotation.set((rand() - 0.5) * 0.18, rand() * Math.PI * 2, (rand() - 0.5) * 0.18);
      rock.position.set(rx, ry - 0.12, rz);
      this.group.add(rock);

      if (s > 6.2) {
        this.collisions.addCircle(rx, rz, s * 0.12, true, true);
      }
      placedRocks++;
    }

    // 2) 在篝火营地周边、森林暖炉小屋空地与林间路缘散布 16 个覆雪老树桩
    const stumpSpots: [number, number][] = [
      [85, 6],
      [98, 15],
      [96, 3],
      [-88, -62],
      [-103, -60],
      [-92, -73],
      [-60, 12],
      [-52, 34],
      [44, 58],
      [62, 36],
      [54, -44],
      [-32, -62],
      [26, -95],
      [-18, 44],
      [34, 40],
      [-64, -36],
    ];
    for (const [sx, sz] of stumpSpots) {
      if (net.distanceToRoad(sx, sz) < 5.6 || isOnFrozenLake(sx, sz)) continue;
      const sy = getTerrainHeight(sx, sz);
      const stump = this.assets.models.stump.clone();
      const s = 0.72 + rand() * 0.42;
      stump.scale.setScalar(s);
      stump.rotation.y = rand() * Math.PI * 2;
      stump.position.set(sx, sy + 0.04, sz);
      this.group.add(stump);
    }
  }

  /**
   * 沿主干道 6 处风景弯道手工布置北欧路标灯柱、雪覆原木栅栏与巨石古桩小景：
   * 自动沿道路外侧安全偏置 (>= 6.8m)，绝不阻塞行车与停车区！
   */
  private buildCuratedScenicVignettes(): void {
    const net = getRoadNetwork();

    const timberMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0x8a7562,
      normalScale: 0.72,
      roughness: 0.92,
    });
    const darkCapMat = new THREE.MeshStandardMaterial({ color: 0x261b13, roughness: 0.88 });
    const postGeo = new THREE.BoxGeometry(0.18, 2.65, 0.18);
    const armGeo = new THREE.BoxGeometry(0.78, 0.11, 0.11);
    const braceGeo = new THREE.BoxGeometry(0.42, 0.08, 0.08);
    const signBoardGeo = new THREE.BoxGeometry(0.72, 0.22, 0.06);
    const fencePostGeo = new THREE.BoxGeometry(0.14, 1.35, 0.14);
    const fenceRailGeo = new THREE.BoxGeometry(2.35, 0.09, 0.07);
    const railSnowGeo = new THREE.BoxGeometry(2.32, 0.06, 0.09);

    const lanternGlowMat = new THREE.SpriteMaterial({
      map: this.warmGlowTex,
      transparent: true,
      opacity: 0.26,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    // 6 处风景弯道：广场东口、篝火营地岔口、东北冰湖极光弯、盘山观景台入口、暖炉小屋岔口、西南雪坡弯
    const spots: { anchorX: number; anchorZ: number; outX: number; outZ: number; withFence: boolean; seed: number }[] = [
      { anchorX: 38, anchorZ: 74, outX: 46, outZ: 84, withFence: true, seed: 11 },
      { anchorX: 82, anchorZ: 18, outX: 91, outZ: 23, withFence: false, seed: 23 },
      { anchorX: 70, anchorZ: -64, outX: 79, outZ: -73, withFence: true, seed: 37 },
      { anchorX: 32, anchorZ: -74, outX: 24, outZ: -84, withFence: false, seed: 53 },
      { anchorX: -78, anchorZ: -56, outX: -82, outZ: -46, withFence: false, seed: 71 },
      { anchorX: -68, anchorZ: 36, outX: -78, outZ: 40, withFence: true, seed: 89 },
    ];

    for (const sp of spots) {
      // 找到距锚点最近的道路采样点与切线方向
      let best = net.samples[0];
      let bestD2 = Infinity;
      for (let i = 0; i < net.samples.length; i++) {
        const s = net.samples[i];
        const dx = s.x - sp.anchorX;
        const dz = s.z - sp.anchorZ;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) {
          bestD2 = d2;
          best = s;
        }
      }

      const nx = -best.tz;
      const nz = best.tx;
      const toOutX = sp.outX - best.x;
      const toOutZ = sp.outZ - best.z;
      const side = nx * toOutX + nz * toOutZ >= 0 ? 1 : -1;

      // 沿外法线步进至距任何道路 >= 7.0m 且远离冰湖
      let vx = best.x + nx * side * 7.4;
      let vz = best.z + nz * side * 7.4;
      let safe = false;
      for (let offset = 7.4; offset <= 10.6; offset += 0.8) {
        const tx = best.x + nx * side * offset;
        const tz = best.z + nz * side * offset;
        if (net.distanceToRoad(tx, tz) >= 6.8 && !isOnFrozenLake(tx, tz) && lakeNormalizedDist(tx, tz) > 1.08) {
          vx = tx;
          vz = tz;
          safe = true;
          break;
        }
      }
      if (!safe) continue;

      const vy = getTerrainHeight(vx, vz);
      const roadAngle = Math.atan2(best.tx, best.tz);

      const vignette = new THREE.Group();
      vignette.position.set(vx, vy, vz);
      vignette.rotation.y = roadAngle;

      // 1) 北欧木质路标灯柱 + 挑臂黄铜灯笼 + 柱顶积雪帽（柱脚深埋入雪坡 0.35m 绝不悬空）
      const post = new THREE.Mesh(postGeo, timberMat);
      post.position.set(0, 0.98, 0);
      post.castShadow = true;
      post.receiveShadow = true;

      const cap = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.1, 0.26), darkCapMat);
      cap.position.set(0, 2.32, 0);
      const capSnow = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.08, 0.28), this.snowMat);
      capSnow.position.set(0, 2.4, 0);

      // local +X 指向 (-nx, -nz)，因此 +side 精准朝向道路内侧！
      const inwardSign = side;
      const arm = new THREE.Mesh(armGeo, darkCapMat);
      arm.position.set(inwardSign * 0.34, 2.08, 0);
      const brace = new THREE.Mesh(braceGeo, darkCapMat);
      brace.position.set(inwardSign * 0.18, 1.88, 0);
      brace.rotation.z = inwardSign * 0.78;
      const board = new THREE.Mesh(signBoardGeo, timberMat);
      board.position.set(inwardSign * 0.24, 1.56, 0.09);

      const lantern = this.cloneLitLantern(1.18);
      lantern.position.set(inwardSign * 0.64, 1.62, 0);

      const glow = new THREE.Sprite(lanternGlowMat);
      glow.position.set(inwardSign * 0.64, 1.82, 0);
      glow.scale.set(1.75, 1.75, 1);

      vignette.add(post, cap, capSnow, arm, brace, board, lantern, glow);

      // 2) 外弯搭配 2 跨积雪乡村原木防雪栅栏（3 根深扎地基木桩稳固衔接）
      if (sp.withFence) {
        const fenceX = -inwardSign * 0.32;
        const startPost = new THREE.Mesh(fencePostGeo, timberMat);
        startPost.position.set(fenceX, 0.38, 0.55);
        startPost.castShadow = true;
        vignette.add(startPost);
        for (let b = 0; b < 2; b++) {
          const zMid = 1.72 + b * 2.35;
          const endPost = new THREE.Mesh(fencePostGeo, timberMat);
          endPost.position.set(fenceX, 0.38, zMid + 1.17);
          endPost.castShadow = true;
          const railTop = new THREE.Mesh(fenceRailGeo, timberMat);
          railTop.position.set(fenceX, 0.82, zMid);
          railTop.rotation.y = Math.PI / 2;
          railTop.castShadow = true;
          const railBot = new THREE.Mesh(fenceRailGeo, timberMat);
          railBot.position.set(fenceX, 0.44, zMid);
          railBot.rotation.y = Math.PI / 2;
          const rSnow = new THREE.Mesh(railSnowGeo, this.snowMat);
          rSnow.position.set(fenceX, 0.89, zMid);
          rSnow.rotation.y = Math.PI / 2;
          vignette.add(endPost, railTop, railBot, rSnow);
        }
      }

      this.group.add(vignette);

      // 3) 路标后方外侧成对覆雪花岗岩巨石 + 沧桑古树桩，增强近景视觉层次
      const rx1 = vx + nx * side * 1.45 + best.tx * 1.15;
      const rz1 = vz + nz * side * 1.45 + best.tz * 1.15;
      if (net.distanceToRoad(rx1, rz1) >= 6.8 && !isOnFrozenLake(rx1, rz1)) {
        const rock1 = this.assets.models.rock.clone();
        const s1 = 4.4 + (sp.seed % 5) * 0.45;
        rock1.scale.set(s1, s1 * 0.82, s1 * 0.94);
        rock1.rotation.set(0.05, sp.seed * 1.3, -0.04);
        rock1.position.set(rx1, getTerrainHeight(rx1, rz1) - 0.14, rz1);
        this.group.add(rock1);
      }

      const sx2 = vx + nx * side * 1.7 - best.tx * 1.35;
      const sz2 = vz + nz * side * 1.7 - best.tz * 1.35;
      if (net.distanceToRoad(sx2, sz2) >= 6.8 && !isOnFrozenLake(sx2, sz2)) {
        const stump = this.assets.models.stump.clone();
        stump.scale.setScalar(0.84 + (sp.seed % 3) * 0.12);
        stump.rotation.y = sp.seed * 0.9;
        stump.position.set(sx2, getTerrainHeight(sx2, sz2) + 0.03, sz2);
        this.group.add(stump);
      }

      this.collisions.addCircle(vx, vz, 0.55, true, true);
    }
  }

  /**
   * 340+ 棵多形态 3A SpeedTree 写实针叶密林（挺拔高山云杉 + 丰满覆雪冷杉 + 林缘低矮幼松灌木！）
   * 仅 8 次 Draw Calls，枝裙低垂至 0.6m 贴雪生长，并带实例微色差！
   */
  private buildPhotorealSpruceForest(): void {
    const net = getRoadNetwork();

    interface TreePlacement {
      x: number;
      y: number;
      z: number;
      scale: number;
      rot: number;
      tint: THREE.Color;
    }

    const tallList: TreePlacement[] = [];
    const broadList: TreePlacement[] = [];
    const saplingList: TreePlacement[] = [];

    let seed = 20261224;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const foliageTints = [
      new THREE.Color('#dce8e4'),
      new THREE.Color('#cbdcd6'),
      new THREE.Color('#e6f0f4'),
      new THREE.Color('#c2d3ce'),
    ];

    const isBlockedArea = (x: number, z: number, minRoadDist: number, minLakeD: number, maxDist: number): boolean => {
      if (Math.hypot(x, z) > maxDist) return true;
      if (lakeNormalizedDist(x, z) < minLakeD) return true;
      if (net.distanceToRoad(x, z) < minRoadDist) return true;
      if (Math.hypot(x, z - 62) < 34) return true;
      if (Math.hypot(x - 92, z - 10) < 13.5) return true;
      if (Math.hypot(x - 12, z + 128) < 18.5) return true;
      if (z > -126 && z < -62 && x > -22 && x < 44) return true; // 雪山观景台全景走廊
      if (Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z) < 14.5) return true;
      if (Math.hypot(x + 48, z + 12) < 13.5) return true;
      // 避开过陡崖坡，防止树冠边缘悬空
      const dhx = getTerrainHeight(x + 1.5, z) - getTerrainHeight(x - 1.5, z);
      const dhz = getTerrainHeight(x, z + 1.5) - getTerrainHeight(x, z - 1.5);
      if (Math.hypot(dhx, dhz) / 3.0 > 0.55) return true;
      return false;
    };

    // 生成 255 棵成年高矮冷杉（严格限定于 dist <= 150m 的山谷缓坡，绝不生成在 158m+ 陡峭外环山脊造成浮空锥体！）
    let attempts = 0;
    while (tallList.length + broadList.length < 255 && attempts < 5200) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 24 + Math.pow(rand(), 0.74) * 126;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;
      if (isBlockedArea(x, z, 8.4, 1.15, 150)) continue;

      const y = getTerrainHeight(x, z);
      const tint = foliageTints[Math.floor(rand() * foliageTints.length)];
      if (rand() < 0.52) {
        tallList.push({ x, y, z, scale: 0.86 + rand() * 0.72, rot: rand() * Math.PI * 2, tint });
      } else {
        broadList.push({ x, y, z, scale: 0.8 + rand() * 0.64, rot: rand() * Math.PI * 2, tint });
      }
    }

    // 生成 90 棵林缘低矮雪松幼苗与灌木丛（严格限定于 dist <= 144m，自然填补树脚与路侧留白）
    attempts = 0;
    while (saplingList.length < 90 && attempts < 2800) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 26 + Math.pow(rand(), 0.8) * 118;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;
      if (isBlockedArea(x, z, 6.9, 1.09, 144)) continue;

      const y = getTerrainHeight(x, z);
      const tint = foliageTints[Math.floor(rand() * foliageTints.length)];
      saplingList.push({ x, y, z, scale: 0.7 + rand() * 0.68, rot: rand() * Math.PI * 2, tint });
    }

    const trunkMat = this.barkMat;
    const foliageMat = new THREE.MeshStandardMaterial({
      map: this.assets.textures.spruceBranch,
      alphaTest: 0.34,
      side: THREE.DoubleSide,
      roughness: 0.86,
      metalness: 0.03,
      emissive: new THREE.Color('#091310'),
      emissiveIntensity: 0.4,
      envMapIntensity: 0.68,
    });
    enhanceWindFoliageMaterial(foliageMat, this.timeUniform);
    const contactMat = new THREE.MeshBasicMaterial({
      map: this.contactShadowTex,
      transparent: true,
      opacity: 0.52,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });

    const upVec = new THREE.Vector3(0, 1, 0);
    const slopeNormal = new THREE.Vector3();
    const slopeQuat = new THREE.Quaternion();

    const addVariant = (
      list: TreePlacement[],
      trunkH: number,
      trunkRBot: number,
      crownGeo: THREE.BufferGeometry,
      shadowSize: number,
      addColliders: boolean,
      sinkDepth: number,
    ) => {
      if (list.length === 0) return;
      // 树干底部向下延伸 0.55m 并配合下沉放置，确保山坡树脚 100% 扎实扎入雪地绝不浮空
      const trunkGeo = new THREE.CylinderGeometry(trunkRBot * 0.28, trunkRBot * 1.12, trunkH + 0.55, 8);
      trunkGeo.translate(0, trunkH * 0.5 - 0.275, 0);
      ensureUv2(trunkGeo);

      const shadowGeo = new THREE.PlaneGeometry(shadowSize, shadowSize);
      shadowGeo.rotateX(-Math.PI / 2);

      const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, list.length);
      const crowns = new THREE.InstancedMesh(crownGeo, foliageMat, list.length);
      const shadows = new THREE.InstancedMesh(shadowGeo, contactMat, list.length);

      trunks.castShadow = true;
      crowns.castShadow = true;
      crowns.receiveShadow = true;
      shadows.userData.skipGTAO = true;

      const dummy = new THREE.Object3D();
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        dummy.position.set(c.x, c.y - sinkDepth, c.z);
        dummy.rotation.set(0, c.rot, 0);
        dummy.scale.setScalar(c.scale);
        dummy.updateMatrix();
        trunks.setMatrixAt(i, dummy.matrix);
        crowns.setMatrixAt(i, dummy.matrix);
        crowns.setColorAt(i, c.tint);

        // 接触阴影自动贴合局部坡面法线，避免斜坡阴影方片半边悬空
        const dhx = getTerrainHeight(c.x + 1.0, c.z) - getTerrainHeight(c.x - 1.0, c.z);
        const dhz = getTerrainHeight(c.x, c.z + 1.0) - getTerrainHeight(c.x, c.z - 1.0);
        slopeNormal.set(-dhx * 0.5, 1.0, -dhz * 0.5).normalize();
        slopeQuat.setFromUnitVectors(upVec, slopeNormal);
        dummy.position.set(c.x, c.y + 0.05, c.z);
        dummy.quaternion.copy(slopeQuat);
        dummy.scale.setScalar(c.scale);
        dummy.updateMatrix();
        shadows.setMatrixAt(i, dummy.matrix);

        if (addColliders && Math.hypot(c.x, c.z) < 155) {
          this.collisions.addCircle(c.x, c.z, 0.72 * c.scale, true, true);
        }
      }
      if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
      this.group.add(trunks, crowns, shadows);
    };

    // 变体 A：挺拔高山冷杉（枝裙 0.72m 起，树干直贯树顶绝不脱节）
    addVariant(
      tallList,
      10.1,
      0.34,
      buildPhotorealSpruceCrownGeometry(8, 8, 0.72, 10.4, 2.75, 0.22, 1),
      4.8,
      true,
      0.35,
    );
    // 变体 B：丰满覆雪宽冠冷杉（枝裙 0.60m 起几乎垂地，雪感浑厚）
    addVariant(
      broadList,
      7.9,
      0.38,
      buildPhotorealSpruceCrownGeometry(7, 9, 0.6, 8.2, 3.45, 0.27, 29),
      5.5,
      true,
      0.35,
    );
    // 变体 C：低矮雪松幼苗灌木（0.18m 贴地生长，自然过渡林缘）
    addVariant(
      saplingList,
      2.85,
      0.16,
      buildPhotorealSpruceCrownGeometry(5, 7, 0.18, 3.1, 1.72, 0.24, 57),
      2.8,
      false,
      0.22,
    );
  }

  markLandmarkDiscovered(_id: string): void {
    // 物理写实版本不再使用反物理垂直光柱，打卡进度通过罗盘与烟花演出反馈
  }

  triggerCelebration(): void {
    this.celebrationBoost = 24;
  }

  update(dt: number, elapsed: number, playerPos: THREE.Vector3): void {
    this.timeUniform.value = elapsed;
    this.lastPlayerPos.copy(playerPos);
    this.syncCabinShadow(playerPos);
    this.syncLakeReflector(playerPos);

    if (this.celebrationBoost > 0) {
      this.celebrationBoost = Math.max(0, this.celebrationBoost - dt);
    }

    const speedMul = this.celebrationBoost > 0 ? 3.2 : 1.0;
    for (let i = 0; i < this.treeLights.length; i++) {
      const item = this.treeLights[i];
      const pulse = 0.55 + 0.45 * Math.sin(elapsed * 2.1 * speedMul + item.phase);
      const mat = item.mesh.material as THREE.MeshStandardMaterial;
      mat.emissiveIntensity = 1.0 + pulse * 1.8;
    }

    for (const f of this.flames) {
      if (f.light && f.baseIntensity) {
        f.light.intensity =
          f.baseIntensity * (0.86 + 0.14 * Math.sin(elapsed * 11.5) + 0.06 * Math.cos(elapsed * 19.3));
      }
      if (f.sparks) {
        const p = f.sparks.positions;
        const count = p.length / 3;
        for (let i = 0; i < count; i++) {
          const idx = i * 3;
          p[idx + 1] += (0.95 + (i % 4) * 0.28) * dt;
          p[idx] += Math.sin(elapsed * 2.4 + i) * 0.28 * dt;
          p[idx + 2] += Math.cos(elapsed * 2.1 + i) * 0.28 * dt;
          if (p[idx + 1] > f.sparks.origin.y + f.sparks.maxRise) {
            p[idx] = f.sparks.origin.x + (Math.random() - 0.5) * 0.65;
            p[idx + 1] = f.sparks.origin.y;
            p[idx + 2] = f.sparks.origin.z + (Math.random() - 0.5) * 0.65;
          }
        }
        f.sparks.points.geometry.attributes.position.needsUpdate = true;
      }
    }

    for (const st of this.steamParticles) {
      const p = st.positions;
      const count = p.length / 3;
      for (let i = 0; i < count; i++) {
        const idx = i * 3;
        p[idx + 1] += 0.18 * dt;
        p[idx] += Math.sin(elapsed * 1.6 + i) * 0.04 * dt;
        if (p[idx + 1] > st.origin.y + 0.45) {
          p[idx] = st.origin.x + (Math.random() - 0.5) * 0.08;
          p[idx + 1] = st.origin.y;
          p[idx + 2] = st.origin.z + (Math.random() - 0.5) * 0.08;
        }
      }
      st.points.geometry.attributes.position.needsUpdate = true;
    }

    // 木屋烟囱炊烟随寒夜微风缓缓飘升
    for (const sm of this.smokePlumes) {
      const p = sm.positions;
      const count = p.length / 3;
      for (let i = 0; i < count; i++) {
        const idx = i * 3;
        p[idx + 1] += (0.72 + (i % 3) * 0.15) * dt;
        p[idx] += (0.45 + Math.sin(elapsed * 0.9 + i) * 0.22) * dt;
        p[idx + 2] += (0.18 + Math.cos(elapsed * 0.8 + i) * 0.18) * dt;
        if (p[idx + 1] > sm.origin.y + sm.maxRise) {
          p[idx] = sm.origin.x + (Math.random() - 0.5) * 0.28;
          p[idx + 1] = sm.origin.y;
          p[idx + 2] = sm.origin.z + (Math.random() - 0.5) * 0.28;
        }
      }
      sm.points.geometry.attributes.position.needsUpdate = true;
    }

    const doorWorldX = CABIN_POS.x;
    const doorWorldZ = CABIN_POS.z + CABIN_POS.depth * 0.5;
    const distToDoor = Math.hypot(playerPos.x - doorWorldX, playerPos.z - doorWorldZ);
    const targetOpen = distToDoor < 5.0 ? 1 : 0;
    this.cabinDoorOpen = THREE.MathUtils.lerp(this.cabinDoorOpen, targetOpen, dt * 3.8);
    if (this.cabinDoorPivot) {
      this.cabinDoorPivot.rotation.y = -this.cabinDoorOpen * 1.48;
    }
  }
}
