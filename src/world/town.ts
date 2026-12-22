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

export interface HouseDoorDef {
  id: string;
  name: string;
  x: number;
  z: number;
  rotY: number;
}

interface SquareHouseSpec {
  id: string;
  name: string;
  x: number;
  z: number;
  rot: number;
  scale: number;
  deliverable: boolean;
}

const SQUARE_HOUSES: SquareHouseSpec[] = [
  { id: 'house_nw', name: '松果面包屋', x: -24, z: 54, rot: 0.55, scale: 1.05, deliverable: true },
  { id: 'house_sw', name: '雪铃钟表屋', x: -22, z: 75, rot: -0.65, scale: 0.95, deliverable: true },
  { id: 'house_ne', name: '琥珀烛光屋', x: 24, z: 46, rot: -2.4, scale: 1.0, deliverable: true },
  { id: 'house_se', name: '热可可木屋', x: 18, z: 86, rot: -2.75, scale: 1.1, deliverable: true },
  { id: 'house_s', name: '守夜暖炉屋', x: -4, z: 96, rot: 3.1, scale: 0.92, deliverable: false },
];

/**
 * 圣诞广场周边 4 座北欧木屋门廊台阶正前方的精确世界坐标（供礼物派送任务与窗景剪影共用）
 */
export const HOUSE_DOORS: HouseDoorDef[] = SQUARE_HOUSES.filter((h) => h.deliverable).map((h) => {
  const doorstepLocalZ = 4.65 * h.scale;
  return {
    id: h.id,
    name: h.name,
    x: Math.round((h.x + Math.sin(h.rot) * doorstepLocalZ) * 100) / 100,
    z: Math.round((h.z + Math.cos(h.rot) * doorstepLocalZ) * 100) / 100,
    rotY: h.rot,
  };
});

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

interface SharedSmokeParticle {
  originX: number;
  originY: number;
  originZ: number;
  maxRise: number;
  speedMul: number;
}

interface GlowHaloEntry {
  x: number;
  y: number;
  z: number;
  size: number;
  opacity: number;
}

interface ContactShadowEntry {
  x: number;
  y: number;
  z: number;
  radiusX: number;
  radiusZ: number;
}

interface CullGroupEntry {
  group: THREE.Object3D;
  x: number;
  z: number;
  maxDistSq: number;
}

interface HouseVisualHandle {
  id: string;
  index: number;
  winMat: THREE.MeshStandardMaterial;
  baseEmissive: number;
  porchWorldPos: THREE.Vector3;
  giftLit: boolean;
  porchLight?: THREE.PointLight;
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
 * 将任意索引/非索引几何体规范化为可安全参与 mergeGeometries 的统一属性格式（零 NaN、零属性不匹配）
 */
function normalizeForMerge(source: THREE.BufferGeometry, wantUv2 = false): THREE.BufferGeometry {
  const geo = source.index ? source.toNonIndexed() : source.clone();
  const pos = geo.attributes.position;
  const count = pos ? pos.count : 0;

  if (pos) {
    let dirty = false;
    for (let i = 0; i < count; i++) {
      if (!Number.isFinite(pos.getX(i)) || !Number.isFinite(pos.getY(i)) || !Number.isFinite(pos.getZ(i))) {
        pos.setXYZ(i, 0, 0, 0);
        dirty = true;
      }
    }
    if (dirty) pos.needsUpdate = true;
  }

  if (!geo.attributes.normal) {
    geo.computeVertexNormals();
  } else {
    const nor = geo.attributes.normal;
    let dirty = false;
    for (let i = 0; i < nor.count; i++) {
      if (!Number.isFinite(nor.getX(i)) || !Number.isFinite(nor.getY(i)) || !Number.isFinite(nor.getZ(i))) {
        nor.setXYZ(i, 0, 1, 0);
        dirty = true;
      }
    }
    if (dirty) nor.needsUpdate = true;
  }

  if (!geo.attributes.uv) {
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }

  if (wantUv2) {
    if (!geo.attributes.uv2) {
      const uv = geo.attributes.uv;
      geo.setAttribute('uv2', new THREE.BufferAttribute(new Float32Array(uv.array), 2));
    }
  } else if (geo.attributes.uv2) {
    geo.deleteAttribute('uv2');
  }

  // 清除任何多余的自定义属性，确保批次内属性集合完全一致
  for (const key of Object.keys(geo.attributes)) {
    if (key !== 'position' && key !== 'normal' && key !== 'uv' && (!wantUv2 || key !== 'uv2')) {
      geo.deleteAttribute(key);
    }
  }

  return geo;
}

function mergeNormalized(geos: THREE.BufferGeometry[], wantUv2 = false): THREE.BufferGeometry | null {
  if (geos.length === 0) return null;
  const normalized = geos.map((g) => normalizeForMerge(g, wantUv2));
  for (const g of geos) g.dispose();
  const merged = mergeGeometries(normalized, false);
  for (const n of normalized) n.dispose();
  if (merged) {
    merged.computeBoundingSphere();
    merged.computeBoundingBox();
  }
  return merged;
}

function pushTransformedGeo(
  bucket: THREE.BufferGeometry[],
  geo: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
): void {
  geo.applyMatrix4(matrix);
  bucket.push(geo);
}

/**
 * 建筑八角削边深色木立柱生成器（柱身 + 倒角柱础 + 柱头托座，消除直角方柱塑料感）
 */
function appendOctagonalColumn(
  bucket: THREE.BufferGeometry[],
  x: number,
  yBottom: number,
  height: number,
  z: number,
  topR: number,
  botR: number,
  parentMatrix?: THREE.Matrix4,
): void {
  const shaft = new THREE.CylinderGeometry(topR, botR, height, 8);
  shaft.rotateY(Math.PI / 8);
  shaft.translate(x, yBottom + height * 0.5, z);

  const baseH = Math.min(0.24, height * 0.1);
  const base = new THREE.CylinderGeometry(botR * 1.24, botR * 1.4, baseH, 8);
  base.rotateY(Math.PI / 8);
  base.translate(x, yBottom + baseH * 0.5, z);

  const capH = Math.min(0.18, height * 0.08);
  const cap = new THREE.CylinderGeometry(topR * 1.38, topR * 1.08, capH, 8);
  cap.rotateY(Math.PI / 8);
  cap.translate(x, yBottom + height - capH * 0.5, z);

  if (parentMatrix) {
    shaft.applyMatrix4(parentMatrix);
    base.applyMatrix4(parentMatrix);
    cap.applyMatrix4(parentMatrix);
  }
  bucket.push(shaft, base, cap);
}

/**
 * 有机雕塑感厚雪坡顶生成器（Fix #7）：
 * - 在深色木封檐/椽底板正上方塑出清晰 ~20cm 厚雪波浪外挑垂唇与山墙端雪檐，杜绝扁平木板感！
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

    const eaveMask = THREE.MathUtils.smoothstep(uSlope, 0.22, 1.0);
    const endMask = THREE.MathUtils.smoothstep(Math.abs(vLen), 0.76, 1.0);

    const w1 = Math.sin(z * 1.45 + seed * 3.17);
    const w2 = Math.cos(z * 2.95 - seed * 1.83) * 0.55;
    const w3 = Math.sin(z * 5.2 + x * 1.8 + seed * 5.4) * 0.25;
    const wave = (w1 + w2 + w3) / 1.8;

    // 1) 屋檐清晰厚雪波浪悬挑（~16..24cm 探出深色木封檐外侧）
    const overhang = eaveMask * (0.14 + 0.095 * (0.5 + 0.5 * wave));
    x += eaveSide * overhang;

    // 2) 顶面柔和风雪枕鼓起 + 檐口圆润饱满雪唇
    if (yNorm > -0.25) {
      const topFactor = THREE.MathUtils.clamp((yNorm + 0.25) / 1.25, 0, 1);
      const pillow = Math.sin(x * 1.55 + seed) * Math.cos(z * 1.12 - seed * 0.7) * 0.048;
      const eaveCrest = eaveMask * (0.065 + 0.048 * (0.5 + 0.5 * wave));
      const endCrest = endMask * 0.032;
      const edgeBevel = Math.pow(eaveMask, 3) * 0.048 + Math.pow(endMask, 3) * 0.042;
      y += topFactor * (pillow + eaveCrest + endCrest - edgeBevel);
    }

    // 3) 屋檐与山墙下沿厚雪圆润垂唇（清晰压在深色木封檐外缘，留出下方深色木底板层次）
    if (yNorm < 0.25) {
      const botFactor = THREE.MathUtils.clamp((0.25 - yNorm) / 1.25, 0, 1);
      const droop =
        eaveMask * eaveMask * (0.085 + 0.055 * (0.5 + 0.5 * Math.sin(z * 2.1 + seed * 2.3))) +
        endMask * endMask * (0.045 + 0.025 * (0.5 + 0.5 * Math.cos(x * 2.6 + seed)));
      y -= botFactor * droop;
    }

    // 4) 前后山墙端面自然雪檐外挑
    z += Math.sign(z || 1) * endMask * (0.065 + 0.035 * Math.sin(x * 2.4 + seed * 4.1));

    pos.setXYZ(i, x, y, z);
  }

  pos.needsUpdate = true;
  geo.computeVertexNormals();
  ensureUv2(geo);
  return geo;
}

/**
 * 门廊小雨棚厚雪雕塑顶（清晰 ~20cm 厚雪波浪垂檐）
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
    const vZ = z / halfD;
    const yNorm = y / halfH;

    const frontMask = THREE.MathUtils.smoothstep(vZ, 0.18, 1.0);
    const sideMask = THREE.MathUtils.smoothstep(Math.abs(uX), 0.7, 1.0);
    const wave = Math.sin(x * 3.1 + seed * 2.7) * 0.6 + Math.cos(x * 6.4 - seed) * 0.4;

    z += frontMask * (0.075 + 0.045 * (0.5 + 0.5 * wave));
    if (yNorm > 0) {
      y += 0.038 * Math.cos(uX * 1.4) + frontMask * 0.024 - (frontMask * frontMask * 0.028 + sideMask * sideMask * 0.035);
    } else {
      y -= frontMask * frontMask * (0.055 + 0.032 * (0.5 + 0.5 * wave));
    }
    pos.setXYZ(i, x, y, z);
  }

  pos.needsUpdate = true;
  geo.computeVertexNormals();
  ensureUv2(geo);
  return geo;
}

/**
 * 写实有机云杉/冷杉树冠生成器（Fix #1 — 彻底根治“纸片宝塔层叠”）：
 * - 摒弃整齐水平轮生分层，采用连续黄金角螺旋 + 强垂向交错 + 多尺度不规则俯仰/偏航/横滚 + 内插体量填充卡片
 * - 烘焙真实内部自遮挡顶点色（树干核心 0.34 深影平滑过渡至外缘覆雪枝梢 1.0），立体感倍增且零 NaN！
 */
function buildPhotorealSpruceCrownGeometry(
  totalCards: number,
  baseY: number,
  topY: number,
  maxRadius: number,
  droopStrength = 0.25,
  seedOffset = 0,
  cardSegX = 2,
  cardSegY = 2,
): THREE.BufferGeometry {
  let seed = (Math.floor(seedOffset * 7919) + 1357913) >>> 0;
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const cards: THREE.BufferGeometry[] = [];
  const goldenAngle = 2.39996323;
  const heightSpan = Math.max(0.5, topY - baseY);
  const mat = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');
  const posVec = new THREE.Vector3();
  const scaleVec = new THREE.Vector3(1, 1, 1);

  for (let idx = 0; idx < totalCards; idx++) {
    // 连续非均匀高度分布（底部枝叶更密实，无水平圆盘分层缝隙）
    const linearF = idx / Math.max(1, totalCards - 1);
    const fBase = Math.pow(Math.max(0, linearF), 0.92);
    const verticalJitter = (rand() - 0.5) * (1.85 / Math.sqrt(Math.max(8, totalCards)));
    const f = THREE.MathUtils.clamp(fBase + verticalJitter, 0, 0.985);
    const y = baseY + f * heightSpan;

    // 有机不规则轮廓包络（底部裙摆微蓬松、向上自然收尖 + 每枝 ±22% 长度随机变化）
    const skirtBoost = f < 0.22 ? 0.92 + (f / 0.22) * 0.14 : 1.06;
    const taper = Math.pow(Math.max(1e-4, 1 - f * 0.9), 0.78);
    const lengthVar = 0.76 + rand() * 0.46;
    const isFiller = idx % 4 === 1;

    const bLen = Math.max(0.36, maxRadius * skirtBoost * taper * (isFiller ? 0.68 : 0.78) * lengthVar);
    const bWidth = bLen * (isFiller ? 0.78 + rand() * 0.2 : 0.68 + rand() * 0.2);

    const card = new THREE.PlaneGeometry(bWidth, bLen, cardSegX, cardSegY);
    // 枝根略微嵌入树干内部（0.44 * bLen），彻底消除树干与枝叶间的悬空断层缝隙
    card.translate(0, bLen * 0.44, 0);

    const pos = card.attributes.position;
    const localDroop = droopStrength * (0.78 + rand() * 0.55);
    const tipCurl = (rand() - 0.35) * 0.14;
    const cupAmp = 0.14 + rand() * 0.08;
    for (let i = 0; i < pos.count; i++) {
      const lx = pos.getX(i);
      const ly = pos.getY(i);
      const uNorm = Math.max(0, (ly + bLen * 0.06) / Math.max(0.01, bLen));
      const droop = -Math.pow(uNorm, 1.65) * bLen * localDroop + Math.pow(uNorm, 3.0) * bLen * tipCurl;
      const cup = -Math.abs(lx) * cupAmp;
      pos.setZ(i, droop + cup);
    }

    // 黄金角 + 强烈偏航扰动，彻底打破放射星形对称
    const angle = idx * goldenAngle + (rand() - 0.5) * 0.74;
    const baseTilt = THREE.MathUtils.lerp(1.38, 0.52, f);
    const tiltX = isFiller
      ? THREE.MathUtils.clamp(baseTilt + (rand() - 0.5) * 0.68, 0.34, 1.62)
      : THREE.MathUtils.clamp(baseTilt + (rand() - 0.5) * 0.42, 0.38, 1.56);
    const rollZ = isFiller
      ? (rand() < 0.5 ? -1 : 1) * (0.42 + rand() * 0.38)
      : (rand() - 0.5) * 0.52;

    euler.set(tiltX, angle, rollZ, 'YXZ');
    q.setFromEuler(euler);
    const offsetR = Math.max(0.01, (isFiller ? 0.04 : 0.11) * (1 - f * 0.85));
    posVec.set(
      Math.sin(angle) * offsetR,
      y + (rand() - 0.5) * 0.24,
      Math.cos(angle) * offsetR,
    );
    mat.compose(posVec, q, scaleVec);
    card.applyMatrix4(mat);
    card.computeVertexNormals();
    cards.push(card);
  }

  // 树顶 3 片错落竖直细梢自然衔接顶部枝冠（绝无十字方片与浮空顶梢）
  for (let s = 0; s < 3; s++) {
    const spireW = maxRadius * (0.28 + s * 0.04);
    const spireH = Math.min(heightSpan * 0.22, maxRadius * 0.56);
    const tip = new THREE.PlaneGeometry(spireW, spireH, 1, 2);
    tip.translate(0, topY - spireH * 0.18 + s * 0.08, 0);
    tip.rotateY((s * Math.PI) / 3 + seedOffset * 0.37);
    tip.rotateZ((s - 1) * 0.06);
    tip.computeVertexNormals();
    cards.push(tip);
  }

  const merged = mergeGeometries(cards, false);
  for (const c of cards) c.dispose();
  if (!merged) throw new Error('Failed to merge spruce foliage geometry');

  // 3A 球形向外法线传输 + 真实内部自遮挡顶点色烘焙（中心 0.34 深邃松荫 -> 外梢 1.0 清亮覆雪）
  const posAttr = merged.attributes.position;
  const norAttr = merged.attributes.normal;
  const colors = new Float32Array(posAttr.count * 3);
  const midY = (baseY + topY) * 0.45;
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

    sphereN.set(vx, (vy - midY) * 0.34 + 1.35, vz);
    if (sphereN.lengthSq() < 1e-5) sphereN.set(0, 1, 0);
    else sphereN.normalize();

    tmpN.set(norAttr.getX(i), norAttr.getY(i), norAttr.getZ(i));
    if (!Number.isFinite(tmpN.x) || tmpN.lengthSq() < 1e-5) tmpN.copy(sphereN);
    else tmpN.lerp(sphereN, 0.78).normalize();
    norAttr.setXYZ(i, tmpN.x, tmpN.y, tmpN.z);

    // 计算径向与高度自遮挡系数：靠近树干核心 0.34 -> 外围覆雪枝梢 1.0
    const hFrac = THREE.MathUtils.clamp((vy - baseY) / heightSpan, 0, 1);
    const expectedR = Math.max(0.28, maxRadius * Math.pow(Math.max(1e-4, 1 - hFrac * 0.85), 0.78));
    const radialNorm = THREE.MathUtils.clamp(Math.hypot(vx, vz) / expectedR, 0, 1.15);
    const radialAO = THREE.MathUtils.smoothstep(radialNorm, 0.04, 0.92);
    const vertAO = THREE.MathUtils.lerp(0.84, 1.05, hFrac);
    const brightness = THREE.MathUtils.clamp(THREE.MathUtils.lerp(0.34, 1.0, radialAO) * vertAO, 0.3, 1.04);

    // 树冠内部带极细腻冷松青暗影，外缘恢复纯净中性白以真实呈现枝叶贴图与积雪
    const coolR = THREE.MathUtils.lerp(0.88, 1.0, radialAO);
    const coolG = THREE.MathUtils.lerp(0.96, 1.0, radialAO);
    const coolB = THREE.MathUtils.lerp(1.03, 1.0, radialAO);
    colors[i * 3] = Math.min(1.0, brightness * coolR);
    colors[i * 3 + 1] = Math.min(1.0, brightness * coolG);
    colors[i * 3 + 2] = Math.min(1.0, brightness * coolB);
  }

  merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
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
  private flames: AnimatedFlame[] = [];
  private steamParticles: { points: THREE.Points; positions: Float32Array; origin: THREE.Vector3 }[] = [];
  private sharedSmokePoints?: THREE.Points;
  private sharedSmokePositions?: Float32Array;
  private sharedSmokeMeta: SharedSmokeParticle[] = [];
  private smokeOrigins: { origin: THREE.Vector3; count: number; maxRise: number }[] = [];

  private cabinDoorPivot!: THREE.Group;
  private cabinDoorOpen = 0;
  private celebrationBoost = 0;
  private cabinFireLight?: THREE.PointLight;
  private cabinFrontWinMat?: THREE.MeshStandardMaterial;
  private lakeReflector?: Reflector;
  private lakeIceMat?: THREE.MeshPhysicalMaterial;
  private shadowsEnabled = true;
  private reflectorAllowed = true;
  private lastPlayerPos = new THREE.Vector3(27, 0, 61);

  // 圣诞树点亮状态 & 零点全村灯潮状态
  private treeLit = false;
  private treeLitBlend = 0;
  private midnightWave = 0;
  private treeBulbGlowUniform = { value: 0.35 };
  private treeBulbSpeedUniform = { value: 1.6 };
  private treeWarmLight?: THREE.PointLight;
  private treeStarGlow?: THREE.Sprite;
  private squareLampLights: THREE.PointLight[] = [];
  private houseHandles = new Map<string, HouseVisualHandle>();
  private houseHandleList: HouseVisualHandle[] = [];

  // 全局批处理收集队列（构造末尾一次性合并为 InstancedMesh，单 Pass Draw Calls <= 80！）
  private streetLampMatrices: THREE.Matrix4[] = [];
  private streetLampPositions: THREE.Vector3[] = [];
  private lanternMatrices: THREE.Matrix4[] = [];
  private glowHalos: GlowHaloEntry[] = [];
  private rockMatrices: THREE.Matrix4[] = [];
  private stumpMatrices: THREE.Matrix4[] = [];
  private contactShadows: ContactShadowEntry[] = [];

  // 8 盏最近路灯的体积光束锥 InstancedMesh 复用池 + 60m 小道具剔除组
  private mistConeInstanced?: THREE.InstancedMesh;
  private lastMistUpdatePos = new THREE.Vector3(1e9, 0, 1e9);
  private mistRankIndices: number[] = [];
  private mistRankDists: number[] = [];
  private mistScratchMat = new THREE.Matrix4();
  private cullGroups: CullGroupEntry[] = [];

  private snowMat!: THREE.MeshStandardMaterial;
  private stoneMat!: THREE.MeshStandardMaterial;
  private barkMat!: THREE.MeshStandardMaterial;
  private soffitMat!: THREE.MeshStandardMaterial;
  private streetLampConeGeo = new THREE.ConeGeometry(2.1, 4.4, 16, 1, true);
  private streetLampBeamMat!: THREE.ShaderMaterial;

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
    this.soffitMat = new THREE.MeshStandardMaterial({
      color: 0x1c140e,
      roughness: 0.9,
      metalness: 0.03,
      envMapIntensity: 0.32,
    });
    this.streetLampBeamMat = createVolumetricBeamMaterial('#ffc978', 0.12);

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

    // 统一将所有重复静态资产（路灯、黄铜灯笼、光晕、岩石、树桩、接触阴影、炊烟与 8 盏近距雾锥）批处理为 InstancedMesh / 合并 Mesh
    this.finalizeInstancedBatches();
    this.syncCullGroups(this.lastPlayerPos);
    this.updateNearestMistCones(this.lastPlayerPos, true);
    this.applyFestiveGlows(0);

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

  /**
   * 礼物送达指定木屋门廊后：暖亮该户木窗并点亮门廊节庆暖灯
   */
  setHouseGiftLit(houseId: string): void {
    const handle = this.houseHandles.get(houseId);
    if (!handle) return;
    handle.giftLit = true;
    if (!handle.porchLight) {
      const pl = new THREE.PointLight(0xffc06a, 12, 15, 1.7);
      pl.position.copy(handle.porchWorldPos);
      pl.castShadow = false;
      this.group.add(pl);
      handle.porchLight = pl;
    }
    this.applyFestiveGlows(0);
  }

  /**
   * 切换广场圣诞巨树点亮状态（初始 lit=false 呈柔和待机微光 0.35 / 灯强 14；点亮后绽放暖金 2.4 / 灯强 48）
   */
  setChristmasTreeLit(lit: boolean): void {
    this.treeLit = lit;
    if (lit && this.treeLitBlend < 0.65) {
      // 立刻跃迁至高亮起点并在后续帧丝滑铺满，兼顾戏剧点亮瞬间与即时截图验证
      this.treeLitBlend = 0.65;
    } else if (!lit) {
      this.treeLitBlend = 0;
    }
    this.applyFestiveGlows(0);
  }

  /**
   * 00:00 零点全村灯海波纹渐亮（progress01: 0..1）
   */
  setMidnightVillageWave(progress01: number): void {
    this.midnightWave = THREE.MathUtils.clamp(progress01, 0, 1);
    this.applyFestiveGlows(0);
  }

  private applyFestiveGlows(dt: number): void {
    const targetLit = this.treeLit ? 1 : 0;
    if (dt > 0) {
      this.treeLitBlend = THREE.MathUtils.lerp(this.treeLitBlend, targetLit, Math.min(1, dt * 3.2));
    }

    const wave = this.midnightWave;
    const bulbGlow = THREE.MathUtils.lerp(0.35, 2.4, this.treeLitBlend) + wave * 0.65;
    this.treeBulbGlowUniform.value = bulbGlow;
    this.treeBulbSpeedUniform.value = (this.celebrationBoost > 0 || wave > 0.15) ? 3.8 : this.treeLit ? 2.1 : 1.3;

    if (this.treeWarmLight) {
      this.treeWarmLight.intensity = THREE.MathUtils.lerp(14, 48, this.treeLitBlend) + wave * 14;
    }
    if (this.treeStarGlow) {
      const mat = this.treeStarGlow.material as THREE.SpriteMaterial;
      mat.opacity = THREE.MathUtils.lerp(0.28, 0.82, this.treeLitBlend) + wave * 0.16;
      const starScale = THREE.MathUtils.lerp(2.7, 4.3, this.treeLitBlend) + wave * 0.7;
      this.treeStarGlow.scale.set(starScale, starScale, 1);
    }

    for (let i = 0; i < this.squareLampLights.length; i++) {
      this.squareLampLights[i].intensity = 22 + wave * 10;
    }

    for (let i = 0; i < this.houseHandleList.length; i++) {
      const h = this.houseHandleList[i];
      const staggerStart = i * 0.14;
      const localWave = THREE.MathUtils.smoothstep(wave, staggerStart, Math.min(1, staggerStart + 0.44));
      const giftBoost = h.giftLit ? 0.95 : 0;
      h.winMat.emissiveIntensity = h.baseEmissive + giftBoost + localWave * 1.1;
      if (h.porchLight) {
        h.porchLight.intensity = 12 + localWave * 6;
      }
    }

    if (this.cabinFrontWinMat) {
      this.cabinFrontWinMat.emissiveIntensity = 1.05 + wave * 0.85;
    }
  }

  private syncCabinShadow(playerPos: THREE.Vector3): void {
    if (!this.cabinFireLight) return;
    // 严格仅在玩家真正步入暖炉木屋室内时开启 6 面点光源阴影，在屋外节省 +380 Calls 与 15M+ 阴影三角形！
    this.cabinFireLight.castShadow = this.shadowsEnabled && isInsideCabin(playerPos.x, playerPos.z);
  }

  private syncLakeReflector(playerPos: THREE.Vector3): void {
    const showReflector =
      this.reflectorAllowed &&
      lakeNormalizedDist(playerPos.x, playerPos.z) < 1.68 &&
      !isInsideCabin(playerPos.x, playerPos.z);
    if (this.lakeReflector) {
      this.lakeReflector.visible = showReflector;
    }
    if (this.lakeIceMat) {
      // 开启实时平面反射时中心黑冰呈深邃午夜蓝半透 (0.50)，清晰倒映极光与栈桥暖灯；远离湖岸关闭反射节省整场渲染
      this.lakeIceMat.opacity = showReflector ? 0.5 : 0.95;
      this.lakeIceMat.envMapIntensity = showReflector ? 0.85 : 1.15;
    }
  }

  private syncCullGroups(playerPos: THREE.Vector3): void {
    for (let i = 0; i < this.cullGroups.length; i++) {
      const entry = this.cullGroups[i];
      const dx = playerPos.x - entry.x;
      const dz = playerPos.z - entry.z;
      entry.group.visible = dx * dx + dz * dz <= entry.maxDistSq;
    }
  }

  private updateNearestMistCones(playerPos: THREE.Vector3, force = false): void {
    if (!this.mistConeInstanced || this.streetLampPositions.length === 0) return;
    if (!force && playerPos.distanceToSquared(this.lastMistUpdatePos) < 2.25) return;
    this.lastMistUpdatePos.copy(playerPos);

    const n = this.streetLampPositions.length;
    const maxActive = Math.min(8, n);
    if (this.mistRankIndices.length !== n) {
      this.mistRankIndices = new Array(n);
      this.mistRankDists = new Array(n);
    }
    for (let i = 0; i < n; i++) {
      const p = this.streetLampPositions[i];
      const dx = p.x - playerPos.x;
      const dz = p.z - playerPos.z;
      this.mistRankIndices[i] = i;
      this.mistRankDists[i] = dx * dx + dz * dz;
    }

    // 局部选择排序取出距玩家最近的 8 盏路灯（O(8*N)，零 GC 分配）
    for (let k = 0; k < maxActive; k++) {
      let best = k;
      let bestDist = this.mistRankDists[k];
      for (let j = k + 1; j < n; j++) {
        if (this.mistRankDists[j] < bestDist) {
          bestDist = this.mistRankDists[j];
          best = j;
        }
      }
      if (best !== k) {
        const ti = this.mistRankIndices[k];
        this.mistRankIndices[k] = this.mistRankIndices[best];
        this.mistRankIndices[best] = ti;
        const td = this.mistRankDists[k];
        this.mistRankDists[k] = this.mistRankDists[best];
        this.mistRankDists[best] = td;
      }
      const lp = this.streetLampPositions[this.mistRankIndices[k]];
      this.mistScratchMat.makeTranslation(lp.x, lp.y, lp.z);
      this.mistConeInstanced.setMatrixAt(k, this.mistScratchMat);
    }

    this.mistConeInstanced.count = maxActive;
    this.mistConeInstanced.instanceMatrix.needsUpdate = true;
  }

  private registerContactShadow(x: number, y: number, z: number, radiusX: number, radiusZ = radiusX): void {
    this.contactShadows.push({ x, y: y + 0.05, z, radiusX, radiusZ });
  }

  private queueLantern(matrix: THREE.Matrix4): void {
    this.lanternMatrices.push(matrix.clone());
  }

