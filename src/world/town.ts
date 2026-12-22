import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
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
  isOnFrozenLake,
  lakeNormalizedDist,
} from './terrain';
import { createContactShadowTexture, createGlowTexture, createSoftMistTexture } from './textures';
import {
  addSnowDustingToMaterial,
  createVolumetricFlameMaterial,
  enhanceFrozenLakeMaterial,
  enhanceSnowGroundMaterial,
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

    this.buildTerrain();
    this.buildFrozenLake();
    this.buildRoadsAndStreetLamps();
    this.buildChristmasSquare();
    this.buildCampfireSite();
    this.buildLakePier();
    this.buildSummitOverlook();
    this.buildWalkInCabin();
    this.buildLakeshoreRocksAndStumps();
    this.buildPhotorealSpruceForest();

    scene.add(this.group);
  }

  setShadowsEnabled(enabled: boolean): void {
    if (this.cabinFireLight) {
      this.cabinFireLight.castShadow = enabled;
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
      pos.setY(i, getTerrainHeight(x, z));
    }
    geo.computeVertexNormals();

    const mat = makePhotoPBRMaterial(this.assets.textures.snow, {
      color: 0xdbe6f2,
      normalScale: 0.42,
      roughness: 0.96,
      metalness: 0.02,
      envMapIntensity: 0.62,
      aoMapIntensity: 0.65,
    });
    enhanceSnowGroundMaterial(mat, this.timeUniform);

    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    this.group.add(mesh);
  }

  /**
   * 物理写实深邃黑冰湖面 + 径向有机白霜岸线渐变（彻底消除机械切边与灰白水银反光！）
   */
  private buildFrozenLake(): void {
    const iceGeo = new THREE.PlaneGeometry(LAKE_RX * 2.18, LAKE_RZ * 2.18, 56, 56);
    iceGeo.rotateX(-Math.PI / 2);
    ensureUv2(iceGeo);

    const iceMat = new THREE.MeshPhysicalMaterial({
      color: 0x050d18,
      normalMap: this.assets.textures.snow.normalMap,
      normalScale: new THREE.Vector2(0.065, 0.065),
      roughness: 0.055,
      metalness: 0.22,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      envMapIntensity: 1.38,
      transparent: true,
      depthWrite: true,
    });
    enhanceFrozenLakeMaterial(iceMat, LAKE_CENTER.x, LAKE_CENTER.z, LAKE_RX * 1.04, LAKE_RZ * 1.04);

    const lake = new THREE.Mesh(iceGeo, iceMat);
    lake.position.set(LAKE_CENTER.x, 0.04, LAKE_CENTER.z);
    lake.receiveShadow = true;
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

    const roadMat = makePhotoPBRMaterial(this.assets.textures.asphaltSnow, {
      color: 0xc2ccd8,
      normalScale: 0.72,
      roughness: 0.78,
      metalness: 0.06,
      envMapIntensity: 0.95,
      transparent: true,
    });
    roadMat.polygonOffset = true;
    roadMat.polygonOffsetFactor = -2;
    roadMat.polygonOffsetUnits = -2;
    roadMat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <alphamap_fragment>',
        `#include <alphamap_fragment>
        float edgeFade = smoothstep(0.0, 0.14, vMapUv.x) * smoothstep(1.0, 0.86, vMapUv.x);
        diffuseColor.a *= edgeFade;`,
      );
    };
    roadMat.customProgramCacheKey = () => 'photoreal-asphalt-snow-edge';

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

    const glow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.28,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    glow.position.set(x, y + 4.7, z);
    glow.scale.set(3.2, 3.2, 1);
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
    const plazaMat = makePhotoPBRMaterial(this.assets.textures.stoneWall, {
      color: 0x8a95a4,
      normalScale: 0.55,
      roughness: 0.85,
      metalness: 0.04,
      envMapIntensity: 0.65,
    });
    const plaza = new THREE.Mesh(plazaGeo, plazaMat);
    plaza.position.set(cx, baseY + 0.04, cz);
    plaza.receiveShadow = true;
    this.group.add(plaza);

    this.addContactShadow(cx, baseY + 0.14, cz, 7.6, 7.6, 0.72);

    // 15.5m 照片级写实圣诞巨树（枝裙低垂至 1.15m 更丰满挺拔！）
    const treeGroup = new THREE.Group();
    treeGroup.position.set(cx, baseY + 0.15, cz);

    const barkGeo = new THREE.CylinderGeometry(0.22, 0.78, 12.5, 14);
    ensureUv2(barkGeo);
    const barkMat = makePhotoPBRMaterial(this.assets.textures.pineBark, {
      normalScale: 0.9,
      roughness: 0.95,
    });
    const trunk = new THREE.Mesh(barkGeo, barkMat);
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
   * 屋檐悬挂晶莹冰棱集群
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
    for (let i = 0; i < count; i++) {
      const frac = (i + 0.5) / count - 0.5;
      const hash = Math.abs(Math.sin((i + 1) * 19.37 + seed * 7.13));
      if (hash < 0.34) continue; // 自然错落留白，不呆板等距
      const icicleH = 0.22 + hash * 0.36;
      const icicleR = 0.02 + hash * 0.014;
      const cone = new THREE.Mesh(new THREE.ConeGeometry(icicleR, icicleH, 5), this.icicleMat);
      cone.rotation.x = Math.PI; // 尖端朝下
      const offset = frac * (spanLength - 0.5);
      cone.position.set(
        alongZ ? xPos : xPos + offset,
        yPos - icicleH * 0.45,
        alongZ ? zPos + offset : zPos,
      );
      parent.add(cone);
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
    const roofSnowMat = makePhotoPBRMaterial(this.assets.textures.snow, {
      color: 0xd6e4f2,
      normalScale: 0.35,
      roughness: 0.95,
    });
    const stoneMat = makePhotoPBRMaterial(this.assets.textures.stoneWall, {
      color: 0x9aa4b0,
      normalScale: 0.74,
      roughness: 0.92,
    });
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

    // 3) 四角粗壮深色结构立柱 + 屋檐横梁装饰带（彻底打破“光板盒子”感！）
    const cornerGeo = new THREE.BoxGeometry(0.32, 4.25, 0.32);
    for (const cx of [-3.58, 3.58]) {
      for (const cz of [-2.98, 2.98]) {
        const col = new THREE.Mesh(cornerGeo, trimMat);
        col.position.set(cx, 2.65, cz);
        col.castShadow = true;
        g.add(col);
      }
    }
    const bandFront = new THREE.Mesh(new THREE.BoxGeometry(7.46, 0.16, 0.14), trimMat);
    bandFront.position.set(0, 0.72, 3.04);
    const bandBack = bandFront.clone();
    bandBack.position.z = -3.04;
    g.add(bandFront, bandBack);

    // 4) 山墙 + 双层屋顶（下层深木封檐板 + 上层厚实覆雪坡顶）+ 屋檐晶莹冰棱！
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

    const fasciaGeo = new THREE.BoxGeometry(4.92, 0.16, 7.12);
    const roofTimberL = new THREE.Mesh(fasciaGeo, trimMat);
    roofTimberL.position.set(-2.0, 5.74, 0);
    roofTimberL.rotation.z = 0.56;
    const roofTimberR = roofTimberL.clone();
    roofTimberR.position.x = 2.0;
    roofTimberR.rotation.z = -0.56;
    g.add(roofTimberL, roofTimberR);

    const slopeGeo = new THREE.BoxGeometry(5.05, 0.34, 7.28);
    ensureUv2(slopeGeo);
    const roofL = new THREE.Mesh(slopeGeo, roofSnowMat);
    roofL.position.set(-1.98, 5.96, 0);
    roofL.rotation.z = 0.56;
    roofL.castShadow = true;
    roofL.receiveShadow = true;
    const roofR = roofL.clone();
    roofR.position.x = 1.98;
    roofR.rotation.z = -0.56;
    g.add(roofL, roofR);

    // 屋脊厚雪条
    const ridgeSnow = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 7.3, 8), roofSnowMat);
    ridgeSnow.rotation.x = Math.PI / 2;
    ridgeSnow.position.set(0, 7.24, 0);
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
    const canopySnow = new THREE.Mesh(new THREE.BoxGeometry(2.42, 0.2, 1.44), roofSnowMat);
    canopySnow.position.set(0, 3.46, 3.66);
    canopySnow.rotation.x = 0.24;
    canopySnow.castShadow = true;

    const postL = new THREE.Mesh(new THREE.BoxGeometry(0.14, 2.9, 0.14), trimMat);
    postL.position.set(-0.98, 1.75, 4.18);
    postL.castShadow = true;
    const postR = postL.clone();
    postR.position.x = 0.98;
    g.add(doorFrame, door, step, canopyTimber, canopySnow, postL, postR);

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

    let pierIdx = 0;
    for (let x = PIER_BOUNDS.minX + 3; x <= PIER_BOUNDS.maxX - 1; x += 6.5) {
      pierIdx++;
      for (const side of [-1, 1]) {
        const z = PIER_BOUNDS.centerZ + side * (PIER_BOUNDS.halfWidth - 0.22);
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.85, 0.18), postMat);
        post.position.set(x, PIER_BOUNDS.deckY + 0.42, z);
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
    const roofSnowMat = makePhotoPBRMaterial(this.assets.textures.snow, {
      color: 0xd4e2f0,
      normalScale: 0.35,
      roughness: 0.95,
    });
    const stoneMat = makePhotoPBRMaterial(this.assets.textures.stoneWall, {
      color: 0x949ea8,
      normalScale: 0.7,
      roughness: 0.92,
    });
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

    // 门廊前檐双木立柱 + 门廊横梁
    for (const px of [-2.12, 2.12]) {
      const porchCol = new THREE.Mesh(new THREE.BoxGeometry(0.2, wallH + 0.18, 0.2), frameMat);
      porchCol.position.set(px, wallH * 0.5, d * 0.5 + 1.85);
      porchCol.castShadow = true;
      cabin.add(porchCol);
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

    // 三角山墙 + 双坡厚雪顶 + 深色内顶板与木梁 + 檐下冰棱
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

    const roofSlopeL = new THREE.Mesh(new THREE.BoxGeometry(w * 0.68, 0.32, d + 2.7), roofSnowMat);
    roofSlopeL.position.set(-w * 0.27, wallH + 1.12, 0.4);
    roofSlopeL.rotation.z = 0.46;
    const roofSlopeR = roofSlopeL.clone();
    roofSlopeR.position.x = w * 0.27;
    roofSlopeR.rotation.z = -0.46;
    cabin.add(roofSlopeL, roofSlopeR);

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
    cabinFireLight.castShadow = true;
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

    const isBlockedArea = (x: number, z: number, minRoadDist: number, minLakeD: number): boolean => {
      if (lakeNormalizedDist(x, z) < minLakeD) return true;
      if (net.distanceToRoad(x, z) < minRoadDist) return true;
      if (Math.hypot(x, z - 62) < 34) return true;
      if (Math.hypot(x - 92, z - 10) < 13.5) return true;
      if (Math.hypot(x - 12, z + 128) < 18.5) return true;
      if (z > -126 && z < -62 && x > -22 && x < 44) return true; // 雪山观景台全景走廊
      if (Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z) < 14.5) return true;
      if (Math.hypot(x + 48, z + 12) < 13.5) return true;
      return false;
    };

    // 生成 255 棵成年高矮冷杉（A 挺拔高山云杉 / B 丰满低垂冷杉）
    let attempts = 0;
    while (tallList.length + broadList.length < 255 && attempts < 4200) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 24 + Math.pow(rand(), 0.72) * 176;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;
      if (isBlockedArea(x, z, 8.4, 1.15)) continue;

      const y = getTerrainHeight(x, z);
      const tint = foliageTints[Math.floor(rand() * foliageTints.length)];
      if (rand() < 0.52) {
        tallList.push({ x, y, z, scale: 0.86 + rand() * 0.72, rot: rand() * Math.PI * 2, tint });
      } else {
        broadList.push({ x, y, z, scale: 0.8 + rand() * 0.64, rot: rand() * Math.PI * 2, tint });
      }
    }

    // 生成 90 棵林缘低矮雪松幼苗与灌木丛（自然填补树脚与路侧留白，营造 3A 层次感！）
    attempts = 0;
    while (saplingList.length < 90 && attempts < 2200) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 26 + Math.pow(rand(), 0.78) * 155;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;
      if (isBlockedArea(x, z, 6.9, 1.09)) continue;

      const y = getTerrainHeight(x, z);
      const tint = foliageTints[Math.floor(rand() * foliageTints.length)];
      saplingList.push({ x, y, z, scale: 0.7 + rand() * 0.68, rot: rand() * Math.PI * 2, tint });
    }

    const trunkMat = makePhotoPBRMaterial(this.assets.textures.pineBark, {
      normalScale: 0.85,
      roughness: 0.95,
    });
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
    const contactMat = new THREE.MeshBasicMaterial({
      map: this.contactShadowTex,
      transparent: true,
      opacity: 0.52,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });

    const addVariant = (
      list: TreePlacement[],
      trunkH: number,
      trunkRBot: number,
      crownGeo: THREE.BufferGeometry,
      shadowSize: number,
      addColliders: boolean,
    ) => {
      if (list.length === 0) return;
      const trunkGeo = new THREE.CylinderGeometry(trunkRBot * 0.28, trunkRBot, trunkH, 8);
      trunkGeo.translate(0, trunkH * 0.5, 0);
      ensureUv2(trunkGeo);

      const shadowGeo = new THREE.PlaneGeometry(shadowSize, shadowSize);
      shadowGeo.rotateX(-Math.PI / 2);

      const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, list.length);
      const crowns = new THREE.InstancedMesh(crownGeo, foliageMat, list.length);
      const shadows = new THREE.InstancedMesh(shadowGeo, contactMat, list.length);

      trunks.castShadow = true;
      crowns.castShadow = true;
      crowns.receiveShadow = true;

      const dummy = new THREE.Object3D();
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        dummy.position.set(c.x, c.y - 0.12, c.z);
        dummy.rotation.set(0, c.rot, 0);
        dummy.scale.setScalar(c.scale);
        dummy.updateMatrix();
        trunks.setMatrixAt(i, dummy.matrix);
        crowns.setMatrixAt(i, dummy.matrix);
        crowns.setColorAt(i, c.tint);

        dummy.position.set(c.x, c.y + 0.06, c.z);
        dummy.rotation.set(0, 0, 0);
        dummy.updateMatrix();
        shadows.setMatrixAt(i, dummy.matrix);

        if (addColliders && Math.hypot(c.x, c.z) < 168) {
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
      5.2,
      true,
    );
    // 变体 B：丰满覆雪宽冠冷杉（枝裙 0.60m 起几乎垂地，雪感浑厚）
    addVariant(
      broadList,
      7.9,
      0.38,
      buildPhotorealSpruceCrownGeometry(7, 9, 0.6, 8.2, 3.45, 0.27, 29),
      6.0,
      true,
    );
    // 变体 C：低矮雪松幼苗灌木（0.18m 贴地生长，自然过渡林缘）
    addVariant(
      saplingList,
      2.85,
      0.16,
      buildPhotorealSpruceCrownGeometry(5, 7, 0.18, 3.1, 1.72, 0.24, 57),
      3.0,
      false,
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