  private queueLanternAt(x: number, y: number, z: number, scale = 1.5, rotY = 0): void {
    const m = new THREE.Matrix4();
    m.compose(
      new THREE.Vector3(x, y, z),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotY),
      new THREE.Vector3(scale, scale, scale),
    );
    this.lanternMatrices.push(m);
  }

  private queueGlowHalo(x: number, y: number, z: number, size: number, opacity: number): void {
    this.glowHalos.push({ x, y, z, size, opacity });
  }

  private createInstancedFromTemplate(
    template: THREE.Object3D,
    matrices: THREE.Matrix4[],
    opts: {
      castShadow: boolean;
      receiveShadow: boolean;
      skipGTAO?: boolean;
      resolvePart?: (
        mesh: THREE.Mesh,
        mat: THREE.Material,
      ) => {
        material: THREE.Material;
        castShadow?: boolean;
        receiveShadow?: boolean;
        skipGTAO?: boolean;
      };
    },
  ): THREE.InstancedMesh[] {
    if (matrices.length === 0) return [];
    template.updateMatrixWorld(true);
    const invRoot = template.matrixWorld.clone().invert();
    const localMat = new THREE.Matrix4();
    const finalMat = new THREE.Matrix4();
    const created: THREE.InstancedMesh[] = [];

    template.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const baseMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
      if (!baseMat) return;

      const resolved: {
        material: THREE.Material;
        castShadow?: boolean;
        receiveShadow?: boolean;
        skipGTAO?: boolean;
      } = opts.resolvePart ? opts.resolvePart(obj, baseMat) : { material: baseMat };

      localMat.multiplyMatrices(invRoot, obj.matrixWorld);
      const inst = new THREE.InstancedMesh(obj.geometry, resolved.material, matrices.length);
      for (let i = 0; i < matrices.length; i++) {
        finalMat.multiplyMatrices(matrices[i], localMat);
        inst.setMatrixAt(i, finalMat);
      }
      inst.instanceMatrix.needsUpdate = true;
      inst.computeBoundingSphere();
      inst.castShadow = resolved.castShadow ?? opts.castShadow;
      inst.receiveShadow = resolved.receiveShadow ?? opts.receiveShadow;
      if (resolved.skipGTAO ?? opts.skipGTAO) {
        inst.userData.skipGTAO = true;
      }
      this.group.add(inst);
      created.push(inst);
    });

    return created;
  }

  /**
   * 按空间四象限或指定网格尺寸（cellSize）分块生成紧包围球 InstancedMesh：
   * - 视锥体自动剔除 65%~85% 视野外的高模实例（大幅削减每帧渲染三角形数）
   * - 跨分块复用同一解析后材质，不增加着色器编译开销
   * - 可选按分块紧包围半径 + cullRange 注册距离剔除，进一步剔除远处微小高模
   */
  private createQuadrantInstancedFromTemplate(
    template: THREE.Object3D,
    matrices: THREE.Matrix4[],
    opts: {
      castShadow: boolean;
      receiveShadow: boolean;
      skipGTAO?: boolean;
      cullRange?: number;
      cellSize?: number;
      resolvePart?: (
        mesh: THREE.Mesh,
        mat: THREE.Material,
      ) => {
        material: THREE.Material;
        castShadow?: boolean;
        receiveShadow?: boolean;
        skipGTAO?: boolean;
      };
    },
  ): void {
    if (matrices.length === 0) return;

    // 预解析各子网格材质一次，供所有空间分块共享
    const resolvedCache = new Map<
      THREE.Mesh,
      {
        material: THREE.Material;
        castShadow?: boolean;
        receiveShadow?: boolean;
        skipGTAO?: boolean;
      }
    >();
    template.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const baseMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
      if (!baseMat) return;
      resolvedCache.set(obj, opts.resolvePart ? opts.resolvePart(obj, baseMat) : { material: baseMat });
    });

    const bucketMap = new Map<string, THREE.Matrix4[]>();
    const cell = opts.cellSize;
    for (let i = 0; i < matrices.length; i++) {
      const m = matrices[i];
      const tx = m.elements[12];
      const tz = m.elements[14];
      const key = cell
        ? `${Math.floor(tx / cell)},${Math.floor(tz / cell)}`
        : `${tx >= 0 ? 1 : 0},${tz >= 0 ? 1 : 0}`;
      let list = bucketMap.get(key);
      if (!list) {
        list = [];
        bucketMap.set(key, list);
      }
      list.push(m);
    }

    for (const chunk of bucketMap.values()) {
      if (chunk.length === 0) continue;
      const meshes = this.createInstancedFromTemplate(template, chunk, {
        castShadow: opts.castShadow,
        receiveShadow: opts.receiveShadow,
        skipGTAO: opts.skipGTAO,
        resolvePart: (mesh, mat) => resolvedCache.get(mesh) ?? { material: mat },
      });

      if (opts.cullRange !== undefined && meshes.length > 0) {
        let cx = 0;
        let cz = 0;
        for (let i = 0; i < chunk.length; i++) {
          cx += chunk[i].elements[12];
          cz += chunk[i].elements[14];
        }
        cx /= chunk.length;
        cz /= chunk.length;
        let maxR = 0;
        for (let i = 0; i < chunk.length; i++) {
          const r = Math.hypot(chunk[i].elements[12] - cx, chunk[i].elements[14] - cz);
          if (r > maxR) maxR = r;
        }
        const limit = maxR + opts.cullRange;
        const maxDistSq = limit * limit;
        for (const inst of meshes) {
          this.cullGroups.push({ group: inst, x: cx, z: cz, maxDistSq });
        }
      }
    }
  }

  private finalizeInstancedBatches(): void {
    // 1) 全部欧式路灯按四象限分块合批（关闭高模投射阴影与 GTAO，视锥剔除 ~70% 视野外三角形）
    const lampGlassMat = new THREE.MeshStandardMaterial({
      color: 0xffe8c2,
      emissive: new THREE.Color('#ffbd62'),
      emissiveIntensity: 2.35,
      roughness: 0.18,
      transparent: true,
      opacity: 0.86,
    });
    this.createQuadrantInstancedFromTemplate(this.assets.models.streetLamp, this.streetLampMatrices, {
      castShadow: false,
      receiveShadow: true,
      skipGTAO: true,
      resolvePart: (_mesh, mat) => {
        const mn = (mat.name || '').toLowerCase();
        if (mn.includes('bulb') || mn.includes('glass')) {
          return { material: lampGlassMat, castShadow: false, receiveShadow: false, skipGTAO: true };
        }
        return { material: mat, castShadow: false, receiveShadow: true, skipGTAO: true };
      },
    });

    // 2) 全部古董黄铜灯笼按 65m 紧网格分块 + 68m 距离剔除（68m 外由柔和光晕接棒，省下数十万远距铜框三角形）
    const lanternGlassMat = new THREE.MeshStandardMaterial({
      color: 0xffe8be,
      emissive: new THREE.Color('#ffc46b'),
      emissiveIntensity: 1.85,
      transparent: true,
      opacity: 0.86,
      roughness: 0.2,
    });
    this.createQuadrantInstancedFromTemplate(this.assets.models.lantern, this.lanternMatrices, {
      castShadow: false,
      receiveShadow: false,
      skipGTAO: true,
      cellSize: 65,
      cullRange: 68,
      resolvePart: (_mesh, mat) => {
        const mn = (mat.name || '').toLowerCase();
        if (mn.includes('glass')) {
          return { material: lanternGlassMat, castShadow: false, receiveShadow: false, skipGTAO: true };
        }
        return { material: mat, castShadow: false, receiveShadow: true, skipGTAO: true };
      },
    });

    // 3) 全部冰湖与路侧覆雪花岗岩巨石按四象限分块（关闭高模阴影与 GTAO，大幅降低三角形开销）
    this.createQuadrantInstancedFromTemplate(this.assets.models.rock, this.rockMatrices, {
      castShadow: false,
      receiveShadow: true,
      skipGTAO: true,
      resolvePart: (_mesh, mat) => {
        if (mat instanceof THREE.MeshStandardMaterial) {
          const dusted = mat.clone();
          addSnowDustingToMaterial(dusted, 0.85);
          return { material: dusted, castShadow: false, receiveShadow: true, skipGTAO: true };
        }
        return { material: mat, castShadow: false, receiveShadow: true, skipGTAO: true };
      },
    });

    // 4) 全部林间覆雪老树桩按 65m 紧网格分块 + 62m 距离剔除（29.9k tris/个，彻底剔除远距与阴影/GTAO 开销）
    this.createQuadrantInstancedFromTemplate(this.assets.models.stump, this.stumpMatrices, {
      castShadow: false,
      receiveShadow: true,
      skipGTAO: true,
      cellSize: 65,
      cullRange: 62,
      resolvePart: (_mesh, mat) => {
        if (mat instanceof THREE.MeshStandardMaterial) {
          const dusted = mat.clone();
          addSnowDustingToMaterial(dusted, 0.78);
          return { material: dusted, castShadow: false, receiveShadow: true, skipGTAO: true };
        }
        return { material: mat, castShadow: false, receiveShadow: true, skipGTAO: true };
      },
    });

    // 5) 全部静态路灯/栈桥/路标光晕合并为 1 个相机朝向广告牌 InstancedMesh（纯净象牙暖金，杜绝二次伽马泛鲑红！）
    if (this.glowHalos.length > 0) {
      const quadGeo = new THREE.PlaneGeometry(1, 1);
      const glowParams = new Float32Array(this.glowHalos.length * 2);
      const glowMat = new THREE.ShaderMaterial({
        uniforms: {
          uMap: { value: this.warmGlowTex },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        fog: false,
        vertexShader: /* glsl */ `
          attribute vec2 aGlowParams;
          varying vec2 vUv;
          varying float vOpacity;
          void main() {
            vUv = uv;
            vOpacity = aGlowParams.y;
            vec4 mvCenter = viewMatrix * modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
            mvCenter.xy += position.xy * aGlowParams.x;
            gl_Position = projectionMatrix * mvCenter;
          }
        `,
        fragmentShader: /* glsl */ `
          uniform sampler2D uMap;
          varying vec2 vUv;
          varying float vOpacity;
          void main() {
            vec4 tex = texture2D(uMap, vUv);
            float a = tex.a * vOpacity;
            if (a < 0.002) discard;
            // 不做二次 pow(2.2) 伽马加深，采用柔和象牙暖金渐变，彻底避免栈桥灯笼外圈发红发橘
            vec3 warmTint = mix(vec3(1.0, 0.90, 0.72), vec3(1.0, 0.98, 0.92), smoothstep(0.25, 0.85, tex.a));
            vec3 col = clamp(tex.rgb * warmTint, vec3(0.0), vec3(1.8));
            gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
          }
        `,
      });

      const haloInst = new THREE.InstancedMesh(quadGeo, glowMat, this.glowHalos.length);
      const m = new THREE.Matrix4();
      for (let i = 0; i < this.glowHalos.length; i++) {
        const h = this.glowHalos[i];
        m.makeTranslation(h.x, h.y, h.z);
        haloInst.setMatrixAt(i, m);
        glowParams[i * 2] = h.size;
        glowParams[i * 2 + 1] = h.opacity;
      }
      quadGeo.setAttribute('aGlowParams', new THREE.InstancedBufferAttribute(glowParams, 2));
      haloInst.instanceMatrix.needsUpdate = true;
      haloInst.frustumCulled = false;
      haloInst.userData.skipGTAO = true;
      this.group.add(haloInst);
    }

    // 6) 8 盏最近路灯的体积薄雾光锥复用池（1 次 Draw Call + 极低像素填充开销）
    if (this.streetLampPositions.length > 0) {
      const cap = Math.min(8, this.streetLampPositions.length);
      const mistInst = new THREE.InstancedMesh(this.streetLampConeGeo, this.streetLampBeamMat, cap);
      mistInst.castShadow = false;
      mistInst.receiveShadow = false;
      mistInst.frustumCulled = false;
      mistInst.userData.skipGTAO = true;
      this.mistConeInstanced = mistInst;
      this.group.add(mistInst);
    }

    // 7) 建筑与广场静态接触阴影批处理为 1 次 Draw Call
    if (this.contactShadows.length > 0) {
      const csGeo = new THREE.PlaneGeometry(2, 2);
      csGeo.rotateX(-Math.PI / 2);
      const csMat = new THREE.MeshBasicMaterial({
        map: this.contactShadowTex,
        transparent: true,
        opacity: 0.72,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
      });
      const csInst = new THREE.InstancedMesh(csGeo, csMat, this.contactShadows.length);
      const dummy = new THREE.Object3D();
      for (let i = 0; i < this.contactShadows.length; i++) {
        const c = this.contactShadows[i];
        dummy.position.set(c.x, c.y, c.z);
        dummy.rotation.set(0, 0, 0);
        dummy.scale.set(c.radiusX, 1, c.radiusZ);
        dummy.updateMatrix();
        csInst.setMatrixAt(i, dummy.matrix);
      }
      csInst.instanceMatrix.needsUpdate = true;
      csInst.computeBoundingSphere();
      csInst.userData.skipGTAO = true;
      this.group.add(csInst);
    }

    // 8) 全部 6 根烟囱炊烟合并为单一 Points（1 次 Draw Call 替代 6 次！）
    if (this.smokeOrigins.length > 0) {
      let totalParticles = 0;
      for (const s of this.smokeOrigins) totalParticles += s.count;
      const positions = new Float32Array(totalParticles * 3);
      let cursor = 0;
      for (const s of this.smokeOrigins) {
        for (let i = 0; i < s.count; i++) {
          const t = i / s.count;
          positions[cursor * 3] = s.origin.x + t * 1.4 + (Math.random() - 0.5) * 0.35;
          positions[cursor * 3 + 1] = s.origin.y + t * s.maxRise;
          positions[cursor * 3 + 2] = s.origin.z + t * 0.65 + (Math.random() - 0.5) * 0.35;
          this.sharedSmokeMeta.push({
            originX: s.origin.x,
            originY: s.origin.y,
            originZ: s.origin.z,
            maxRise: s.maxRise,
            speedMul: 0.72 + (i % 3) * 0.15,
          });
          cursor++;
        }
      }
      const smokeGeo = new THREE.BufferGeometry();
      smokeGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      const smokeMat = new THREE.PointsMaterial({
        size: 1.35,
        map: this.softMistTex,
        color: 0xcbd8e8,
        transparent: true,
        opacity: 0.17,
        depthWrite: false,
      });
      const smokePoints = new THREE.Points(smokeGeo, smokeMat);
      smokePoints.userData.skipGTAO = true;
      this.sharedSmokePoints = smokePoints;
      this.sharedSmokePositions = positions;
      this.group.add(smokePoints);
    }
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
      // 湖盆及近岸平滑下沉，杜绝粗糙地形三角面刺破 y=0.03 反射层与 y=0.055 冰面层形成锯齿切缝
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
   * 物理写实深邃午夜黑冰湖面（Fix #3）+ 实时平面镜面 Reflector + 有机稀疏冰裂与径向白霜岸线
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
          // 深邃午夜黑蓝冰底（压低青绿通道防止湖面泛青），清晰保留星空、极光与栈桥暖灯的优雅倒影
          vec3 iceTint = clamp(color * 1.55 + vec3(0.025, 0.036, 0.105), vec3(0.0), vec3(0.54));
          vec3 tinted = refl * mix(iceTint, vec3(0.88, 0.90, 0.98), smoothstep(0.22, 1.15, peak));
          tinted.g *= 0.84;
          tinted += vec3(0.001, 0.0025, 0.0085);
          gl_FragColor = vec4(tinted, edgeMask);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    };

    const reflector = new Reflector(reflectorGeo, {
      color: 0x101829,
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

    // 防止 GTAOPass 的 overrideMaterial 预通道重复触发 Reflector 整场二次渲染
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
      color: 0x02060f,
      roughness: 0.055,
      metalness: 0.24,
      clearcoat: 1.0,
      clearcoatRoughness: 0.045,
      envMapIntensity: 0.85,
      transparent: true,
      opacity: 0.5,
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

  private buildRoadRibbonGeometry(
    curve: THREE.CatmullRomCurve3,
    segments: number,
    width: number,
    closed: boolean,
  ): THREE.BufferGeometry {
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
    return geo;
  }

  private buildRoadsAndStreetLamps(): void {
    const net = getRoadNetwork();

    const roadMat = createProceduralAsphaltMaterial(this.timeUniform);
    roadMat.polygonOffset = true;
    roadMat.polygonOffsetFactor = -2;
    roadMat.polygonOffsetUnits = -2;

    // 合并主环路、盘山路与暖炉小屋支路为单一道路 Mesh（1 次 Draw Call）
    const roadGeos = [
      this.buildRoadRibbonGeometry(net.mainLoop, 220, 9.8, true),
      this.buildRoadRibbonGeometry(net.summitBranch, 76, 8.6, false),
      this.buildRoadRibbonGeometry(net.cabinSpur, 26, 7.8, false),
    ];
    const mergedRoads = mergeNormalized(roadGeos, true);
    if (mergedRoads) {
      const roadMesh = new THREE.Mesh(mergedRoads, roadMat);
      roadMesh.receiveShadow = true;
      this.group.add(roadMesh);
    }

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

    // 盘山雪路红白反光雪桩 -> 批处理为 2 个 InstancedMesh（白桩 + 红反光头）
    const markerPostMat = new THREE.MeshStandardMaterial({ color: 0xcbd4de, roughness: 0.55 });
    const reflectorMat = new THREE.MeshStandardMaterial({
      color: 0xd94326,
      emissive: new THREE.Color('#cc3318'),
      emissiveIntensity: 1.4,
      roughness: 0.25,
    });

    const markerCoords: [number, number, number][] = [];
    for (let i = 5; i < net.summitSamples.length; i += 6) {
      const s = net.summitSamples[i];
      const nx = -s.tz;
      const nz = s.tx;
      for (const side of [-1, 1]) {
        const px = s.x + nx * 4.7 * side;
        const pz = s.z + nz * 4.7 * side;
        const py = getTerrainHeight(px, pz);
        markerCoords.push([px, py, pz]);
      }
      if (i % 18 === 5) {
        this.placeRealisticStreetLamp(s.x + nx * 5.3, s.z + nz * 5.3, Math.atan2(-nx, -nz), false);
      }
    }

    if (markerCoords.length > 0) {
      const postGeo = new THREE.CylinderGeometry(0.055, 0.065, 1.35, 8);
      const tipGeo = new THREE.CylinderGeometry(0.062, 0.062, 0.2, 8);
      const postsInst = new THREE.InstancedMesh(postGeo, markerPostMat, markerCoords.length);
      const tipsInst = new THREE.InstancedMesh(tipGeo, reflectorMat, markerCoords.length);
      postsInst.castShadow = true;
      tipsInst.castShadow = false;
      tipsInst.userData.skipGTAO = true;

      const m = new THREE.Matrix4();
      for (let i = 0; i < markerCoords.length; i++) {
        const [px, py, pz] = markerCoords[i];
        m.makeTranslation(px, py + 0.65, pz);
        postsInst.setMatrixAt(i, m);
        m.makeTranslation(px, py + 1.24, pz);
        tipsInst.setMatrixAt(i, m);
      }
      postsInst.instanceMatrix.needsUpdate = true;
      tipsInst.instanceMatrix.needsUpdate = true;
      postsInst.computeBoundingSphere();
      tipsInst.computeBoundingSphere();
      this.group.add(postsInst, tipsInst);
    }
  }

  private placeRealisticStreetLamp(
    x: number,
    z: number,
    rotY: number,
    addRealPointLight: boolean,
    isSquareLight = false,
  ): void {
    const y = getTerrainHeight(x, z);
    const m = new THREE.Matrix4();
    m.compose(
      new THREE.Vector3(x, y - 0.05, z),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotY),
      new THREE.Vector3(1.32, 1.32, 1.32),
    );
    this.streetLampMatrices.push(m);
    this.streetLampPositions.push(new THREE.Vector3(x, y + 2.48, z));
    this.queueGlowHalo(x, y + 4.7, z, 2.0, 0.16);

    if (addRealPointLight) {
      const pl = new THREE.PointLight(0xffbe74, isSquareLight ? 22 : 24, 26, 1.8);
      pl.position.set(x, y + 4.6, z);
      pl.castShadow = false;
      this.group.add(pl);
      if (isSquareLight) {
        this.squareLampLights.push(pl);
      }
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

    this.registerContactShadow(cx, baseY + 0.14, cz, 7.6, 7.6);

    // 15.5m 写实圣诞巨树（有机无分层枝冠 + 内部自遮挡顶点色 + 72 颗灯珠合批为单一 InstancedMesh）
    const treeGroup = new THREE.Group();
    treeGroup.position.set(cx, baseY + 0.15, cz);

    const barkGeo = new THREE.CylinderGeometry(0.22, 0.78, 12.5, 14);
    ensureUv2(barkGeo);
    const trunk = new THREE.Mesh(barkGeo, this.barkMat);
    trunk.position.y = 6.2;
    trunk.castShadow = true;
    trunk.receiveShadow = true;
    treeGroup.add(trunk);

    const xmasCrownGeo = buildPhotorealSpruceCrownGeometry(148, 1.15, 14.3, 5.4, 0.25, 11, 2, 2);
    const xmasFoliageMat = new THREE.MeshStandardMaterial({
      map: this.assets.textures.xmasBranch,
      vertexColors: true,
      alphaTest: 0.34,
      side: THREE.DoubleSide,
      roughness: 0.84,
      metalness: 0.04,
      emissive: new THREE.Color('#0c1712'),
      emissiveIntensity: 0.42,
      envMapIntensity: 0.72,
    });
    enhanceWindFoliageMaterial(xmasFoliageMat, this.timeUniform);
    const crownMesh = new THREE.Mesh(xmasCrownGeo, xmasFoliageMat);
    crownMesh.castShadow = true;
    crownMesh.receiveShadow = true;
    treeGroup.add(crownMesh);

    // 72 颗圣诞彩灯合并为 1 个 GPU 闪烁 InstancedMesh（1 Draw Call 替代 72 次！）
    const bulbCount = 72;
    const warmCols = [new THREE.Color('#ffda8c'), new THREE.Color('#ffb85c'), new THREE.Color('#fff0cc')];
    const bulbGeo = new THREE.SphereGeometry(0.072, 6, 6);
    const bulbPhases = new Float32Array(bulbCount);
    const bulbMat = new THREE.MeshStandardMaterial({
      color: 0xffe4b8,
      emissive: 0xffffff,
      emissiveIntensity: 1.0,
      roughness: 0.2,
      metalness: 0.05,
    });
    bulbMat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.timeUniform;
      shader.uniforms.uBulbGlow = this.treeBulbGlowUniform;
      shader.uniforms.uBulbSpeed = this.treeBulbSpeedUniform;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          attribute float aBulbPhase;
          varying float vBulbPhase;`,
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          vBulbPhase = aBulbPhase;`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform float uTime;
          uniform float uBulbGlow;
          uniform float uBulbSpeed;
          varying float vBulbPhase;`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
          float pBulbPulse = 0.62 + 0.38 * sin(uTime * uBulbSpeed + vBulbPhase);
          vec3 pBulbTint = vec3(1.0, 0.86, 0.56);
          #if defined( USE_COLOR )
            pBulbTint = vColor.rgb;
          #endif
          totalEmissiveRadiance = pBulbTint * (uBulbGlow * pBulbPulse);`,
        );
    };
    bulbMat.customProgramCacheKey = () => 'xmas-tree-bulbs-instanced-v1';

    const bulbsInst = new THREE.InstancedMesh(bulbGeo, bulbMat, bulbCount);
    const bulbMat4 = new THREE.Matrix4();
    for (let i = 0; i < bulbCount; i++) {
      const f = i / bulbCount;
      const angle = f * Math.PI * 17;
      const y = 1.7 + f * 12.3;
      const r = (1 - f) * 4.55 + 0.34;
      bulbMat4.makeTranslation(Math.cos(angle) * r, y, Math.sin(angle) * r);
      bulbsInst.setMatrixAt(i, bulbMat4);
      bulbsInst.setColorAt(i, warmCols[i % warmCols.length]);
      bulbPhases[i] = i * 0.55;
    }
    bulbGeo.setAttribute('aBulbPhase', new THREE.InstancedBufferAttribute(bulbPhases, 1));
    bulbsInst.instanceMatrix.needsUpdate = true;
    if (bulbsInst.instanceColor) bulbsInst.instanceColor.needsUpdate = true;
    bulbsInst.computeBoundingSphere();
    bulbsInst.castShadow = false;
    bulbsInst.userData.skipGTAO = true;
    treeGroup.add(bulbsInst);

    const starGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.28,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    starGlow.position.y = 15.2;
    starGlow.scale.set(2.7, 2.7, 1);
    treeGroup.add(starGlow);
    this.treeStarGlow = starGlow;

    // 初始待机柔光 14；玩家亲手点亮或零点钟声后升至 48+
    const treeWarmLight = new THREE.PointLight(0xffba6a, 14, 38, 1.65);
    treeWarmLight.position.set(0, 6.2, 0);
    treeWarmLight.castShadow = false;
    treeGroup.add(treeWarmLight);
    this.treeWarmLight = treeWarmLight;

    this.group.add(treeGroup);
    this.collisions.addCircle(cx, cz, 4.2, true, true);

    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      this.placeRealisticStreetLamp(cx + Math.cos(a) * 14.5, cz + Math.sin(a) * 14.5, a + Math.PI, true, true);
    }

    // 5 座北欧广场木屋静态结构全量按材质合批（310 Draw Calls -> 仅 11 Draw Calls，同时每户独立保留窗灯可控材质！）
    this.buildBatchedNordicHouses(SQUARE_HOUSES);
  }

  /**
   * 立体凹陷北欧木窗组件收集器（将木框/十字窗棂/雪窗台/暖光玻璃按材质压入合批数组，消除 40 Mesh/屋开销）
   */
  private appendRecessedNordicWindow(
    trimGeos: THREE.BufferGeometry[],
    snowGeos: THREE.BufferGeometry[],
    paneGeos: THREE.BufferGeometry[],
    x: number,
    y: number,
    z: number,
    rotY: number,
    w: number,
    h: number,
    parentMatrix: THREE.Matrix4,
  ): void {
    const localM = new THREE.Matrix4().compose(
      new THREE.Vector3(x, y, z),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotY),
      new THREE.Vector3(1, 1, 1),
    );
    const wm = new THREE.Matrix4().multiplyMatrices(parentMatrix, localM);

    const addBox = (bucket: THREE.BufferGeometry[], bw: number, bh: number, bd: number, px: number, py: number, pz: number) => {
      const b = new THREE.BoxGeometry(bw, bh, bd);
      b.translate(px, py, pz);
      pushTransformedGeo(bucket, b, wm);
    };

    // 1) 内凹暖光冰霜玻璃
    const pane = new THREE.PlaneGeometry(w, h);
    pane.translate(0, 0, 0.035);
    pushTransformedGeo(paneGeos, pane, wm);

    // 2) 外凸四边厚实木窗套
    const frameThick = 0.11;
    const frameDepth = 0.16;
    addBox(trimGeos, w + frameThick * 2.2, frameThick, frameDepth, 0, h * 0.5 + frameThick * 0.45, frameDepth * 0.45);
    addBox(trimGeos, w + frameThick * 2.6, frameThick * 1.15, frameDepth + 0.1, 0, -h * 0.5 - frameThick * 0.5, frameDepth * 0.55);
    addBox(trimGeos, frameThick, h, frameDepth, -w * 0.5 - frameThick * 0.45, 0, frameDepth * 0.45);
    addBox(trimGeos, frameThick, h, frameDepth, w * 0.5 + frameThick * 0.45, 0, frameDepth * 0.45);

    // 3) 窗内十字立体木窗棂
    addBox(trimGeos, 0.055, h, 0.05, 0, 0, 0.06);
    addBox(trimGeos, w, 0.055, 0.05, 0, 0.08, 0.06);

    // 4) 窗台外沿厚实积雪条
    addBox(snowGeos, w + frameThick * 2.4, 0.1, 0.21, 0, -h * 0.5 + 0.025, frameDepth * 0.72);
  }

  /**
   * 屋檐悬挂晶莹冰棱收集器（合并进全村或木屋单一冰棱 Mesh）
   */
  private appendEaveIcicles(
    bucket: THREE.BufferGeometry[],
    spanLength: number,
    xPos: number,
    yPos: number,
    zPos: number,
    alongZ: boolean,
    seed: number,
    parentMatrix?: THREE.Matrix4,
  ): void {
    const count = Math.max(4, Math.floor(spanLength * 2.2));
    for (let i = 0; i < count; i++) {
      const frac = (i + 0.5) / count - 0.5;
      const hash = Math.abs(Math.sin((i + 1) * 19.37 + seed * 7.13));
      if (hash < 0.34) continue;
      const icicleH = 0.22 + hash * 0.36;
      const icicleR = 0.02 + hash * 0.014;
      const coneGeo = new THREE.ConeGeometry(icicleR, icicleH, 5);
      coneGeo.rotateX(Math.PI);
      const offset = frac * (spanLength - 0.5);
      coneGeo.translate(
        alongZ ? xPos : xPos + offset,
        yPos - icicleH * 0.45,
        alongZ ? zPos + offset : zPos,
      );
      if (parentMatrix) coneGeo.applyMatrix4(parentMatrix);
      bucket.push(coneGeo);
    }
  }

  private buildBatchedNordicHouses(houses: SquareHouseSpec[]): void {
    const wallMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0xb8a694,
      normalScale: 0.78,
      roughness: 0.9,
    });
    const trimMat = new THREE.MeshStandardMaterial({
      color: 0x261a12,
      roughness: 0.88,
      metalness: 0.04,
      envMapIntensity: 0.42,
    });

    const stoneGeos: THREE.BufferGeometry[] = [];
    const wallGeos: THREE.BufferGeometry[] = [];
    const trimGeos: THREE.BufferGeometry[] = [];
    const soffitGeos: THREE.BufferGeometry[] = [];
    const snowGeos: THREE.BufferGeometry[] = [];
    const icicleGeos: THREE.BufferGeometry[] = [];

    const qRot = new THREE.Quaternion();
    const posV = new THREE.Vector3();
    const scaleV = new THREE.Vector3();
    const yAxis = new THREE.Vector3(0, 1, 0);

    for (let hIdx = 0; hIdx < houses.length; hIdx++) {
      const h = houses[hIdx];
      const y = getTerrainHeight(h.x, h.z);
      this.registerContactShadow(h.x, y, h.z, 5.6 * h.scale, 5.2 * h.scale);

      const houseM = new THREE.Matrix4().compose(
        posV.set(h.x, y, h.z),
        qRot.setFromAxisAngle(yAxis, h.rot),
        scaleV.setScalar(h.scale),
      );

      const addBox = (
        bucket: THREE.BufferGeometry[],
        bw: number,
        bh: number,
        bd: number,
        px: number,
        py: number,
        pz: number,
        rotX = 0,
        rotZ = 0,
      ) => {
        const box = new THREE.BoxGeometry(bw, bh, bd);
        if (rotX !== 0) box.rotateX(rotX);
        if (rotZ !== 0) box.rotateZ(rotZ);
        box.translate(px, py, pz);
        pushTransformedGeo(bucket, box, houseM);
      };

      // 1) 天然片岩石砌地基勒脚 + 门廊石阶 + 石砌烟囱
      addBox(stoneGeos, 7.52, 0.9, 6.32, 0, 0.25, 0);
      addBox(stoneGeos, 2.15, 0.45, 1.25, 0, 0.22, 3.65);
      addBox(stoneGeos, 0.96, 2.75, 0.96, 1.75, 6.75, -1.1);
      addBox(stoneGeos, 1.16, 0.16, 1.16, 1.75, 8.15, -1.1);

      // 2) 原木墙体 + 山墙 + 实木大门
      addBox(wallGeos, 7.2, 4.15, 6.0, 0, 2.62, 0);
      addBox(wallGeos, 1.22, 2.34, 0.16, 0, 1.84, 3.09);

      const gableShape = new THREE.Shape();
      gableShape.moveTo(-3.65, 0);
      gableShape.lineTo(3.65, 0);
      gableShape.lineTo(0, 2.42);
      gableShape.closePath();
      const gableGeo = new THREE.ExtrudeGeometry(gableShape, { depth: 6.0, bevelEnabled: false });
      gableGeo.translate(0, 4.66, -3.0);
      pushTransformedGeo(wallGeos, gableGeo, houseM);

      // 3) 四角深色木立柱、咬合原木角端、檐带、门框、脊梁与外露椽尾
      for (const cx of [-3.58, 3.58]) {
        for (const cz of [-2.98, 2.98]) {
          addBox(trimGeos, 0.32, 4.25, 0.32, cx, 2.65, cz);
          for (let lv = 0; lv < 4; lv++) {
            const ly = 1.15 + lv * 0.95;
            addBox(trimGeos, 0.46, 0.16, 0.16, cx + Math.sign(cx) * 0.14, ly, cz);
            addBox(trimGeos, 0.16, 0.16, 0.46, cx, ly + 0.16, cz + Math.sign(cz) * 0.14);
          }
        }
      }
      addBox(trimGeos, 7.46, 0.16, 0.14, 0, 0.72, 3.04);
      addBox(trimGeos, 7.46, 0.16, 0.14, 0, 0.72, -3.04);
      addBox(trimGeos, 1.48, 2.52, 0.22, 0, 1.88, 3.04);

      for (let rz = -3.2; rz <= 3.21; rz += 0.8) {
        addBox(trimGeos, 0.95, 0.14, 0.11, -3.82, 4.5, rz, 0, 0.56);
        addBox(trimGeos, 0.95, 0.14, 0.11, 3.82, 4.5, rz, 0, -0.56);
      }

      addBox(trimGeos, 0.24, 0.28, 8.02, 0, 6.92, 0);
      for (const zSign of [-1, 1]) {
        addBox(trimGeos, 0.3, 0.34, 0.22, 0, 6.92, zSign * 4.02);
        addBox(trimGeos, 0.14, 0.64, 0.14, 0, 7.18, zSign * 3.62);
        addBox(trimGeos, 2.65, 0.14, 0.14, 0, 5.82, zSign * 3.06);
        for (const xSign of [-1, 1]) {
          addBox(trimGeos, 0.18, 0.22, 0.68, xSign * 1.85, 5.7, zSign * 3.45);
        }
      }

      // 4) Fix #7: 深炭染木屋檐底封板（0x1c140e）+ 封檐立板 + 门廊雨棚深色底板
      addBox(soffitGeos, 4.98, 0.18, 7.22, -2.0, 5.72, 0, 0, 0.56);
      addBox(soffitGeos, 4.98, 0.18, 7.22, 2.0, 5.72, 0, 0, -0.56);
      // 两侧深木封檐立边（与底封板顶面齐平，明确区分深色封檐与上方 ~20cm 厚雪唇）
      addBox(soffitGeos, 0.1, 0.24, 7.26, -4.11, 4.36, 0);
      addBox(soffitGeos, 0.1, 0.24, 7.26, 4.11, 4.36, 0);
      // 前后山墙斜坡深木封檐板（正面视角清晰衬托屋檐 ~20cm 厚雪唇）
      for (const zEdge of [-3.6, 3.6]) {
        addBox(soffitGeos, 4.98, 0.22, 0.1, -2.0, 5.7, zEdge, 0, 0.56);
        addBox(soffitGeos, 4.98, 0.22, 0.1, 2.0, 5.7, zEdge, 0, -0.56);
      }
      // 门廊雨棚深木底板
      addBox(soffitGeos, 2.38, 0.14, 1.42, 0, 3.3, 3.65, 0.24, 0);

      // 5) Fix #7: 八角削边深色木门廊立柱（带柱础与柱头）+ 雀替斜撑
      appendOctagonalColumn(trimGeos, -0.98, 0.3, 2.94, 4.18, 0.088, 0.102, houseM);
      appendOctagonalColumn(trimGeos, 0.98, 0.3, 2.94, 4.18, 0.088, 0.102, houseM);
      addBox(trimGeos, 0.1, 0.56, 0.1, -0.82, 2.96, 4.14, 0, -0.78);
      addBox(trimGeos, 0.1, 0.56, 0.1, 0.82, 2.96, 4.14, 0, 0.78);

      // 6) Fix #7: 坐落在深色封檐板正上方的 ~20cm 雕塑厚雪坡顶 + 屋脊厚雪 + 门廊厚雪
      const houseSeed = h.x * 0.37 + h.z * 0.23;
      const slopeGeoL = buildSculptedSnowRoofGeometry(5.06, 0.38, 7.32, -1, houseSeed);
      slopeGeoL.rotateZ(0.56);
      slopeGeoL.translate(-1.98, 6.02, 0);
      pushTransformedGeo(snowGeos, slopeGeoL, houseM);

      const slopeGeoR = buildSculptedSnowRoofGeometry(5.06, 0.38, 7.32, 1, houseSeed + 13.7);
      slopeGeoR.rotateZ(-0.56);
      slopeGeoR.translate(1.98, 6.02, 0);
      pushTransformedGeo(snowGeos, slopeGeoR, houseM);

      const ridgeSnow = new THREE.CylinderGeometry(0.25, 0.25, 7.36, 10);
      ridgeSnow.rotateX(Math.PI / 2);
      ridgeSnow.translate(0, 7.32, 0);
      pushTransformedGeo(snowGeos, ridgeSnow, houseM);

      const canopySnow = buildSculptedCanopySnowGeometry(2.48, 0.24, 1.5, houseSeed + 4.1);
      canopySnow.rotateX(0.24);
      canopySnow.translate(0, 3.49, 3.67);
      pushTransformedGeo(snowGeos, canopySnow, houseM);

      // 两侧低檐冰棱（紧贴厚雪檐下沿垂挂）
      this.appendEaveIcicles(icicleGeos, 6.8, -4.22, 4.34, 0, true, h.x + h.z, houseM);
      this.appendEaveIcicles(icicleGeos, 6.8, 4.22, 4.34, 0, true, h.x - h.z + 3, houseM);

      // 7) 每户 5 扇凹陷木窗（木框/窗台合入全局，发光窗面按户合并为 1 Mesh 以支持每户独立礼物亮窗！）
      const housePaneGeos: THREE.BufferGeometry[] = [];
      const placements: [number, number, number, number][] = [
        [-2.02, 2.75, 3.0, 0],
        [2.02, 2.75, 3.0, 0],
        [0, 2.75, -3.0, Math.PI],
        [3.6, 2.75, 0, Math.PI / 2],
        [-3.6, 2.75, 0, -Math.PI / 2],
      ];
      for (const [wx, wy, wz, ry] of placements) {
        this.appendRecessedNordicWindow(trimGeos, snowGeos, housePaneGeos, wx, wy, wz, ry, 1.48, 1.52, houseM);
      }

      const winMat = new THREE.MeshStandardMaterial({
        map: this.assets.textures.nordicWindow,
        emissiveMap: this.assets.textures.nordicWindow,
        emissive: new THREE.Color('#ffcf8c'),
        emissiveIntensity: 1.05,
        roughness: 0.22,
      });
      const mergedPanes = mergeNormalized(housePaneGeos, false);
      if (mergedPanes) {
        const winMesh = new THREE.Mesh(mergedPanes, winMat);
        this.group.add(winMesh);
      }

      const porchWorldPos = new THREE.Vector3(0, 2.65, 3.85).applyMatrix4(houseM);
      const handle: HouseVisualHandle = {
        id: h.id,
        index: hIdx,
        winMat,
        baseEmissive: 1.05,
        porchWorldPos,
        giftLit: false,
      };
      this.houseHandles.set(h.id, handle);
      this.houseHandleList.push(handle);

      // 8) 悬挂门廊黄铜灯笼 -> 入全局 InstancedMesh 队列
      const lanternLocal = new THREE.Matrix4().compose(
        new THREE.Vector3(0.84, 2.72, 3.42),
        new THREE.Quaternion(),
        new THREE.Vector3(1.42, 1.42, 1.42),
      );
      this.queueLantern(new THREE.Matrix4().multiplyMatrices(houseM, lanternLocal));

      // 9) 烟囱炊烟源点 -> 入共享炊烟粒子池
      const smokeWorld = new THREE.Vector3(1.75, 8.35, -1.1).applyMatrix4(houseM);
      this.smokeOrigins.push({ origin: smokeWorld, count: 14, maxRise: 7.5 });

      // 车辆外圈防擦碰 + 行人可顺畅步至门廊石阶前放下圣诞礼物
      this.collisions.addCircle(h.x, h.z, 4.95 * h.scale, true, false);
      this.collisions.addCircle(h.x, h.z, 4.25 * h.scale, false, true);
    }

    // 合并全部 5 栋木屋的 6 种共享静态几何体（仅 6 次 Draw Calls！）
    const addMerged = (
      geos: THREE.BufferGeometry[],
      mat: THREE.Material,
      wantUv2: boolean,
      castShadow: boolean,
      receiveShadow: boolean,
      skipGTAO = false,
    ) => {
      const merged = mergeNormalized(geos, wantUv2);
      if (!merged) return;
      const mesh = new THREE.Mesh(merged, mat);
      mesh.castShadow = castShadow;
      mesh.receiveShadow = receiveShadow;
      if (skipGTAO) mesh.userData.skipGTAO = true;
      this.group.add(mesh);
    };

    addMerged(stoneGeos, this.stoneMat, false, true, true);
    addMerged(wallGeos, wallMat, true, true, true);
    addMerged(trimGeos, trimMat, false, true, true);
    addMerged(soffitGeos, this.soffitMat, false, true, true);
    addMerged(snowGeos, this.snowMat, false, true, true);
    addMerged(icicleGeos, this.icicleMat, false, false, false, true);
  }

  private addVolumetricFire(parent: THREE.Object3D, pos: THREE.Vector3, width: number, height: number): void {
    // 3 片交叉火焰面片合并为单一 Mesh（1 次 Draw Call 替代 3 次）
    const planes: THREE.BufferGeometry[] = [];
    for (let i = 0; i < 3; i++) {
      const planeGeo = new THREE.PlaneGeometry(width, height, 6, 10);
      planeGeo.rotateY((i / 3) * Math.PI);
      planeGeo.translate(pos.x, pos.y + height * 0.45, pos.z);
      planes.push(planeGeo);
    }
    const merged = mergeNormalized(planes, false);
    if (!merged) return;
    const m = new THREE.Mesh(merged, this.flameMat);
    m.userData.skipGTAO = true;
    parent.add(m);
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

    // Fix #4: 暖金琥珀色篝火光源（0xffa846, 26, 28），在洁净冬雪上呈现真实温暖金橘火光，彻底根治粉紫偏色！
    const fireLight = new THREE.PointLight(0xffa846, 26, 28, 1.65);
    fireLight.position.set(0, 1.35, 0);
    fireLight.castShadow = false;
    fireGroup.add(fireLight);

    this.addVolumetricFire(fireGroup, new THREE.Vector3(0, 0.22, 0), 1.05, 1.45);
    const sparks = this.createRisingParticles(new THREE.Vector3(cx, baseY + 0.6, cz), 26, 2.0, 0.14, '#ffcf7a');
    this.flames.push({ light: fireLight, baseIntensity: 26, sparks });

    // 篝火旁茶桌与两把实木摇椅挂入 60m 距离剔除组
    const propsGroup = new THREE.Group();
    const table = this.assets.models.woodTable.clone();
    table.scale.setScalar(1.85);
    table.position.set(2.9, 0, 1.5);
    propsGroup.add(table);

    for (let i = 0; i < 2; i++) {
      const chair = this.assets.models.rockingChair.clone();
      chair.scale.setScalar(1.16);
      const ang = i === 0 ? -2.25 : 1.05;
      chair.position.set(Math.cos(ang) * 2.85, -0.06, Math.sin(ang) * 2.85);
      chair.rotation.y = -ang - Math.PI / 2;
      propsGroup.add(chair);
    }
    fireGroup.add(propsGroup);
    this.cullGroups.push({ group: propsGroup, x: cx, z: cz, maxDistSq: 60 * 60 });

    // 桌上黄铜灯笼并入全局 InstancedMesh
    this.queueLanternAt(cx + 2.9, baseY + 0.78, cz + 1.5, 1.4);

    this.group.add(fireGroup);
    this.collisions.addCircle(cx, cz, 1.6, true, true);
  }

  private createRisingParticles(
    origin: THREE.Vector3,
    count: number,
    maxRise: number,
    size: number,
    tintHex: string,
    parent: THREE.Object3D = this.group,
    localOffset?: THREE.Vector3,
  ) {
    const positions = new Float32Array(count * 3);
    const ox = localOffset ? localOffset.x : origin.x;
    const oy = localOffset ? localOffset.y : origin.y;
    const oz = localOffset ? localOffset.z : origin.z;
    for (let i = 0; i < count; i++) {
      positions[i * 3] = ox + (Math.random() - 0.5) * 0.75;
      positions[i * 3 + 1] = oy + Math.random() * maxRise;
      positions[i * 3 + 2] = oz + (Math.random() - 0.5) * 0.75;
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
    points.userData.skipGTAO = true;
    parent.add(points);
    return { points, positions, origin: new THREE.Vector3(ox, oy, oz), maxRise };
  }

  /**
   * 冰湖极光木栈桥（Fix #2 — 哑光风化木板缝 + 轻微积雪霜尘 + 圆柱原木桩合批 + 克制灯笼柔光）
   */
  private buildLakePier(): void {
    const deckMat = makePhotoPBRMaterial(this.assets.textures.oakFloor, {
      color: 0x76675a,
      normalScale: 0.72,
      roughness: 0.95,
      envMapIntensity: 0.26,
    });
    addSnowDustingToMaterial(deckMat, 0.34);

    // Fix #2: 栈桥原木立桩改用 3D 纵向松皮材质（彻底消除水平木板贴图产生的横向竹节环纹！）
    const postMat = this.barkMat;

    const len = PIER_BOUNDS.maxX - PIER_BOUNDS.minX;
    const cx = (PIER_BOUNDS.minX + PIER_BOUNDS.maxX) * 0.5;
    const fullW = PIER_BOUNDS.halfWidth * 2;

    // 真实风化横向桥面木板条（带微缝与细微起伏）+ 两侧纵向承重纵梁，合并为单一 Mesh（1 次 Draw Call）
    const deckGeos: THREE.BufferGeometry[] = [];
    const plankCount = 58;
    const pitchX = len / plankCount;
    const plankW = pitchX - 0.028;
    for (let i = 0; i < plankCount; i++) {
      const px = PIER_BOUNDS.minX + (i + 0.5) * pitchX;
      const jitterY = Math.sin(i * 4.71) * 0.005;
      const pGeo = new THREE.BoxGeometry(plankW, 0.1, fullW);
      // 给每块横向木板分配错落 UV，彻底消除单整块木板蜡质平滑感
      const uv = pGeo.attributes.uv;
      const uShift = (i * 0.17) % 1;
      for (let k = 0; k < uv.count; k++) {
        uv.setXY(k, uv.getX(k) * 0.32 + uShift, uv.getY(k) * 1.15);
      }
      pGeo.translate(px, PIER_BOUNDS.deckY - 0.05 + jitterY, PIER_BOUNDS.centerZ);
      deckGeos.push(pGeo);
    }
    for (const zSide of [-1, 1]) {
      const beam = new THREE.BoxGeometry(len, 0.18, 0.22);
      beam.translate(cx, PIER_BOUNDS.deckY - 0.19, PIER_BOUNDS.centerZ + zSide * (PIER_BOUNDS.halfWidth - 0.32));
      deckGeos.push(beam);
    }

    const mergedDeck = mergeNormalized(deckGeos, true);
    if (mergedDeck) {
      const deck = new THREE.Mesh(mergedDeck, deckMat);
      deck.receiveShadow = true;
      deck.castShadow = true;
      this.group.add(deck);
    }

    // 圆柱天然原木栈桥立桩 -> 批处理为单一 InstancedMesh（替代方柱！）
    const postCoords: [number, number, number][] = [];
    let pierIdx = 0;
    for (let x = PIER_BOUNDS.minX + 3; x <= PIER_BOUNDS.maxX - 1; x += 6.5) {
      pierIdx++;
      for (const side of [-1, 1]) {
        const z = PIER_BOUNDS.centerZ + side * (PIER_BOUNDS.halfWidth - 0.22);
        // 圆柱木桩底端深入冰面之下（y = 0.72 + 0.26 - 1.025 = -0.045），倒影衔接严丝合缝
        postCoords.push([x, PIER_BOUNDS.deckY + 0.26, z]);

        this.queueLanternAt(x, PIER_BOUNDS.deckY + 1.29, z, 1.42);
        // Fix #2: 极克制象牙暖金栈桥光晕（scale: 1.05, opacity: 0.12），清透无泛红光斑
        this.queueGlowHalo(x, PIER_BOUNDS.deckY + 1.48, z, 1.05, 0.12);
      }
      if (pierIdx % 2 === 1) {
        // Fix #2: 温和平衡暖琥珀色 0xffc682，强度 7（非阴影）
        const pl = new THREE.PointLight(0xffc682, 7, 19, 1.7);
        pl.position.set(x, PIER_BOUNDS.deckY + 1.7, PIER_BOUNDS.centerZ);
        pl.castShadow = false;
        this.group.add(pl);
      }
    }

    if (postCoords.length > 0) {
      const pierLogGeo = new THREE.CylinderGeometry(0.11, 0.125, 2.05, 8);
      ensureUv2(pierLogGeo);
      const postsInst = new THREE.InstancedMesh(pierLogGeo, postMat, postCoords.length);
      postsInst.castShadow = true;
      postsInst.receiveShadow = true;
      const m = new THREE.Matrix4();
      for (let i = 0; i < postCoords.length; i++) {
        const [px, py, pz] = postCoords[i];
        m.makeTranslation(px, py, pz);
        postsInst.setMatrixAt(i, m);
      }
      postsInst.instanceMatrix.needsUpdate = true;
      postsInst.computeBoundingSphere();
      this.group.add(postsInst);
    }

    // Fix #2: 栈桥尽头柔光灯（强度 9，暖平衡色 0xffc682，非阴影）
    const pierLight = new THREE.PointLight(0xffc682, 9, 22, 1.65);
    pierLight.position.set(PIER_BOUNDS.maxX - 1.5, PIER_BOUNDS.deckY + 2.0, PIER_BOUNDS.centerZ);
    pierLight.castShadow = false;
    this.group.add(pierLight);

    // 栈桥尽头摇椅挂入 60m 距离剔除组
    const pierProps = new THREE.Group();
    const chair = this.assets.models.rockingChair.clone();
    chair.position.set(PIER_BOUNDS.maxX - 1.8, PIER_BOUNDS.deckY - 0.05, PIER_BOUNDS.centerZ);
    chair.rotation.y = Math.PI / 2;
    pierProps.add(chair);
    this.group.add(pierProps);
    this.cullGroups.push({
      group: pierProps,
      x: PIER_BOUNDS.maxX - 1.8,
      z: PIER_BOUNDS.centerZ,
      maxDistSq: 60 * 60,
    });

    this.collisions.addBox(cx, PIER_BOUNDS.centerZ, len + 1.5, PIER_BOUNDS.halfWidth * 2 + 1.2, true, false);
  }

  private buildSummitOverlook(): void {
    const sx = 12;
    const sz = -128;
    const baseY = getTerrainHeight(sx, sz);

    const deckMat = makePhotoPBRMaterial(this.assets.textures.oakFloor, {
      color: 0x948374,
      normalScale: 0.68,
      roughness: 0.92,
      envMapIntensity: 0.36,
    });
    addSnowDustingToMaterial(deckMat, 0.28);

    const railMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0x806f60,
      normalScale: 0.7,
      roughness: 0.92,
      envMapIntensity: 0.34,
    });

    const deckGeo = new THREE.BoxGeometry(15, 0.36, 7.5);
    ensureUv2(deckGeo);
    const deck = new THREE.Mesh(deckGeo, deckMat);
    deck.position.set(sx, baseY + 0.16, sz + 6.8);
    deck.receiveShadow = true;
    this.group.add(deck);

    // 合并观景台横栏与全部 7 根护栏立柱为单一 Mesh（1 次 Draw Call）
    const railGeos: THREE.BufferGeometry[] = [];
    const railTop = new THREE.BoxGeometry(15, 0.12, 0.14);
    railTop.translate(sx, baseY + 1.3, sz + 10.4);
    railGeos.push(railTop);

    for (let i = -3; i <= 3; i++) {
      const px = sx + i * 2.3;
      const post = new THREE.CylinderGeometry(0.085, 0.095, 1.25, 8);
      post.translate(px, baseY + 0.7, sz + 10.4);
      railGeos.push(post);

      if (i % 2 === 0) {
        this.queueLanternAt(px, baseY + 1.36, sz + 10.4, 1.3);
      }
    }

    const mergedRail = mergeNormalized(railGeos, true);
    if (mergedRail) {
      const railMesh = new THREE.Mesh(mergedRail, railMat);
      railMesh.castShadow = true;
      railMesh.receiveShadow = true;
      this.group.add(railMesh);
    }

    this.placeRealisticStreetLamp(sx - 6.8, sz + 6.2, Math.PI * 0.3, true);
    this.placeRealisticStreetLamp(sx + 6.8, sz + 6.2, -Math.PI * 0.3, false);

    this.collisions.addBox(sx, sz + 10.6, 16, 1.2, true, true);
  }

  /**
   * 3A 写实森林暖炉木屋（合批静态建筑结构 + Fix #7 厚雪垂檐与深炭木底板 + 八角门廊立柱 + 60m 室内道具剔除）
   */
  private buildWalkInCabin(): void {
    const cx = CABIN_POS.x;
    const cz = CABIN_POS.z;
    const w = CABIN_POS.width;
    const d = CABIN_POS.depth;
    const baseY = getTerrainHeight(cx, cz);
    const floorY = baseY + CABIN_POS.floorHeightOffset;
    const wallH = 3.6;

    this.registerContactShadow(cx, baseY, cz, w * 0.72, d * 0.74);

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
    const frameMat = new THREE.MeshStandardMaterial({
      color: 0x261a13,
      roughness: 0.87,
      envMapIntensity: 0.4,
    });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0xc2daf0,
      transparent: true,
      opacity: 0.12,
      roughness: 0.05,
      metalness: 0.1,
      envMapIntensity: 1.1,
      side: THREE.DoubleSide,
    });
    const cabinFrontWinMat = new THREE.MeshStandardMaterial({
      map: this.assets.textures.nordicWindow,
      emissiveMap: this.assets.textures.nordicWindow,
      emissive: new THREE.Color('#ffcf8c'),
      emissiveIntensity: 1.05,
      roughness: 0.24,
    });
    this.cabinFrontWinMat = cabinFrontWinMat;

    const stoneGeos: THREE.BufferGeometry[] = [];
    const floorGeos: THREE.BufferGeometry[] = [];
    const wallGeos: THREE.BufferGeometry[] = [];
    const trimGeos: THREE.BufferGeometry[] = [];
    const soffitGeos: THREE.BufferGeometry[] = [];
    const snowGeos: THREE.BufferGeometry[] = [];
    const glassGeos: THREE.BufferGeometry[] = [];
    const frontWinPaneGeos: THREE.BufferGeometry[] = [];
    const icicleGeos: THREE.BufferGeometry[] = [];
    const identityM = new THREE.Matrix4();

    const addLocalBox = (
      bucket: THREE.BufferGeometry[],
      bw: number,
      bh: number,
      bd: number,
      px: number,
      py: number,
      pz: number,
      rotX = 0,
      rotZ = 0,
    ) => {
      const b = new THREE.BoxGeometry(bw, bh, bd);
      if (rotX !== 0) b.rotateX(rotX);
      if (rotZ !== 0) b.rotateZ(rotZ);
      b.translate(px, py, pz);
      bucket.push(b);
    };

    // 石砌地基勒脚 + 屋顶室外石砌烟囱
    addLocalBox(stoneGeos, w + 0.3, 0.55, d + 0.3, 0, -0.35, 0);
    addLocalBox(stoneGeos, 0.9, 1.9, 0.9, -0.98, wallH + 2.45, -d * 0.5 + 0.88);
    addLocalBox(stoneGeos, 1.12, 0.16, 1.12, -0.98, wallH + 3.44, -d * 0.5 + 0.88);
    this.smokeOrigins.push({
      origin: new THREE.Vector3(cx - 0.98, floorY + wallH + 3.65, cz - d * 0.5 + 0.88),
      count: 16,
      maxRise: 8.5,
    });

    // 室内橡木地板 + 门廊木甲板
    addLocalBox(floorGeos, w, 0.36, d, 0, -0.18, 0);
    addLocalBox(floorGeos, 4.6, 0.32, 2.2, 0, -0.2, d * 0.5 + 1.05);

    // 四角深色结构木柱
    for (const px of [-w * 0.5, w * 0.5]) {
      for (const pz of [-d * 0.5, d * 0.5]) {
        addLocalBox(trimGeos, 0.36, wallH + 0.1, 0.36, px, wallH * 0.5, pz);
      }
    }

    // 北墙 + 东/西全景落地窗上下墙体与玻璃窗棂
    addLocalBox(wallGeos, w, wallH, 0.34, 0, wallH * 0.5, -d * 0.5);

    for (const xSide of [-1, 1]) {
      addLocalBox(wallGeos, 0.32, 0.85, d, xSide * w * 0.5, 0.425, 0);
      addLocalBox(wallGeos, 0.32, 0.65, d, xSide * w * 0.5, wallH - 0.325, 0);
      const pane = new THREE.PlaneGeometry(d - 1.2, 2.15);
      pane.rotateY(Math.PI / 2);
      pane.translate(xSide * w * 0.5, 1.92, 0);
      glassGeos.push(pane);
    }

    for (const wz of [-d * 0.5 + 0.3, -1.3, 1.3, d * 0.5 - 0.3]) {
      addLocalBox(trimGeos, 0.34, wallH, 0.18, w * 0.5, wallH * 0.5, wz);
    }
    for (const wz of [-d * 0.5 + 0.3, 0, d * 0.5 - 0.3]) {
      addLocalBox(trimGeos, 0.34, wallH, 0.18, -w * 0.5, wallH * 0.5, wz);
    }

    // 南墙 + 门套
    const sideW = (w - CABIN_POS.doorHalfWidth * 2) * 0.5;
    addLocalBox(wallGeos, sideW, wallH, 0.34, -w * 0.5 + sideW * 0.5, wallH * 0.5, d * 0.5);
    addLocalBox(wallGeos, sideW, wallH, 0.34, w * 0.5 - sideW * 0.5, wallH * 0.5, d * 0.5);
    addLocalBox(wallGeos, CABIN_POS.doorHalfWidth * 2 + 0.2, 0.9, 0.36, 0, wallH - 0.45, d * 0.5);

    addLocalBox(trimGeos, CABIN_POS.doorHalfWidth * 2 + 0.26, 0.18, 0.44, 0, wallH - 0.88, d * 0.5 + 0.04);
    addLocalBox(trimGeos, 0.18, wallH - 0.82, 0.44, -CABIN_POS.doorHalfWidth - 0.04, (wallH - 0.82) * 0.5, d * 0.5 + 0.04);
    addLocalBox(trimGeos, 0.18, wallH - 0.82, 0.44, CABIN_POS.doorHalfWidth + 0.04, (wallH - 0.82) * 0.5, d * 0.5 + 0.04);

    // Fix #7: 门廊八角削边深色木立柱 + 承重横纵梁 + 雀替斜撑
    for (const px of [-2.12, 2.12]) {
      appendOctagonalColumn(trimGeos, px, -0.05, wallH + 0.14, d * 0.5 + 1.85, 0.125, 0.142);
      addLocalBox(trimGeos, 0.18, 0.2, 2.02, px, wallH + 0.02, d * 0.5 + 0.92);
      addLocalBox(trimGeos, 0.14, 0.82, 0.14, px - Math.sign(px) * 0.3, wallH - 0.28, d * 0.5 + 1.85, 0, Math.sign(px) * 0.78);
      addLocalBox(trimGeos, 0.14, 0.82, 0.14, px, wallH - 0.28, d * 0.5 + 1.55, -0.78, 0);
    }
    addLocalBox(trimGeos, 4.6, 0.2, 0.22, 0, wallH + 0.02, d * 0.5 + 1.85);

    // 正面门两侧带雪窗台的暖光冰霜小窗
    this.appendRecessedNordicWindow(trimGeos, snowGeos, frontWinPaneGeos, -2.92, 2.02, d * 0.5 + 0.16, 0, 1.05, 1.08, identityM);
    this.appendRecessedNordicWindow(trimGeos, snowGeos, frontWinPaneGeos, 2.92, 2.02, d * 0.5 + 0.16, 0, 1.05, 1.08, identityM);

    // 自动推开实木门（保留独立动画枢轴）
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

    // 三角山墙
    const gableShape = new THREE.Shape();
    gableShape.moveTo(-w * 0.5 - 0.1, 0);
    gableShape.lineTo(w * 0.5 + 0.1, 0);
    gableShape.lineTo(0, 2.4);
    gableShape.closePath();
    for (const gz of [-d * 0.5 - 0.17, d * 0.5 - 0.17]) {
      const gGeo = new THREE.ExtrudeGeometry(gableShape, { depth: 0.34, bevelEnabled: false });
      gGeo.translate(0, wallH - 0.05, gz);
      wallGeos.push(gGeo);
    }

    // Fix #7: 暖炉木屋双坡完整深炭染木封檐底板（0x1c140e）+ 两侧封檐立板 + 前后山墙挑檐封边
    addLocalBox(soffitGeos, w * 0.67, 0.18, d + 2.68, -w * 0.27, wallH + 0.92, 0.4, 0, 0.46);
    addLocalBox(soffitGeos, w * 0.67, 0.18, d + 2.68, w * 0.27, wallH + 0.92, 0.4, 0, -0.46);
    addLocalBox(soffitGeos, 0.12, 0.26, d + 2.72, -5.25, wallH - 0.48, 0.4);
    addLocalBox(soffitGeos, 0.12, 0.26, d + 2.72, 5.25, wallH - 0.48, 0.4);
    // 前后山墙斜坡深木封檐板（正面视角清晰衬托上方 ~20cm 厚雪唇）
    for (const gzEdge of [0.4 - (d + 2.68) * 0.5, 0.4 + (d + 2.68) * 0.5]) {
      addLocalBox(soffitGeos, w * 0.67, 0.22, 0.1, -w * 0.27, wallH + 0.9, gzEdge, 0, 0.46);
      addLocalBox(soffitGeos, w * 0.67, 0.22, 0.1, w * 0.27, wallH + 0.9, gzEdge, 0, -0.46);
    }

    // Fix #7: 坐落在深色木封檐板之上的 ~20cm 雕塑厚雪坡顶 + 屋脊厚雪条
    const cabinRoofGeoL = buildSculptedSnowRoofGeometry(w * 0.68, 0.38, d + 2.76, -1, 41.2);
    cabinRoofGeoL.rotateZ(0.46);
    cabinRoofGeoL.translate(-w * 0.27, wallH + 1.2, 0.4);
    snowGeos.push(cabinRoofGeoL);

    const cabinRoofGeoR = buildSculptedSnowRoofGeometry(w * 0.68, 0.38, d + 2.76, 1, 57.9);
    cabinRoofGeoR.rotateZ(-0.46);
    cabinRoofGeoR.translate(w * 0.27, wallH + 1.2, 0.4);
    snowGeos.push(cabinRoofGeoR);

    const cabinRidgeSnow = new THREE.CylinderGeometry(0.26, 0.26, d + 2.8, 10);
    cabinRidgeSnow.rotateX(Math.PI / 2);
    cabinRidgeSnow.translate(0, wallH + 2.52, 0.4);
    snowGeos.push(cabinRidgeSnow);

    // 两侧外露深木椽尾 + 大脊梁雕头 + 室内穿梁
    for (let rz = -d * 0.5 - 0.5; rz <= d * 0.5 + 1.45; rz += 0.96) {
      addLocalBox(trimGeos, 1.15, 0.15, 0.12, -4.92, wallH - 0.22, rz, 0, 0.46);
      addLocalBox(trimGeos, 1.15, 0.15, 0.12, 4.92, wallH - 0.22, rz, 0, -0.46);
    }
    addLocalBox(trimGeos, 0.28, 0.3, d + 3.65, 0, wallH + 2.14, 0.4);
    for (const [zFinial, zKing, zCollar] of [
      [-d * 0.5 - 1.44, -d * 0.5 - 1.0, -d * 0.5 - 0.2],
      [d * 0.5 + 2.24, d * 0.5 + 1.8, d * 0.5 + 0.2],
    ]) {
      addLocalBox(trimGeos, 0.34, 0.36, 0.24, 0, wallH + 2.14, zFinial);
      addLocalBox(trimGeos, 0.16, 0.7, 0.16, 0, wallH + 2.4, zKing);
      addLocalBox(trimGeos, 3.4, 0.16, 0.16, 0, wallH + 1.12, zCollar);
    }
    for (const bz of [-2.4, 0, 2.4]) {
      addLocalBox(trimGeos, w - 0.3, 0.22, 0.22, 0, wallH - 0.08, bz);
    }
    addLocalBox(trimGeos, 0.12, 0.12, 0.42, 1.9, 2.25, -d * 0.5 + 0.36);

    // 室内木内顶板严格收在墙内且略低于外檐深木封板（绝不探出外檐泛米白）
    addLocalBox(wallGeos, w * 0.54, 0.12, d - 0.28, -w * 0.24, wallH + 0.78, 0, 0, 0.46);
    addLocalBox(wallGeos, w * 0.54, 0.12, d - 0.28, w * 0.24, wallH + 0.78, 0, 0, -0.46);

    this.appendEaveIcicles(icicleGeos, d + 1.8, -5.34, wallH - 0.46, 0.35, true, 77);
    this.appendEaveIcicles(icicleGeos, d + 1.8, 5.34, wallH - 0.46, 0.35, true, 88);

    const addCabinMerged = (
      geos: THREE.BufferGeometry[],
      mat: THREE.Material,
      wantUv2: boolean,
      castShadow: boolean,
      receiveShadow: boolean,
      skipGTAO = false,
    ) => {
      const merged = mergeNormalized(geos, wantUv2);
      if (!merged) return;
      const mesh = new THREE.Mesh(merged, mat);
      mesh.castShadow = castShadow;
      mesh.receiveShadow = receiveShadow;
      if (skipGTAO) mesh.userData.skipGTAO = true;
      cabin.add(mesh);
    };

    addCabinMerged(stoneGeos, this.stoneMat, false, true, true);
    addCabinMerged(floorGeos, floorMat, true, false, true);
    addCabinMerged(wallGeos, wallMat, true, true, true);
    addCabinMerged(trimGeos, frameMat, false, true, true);
    addCabinMerged(soffitGeos, this.soffitMat, false, true, true);
    addCabinMerged(snowGeos, this.snowMat, false, true, true);
    addCabinMerged(glassGeos, glassMat, false, false, false, true);
    addCabinMerged(frontWinPaneGeos, cabinFrontWinMat, false, false, false);
    addCabinMerged(icicleGeos, this.icicleMat, false, false, false, true);

    // 室内与门廊黄铜灯笼并入全局 InstancedMesh
    this.queueLanternAt(cx + 1.9, floorY + 1.88, cz - d * 0.5 + 0.48, 1.45);
    this.queueLanternAt(cx + 1.45, floorY + 2.4, cz + d * 0.5 + 0.35, 1.55);

    // 壁炉主光源与门廊暖灯保留在木屋外层，保证 60m 外仍能从远景看到暖炉木屋的温暖窗光
    const cabinFireLight = new THREE.PointLight(0xffa44c, 15, 16, 1.75);
    cabinFireLight.position.set(-0.92, 1.25, -d * 0.5 + 2.35);
    cabinFireLight.castShadow = false;
    cabinFireLight.shadow.camera.near = 0.25;
    cabinFireLight.shadow.camera.far = 16;
    cabinFireLight.shadow.mapSize.set(512, 512);
    cabinFireLight.shadow.bias = -0.002;
    cabin.add(cabinFireLight);
    this.cabinFireLight = cabinFireLight;
    this.flames.push({ light: cabinFireLight, baseIntensity: 15 });

    const porchLight = new THREE.PointLight(0xffbe6a, 18, 22, 1.7);
    porchLight.position.set(0, 2.75, d * 0.5 + 1.6);
    porchLight.castShadow = false;
    cabin.add(porchLight);

    // 室内精细家具道具（暖炉、烟管、炉火、茶桌、油灯、咖啡杯、热气与双摇椅）全部归入 60m 剔除组！
    const interiorGroup = new THREE.Group();

    const heater = this.assets.models.heater.clone();
    heater.position.set(-0.95, 0.0, -d * 0.5 + 1.05);
    heater.scale.setScalar(1.22);
    interiorGroup.add(heater);

    const fluePipe = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.11, 2.3, 12),
      new THREE.MeshStandardMaterial({ color: 0x1b1e23, metalness: 0.72, roughness: 0.52 }),
    );
    fluePipe.position.set(-0.98, 3.85, -d * 0.5 + 0.88);
    fluePipe.castShadow = true;
    interiorGroup.add(fluePipe);

    this.addVolumetricFire(interiorGroup, new THREE.Vector3(-0.96, 0.44, -d * 0.5 + 1.72), 0.36, 0.42);

    const woodTable = this.assets.models.woodTable.clone();
    woodTable.scale.setScalar(1.8);
    woodTable.position.set(1.45, 0, -1.55);
    interiorGroup.add(woodTable);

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
    interiorGroup.add(oilLamp);

    const lampLight = new THREE.PointLight(0xffb562, 8.5, 10, 1.75);
    lampLight.position.set(1.32, 1.15, -1.62);
    lampLight.castShadow = false;
    interiorGroup.add(lampLight);

    const mug = this.assets.models.coffeeMug.clone();
    mug.scale.setScalar(0.022);
    mug.position.set(1.62, 0.81, -1.48);
    interiorGroup.add(mug);

    const steam = this.createRisingParticles(
      new THREE.Vector3(cx + 1.62, floorY + 0.9, cz - 1.48),
      8,
      0.45,
      0.08,
      '#dce8f5',
      interiorGroup,
      new THREE.Vector3(1.62, 0.9, -1.48),
    );
    (steam.points.material as THREE.PointsMaterial).opacity = 0.2;
    this.steamParticles.push(steam);

    const chair1 = this.assets.models.rockingChair.clone();
    chair1.position.set(0.55, -0.08, -0.45);
    chair1.rotation.y = 2.65;
    interiorGroup.add(chair1);

    const chair2 = this.assets.models.rockingChair.clone();
    chair2.position.set(2.55, -0.08, -0.55);
    chair2.rotation.y = -2.35;
    interiorGroup.add(chair2);

    cabin.add(interiorGroup);
    this.cullGroups.push({ group: interiorGroup, x: cx, z: cz, maxDistSq: 60 * 60 });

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
   * 冰湖岩岸与林间自然点缀（入全局 rock / stump InstancedMesh 队列，仅 2 次 Draw Calls！）
   */
  private buildLakeshoreRocksAndStumps(): void {
    const net = getRoadNetwork();

    let seed = 91827364;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const dummy = new THREE.Object3D();

    // 1) 沿冰湖岸线自然错落散布 28 块覆雪花岗岩巨石（严格避开栈桥通道与南岸入湖漂移斜坡）
    let placedRocks = 0;
    for (let i = 0; i < 64 && placedRocks < 28; i++) {
      const ang = (i / 64) * Math.PI * 2 + (rand() - 0.5) * 0.14;
      const radialFactor = 0.95 + rand() * 0.17;
      const rx = LAKE_CENTER.x + Math.cos(ang) * LAKE_RX * radialFactor;
      const rz = LAKE_CENTER.z + Math.sin(ang) * LAKE_RZ * radialFactor;

      if (rx < -24 && rx > -66 && Math.abs(rz - PIER_BOUNDS.centerZ) < 10) continue;
      if (rz > 10 && rx > -22 && rx < 26) continue;
      if (net.distanceToRoad(rx, rz) < 6.8) continue;

      const ry = getTerrainHeight(rx, rz);
      const s = 4.6 + rand() * 4.8;
      dummy.position.set(rx, ry - 0.12, rz);
      dummy.rotation.set((rand() - 0.5) * 0.18, rand() * Math.PI * 2, (rand() - 0.5) * 0.18);
      dummy.scale.set(s * (0.9 + rand() * 0.22), s * (0.76 + rand() * 0.28), s * (0.9 + rand() * 0.22));
      dummy.updateMatrix();
      this.rockMatrices.push(dummy.matrix.clone());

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
      const s = 0.72 + rand() * 0.42;
      dummy.position.set(sx, sy + 0.04, sz);
      dummy.rotation.set(0, rand() * Math.PI * 2, 0);
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      this.stumpMatrices.push(dummy.matrix.clone());
    }
  }

  /**
   * 沿主干道 6 处风景弯道手工布置北欧路标灯柱与雪覆原木栅栏（全部合批为 3 次 Draw Calls + 全局灯笼/巨石/树桩批）
   */
  private buildCuratedScenicVignettes(): void {
    const net = getRoadNetwork();

    const timberMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0x8a7562,
      normalScale: 0.72,
      roughness: 0.92,
      envMapIntensity: 0.36,
    });
    const darkCapMat = new THREE.MeshStandardMaterial({ color: 0x261b13, roughness: 0.88 });

    const timberGeos: THREE.BufferGeometry[] = [];
    const darkCapGeos: THREE.BufferGeometry[] = [];
    const snowGeos: THREE.BufferGeometry[] = [];

    const spots: { anchorX: number; anchorZ: number; outX: number; outZ: number; withFence: boolean; seed: number }[] = [
      { anchorX: 38, anchorZ: 74, outX: 46, outZ: 84, withFence: true, seed: 11 },
      { anchorX: 82, anchorZ: 18, outX: 91, outZ: 23, withFence: false, seed: 23 },
      { anchorX: 70, anchorZ: -64, outX: 79, outZ: -73, withFence: true, seed: 37 },
      { anchorX: 32, anchorZ: -74, outX: 24, outZ: -84, withFence: false, seed: 53 },
      { anchorX: -78, anchorZ: -56, outX: -82, outZ: -46, withFence: false, seed: 71 },
      { anchorX: -68, anchorZ: 36, outX: -78, outZ: 40, withFence: true, seed: 89 },
    ];

    const yAxis = new THREE.Vector3(0, 1, 0);
    const dummy = new THREE.Object3D();

    for (const sp of spots) {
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
      const vigM = new THREE.Matrix4().compose(
        new THREE.Vector3(vx, vy, vz),
        new THREE.Quaternion().setFromAxisAngle(yAxis, roadAngle),
        new THREE.Vector3(1, 1, 1),
      );

      const addVigBox = (
        bucket: THREE.BufferGeometry[],
        bw: number,
        bh: number,
        bd: number,
        px: number,
        py: number,
        pz: number,
        rotY = 0,
        rotZ = 0,
      ) => {
        const box = new THREE.BoxGeometry(bw, bh, bd);
        if (rotY !== 0) box.rotateY(rotY);
        if (rotZ !== 0) box.rotateZ(rotZ);
        box.translate(px, py, pz);
        pushTransformedGeo(bucket, box, vigM);
      };

      const inwardSign = side;
      addVigBox(timberGeos, 0.18, 2.65, 0.18, 0, 0.98, 0);
      addVigBox(darkCapGeos, 0.26, 0.1, 0.26, 0, 2.32, 0);
      addVigBox(snowGeos, 0.28, 0.08, 0.28, 0, 2.4, 0);
      addVigBox(darkCapGeos, 0.78, 0.11, 0.11, inwardSign * 0.34, 2.08, 0);
      addVigBox(darkCapGeos, 0.42, 0.08, 0.08, inwardSign * 0.18, 1.88, 0, 0, inwardSign * 0.78);
      addVigBox(timberGeos, 0.72, 0.22, 0.06, inwardSign * 0.24, 1.56, 0.09);

      const lanternLocal = new THREE.Matrix4().compose(
        new THREE.Vector3(inwardSign * 0.64, 1.62, 0),
        new THREE.Quaternion(),
        new THREE.Vector3(1.18, 1.18, 1.18),
      );
      this.queueLantern(new THREE.Matrix4().multiplyMatrices(vigM, lanternLocal));

      const glowPos = new THREE.Vector3(inwardSign * 0.64, 1.82, 0).applyMatrix4(vigM);
      this.queueGlowHalo(glowPos.x, glowPos.y, glowPos.z, 1.35, 0.16);

      if (sp.withFence) {
        const fenceX = -inwardSign * 0.32;
        addVigBox(timberGeos, 0.14, 1.35, 0.14, fenceX, 0.38, 0.55);
        for (let b = 0; b < 2; b++) {
          const zMid = 1.72 + b * 2.35;
          addVigBox(timberGeos, 0.14, 1.35, 0.14, fenceX, 0.38, zMid + 1.17);
          addVigBox(timberGeos, 2.35, 0.09, 0.07, fenceX, 0.82, zMid, Math.PI / 2);
          addVigBox(timberGeos, 2.35, 0.09, 0.07, fenceX, 0.44, zMid, Math.PI / 2);
          addVigBox(snowGeos, 2.32, 0.06, 0.09, fenceX, 0.89, zMid, Math.PI / 2);
        }
      }

      const rx1 = vx + nx * side * 1.45 + best.tx * 1.15;
      const rz1 = vz + nz * side * 1.45 + best.tz * 1.15;
      if (net.distanceToRoad(rx1, rz1) >= 6.8 && !isOnFrozenLake(rx1, rz1)) {
        const s1 = 4.4 + (sp.seed % 5) * 0.45;
        dummy.position.set(rx1, getTerrainHeight(rx1, rz1) - 0.14, rz1);
        dummy.rotation.set(0.05, sp.seed * 1.3, -0.04);
        dummy.scale.set(s1, s1 * 0.82, s1 * 0.94);
        dummy.updateMatrix();
        this.rockMatrices.push(dummy.matrix.clone());
      }

      const sx2 = vx + nx * side * 1.7 - best.tx * 1.35;
      const sz2 = vz + nz * side * 1.7 - best.tz * 1.35;
      if (net.distanceToRoad(sx2, sz2) >= 6.8 && !isOnFrozenLake(sx2, sz2)) {
        dummy.position.set(sx2, getTerrainHeight(sx2, sz2) + 0.03, sz2);
        dummy.rotation.set(0, sp.seed * 0.9, 0);
        dummy.scale.setScalar(0.84 + (sp.seed % 3) * 0.12);
        dummy.updateMatrix();
        this.stumpMatrices.push(dummy.matrix.clone());
      }

      this.collisions.addCircle(vx, vz, 0.55, true, true);
    }

    const mergedTimber = mergeNormalized(timberGeos, true);
    if (mergedTimber) {
      const m = new THREE.Mesh(mergedTimber, timberMat);
      m.castShadow = true;
      m.receiveShadow = true;
      this.group.add(m);
    }
    const mergedCap = mergeNormalized(darkCapGeos, false);
    if (mergedCap) {
      const m = new THREE.Mesh(mergedCap, darkCapMat);
      m.castShadow = true;
      this.group.add(m);
    }
    const mergedSnow = mergeNormalized(snowGeos, false);
    if (mergedSnow) {
      const m = new THREE.Mesh(mergedSnow, this.snowMat);
      m.receiveShadow = true;
      this.group.add(m);
    }
  }

  /**
   * 475+ 棵多形态写实冷杉密林（Fix #1 — 无宝塔分层 + 内部自遮挡顶点色 + 远景外环林带仅 10 次 Draw Calls！）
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
    const distantRingList: TreePlacement[] = [];

    let seed = 20261224;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const foliageTints = [
      new THREE.Color('#dbe6e2'),
      new THREE.Color('#cadbd5'),
      new THREE.Color('#e4eef2'),
      new THREE.Color('#c2d3cd'),
    ];

    const isBlockedArea = (x: number, z: number, minRoadDist: number, minLakeD: number, maxDist: number): boolean => {
      if (Math.hypot(x, z) > maxDist) return true;
      if (lakeNormalizedDist(x, z) < minLakeD) return true;
      if (net.distanceToRoad(x, z) < minRoadDist) return true;
      if (Math.hypot(x, z - 62) < 34) return true;
      if (Math.hypot(x - 92, z - 10) < 13.5) return true;
      if (Math.hypot(x - 12, z + 128) < 18.5) return true;
      if (z > -126 && z < -62 && x > -22 && x < 44) return true;
      if (Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z) < 14.5) return true;
      if (Math.hypot(x + 48, z + 12) < 13.5) return true;
      const dhx = getTerrainHeight(x + 1.5, z) - getTerrainHeight(x - 1.5, z);
      const dhz = getTerrainHeight(x, z + 1.5) - getTerrainHeight(x, z - 1.5);
      if (Math.hypot(dhx, dhz) / 3.0 > 0.55) return true;
      return false;
    };

    // 255 棵近中景成年高矮冷杉（dist 24..128m，扎实扎地绝无悬空）
    let attempts = 0;
    while (tallList.length + broadList.length < 255 && attempts < 5600) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 24 + Math.pow(rand(), 0.78) * 104;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;
      if (isBlockedArea(x, z, 8.4, 1.15, 130)) continue;

      const y = getTerrainHeight(x, z);
      const tint = foliageTints[Math.floor(rand() * foliageTints.length)];
      if (rand() < 0.52) {
        tallList.push({ x, y, z, scale: 0.86 + rand() * 0.72, rot: rand() * Math.PI * 2, tint });
      } else {
        broadList.push({ x, y, z, scale: 0.8 + rand() * 0.64, rot: rand() * Math.PI * 2, tint });
      }
    }

    // 90 棵林缘低矮雪松幼苗灌木（dist 26..126m）
    attempts = 0;
    while (saplingList.length < 90 && attempts < 2800) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 26 + Math.pow(rand(), 0.82) * 100;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;
      if (isBlockedArea(x, z, 6.9, 1.09, 128)) continue;

      const y = getTerrainHeight(x, z);
      const tint = foliageTints[Math.floor(rand() * foliageTints.length)];
      saplingList.push({ x, y, z, scale: 0.7 + rand() * 0.68, rot: rand() * Math.PI * 2, tint });
    }

    // 125 棵远景外环冷杉林（dist 138..164m，严格避开所有地标 >=38m 且配完整接地树干，绝无无干浮空叶团！）
    attempts = 0;
    while (distantRingList.length < 125 && attempts < 4200) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 138 + rand() * 26;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;
      if (isBlockedArea(x, z, 10.5, 1.25, 165)) continue;
      if (Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z) < 38) continue;
      if (Math.hypot(x - 92, z - 10) < 38) continue;
      if (Math.hypot(x + 43, z + 12) < 38) continue;
      if (Math.hypot(x - 12, z + 128) < 38) continue;
      if (Math.hypot(x, z - 62) < 42) continue;
      const dhx = getTerrainHeight(x + 1.5, z) - getTerrainHeight(x - 1.5, z);
      const dhz = getTerrainHeight(x, z + 1.5) - getTerrainHeight(x, z - 1.5);
      if (Math.hypot(dhx, dhz) / 3.0 > 0.42) continue;

      const y = getTerrainHeight(x, z);
      const tint = foliageTints[Math.floor(rand() * foliageTints.length)];
      distantRingList.push({ x, y, z, scale: 1.05 + rand() * 0.6, rot: rand() * Math.PI * 2, tint });
    }

    const trunkMat = this.barkMat;
    const foliageMat = new THREE.MeshStandardMaterial({
      map: this.assets.textures.spruceBranch,
      vertexColors: true,
      alphaTest: 0.34,
      side: THREE.DoubleSide,
      roughness: 0.86,
      metalness: 0.03,
      emissive: new THREE.Color('#091310'),
      emissiveIntensity: 0.36,
      envMapIntensity: 0.65,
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
      castShadow: boolean,
      splitQuadrants: boolean,
      withContactShadow = true,
    ) => {
      if (list.length === 0) return;
      const trunkGeo = new THREE.CylinderGeometry(trunkRBot * 0.28, trunkRBot * 1.15, trunkH + 0.65, 7);
      trunkGeo.translate(0, trunkH * 0.5 - 0.325, 0);
      ensureUv2(trunkGeo);

      const shadowGeo = withContactShadow ? new THREE.PlaneGeometry(shadowSize, shadowSize) : null;
      if (shadowGeo) shadowGeo.rotateX(-Math.PI / 2);

      const chunks: TreePlacement[][] = splitQuadrants ? [[], [], [], []] : [list];
      if (splitQuadrants) {
        for (const c of list) {
          const qIdx = (c.x >= 0 ? 1 : 0) + (c.z >= 0 ? 2 : 0);
          chunks[qIdx].push(c);
        }
      }

      const dummy = new THREE.Object3D();
      for (const chunk of chunks) {
        if (chunk.length === 0) continue;
        const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, chunk.length);
        const crowns = new THREE.InstancedMesh(crownGeo, foliageMat, chunk.length);
        const shadows = shadowGeo ? new THREE.InstancedMesh(shadowGeo, contactMat, chunk.length) : null;

        trunks.castShadow = castShadow;
        crowns.castShadow = castShadow;
        crowns.receiveShadow = castShadow;
        if (!castShadow) {
          trunks.userData.skipGTAO = true;
        }
        if (shadows) shadows.userData.skipGTAO = true;

        for (let i = 0; i < chunk.length; i++) {
          const c = chunk[i];
          dummy.position.set(c.x, c.y - sinkDepth, c.z);
          dummy.rotation.set(0, c.rot, 0);
          dummy.scale.setScalar(c.scale);
          dummy.updateMatrix();
          trunks.setMatrixAt(i, dummy.matrix);
          crowns.setMatrixAt(i, dummy.matrix);
          crowns.setColorAt(i, c.tint);

          if (shadows) {
            const dhx = getTerrainHeight(c.x + 1.0, c.z) - getTerrainHeight(c.x - 1.0, c.z);
            const dhz = getTerrainHeight(c.x, c.z + 1.0) - getTerrainHeight(c.x, c.z - 1.0);
            slopeNormal.set(-dhx * 0.5, 1.0, -dhz * 0.5).normalize();
            slopeQuat.setFromUnitVectors(upVec, slopeNormal);
            dummy.position.set(c.x, c.y + 0.05, c.z);
            dummy.quaternion.copy(slopeQuat);
            dummy.scale.setScalar(c.scale);
            dummy.updateMatrix();
            shadows.setMatrixAt(i, dummy.matrix);
          }

          if (addColliders && Math.hypot(c.x, c.z) < 155) {
            this.collisions.addCircle(c.x, c.z, 0.72 * c.scale, true, true);
          }
        }
        trunks.instanceMatrix.needsUpdate = true;
        crowns.instanceMatrix.needsUpdate = true;
        if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
        trunks.computeBoundingSphere();
        crowns.computeBoundingSphere();
        this.group.add(trunks, crowns);
        if (shadows) {
          shadows.instanceMatrix.needsUpdate = true;
          shadows.computeBoundingSphere();
          this.group.add(shadows);
        }
      }
    };

    // 变体 A：挺拔高山云杉（76 片 1x2 有机枝卡 + 四象限视锥剔除 + 扎实树干衔接）
    addVariant(
      tallList,
      10.1,
      0.35,
      buildPhotorealSpruceCrownGeometry(76, 0.72, 10.4, 2.85, 0.24, 1, 1, 2),
      4.8,
      true,
      0.35,
      true,
      true,
    );
    // 变体 B：丰满覆雪宽冠冷杉（80 片 1x2 有机枝卡 + 四象限视锥剔除）
    addVariant(
      broadList,
      7.9,
      0.39,
      buildPhotorealSpruceCrownGeometry(80, 0.58, 8.2, 3.5, 0.28, 29, 1, 2),
      5.5,
      true,
      0.35,
      true,
      true,
    );
    // 变体 C：低矮雪松幼苗灌木（38 片枝卡，不投阴影）
    addVariant(
      saplingList,
      2.85,
      0.17,
      buildPhotorealSpruceCrownGeometry(38, 0.18, 3.1, 1.75, 0.24, 57, 1, 2),
      2.8,
      false,
      0.22,
      false,
      false,
    );
    // 变体 D：远景外环冷杉林（dist 138..164m，配完整接地树干 + 44 片丰满枝冠 + 四象限剔除，彻底消除浮空叶团！）
    addVariant(
      distantRingList,
      9.8,
      0.36,
      buildPhotorealSpruceCrownGeometry(44, 0.62, 10.2, 3.3, 0.24, 93, 1, 1),
      0,
      false,
      0.48,
      false,
      true,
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
    this.lastPlayerPos.copy(playerPos);
    this.syncCabinShadow(playerPos);
    this.syncLakeReflector(playerPos);
    this.syncCullGroups(playerPos);
    this.updateNearestMistCones(playerPos);

    if (this.celebrationBoost > 0) {
      this.celebrationBoost = Math.max(0, this.celebrationBoost - dt);
    }

    this.applyFestiveGlows(dt);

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
      if (!st.points.parent || !st.points.parent.visible) continue;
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

    // 合并后的全村烟囱炊烟随寒夜微风缓缓飘升
    if (this.sharedSmokePoints && this.sharedSmokePositions) {
      const p = this.sharedSmokePositions;
      const meta = this.sharedSmokeMeta;
      for (let i = 0; i < meta.length; i++) {
        const idx = i * 3;
        const m = meta[i];
        p[idx + 1] += m.speedMul * dt;
        p[idx] += (0.45 + Math.sin(elapsed * 0.9 + i) * 0.22) * dt;
        p[idx + 2] += (0.18 + Math.cos(elapsed * 0.8 + i) * 0.18) * dt;
        if (p[idx + 1] > m.originY + m.maxRise) {
          p[idx] = m.originX + (Math.random() - 0.5) * 0.28;
          p[idx + 1] = m.originY;
          p[idx + 2] = m.originZ + (Math.random() - 0.5) * 0.28;
        }
      }
      this.sharedSmokePoints.geometry.attributes.position.needsUpdate = true;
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
