import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { QualityMode } from '../types';
import type { CoreAssets, DeferredModels, PhotoPBRSet } from './assets';
import {
  CABIN_POS,
  CAMPFIRE_POS,
  CAR_SPAWN,
  CollisionWorld,
  GIFT_PICKUP_POS,
  LAKE_CENTER,
  LAKE_RX,
  LAKE_RZ,
  PIER_BOUNDS,
  SQUARE_POS,
  SUMMIT_POS,
  SURPRISE_GIFT_POS,
  TREE_SWITCH_POS,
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
import type { DynamicLightPool, VirtualPointLight } from './lightPool';

type ManagedPointLight = THREE.PointLight | VirtualPointLight;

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

/**
 * 紧凑 280m 圣诞村落 7 座北欧木屋（紧拥圣诞树广场 (0, 38) 与南岸冰湖观景带，全部距路心 >= 8.8m）
 */
const SQUARE_HOUSES: SquareHouseSpec[] = [
  { id: 'house_nw', name: '松果面包屋', x: -17.5, z: 25.5, rot: 0.92, scale: 0.92, deliverable: true },
  { id: 'house_sw', name: '雪铃钟表屋', x: -20.5, z: 37.5, rot: 1.54, scale: 0.9, deliverable: true },
  { id: 'house_ne', name: '琥珀烛光屋', x: 13.5, z: 22.5, rot: -0.68, scale: 0.92, deliverable: true },
  { id: 'house_se', name: '热可可木屋', x: 8.5, z: 62.8, rot: -2.96, scale: 0.94, deliverable: true },
  { id: 'house_s', name: '守夜暖炉屋', x: -7.5, z: 62.5, rot: 2.86, scale: 0.9, deliverable: false },
  { id: 'house_w', name: '冷杉工坊屋', x: -28.5, z: 16.5, rot: 1.12, scale: 0.88, deliverable: false },
  { id: 'house_e', name: '驯鹿邮局屋', x: 26.5, z: 24.5, rot: -1.18, scale: 0.9, deliverable: false },
];

/**
 * 圣诞广场周边 4 座可派送北欧木屋门廊台阶正前方的精确世界坐标（供礼物派送任务与窗景剪影共用）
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
  light?: ManagedPointLight;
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
  porchLight?: ManagedPointLight;
}

interface FairyBulbEntry {
  x: number;
  y: number;
  z: number;
  color: THREE.Color;
  phase: number;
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

/**
 * 顶点着色几何体规范化助手（用于集市彩条篷布、热可可杯、礼盒挂饰、红色雪橇横梁、彩绘木路牌等单 Draw Call 合并）
 */
function toVertexColoredGeo(source: THREE.BufferGeometry, hexColor: number, matrix?: THREE.Matrix4): THREE.BufferGeometry {
  const geo = source.index ? source.toNonIndexed() : source.clone();
  source.dispose();
  if (matrix) geo.applyMatrix4(matrix);
  if (!geo.attributes.normal) geo.computeVertexNormals();
  for (const key of Object.keys(geo.attributes)) {
    if (key !== 'position' && key !== 'normal') {
      geo.deleteAttribute(key);
    }
  }
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const c = new THREE.Color(hexColor);
  for (let i = 0; i < pos.count; i++) {
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

function mergeColoredGeos(geos: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  if (geos.length === 0) return null;
  const merged = mergeGeometries(geos, false);
  for (const g of geos) g.dispose();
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
 * 程序化红白斜纹拐杖糖贴图（64×64 轻量 CanvasTexture，供广场糖果桩 InstancedMesh 共用）
 */
function createCandyCaneTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#f5efe6';
    ctx.fillRect(0, 0, 64, 64);
    ctx.strokeStyle = '#c41e2a';
    ctx.lineWidth = 14;
    for (let i = -64; i <= 128; i += 32) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + 64, 64);
      ctx.stroke();
    }
    ctx.strokeStyle = '#8e141e';
    ctx.lineWidth = 2;
    for (let i = -64; i <= 128; i += 32) {
      ctx.beginPath();
      ctx.moveTo(i + 8, 0);
      ctx.lineTo(i + 72, 64);
      ctx.stroke();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 5);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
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

    const uSlope = (x * eaveSide) / halfW;
    const vLen = z / halfL;
    const yNorm = y / halfH;

    const eaveMask = THREE.MathUtils.smoothstep(uSlope, 0.22, 1.0);
    const endMask = THREE.MathUtils.smoothstep(Math.abs(vLen), 0.76, 1.0);

    const w1 = Math.sin(z * 1.45 + seed * 3.17);
    const w2 = Math.cos(z * 2.95 - seed * 1.83) * 0.55;
    const w3 = Math.sin(z * 5.2 + x * 1.8 + seed * 5.4) * 0.25;
    const wave = (w1 + w2 + w3) / 1.8;

    const overhang = eaveMask * (0.14 + 0.095 * (0.5 + 0.5 * wave));
    x += eaveSide * overhang;

    if (yNorm > -0.25) {
      const topFactor = THREE.MathUtils.clamp((yNorm + 0.25) / 1.25, 0, 1);
      const pillow = Math.sin(x * 1.55 + seed) * Math.cos(z * 1.12 - seed * 0.7) * 0.048;
      const eaveCrest = eaveMask * (0.065 + 0.048 * (0.5 + 0.5 * wave));
      const endCrest = endMask * 0.032;
      const edgeBevel = Math.pow(eaveMask, 3) * 0.048 + Math.pow(endMask, 3) * 0.042;
      y += topFactor * (pillow + eaveCrest + endCrest - edgeBevel);
    }

    if (yNorm < 0.25) {
      const botFactor = THREE.MathUtils.clamp((0.25 - yNorm) / 1.25, 0, 1);
      const droop =
        eaveMask * eaveMask * (0.085 + 0.055 * (0.5 + 0.5 * Math.sin(z * 2.1 + seed * 2.3))) +
        endMask * endMask * (0.045 + 0.025 * (0.5 + 0.5 * Math.cos(x * 2.6 + seed)));
      y -= botFactor * droop;
    }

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
 * 柔和枕状风蚀积雪条（替代长椅靠背、窗台、路牌箭牌与栅栏顶杆上的生硬白方盒，平滑法线零硬棱）
 */
function buildSoftSnowPillowGeometry(
  width: number,
  height: number,
  depth: number,
  seed: number,
  segX = 8,
  segZ = 5,
): THREE.BufferGeometry {
  const geo = new THREE.BoxGeometry(width, height, depth, segX, 2, segZ);
  const pos = geo.attributes.position;
  const halfW = Math.max(0.01, width * 0.5);
  const halfH = Math.max(0.01, height * 0.5);
  const halfD = Math.max(0.01, depth * 0.5);

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    let z = pos.getZ(i);

    const u = x / halfW; // -1..1
    const v = z / halfD; // -1..1
    const yNorm = y / halfH; // -1..1

    const edgeU = Math.min(1, Math.abs(u));
    const edgeV = Math.min(1, Math.abs(v));
    const domeU = Math.sqrt(Math.max(0.06, 1 - edgeU * edgeU * 0.86));
    const domeV = Math.sqrt(Math.max(0.08, 1 - edgeV * edgeV * 0.84));
    const pillowFactor = domeU * domeV;

    const ripple =
      Math.sin(u * 3.1 + seed * 2.3) * 0.16 +
      Math.cos(u * 5.7 - v * 2.1 + seed * 1.4) * 0.08;

    if (yNorm > -0.1) {
      const topW = THREE.MathUtils.clamp((yNorm + 0.1) / 1.1, 0, 1);
      y = -halfH * 0.35 + (halfH * 1.35 * pillowFactor * (1 + ripple * 0.45)) * topW;
    } else {
      // 底缘轻柔收拢微垂，自然包覆下方木梁/窗台边缘
      const droop = Math.max(0, edgeV - 0.55) * halfH * 0.42;
      y = -halfH * (0.45 + 0.45 * pillowFactor) - droop;
    }

    // 轻微风吹不对称外溢
    x += Math.sin(v * 2.0 + seed) * halfW * 0.025 * (1 - edgeU);
    z += Math.sin(u * 2.6 + seed * 1.7) * halfD * 0.08 * (0.4 + 0.6 * edgeV);

    pos.setXYZ(i, x, y, z);
  }

  pos.needsUpdate = true;
  geo.computeVertexNormals();
  ensureUv2(geo);
  return geo;
}

/**
 * 柔和风塑圆顶雪帽（替代迎宾拱门柱顶四棱锥与路牌柱顶硬方盒，无缝圆润积雪冠）
 */
function buildSculptedSnowCapDomeGeometry(radius: number, height: number, seed: number): THREE.BufferGeometry {
  const radialSegs = 14;
  const ringSegs = 5;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  // 中心冠顶
  const crownBiasX = Math.sin(seed * 1.9) * radius * 0.08;
  const crownBiasZ = Math.cos(seed * 2.7) * radius * 0.08;
  positions.push(crownBiasX, height, crownBiasZ);
  uvs.push(0.5, 0.5);

  for (let r = 1; r <= ringSegs; r++) {
    const frac = r / ringSegs;
    const domeH = Math.pow(Math.max(1e-4, Math.cos(frac * Math.PI * 0.5)), 0.72);
    for (let a = 0; a < radialSegs; a++) {
      const theta = (a / radialSegs) * Math.PI * 2;
      const wave = 1.0 + 0.09 * Math.sin(theta * 3 + seed * 2.1) + 0.05 * Math.cos(theta * 5 - seed * 1.3);
      const rad = radius * frac * wave;
      const droop = r === ringSegs ? -height * (0.14 + 0.08 * Math.sin(theta * 4 + seed)) : 0;
      const px = Math.cos(theta) * rad + crownBiasX * (1 - frac);
      const pz = Math.sin(theta) * rad + crownBiasZ * (1 - frac);
      const py = height * domeH + droop;
      positions.push(px, py, pz);
      uvs.push(0.5 + (px / (radius * 2)), 0.5 + (pz / (radius * 2)));
    }
  }

  for (let a = 0; a < radialSegs; a++) {
    const next = (a + 1) % radialSegs;
    indices.push(0, 1 + next, 1 + a);
  }
  for (let r = 1; r < ringSegs; r++) {
    const innerBase = 1 + (r - 1) * radialSegs;
    const outerBase = 1 + r * radialSegs;
    for (let a = 0; a < radialSegs; a++) {
      const next = (a + 1) % radialSegs;
      indices.push(innerBase + a, innerBase + next, outerBase + a);
      indices.push(innerBase + next, outerBase + next, outerBase + a);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  ensureUv2(geo);
  return geo;
}

/**
 * 柔和起伏屋脊积雪枕（替代生硬直圆柱屋脊管，两端自然圆润收落并自带风蚀起伏）
 */
function buildSculptedRidgeSnowGeometry(radius: number, length: number, seed: number): THREE.BufferGeometry {
  const geo = new THREE.CylinderGeometry(radius, radius * 1.12, length, 12, 16, false);
  geo.rotateX(Math.PI / 2);
  const pos = geo.attributes.position;
  const halfL = Math.max(0.01, length * 0.5);

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    const z = pos.getZ(i);
    const v = z / halfL; // -1..1
    const endTaper = THREE.MathUtils.smoothstep(Math.abs(v), 0.80, 1.0);
    const wave =
      Math.sin(z * 1.65 + seed * 2.1) * 0.042 +
      Math.cos(z * 3.3 - seed * 1.4) * 0.022;
    const radialScale = (1 - endTaper * 0.38) * (1 + wave * 0.55);
    x *= radialScale * 1.16;
    y = y * radialScale * 0.88 + wave * 0.65 - endTaper * radius * 0.22;
    pos.setXYZ(i, x, y, z);
  }

  pos.needsUpdate = true;
  geo.computeVertexNormals();
  ensureUv2(geo);
  return geo;
}

/**
 * 边缘自然缓坡嵌入雪地的北欧石板广场几何体（消除生硬圆柱台阶边界）
 */
function buildSoftBeveledPlazaGeometry(cx: number, cz: number, baseY: number): THREE.BufferGeometry {
  const radialSegs = 72;
  const radii = [0, 7.5, 13.8, 15.1, 16.5];
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  positions.push(cx, baseY + 0.145, cz);
  uvs.push(0.5, 0.5);

  for (let rIdx = 1; rIdx < radii.length; rIdx++) {
    const baseR = radii[rIdx];
    for (let a = 0; a < radialSegs; a++) {
      const theta = (a / radialSegs) * Math.PI * 2;
      const organicRim =
        rIdx >= 3
          ? 1.0 + 0.022 * Math.sin(theta * 5 + 0.7) + 0.014 * Math.cos(theta * 9 - 1.1)
          : 1.0;
      const rad = baseR * organicRim;
      const wx = cx + Math.cos(theta) * rad;
      const wz = cz + Math.sin(theta) * rad;
      const groundY = getTerrainHeight(wx, wz);

      let wy = baseY + 0.145;
      if (rIdx === 1) wy = baseY + 0.148;
      else if (rIdx === 2) wy = baseY + 0.14;
      else if (rIdx === 3) wy = THREE.MathUtils.lerp(baseY + 0.11, groundY + 0.04, 0.45);
      else wy = groundY - 0.10; // 最外缘柔滑沉入雪地之下，彻底消除石板边缘台阶！

      positions.push(wx, wy, wz);
      uvs.push(0.5 + (wx - cx) / 34, 0.5 + (wz - cz) / 34);
    }
  }

  for (let a = 0; a < radialSegs; a++) {
    const next = (a + 1) % radialSegs;
    indices.push(0, 1 + next, 1 + a);
  }
  for (let rIdx = 1; rIdx < radii.length - 1; rIdx++) {
    const innerBase = 1 + (rIdx - 1) * radialSegs;
    const outerBase = 1 + rIdx * radialSegs;
    for (let a = 0; a < radialSegs; a++) {
      const next = (a + 1) % radialSegs;
      indices.push(innerBase + a, innerBase + next, outerBase + a);
      indices.push(innerBase + next, outerBase + next, outerBase + a);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  ensureUv2(geo);
  return geo;
}

/**
 * 写实风蚀有机地面雪丘/雪堆生成器：
 * - 不对称迎风缓陡脊 + 丝滑背风长尾 + 柔和二次波纹
 * - C2 五次平滑廓线 + 外圈密集采样环，裙边先切向贴合地面再柔和沉入 getTerrainHeight() 以下 -0.20m，彻底杜绝近景折线切边！
 * - 共享索引平滑计算顶点法线，彻底告别多边形硬棱与粗糙积雪球！
 */
function buildWindCarvedSnowdriftGeometry(
  worldX: number,
  worldZ: number,
  length: number,
  width: number,
  height: number,
  yaw: number,
  seed: number,
  radialSegs = 28,
  ringSegs = 8,
): THREE.BufferGeometry {
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const halfL = length * 0.5;
  const halfW = width * 0.5;

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  // 迎风偏心冠顶（让雪堆呈现真实风吹非对称曲线）
  const crestOffsetX = halfL * 0.14;
  const crestOffsetZ = halfW * 0.06 * Math.sin(seed * 1.7);
  const cWx = worldX + crestOffsetX * cosY + crestOffsetZ * sinY;
  const cWz = worldZ - crestOffsetX * sinY + crestOffsetZ * cosY;
  positions.push(cWx, getTerrainHeight(cWx, cWz) + height, cWz);
  uvs.push(0.5, 0.5);

  const quintic = (t: number): number => {
    const c = THREE.MathUtils.clamp(t, 0, 1);
    return c * c * c * (c * (c * 6 - 15) + 10);
  };

  for (let r = 1; r <= ringSegs; r++) {
    const lin = r / ringSegs; // (0..1]
    // 外缘加密环形采样（sin 分布让边缘 3 圈更细密，近距观察零多边形直边折角！）
    const frac = Math.sin(lin * Math.PI * 0.5);
    // C2 五次平滑钟形降落至 r=0.86 切向贴地，随后轻柔下沉至地形之下 -0.20m
    const falloffT = 1.0 - quintic(frac / 0.86);
    const skirtSink = quintic((frac - 0.78) / 0.22);

    for (let a = 0; a < radialSegs; a++) {
      const theta = (a / radialSegs) * Math.PI * 2;
      const ct = Math.cos(theta);
      const st = Math.sin(theta);

      // 不对称风塑轮廓：迎风端略丰满、背风端拉长收窄
      const leeStretch = ct < 0 ? 1.15 : 0.88;
      const organicOutline =
        1.0 +
        0.09 * Math.sin(theta * 2 + seed * 1.9) +
        0.055 * Math.cos(theta * 3 - seed * 2.4) +
        0.025 * Math.sin(theta * 5 + seed * 0.8);

      const lx = ct * halfL * frac * leeStretch * organicOutline + crestOffsetX * (1 - frac);
      const lz = st * halfW * frac * organicOutline + crestOffsetZ * (1 - frac);

      const wx = worldX + lx * cosY + lz * sinY;
      const wz = worldZ - lx * sinY + lz * cosY;
      const groundY = getTerrainHeight(wx, wz);

      // 柔和次级风波微起伏
      const windRipple =
        (Math.sin(lx * 1.1 + seed * 3.1) * 0.045 + Math.cos(lz * 1.35 - seed * 1.8) * 0.032) *
        falloffT;
      const crestProfile = Math.pow(Math.max(1e-4, falloffT), ct > 0 ? 0.92 : 1.08);
      const wy = groundY + height * crestProfile * (1 + windRipple) - 0.20 * skirtSink;

      positions.push(wx, wy, wz);
      uvs.push(0.5 + lx / Math.max(0.1, length), 0.5 + lz / Math.max(0.1, width));
    }
  }

  for (let a = 0; a < radialSegs; a++) {
    const next = (a + 1) % radialSegs;
    indices.push(0, 1 + next, 1 + a);
  }
  for (let r = 1; r < ringSegs; r++) {
    const innerBase = 1 + (r - 1) * radialSegs;
    const outerBase = 1 + r * radialSegs;
    for (let a = 0; a < radialSegs; a++) {
      const next = (a + 1) % radialSegs;
      indices.push(innerBase + a, innerBase + next, outerBase + a);
      indices.push(innerBase + next, outerBase + next, outerBase + a);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  ensureUv2(geo);
  return geo;
}

/**
 * 轻量化 3D 十字交错五角树顶小星几何体（40 三角面，360° 任意水平视角皆呈精致五角星轮廓）
 */
function buildMiniatureStarGeometry(outerR = 0.36, innerR = 0.145, depth = 0.085): THREE.BufferGeometry {
  const buildSingleStar = (): THREE.BufferGeometry => {
    const positions: number[] = [];
    const ringX: number[] = [];
    const ringY: number[] = [];
    for (let i = 0; i < 10; i++) {
      const ang = (i * Math.PI) / 5 + Math.PI / 2;
      const r = i % 2 === 0 ? outerR : innerR;
      ringX.push(Math.cos(ang) * r);
      ringY.push(Math.sin(ang) * r);
    }
    for (let i = 0; i < 10; i++) {
      const next = (i + 1) % 10;
      // Front face
      positions.push(0, 0, depth, ringX[i], ringY[i], 0, ringX[next], ringY[next], 0);
      // Back face
      positions.push(0, 0, -depth, ringX[next], ringY[next], 0, ringX[i], ringY[i], 0);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.computeVertexNormals();
    return geo;
  };

  const starA = buildSingleStar();
  const starB = buildSingleStar();
  starB.rotateY(Math.PI / 2);
  const merged = mergeGeometries([starA, starB], false);
  starA.dispose();
  starB.dispose();
  if (!merged) throw new Error('Failed to build miniature treetop star geometry');
  merged.computeBoundingSphere();
  return merged;
}

/**
 * 写实有机云杉/冷杉树冠生成器（Fix #1 — 彻底根治“纸片宝塔层叠”）：
 * - 连续黄金角螺旋 + 强垂向交错 + 多尺度不规则俯仰/偏航/横滚 + 内插体量填充卡片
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
    const linearF = idx / Math.max(1, totalCards - 1);
    const fBase = Math.pow(Math.max(0, linearF), 0.92);
    const verticalJitter = (rand() - 0.5) * (1.85 / Math.sqrt(Math.max(8, totalCards)));
    const f = THREE.MathUtils.clamp(fBase + verticalJitter, 0, 0.985);
    const y = baseY + f * heightSpan;

    const skirtBoost = f < 0.22 ? 0.92 + (f / 0.22) * 0.14 : 1.06;
    const taper = Math.pow(Math.max(1e-4, 1 - f * 0.9), 0.78);
    const lengthVar = 0.76 + rand() * 0.46;
    const isFiller = idx % 4 === 1;

    const bLen = Math.max(0.36, maxRadius * skirtBoost * taper * (isFiller ? 0.68 : 0.78) * lengthVar);
    const bWidth = bLen * (isFiller ? 0.78 + rand() * 0.2 : 0.68 + rand() * 0.2);

    const card = new THREE.PlaneGeometry(bWidth, bLen, cardSegX, cardSegY);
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
    posVec.set(Math.sin(angle) * offsetR, y + (rand() - 0.5) * 0.24, Math.cos(angle) * offsetR);
    mat.compose(posVec, q, scaleVec);
    card.applyMatrix4(mat);
    card.computeVertexNormals();
    cards.push(card);
  }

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

    const hFrac = THREE.MathUtils.clamp((vy - baseY) / heightSpan, 0, 1);
    const expectedR = Math.max(0.28, maxRadius * Math.pow(Math.max(1e-4, 1 - hFrac * 0.85), 0.78));
    const radialNorm = THREE.MathUtils.clamp(Math.hypot(vx, vz) / expectedR, 0, 1.15);
    const radialAO = THREE.MathUtils.smoothstep(radialNorm, 0.04, 0.92);
    const vertAO = THREE.MathUtils.lerp(0.84, 1.05, hFrac);
    const brightness = THREE.MathUtils.clamp(THREE.MathUtils.lerp(0.34, 1.0, radialAO) * vertAO, 0.3, 1.04);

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

  private assets: CoreAssets;
  private lightPool?: DynamicLightPool;
  private isMobile = false;
  private qualityMode: QualityMode = 'smooth';
  private deferredAttached = false;
  private compileForceVisible = false;

  private flames: AnimatedFlame[] = [];
  private steamParticles: { points: THREE.Points; positions: Float32Array; origin: THREE.Vector3 }[] = [];
  private sharedSmokePoints?: THREE.Points;
  private sharedSmokePositions?: Float32Array;
  private sharedSmokeMeta: SharedSmokeParticle[] = [];
  private smokeOrigins: { origin: THREE.Vector3; count: number; maxRise: number }[] = [];

  // Stage 2 静默热挂载锚点（无需重新编译材质或打断渲染循环）
  private campfireGroup!: THREE.Group;
  private campfirePropsGroup!: THREE.Group;
  private pierPropsGroup!: THREE.Group;
  private cabinInteriorGroup!: THREE.Group;
  private cabinFloorY = 0;

  private cabinDoorPivot!: THREE.Group;
  private cabinDoorOpen = 0;
  private celebrationBoost = 0;
  private cabinFireLight?: ManagedPointLight;
  private cabinOilLampLight?: ManagedPointLight;
  private cabinFrontWinMat?: THREE.MeshStandardMaterial;
  private lakeIceMat?: THREE.MeshPhysicalMaterial;
  private lastPlayerPos = new THREE.Vector3(CAR_SPAWN.x, 0, CAR_SPAWN.z);

  // 圣诞树点亮状态 & 零点全村灯潮状态
  private treeLit = false;
  private treeLitBlend = 0;
  private midnightWave = 0;
  private treeBulbGlowUniform = { value: 0.35 };
  private treeBulbSpeedUniform = { value: 1.6 };
  private villageFairyGlowUniform = { value: 1.95 };
  private spruceLightsBoostUniform = { value: 1.0 };
  private treeWarmLight?: ManagedPointLight;
  private treeStarGlow?: THREE.Sprite;
  private squareLampLights: ManagedPointLight[] = [];
  private squareLampTops: THREE.Vector3[] = [];
  private houseHandles = new Map<string, HouseVisualHandle>();
  private houseHandleList: HouseVisualHandle[] = [];

  // 全局批处理收集队列
  private streetLampMatrices: THREE.Matrix4[] = [];
  private streetLampPositions: THREE.Vector3[] = [];
  private mistConeLampPositions: THREE.Vector3[] = [];
  private lanternMatrices: THREE.Matrix4[] = [];
  private glowHalos: GlowHaloEntry[] = [];
  private rockMatrices: THREE.Matrix4[] = [];
  private stumpMatrices: THREE.Matrix4[] = [];
  private contactShadows: ContactShadowEntry[] = [];

  // 8 盏最近路灯的体积光束锥 InstancedMesh 复用池 + 距离剔除组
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

  constructor(scene: THREE.Scene, assets: CoreAssets, lightPool?: DynamicLightPool, isMobile = false) {
    this.assets = assets;
    this.lightPool = lightPool;
    this.isMobile = isMobile;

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
    this.buildChristmasMarketAndVillageDetails();
    this.buildCampfireSite();
    this.buildLakePier();
    this.buildSummitOverlook();
    this.buildWalkInCabin();
    this.buildLakeshoreRocksAndStumps();
    this.buildCuratedScenicVignettes();
    this.buildGroundSnowdrifts();
    this.buildPhotorealSpruceForest();

    // 统一将核心静态资产（路灯、黄铜灯笼、光晕、接触阴影、炊烟与 8 盏近距雾锥）批处理为 InstancedMesh / 合并 Mesh
    this.finalizeInstancedBatches();
    this.syncCullGroups(this.lastPlayerPos);
    this.syncLakeReflector(this.lastPlayerPos);
    this.updateNearestMistCones(this.lastPlayerPos, true);
    this.applyFestiveGlows(0);

    scene.add(this.group);
  }

  /**
   * Stage 2 后台热挂载非核心精细家具与冰湖岩石/树桩模型（零卡顿、幂等安全）
   */
  attachDeferredModels(deferred: DeferredModels): void {
    if (this.deferredAttached) return;
    this.deferredAttached = true;

    // 1) 林间篝火营地：石砌火坑 + 实木茶桌 + 两把实木摇椅
    if (this.campfireGroup) {
      const pit = deferred.firePit.clone();
      pit.position.y = 0.2;
      pit.scale.setScalar(1.05);
      this.campfireGroup.add(pit);
    }
    if (this.campfirePropsGroup) {
      const table = deferred.woodTable.clone();
      table.scale.setScalar(1.85);
      table.position.set(2.9, 0, 1.5);
      this.campfirePropsGroup.add(table);

      for (let i = 0; i < 2; i++) {
        const chair = deferred.rockingChair.clone();
        chair.scale.setScalar(1.16);
        const ang = i === 0 ? -2.25 : 1.05;
        chair.position.set(Math.cos(ang) * 2.85, -0.06, Math.sin(ang) * 2.85);
        chair.rotation.y = -ang - Math.PI / 2;
        this.campfirePropsGroup.add(chair);
      }
    }

    // 2) 冰湖栈桥尽头：古董实木摇椅
    if (this.pierPropsGroup) {
      const chair = deferred.rockingChair.clone();
      chair.position.set(PIER_BOUNDS.maxX - 1.6, PIER_BOUNDS.deckY - 0.05, PIER_BOUNDS.centerZ);
      chair.rotation.y = Math.PI / 2;
      this.pierPropsGroup.add(chair);
    }

    // 3) 森林暖炉木屋室内：斯堪的纳维亚暖炉 + 茶桌 + 复古油灯 + 冒热气咖啡杯 + 两把摇椅
    if (this.cabinInteriorGroup) {
      const d = CABIN_POS.depth;

      const heater = deferred.heater.clone();
      heater.position.set(-0.95, 0.0, -d * 0.5 + 1.05);
      heater.scale.setScalar(1.22);
      this.cabinInteriorGroup.add(heater);

      const woodTable = deferred.woodTable.clone();
      woodTable.scale.setScalar(1.8);
      woodTable.position.set(1.45, 0, -1.55);
      this.cabinInteriorGroup.add(woodTable);

      const oilLamp = deferred.oilLamp.clone();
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
      this.cabinInteriorGroup.add(oilLamp);
      if (this.cabinOilLampLight) {
        this.cabinOilLampLight.intensity = 8.5;
        if ('enabled' in this.cabinOilLampLight) {
          this.cabinOilLampLight.enabled = true;
        }
      }

      const mug = deferred.coffeeMug.clone();
      mug.scale.setScalar(0.022);
      mug.position.set(1.62, 0.81, -1.48);
      this.cabinInteriorGroup.add(mug);

      const steam = this.createRisingParticles(
        new THREE.Vector3(CABIN_POS.x + 1.62, this.cabinFloorY + 0.9, CABIN_POS.z - 1.48),
        8,
        0.45,
        0.08,
        '#dce8f5',
        this.cabinInteriorGroup,
        new THREE.Vector3(1.62, 0.9, -1.48),
      );
      (steam.points.material as THREE.PointsMaterial).opacity = 0.2;
      this.steamParticles.push(steam);

      const chair1 = deferred.rockingChair.clone();
      chair1.position.set(0.55, -0.08, -0.45);
      chair1.rotation.y = 2.65;
      this.cabinInteriorGroup.add(chair1);

      const chair2 = deferred.rockingChair.clone();
      chair2.position.set(2.55, -0.08, -0.55);
      chair2.rotation.y = -2.35;
      this.cabinInteriorGroup.add(chair2);
    }

    // 4) 全部冰湖与路侧覆雪花岗岩巨石按四象限分块合批（无高模阴影与 GTAO）
    this.createQuadrantInstancedFromTemplate(deferred.rock, this.rockMatrices, {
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

    // 5) 全部林间覆雪老树桩按 48m 紧网格分块 + 52m 距离剔除
    this.createQuadrantInstancedFromTemplate(deferred.stump, this.stumpMatrices, {
      castShadow: false,
      receiveShadow: true,
      skipGTAO: true,
      cellSize: 48,
      cullRange: 52,
      resolvePart: (_mesh, mat) => {
        if (mat instanceof THREE.MeshStandardMaterial) {
          const dusted = mat.clone();
          addSnowDustingToMaterial(dusted, 0.78);
          return { material: dusted, castShadow: false, receiveShadow: true, skipGTAO: true };
        }
        return { material: mat, castShadow: false, receiveShadow: true, skipGTAO: true };
      },
    });

    if (!this.compileForceVisible) {
      this.syncCullGroups(this.lastPlayerPos);
    }
  }

  /**
   * 启动预热 `renderer.compile()` 专用：临时强制显现所有距离剔除组与桌面端冰湖 Reflector，消除游玩期首次靠近卡顿
   */
  setAllVisibleForCompile(forceVisible: boolean): void {
    this.compileForceVisible = forceVisible;
    if (forceVisible) {
      for (let i = 0; i < this.cullGroups.length; i++) {
        this.cullGroups[i].group.visible = true;
      }
    } else {
      this.syncCullGroups(this.lastPlayerPos);
    }
    this.syncLakeReflector(this.lastPlayerPos);
  }

  setShadowsEnabled(_enabled: boolean): void {
    // 严格永久保持 cabinFireLight.castShadow = false，杜绝进出木屋触发 6 面立方体阴影重编译卡顿！
    if (this.cabinFireLight && 'castShadow' in this.cabinFireLight) {
      this.cabinFireLight.castShadow = false;
    }
  }

  setQuality(q: QualityMode): void {
    this.qualityMode = q;
    const isCinematic = q === 'cinematic';
    this.setShadowsEnabled(isCinematic);
    // 全平台禁用二次全场景 Reflector 与 alphaTest 树冠投影（由清透黑冰 clearcoat + PMREM 环境反射驱动，彻底消除栈桥/广场 2× 渲染掉帧！）
    this.syncLakeReflector(this.lastPlayerPos);
    if (!this.compileForceVisible) {
      this.syncCullGroups(this.lastPlayerPos);
    }
    this.applyFestiveGlows(0);
  }

  /**
   * 礼物送达指定木屋门廊后：暖亮该户木窗并点亮预建的门廊节庆暖灯（零动态新增 PointLight，零着色器重编译！）
   */
  setHouseGiftLit(houseId: string): void {
    const handle = this.houseHandles.get(houseId);
    if (!handle) return;
    handle.giftLit = true;
    this.applyFestiveGlows(0);
  }

  /**
   * 切换广场圣诞巨树点亮状态（初始 lit=false 呈柔和待机微光 0.35 / 灯强 14；点亮后绽放暖金 2.4 / 灯强 48）
   */
  setChristmasTreeLit(lit: boolean): void {
    this.treeLit = lit;
    if (lit && this.treeLitBlend < 0.65) {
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
    const qualityGlowMul = this.qualityMode === 'cinematic' ? 1.12 : 1.0;
    const bulbGlow = (THREE.MathUtils.lerp(0.35, 2.4, this.treeLitBlend) + wave * 0.65) * qualityGlowMul;
    this.treeBulbGlowUniform.value = bulbGlow;
    this.treeBulbSpeedUniform.value = this.celebrationBoost > 0 || wave > 0.15 ? 3.8 : this.treeLit ? 2.1 : 1.3;
    this.villageFairyGlowUniform.value = (1.95 + this.treeLitBlend * 0.4 + wave * 0.85) * qualityGlowMul;
    this.spruceLightsBoostUniform.value = (1.0 + wave * 0.32 + (this.celebrationBoost > 0 ? 0.18 : 0)) * qualityGlowMul;

    if (this.treeWarmLight) {
      this.treeWarmLight.intensity = THREE.MathUtils.lerp(14, 48, this.treeLitBlend) + wave * 14;
    }
    if (this.treeStarGlow) {
      const mat = this.treeStarGlow.material as THREE.SpriteMaterial;
      mat.opacity = THREE.MathUtils.lerp(0.28, 0.82, this.treeLitBlend) + wave * 0.16;
      const starScale = THREE.MathUtils.lerp(2.6, 4.1, this.treeLitBlend) + wave * 0.65;
      this.treeStarGlow.scale.set(starScale, starScale, 1);
    }

    for (let i = 0; i < this.squareLampLights.length; i++) {
      this.squareLampLights[i].intensity = 20 + wave * 10;
    }

    for (let i = 0; i < this.houseHandleList.length; i++) {
      const h = this.houseHandleList[i];
      const staggerStart = i * 0.1;
      const localWave = THREE.MathUtils.smoothstep(wave, staggerStart, Math.min(1, staggerStart + 0.42));
      const giftBoost = h.giftLit ? 0.95 : 0;
      h.winMat.emissiveIntensity = h.baseEmissive + giftBoost + localWave * 1.1;
      if (h.porchLight) {
        h.porchLight.intensity = h.giftLit ? 12 + localWave * 6 : 0;
        if ('enabled' in h.porchLight) {
          h.porchLight.enabled = h.giftLit;
          h.porchLight.priority = h.giftLit ? 6 : 3;
        }
      }
    }

    if (this.cabinFrontWinMat) {
      this.cabinFrontWinMat.emissiveIntensity = 1.05 + wave * 0.85;
    }
  }

  private syncLakeReflector(_playerPos: THREE.Vector3): void {
    if (this.lakeIceMat) {
      this.lakeIceMat.opacity = 0.94;
      this.lakeIceMat.envMapIntensity = this.qualityMode === 'cinematic' ? 1.24 : 1.15;
    }
  }

  private syncCullGroups(playerPos: THREE.Vector3): void {
    const rangeMulSq = this.qualityMode === 'cinematic' ? 1.08 : 1.0;
    for (let i = 0; i < this.cullGroups.length; i++) {
      const entry = this.cullGroups[i];
      const dx = playerPos.x - entry.x;
      const dz = playerPos.z - entry.z;
      entry.group.visible = dx * dx + dz * dz <= entry.maxDistSq * rangeMulSq;
    }
  }

  private updateNearestMistCones(playerPos: THREE.Vector3, force = false): void {
    if (!this.mistConeInstanced || this.mistConeLampPositions.length === 0) return;
    if (!force && playerPos.distanceToSquared(this.lastMistUpdatePos) < 2.25) return;
    this.lastMistUpdatePos.copy(playerPos);

    const n = this.mistConeLampPositions.length;
    const maxActive = Math.min(this.isMobile ? 4 : 8, n);
    if (this.mistRankIndices.length !== n) {
      this.mistRankIndices = new Array(n);
      this.mistRankDists = new Array(n);
    }
    for (let i = 0; i < n; i++) {
      const p = this.mistConeLampPositions[i];
      const dx = p.x - playerPos.x;
      const dz = p.z - playerPos.z;
      this.mistRankIndices[i] = i;
      this.mistRankDists[i] = dx * dx + dz * dz;
    }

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
      const lp = this.mistConeLampPositions[this.mistRankIndices[k]];
      this.mistScratchMat.makeTranslation(lp.x, lp.y, lp.z);
      this.mistConeInstanced.setMatrixAt(k, this.mistScratchMat);
    }

    this.mistConeInstanced.count = maxActive;
    this.mistConeInstanced.instanceMatrix.needsUpdate = true;
  }

  /**
   * 为 PointsMaterial 注入移动端/桌面端像素尺寸上限与近距柔隐，杜绝贴近篝火火花或烟囱炊烟产生全屏半透方块
   */
  private applySafePointSizeClamp(
    mat: THREE.PointsMaterial,
    maxMobilePx: number,
    maxDesktopPx: number,
    nearFadeStart: number,
    nearFadeEnd: number,
  ): void {
    const maxPx = this.isMobile ? maxMobilePx : maxDesktopPx;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uMaxPointPx = { value: maxPx };
      shader.uniforms.uNearFadeStart = { value: nearFadeStart };
      shader.uniforms.uNearFadeEnd = { value: nearFadeEnd };

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform float uMaxPointPx;
          uniform float uNearFadeStart;
          uniform float uNearFadeEnd;
          varying float vPtNearFade;`,
        )
        .replace(
          '#include <logdepthbuf_vertex>',
          `float pPtCamDist = length(mvPosition.xyz);
          vPtNearFade = smoothstep(uNearFadeStart, uNearFadeEnd, pPtCamDist);
          gl_PointSize = clamp(gl_PointSize, 1.0, uMaxPointPx);
          if (-mvPosition.z < 0.35 || vPtNearFade <= 0.001) {
            gl_PointSize = 0.0;
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          }
          #include <logdepthbuf_vertex>`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          varying float vPtNearFade;`,
        )
        .replace(
          '#include <map_particle_fragment>',
          `#include <map_particle_fragment>
          diffuseColor.a *= vPtNearFade;`,
        );
    };
    mat.customProgramCacheKey = () =>
      `safe-points-v1-${this.isMobile ? 'm' : 'd'}-${maxPx}-${nearFadeStart}-${nearFadeEnd}`;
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
    // 1) 全部欧式路灯按四象限分块合批（CoreAssets）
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

    // 2) 全部古董黄铜灯笼按 48m 紧网格分块 + 56m 距离剔除（CoreAssets）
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
      cellSize: 48,
      cullRange: 56,
      resolvePart: (_mesh, mat) => {
        const mn = (mat.name || '').toLowerCase();
        if (mn.includes('glass')) {
          return { material: lanternGlassMat, castShadow: false, receiveShadow: false, skipGTAO: true };
        }
        return { material: mat, castShadow: false, receiveShadow: true, skipGTAO: true };
      },
    });

    // 3) 全部静态路灯/栈桥/市集/路标光晕合并为 1 个相机朝向广告牌 InstancedMesh（含最大角尺寸钳制 + 近距柔隐 + 无 discard）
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
            vec4 mvCenter = viewMatrix * modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
            float viewDepth = -mvCenter.z;
            float camDist = length(mvCenter.xyz);
            float nearFade = smoothstep(0.8, 2.4, camDist);
            float farFade = 1.0 - smoothstep(130.0, 195.0, camDist);
            float effOpacity = aGlowParams.y * nearFade * farFade;

            if (viewDepth < 0.6 || camDist < 0.8 || effOpacity <= 0.001) {
              vOpacity = 0.0;
              gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
              return;
            }

            // 钳制最大屏幕角尺寸，步行贴近灯杆或摊位灯笼时绝不铺满半屏造成过绘制
            float effectiveScale = min(aGlowParams.x, camDist * 0.36);
            vOpacity = effOpacity;
            mvCenter.xy += position.xy * effectiveScale;
            gl_Position = projectionMatrix * mvCenter;
          }
        `,
        fragmentShader: /* glsl */ `
          uniform sampler2D uMap;
          varying vec2 vUv;
          varying float vOpacity;
          void main() {
            vec2 safeUv = clamp(vUv, 0.0, 1.0);
            vec4 tex = texture2D(uMap, safeUv);
            float a = clamp(tex.a * vOpacity, 0.0, 1.0);
            vec3 warmTint = mix(vec3(1.0, 0.90, 0.72), vec3(1.0, 0.98, 0.92), smoothstep(0.25, 0.85, tex.a));
            vec3 col = clamp(tex.rgb * warmTint, vec3(0.0), vec3(1.8));
            gl_FragColor = vec4(col, a);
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

    // 4) 最近路灯体积薄雾光锥复用池（桌面最多 8 盏；移动端仅保留村中心广场与山顶地标路灯，最多 4 盏）
    if (this.mistConeLampPositions.length > 0) {
      const cap = Math.min(this.isMobile ? 4 : 8, this.mistConeLampPositions.length);
      const mistInst = new THREE.InstancedMesh(this.streetLampConeGeo, this.streetLampBeamMat, cap);
      mistInst.castShadow = false;
      mistInst.receiveShadow = false;
      mistInst.frustumCulled = false;
      mistInst.userData.skipGTAO = true;
      this.mistConeInstanced = mistInst;
      this.group.add(mistInst);
    }

    // 5) 建筑与广场静态接触阴影批处理为 1 次 Draw Call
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

    // 6) 全部 8 根烟囱炊烟合并为单一 Points（1 次 Draw Call！）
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
        size: 1.32,
        map: this.softMistTex,
        color: 0xcbd8e8,
        transparent: true,
        opacity: 0.17,
        depthWrite: false,
      });
      this.applySafePointSizeClamp(smokeMat, 28.0, 54.0, 0.6, 1.4);
      const smokePoints = new THREE.Points(smokeGeo, smokeMat);
      smokePoints.userData.skipGTAO = true;
      this.sharedSmokePoints = smokePoints;
      this.sharedSmokePositions = positions;
      this.group.add(smokePoints);
    }
  }

  private buildTerrain(): void {
    const segs = 144;
    const geo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, segs, segs);
    geo.rotateX(-Math.PI / 2);
    ensureUv2(geo);

    const sampleTerrainY = (x: number, z: number): number => {
      let h = getTerrainHeight(x, z);
      const lakeD = lakeNormalizedDist(x, z);
      if (lakeD < 1.08) {
        const basinDip = 1 - THREE.MathUtils.smoothstep(lakeD, 0.92, 1.08);
        h -= 0.24 * basinDip;
      }
      return h;
    };

    const pos = geo.attributes.position;
    const normals = new Float32Array(pos.count * 3);
    const eps = 0.65;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      pos.setY(i, sampleTerrainY(x, z));

      // 连续解析中心差分法线：零额外三角面、彻底消除雪坡网格对角折痕与明暗锯齿！
      const dhdx = (sampleTerrainY(x + eps, z) - sampleTerrainY(x - eps, z)) / (2 * eps);
      const dhdz = (sampleTerrainY(x, z + eps) - sampleTerrainY(x, z - eps)) / (2 * eps);
      const invLen = 1 / Math.hypot(dhdx, 1, dhdz);
      normals[i * 3] = -dhdx * invLen;
      normals[i * 3 + 1] = invLen;
      normals[i * 3 + 2] = -dhdz * invLen;
    }
    pos.needsUpdate = true;
    geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));

    const mesh = new THREE.Mesh(geo, this.snowMat);
    mesh.receiveShadow = true;
    this.group.add(mesh);
  }

  /**
   * 物理写实深邃午夜黑冰湖面（Clearcoat + Fresnel + PMREM 极光星空倒影 + 有机稀疏冰裂与径向白霜岸线，0 二次全场景渲染开销！）
   */
  private buildFrozenLake(): void {
    const iceGeo = new THREE.PlaneGeometry(LAKE_RX * 2.18, LAKE_RZ * 2.18, 48, 48);
    iceGeo.rotateX(-Math.PI / 2);
    ensureUv2(iceGeo);

    const iceMat = new THREE.MeshPhysicalMaterial({
      color: 0x02060f,
      roughness: 0.052,
      metalness: 0.24,
      clearcoat: 1.0,
      clearcoatRoughness: 0.042,
      envMapIntensity: 1.2,
      transparent: true,
      opacity: 0.94,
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
    // 5 点微拱横断面：路心轻拱 +0.085m，两侧羽化雪肩平滑贴落至 +0.012m，彻底消除悬空路沿硬边！
    const crossU = [0.0, 0.16, 0.5, 0.84, 1.0];
    const crossLift = [0.012, 0.072, 0.086, 0.072, 0.012];
    const cols = crossU.length;

    for (let i = 0; i <= segments; i++) {
      const t = closed && i === segments ? 0 : i / segments;
      const pt = curve.getPointAt(t);
      const tan = curve.getTangentAt(t);
      const len = Math.hypot(tan.x, tan.z) || 1;
      const nx = -tan.z / len;
      const nz = tan.x / len;

      if (prevPt) distAcc += Math.hypot(pt.x - prevPt.x, pt.z - prevPt.z);
      prevPt = pt;

      const vCoord = distAcc / 10;
      for (let j = 0; j < cols; j++) {
        const u = crossU[j];
        const latOffset = (0.5 - u) * width;
        const wx = pt.x + nx * latOffset;
        const wz = pt.z + nz * latOffset;
        const wy = getTerrainHeight(wx, wz) + crossLift[j];
        positions.push(wx, wy, wz);
        uvs.push(u, vCoord);
      }

      if (i < segments) {
        const base = i * cols;
        for (let j = 0; j < cols - 1; j++) {
          const a = base + j;
          const b = base + j + 1;
          const c = base + cols + j;
          const d = base + cols + j + 1;
          indices.push(a, c, b, b, c, d);
        }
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

    const roadGeos = [
      this.buildRoadRibbonGeometry(net.mainLoop, 200, 8.4, true),
      this.buildRoadRibbonGeometry(net.summitBranch, 64, 7.6, false),
      this.buildRoadRibbonGeometry(net.cabinSpur, 22, 7.0, false),
    ];
    const mergedRoads = mergeNormalized(roadGeos, true);
    if (mergedRoads) {
      const roadMesh = new THREE.Mesh(mergedRoads, roadMat);
      roadMesh.receiveShadow = true;
      this.group.add(roadMesh);
    }

    const lampSamples = net.mainLoopSamples;
    for (let i = 0; i < lampSamples.length; i += 12) {
      const s = lampSamples[i];
      const side = (i / 12) % 2 === 0 ? 1 : -1;
      const nx = -s.tz;
      const nz = s.tx;
      const lx = s.x + nx * 4.9 * side;
      const lz = s.z + nz * 4.9 * side;
      if (isOnFrozenLake(lx, lz)) continue;

      // 保持环湖路实光源紧凑（4 盏），减少移动端片元着色器循环压力
      this.placeRealisticStreetLamp(lx, lz, Math.atan2(-nx * side, -nz * side), i % 48 === 0);
    }

    // 盘山雪路红白反光雪桩 -> 2 个 InstancedMesh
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
        const px = s.x + nx * 4.2 * side;
        const pz = s.z + nz * 4.2 * side;
        const py = getTerrainHeight(px, pz);
        markerCoords.push([px, py, pz]);
      }
      if (i % 18 === 5) {
        this.placeRealisticStreetLamp(s.x + nx * 4.7, s.z + nz * 4.7, Math.atan2(-nx, -nz), false);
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
    isLandmarkLamp = false,
  ): void {
    const y = getTerrainHeight(x, z);
    const m = new THREE.Matrix4();
    m.compose(
      new THREE.Vector3(x, y - 0.05, z),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotY),
      new THREE.Vector3(1.32, 1.32, 1.32),
    );
    const conePos = new THREE.Vector3(x, y + 2.48, z);
    this.streetLampMatrices.push(m);
    this.streetLampPositions.push(conePos);
    if (!this.isMobile || isSquareLight || isLandmarkLamp) {
      this.mistConeLampPositions.push(conePos);
    }
    this.queueGlowHalo(x, y + 4.7, z, 2.0, 0.16);

    if (isSquareLight) {
      this.squareLampTops.push(new THREE.Vector3(x, y + 4.52, z));
    }

    if (this.lightPool) {
      const vl = this.lightPool.register({
        id: isSquareLight
          ? `town_square_lamp_${this.squareLampLights.length}`
          : `town_road_lamp_${this.streetLampPositions.length}`,
        position: new THREE.Vector3(x, y + 4.6, z),
        color: 0xffbe74,
        intensity: isSquareLight ? 20 : 22,
        distance: 24,
        decay: 1.8,
        priority: isSquareLight ? 4 : 2,
      });
      if (isSquareLight) {
        this.squareLampLights.push(vl);
      }
    } else if (addRealPointLight) {
      const pl = new THREE.PointLight(0xffbe74, isSquareLight ? 20 : 22, 24, 1.8);
      pl.position.set(x, y + 4.6, z);
      pl.castShadow = false;
      this.group.add(pl);
      if (isSquareLight) {
        this.squareLampLights.push(pl);
      }
    }
  }

  private buildChristmasSquare(): void {
    const cx = SQUARE_POS.x;
    const cz = SQUARE_POS.z;
    const baseY = getTerrainHeight(cx, cz);

    // 紧凑温馨石砌广场（边缘缓坡沉入雪地，彻底消除生硬圆柱台阶边界）
    const plazaGeo = buildSoftBeveledPlazaGeometry(cx, cz, baseY);
    const plaza = new THREE.Mesh(plazaGeo, this.stoneMat);
    plaza.receiveShadow = true;
    this.group.add(plaza);

    this.registerContactShadow(cx, baseY + 0.14, cz, 6.8, 6.8);

    // 14.5m 写实圣诞巨树（有机无分层枝冠 + 内部自遮挡顶点色 + 72 颗灯珠合批为单一 InstancedMesh）
    const treeGroup = new THREE.Group();
    treeGroup.position.set(cx, baseY + 0.15, cz);

    const barkGeo = new THREE.CylinderGeometry(0.2, 0.7, 11.8, 14);
    ensureUv2(barkGeo);
    const trunk = new THREE.Mesh(barkGeo, this.barkMat);
    trunk.position.y = 5.9;
    trunk.castShadow = true;
    trunk.receiveShadow = true;
    treeGroup.add(trunk);

    const xmasCrownGeo = buildPhotorealSpruceCrownGeometry(144, 1.2, 13.6, 4.65, 0.25, 11, 2, 2);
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

    // 72 颗圣诞彩灯合并为 1 个 GPU 闪烁 InstancedMesh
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
      const y = 1.65 + f * 11.7;
      const r = (1 - f) * 3.95 + 0.32;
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
    starGlow.position.y = 14.4;
    starGlow.scale.set(2.6, 2.6, 1);
    treeGroup.add(starGlow);
    this.treeStarGlow = starGlow;

    if (this.lightPool) {
      this.treeWarmLight = this.lightPool.register({
        id: 'town_tree_warm',
        position: new THREE.Vector3(cx, baseY + 6.15, cz),
        color: 0xffba6a,
        intensity: 14,
        distance: 34,
        decay: 1.65,
        priority: 8,
      });
    } else {
      const treeWarmLight = new THREE.PointLight(0xffba6a, 14, 34, 1.65);
      treeWarmLight.position.set(0, 6.0, 0);
      treeWarmLight.castShadow = false;
      treeGroup.add(treeWarmLight);
      this.treeWarmLight = treeWarmLight;
    }

    this.group.add(treeGroup);
    // 碰撞半径留出足够空间，确保玩家能轻松走到 TREE_SWITCH_POS (3.6, 38.4)
    this.collisions.addCircle(cx, cz, 3.25, true, false);
    this.collisions.addCircle(cx, cz, 2.95, false, true);

    // 4 盏广场复古铸铁路灯（精确避开 3 个圣诞集市摊位、惊喜礼盒与东入口拱门，同时作为悬垂灯串锚点！）
    const squareLamps: [number, number][] = [
      [11.2, 45.2], // 0: 东南
      [-9.0, 46.2], // 1: 西南
      [-12.6, 34.0], // 2: 西北
      [8.2, 27.6], // 3: 东北
    ];
    for (const [lx, lz] of squareLamps) {
      const ang = Math.atan2(cx - lx, cz - lz);
      this.placeRealisticStreetLamp(lx, lz, ang, true, true);
    }

    // 7 座北欧圣诞木屋静态结构全量按材质合批 + 独立可控窗灯与预建门廊暖灯
    this.buildBatchedNordicHouses(SQUARE_HOUSES);
  }

  /**
   * 紧凑热闹的北欧圣诞集市与节庆村庄细节（3 座圣诞集市摊位 + 东入口欢迎木拱门 + 9 条悬垂暖光灯串
   * + 8 张冬日长椅 + 6 处木柴垛 + 4 架复古雪橇 + 3 根彩绘路标 + 22 根红白拐杖糖桩，全部合批仅 9 次 Draw Calls！）
   */
  private buildChristmasMarketAndVillageDetails(): void {
    const timberMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0x9b836c,
      normalScale: 0.74,
      roughness: 0.9,
      envMapIntensity: 0.42,
    });
    const darkIronMat = new THREE.MeshStandardMaterial({
      color: 0x201c1a,
      roughness: 0.72,
      metalness: 0.55,
      envMapIntensity: 0.65,
    });
    const festiveAccentMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.76,
      metalness: 0.06,
      envMapIntensity: 0.52,
    });
    const pineGarlandMat = new THREE.MeshStandardMaterial({
      color: 0x1a3b27,
      roughness: 0.88,
      metalness: 0.02,
      envMapIntensity: 0.48,
    });
    const cordMat = new THREE.MeshStandardMaterial({
      color: 0x161414,
      roughness: 0.85,
      metalness: 0.1,
    });

    const timberGeos: THREE.BufferGeometry[] = [];
    const ironGeos: THREE.BufferGeometry[] = [];
    const snowGeos: THREE.BufferGeometry[] = [];
    const stoneGeos: THREE.BufferGeometry[] = [];
    const festiveGeos: THREE.BufferGeometry[] = [];
    const pineGeos: THREE.BufferGeometry[] = [];
    const cordGeos: THREE.BufferGeometry[] = [];
    const fairyBulbs: FairyBulbEntry[] = [];

    const yAxis = new THREE.Vector3(0, 1, 0);
    const fairyPalette = [
      new THREE.Color('#ffdf9c'),
      new THREE.Color('#ffc46c'),
      new THREE.Color('#fff0c8'),
    ];
    let bulbCounter = 0;

    const addBoxTo = (
      bucket: THREE.BufferGeometry[],
      bw: number,
      bh: number,
      bd: number,
      px: number,
      py: number,
      pz: number,
      m: THREE.Matrix4,
      rotX = 0,
      rotY = 0,
      rotZ = 0,
    ) => {
      const box = new THREE.BoxGeometry(bw, bh, bd);
      if (rotX !== 0) box.rotateX(rotX);
      if (rotY !== 0) box.rotateY(rotY);
      if (rotZ !== 0) box.rotateZ(rotZ);
      box.translate(px, py, pz);
      pushTransformedGeo(bucket, box, m);
    };

    const addColoredBox = (
      hex: number,
      bw: number,
      bh: number,
      bd: number,
      px: number,
      py: number,
      pz: number,
      m: THREE.Matrix4,
      rotX = 0,
      rotY = 0,
      rotZ = 0,
    ) => {
      const box = new THREE.BoxGeometry(bw, bh, bd);
      if (rotX !== 0) box.rotateX(rotX);
      if (rotY !== 0) box.rotateY(rotY);
      if (rotZ !== 0) box.rotateZ(rotZ);
      box.translate(px, py, pz);
      festiveGeos.push(toVertexColoredGeo(box, hex, m));
    };

    const pushBulbWorld = (pt: THREE.Vector3) => {
      fairyBulbs.push({
        x: pt.x,
        y: pt.y,
        z: pt.z,
        color: fairyPalette[bulbCounter % fairyPalette.length],
        phase: bulbCounter * 0.63,
      });
      bulbCounter++;
    };

    const appendCatenaryGarland = (
      a: THREE.Vector3,
      b: THREE.Vector3,
      sag: number,
      bulbCount: number,
      withPine = false,
    ) => {
      const pts: THREE.Vector3[] = [];
      const steps = 10;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const p = new THREE.Vector3().lerpVectors(a, b, t);
        p.y -= 4 * sag * t * (1 - t);
        pts.push(p);
      }
      const curve = new THREE.CatmullRomCurve3(pts);
      const cord = new THREE.TubeGeometry(curve, 16, 0.018, 5, false);
      cordGeos.push(cord);

      for (let i = 1; i < bulbCount; i++) {
        const t = i / bulbCount;
        const bp = curve.getPointAt(t);
        bp.y -= 0.05;
        pushBulbWorld(bp);

        if (withPine && i % 2 === 0) {
          const puff = new THREE.DodecahedronGeometry(0.11, 0);
          puff.scale(1.35, 0.82, 0.95);
          puff.translate(bp.x, bp.y + 0.04, bp.z);
          pineGeos.push(puff);
        }
      }
    };

    // ==================== 1) 3 座北欧圣诞集市木摊位 ====================
    interface StallSpec {
      x: number;
      z: number;
      rot: number;
      primaryColor: number;
      secondaryColor: number;
      seed: number;
    }
    const stalls: StallSpec[] = [
      { x: -9.8, z: 29.8, rot: 0.85, primaryColor: 0xa61f29, secondaryColor: 0xefe5d2, seed: 1.3 }, // 西北热可可红白摊
      { x: -11.8, z: 41.2, rot: 1.85, primaryColor: 0x1d4d34, secondaryColor: 0xefe5d2, seed: 2.7 }, // 西侧姜饼松绿摊
      { x: 6.8, z: 46.5, rot: -2.55, primaryColor: 0xa61f29, secondaryColor: 0xefe5d2, seed: 4.1 }, // 东南花环红白摊
    ];
    const stallRoofAnchors: THREE.Vector3[] = [];

    for (let sIdx = 0; sIdx < stalls.length; sIdx++) {
      const st = stalls[sIdx];
      const sy = getTerrainHeight(st.x, st.z) + 0.14;
      const sm = new THREE.Matrix4().compose(
        new THREE.Vector3(st.x, sy, st.z),
        new THREE.Quaternion().setFromAxisAngle(yAxis, st.rot),
        new THREE.Vector3(1, 1, 1),
      );
      this.registerContactShadow(st.x, sy, st.z, 2.3, 1.7);

      // 柜台底座、前围板、背板与柜面（宽 3.2m × 深 1.9m）
      addBoxTo(timberGeos, 3.16, 0.96, 1.48, 0, 0.48, -0.05, sm);
      addBoxTo(timberGeos, 3.42, 0.11, 0.62, 0, 1.01, 0.64, sm); // 突出柜台前桌板
      addBoxTo(timberGeos, 3.16, 1.48, 0.12, 0, 1.68, -0.76, sm); // 背板
      addBoxTo(timberGeos, 2.86, 0.08, 0.34, 0, 1.56, -0.56, sm); // 内部商品木搁板

      // 四角立柱（前高 2.55m，后高 2.28m，方便单坡雪檐向前倾斜）
      for (const px of [-1.48, 1.48]) {
        appendOctagonalColumn(timberGeos, px, 0, 2.52, 0.68, 0.068, 0.08, sm);
        appendOctagonalColumn(timberGeos, px, 0, 2.24, -0.74, 0.068, 0.08, sm);
        addBoxTo(ironGeos, 0.06, 0.42, 0.06, px, 2.22, 0.48, sm, 0.72, 0, 0);
      }
      // 前后檐梁与横木匾牌
      addBoxTo(timberGeos, 3.38, 0.14, 0.12, 0, 2.48, 0.68, sm);
      addBoxTo(timberGeos, 3.38, 0.12, 0.12, 0, 2.22, -0.74, sm);
      addBoxTo(timberGeos, 2.1, 0.34, 0.08, 0, 2.26, 0.75, sm);

      // 红白/松绿白条纹斜坡遮雨篷布 + 锯齿垂边（7 条交替拼接，醒目温馨！）
      const stripeCount = 7;
      const totalAwningW = 3.64;
      const stripeW = totalAwningW / stripeCount;
      for (let k = 0; k < stripeCount; k++) {
        const sx = -totalAwningW * 0.5 + (k + 0.5) * stripeW;
        const col = k % 2 === 0 ? st.primaryColor : st.secondaryColor;
        addColoredBox(col, stripeW - 0.008, 0.075, 2.24, sx, 2.58, 0.04, sm, 0.16, 0, 0);
        // 篷布前檐波浪垂片
        addColoredBox(col, stripeW - 0.015, 0.24, 0.05, sx, 2.34, 1.12, sm);
      }

      // 篷顶覆雪雕塑雪冠
      const stallSnow = buildSculptedCanopySnowGeometry(3.66, 0.2, 2.18, st.seed * 7.3);
      stallSnow.rotateX(0.16);
      stallSnow.translate(0, 2.71, 0.02);
      pushTransformedGeo(snowGeos, stallSnow, sm);

      // 摊位正面松枝圣诞花环 + 红色丝带蝴蝶结
      const wreath = new THREE.TorusGeometry(0.24, 0.075, 7, 12);
      wreath.translate(0, 2.25, 0.83);
      pushTransformedGeo(pineGeos, wreath, sm);
      addColoredBox(0xc61e2a, 0.18, 0.1, 0.07, 0, 2.02, 0.86, sm);

      // 柜台上的热可可陶瓷杯、暖色包装小礼盒与松果小装饰
      const mugSpots = [-1.05, -0.82, 0.88, 1.12];
      for (let mi = 0; mi < mugSpots.length; mi++) {
        const mug = new THREE.CylinderGeometry(0.055, 0.048, 0.13, 8);
        mug.translate(mugSpots[mi], 1.12, 0.64 + (mi % 2) * 0.08);
        festiveGeos.push(toVertexColoredGeo(mug, mi % 2 === 0 ? 0xf2e9dc : 0xb8242e, sm));
      }
      // 后搁板 3 个小彩盒
      addColoredBox(0xc98b2c, 0.24, 0.22, 0.22, -0.75, 1.72, -0.56, sm, 0, 0.2, 0);
      addColoredBox(0xa9222a, 0.28, 0.24, 0.24, 0.05, 1.73, -0.56, sm, 0, -0.15, 0);
      addColoredBox(0x1f593b, 0.22, 0.2, 0.22, 0.78, 1.71, -0.56, sm, 0, 0.3, 0);

      // 摊位前檐 11 颗暖光小彩灯（并入全村单一彩灯 InstancedMesh）+ 柔和棚下暖光晕
      for (let b = 0; b < 11; b++) {
        const frac = b / 10 - 0.5;
        const bp = new THREE.Vector3(frac * 3.3, 2.38 - Math.cos(frac * Math.PI) * 0.08, 1.06).applyMatrix4(sm);
        pushBulbWorld(bp);
      }
      const stallGlow = new THREE.Vector3(0, 2.05, 0.35).applyMatrix4(sm);
      this.queueGlowHalo(stallGlow.x, stallGlow.y, stallGlow.z, 2.6, 0.16);

      // 记录摊位顶角作为悬垂彩灯串锚点
      stallRoofAnchors.push(new THREE.Vector3(0, 2.75, 0.4).applyMatrix4(sm));

      // 摊位碰撞体（避免车辆或步行穿模）
      this.collisions.addCircle(st.x, st.z, 1.75, true, true);
    }

    // ==================== 2) 广场东入口节庆欢迎木拱门（净高 4.75m，净宽 7.6m，法拉利畅行无阻！） ====================
    const archX = 10.8;
    const archZ = 38.2;
    const archY = getTerrainHeight(archX, archZ) + 0.1;
    const archYaw = Math.atan2(SQUARE_POS.x - CAR_SPAWN.x, SQUARE_POS.z - CAR_SPAWN.z);
    const archM = new THREE.Matrix4().compose(
      new THREE.Vector3(archX, archY, archZ),
      new THREE.Quaternion().setFromAxisAngle(yAxis, archYaw),
      new THREE.Vector3(1, 1, 1),
    );

    const halfSpan = 4.05; // 两柱中心距 8.1m -> 净通道宽 7.6m
    for (const s of [-1, 1]) {
      // 天然石砌柱础
      addBoxTo(stoneGeos, 0.88, 0.62, 0.88, s * halfSpan, 0.28, 0, archM);
      // 粗壮双拼八角木柱（高 5.25m）
      appendOctagonalColumn(timberGeos, s * halfSpan, 0.52, 4.75, 0, 0.18, 0.21, archM);
      // 柱顶柔和风塑圆顶雪帽（取代生硬四棱锥）
      addBoxTo(timberGeos, 0.96, 0.14, 0.96, s * halfSpan, 5.34, 0, archM);
      const capSnow = buildSculptedSnowCapDomeGeometry(0.60, 0.44, s * 3.7 + 1.4);
      capSnow.translate(s * halfSpan, 5.40, 0);
      pushTransformedGeo(snowGeos, capSnow, archM);

      // 拱门内侧斜向雀替支撑（最低点 y = 4.78m > 4.6m，超高通行净空！）
      addBoxTo(timberGeos, 0.18, 1.12, 0.18, s * (halfSpan - 0.44), 4.76, 0, archM, 0, 0, s * 0.76);

      // 内侧锻铁悬灯挑臂 + 古董黄铜灯笼
      addBoxTo(ironGeos, 0.62, 0.08, 0.08, s * (halfSpan - 0.34), 3.92, 0, archM);
      const archLanternM = new THREE.Matrix4().compose(
        new THREE.Vector3(s * (halfSpan - 0.62), 3.46, 0),
        new THREE.Quaternion(),
        new THREE.Vector3(1.38, 1.38, 1.38),
      );
      this.queueLantern(new THREE.Matrix4().multiplyMatrices(archM, archLanternM));
      const lanternGlow = new THREE.Vector3(s * (halfSpan - 0.62), 3.68, 0).applyMatrix4(archM);
      this.queueGlowHalo(lanternGlow.x, lanternGlow.y, lanternGlow.z, 1.75, 0.18);

      // 仅给两侧拱门立柱添加碰撞体，中间 7.6m 车道完全畅通！
      const postWorld = new THREE.Vector3(s * halfSpan, 0, 0).applyMatrix4(archM);
      this.collisions.addCircle(postWorld.x, postWorld.z, 0.52, true, true);
    }

    // 拱门顶部双层木横梁 + 微拱形上弦 + 节日牌匾 + 顶部厚雪冠
    addBoxTo(timberGeos, halfSpan * 2 + 0.6, 0.24, 0.34, 0, 5.05, 0, archM);
    addBoxTo(timberGeos, halfSpan * 2 + 0.2, 0.18, 0.28, 0, 5.46, 0, archM);
    for (let k = -3; k <= 3; k++) {
      addBoxTo(timberGeos, 0.12, 0.42, 0.14, k * 1.05, 5.26, 0, archM);
    }
    // 中央节庆红金木纹盾牌匾（正面朝向东侧入村方向）
    addColoredBox(0x9a1e28, 2.35, 0.52, 0.14, 0, 5.28, 0, archM);
    addBoxTo(timberGeos, 2.52, 0.62, 0.08, 0, 5.28, 0, archM);

    const archSnow = buildSculptedCanopySnowGeometry(halfSpan * 2 + 0.55, 0.22, 0.56, 19.4);
    archSnow.translate(0, 5.64, 0);
    pushTransformedGeo(snowGeos, archSnow, archM);

    // 缠绕拱门横梁的浓郁常青松枝花环 + 红色丝带结 + 24 颗暖金灯珠
    for (let i = 0; i <= 18; i++) {
      const frac = i / 18 - 0.5;
      const gx = frac * (halfSpan * 2 - 0.4);
      const gy = 4.92 - Math.cos(frac * Math.PI) * 0.16;
      const bough = new THREE.DodecahedronGeometry(0.18 + (i % 2) * 0.04, 0);
      bough.scale(1.45, 0.86, 1.08);
      bough.translate(gx, gy, 0.16);
      pushTransformedGeo(pineGeos, bough, archM);

      const boughBack = new THREE.DodecahedronGeometry(0.16, 0);
      boughBack.scale(1.4, 0.82, 1.0);
      boughBack.translate(gx, gy, -0.16);
      pushTransformedGeo(pineGeos, boughBack, archM);

      if (i % 6 === 0) {
        addColoredBox(0xc61e2a, 0.22, 0.14, 0.12, gx, gy - 0.08, 0.28, archM);
      }
    }
    for (let i = 0; i < 24; i++) {
      const frac = i / 23 - 0.5;
      const lx = frac * (halfSpan * 2 - 0.3);
      const ly = 4.78 - Math.cos(frac * Math.PI) * 0.18;
      const bp = new THREE.Vector3(lx, ly, (i % 2 === 0 ? 1 : -1) * 0.24).applyMatrix4(archM);
      pushBulbWorld(bp);
    }

    const archPostTopNeg = new THREE.Vector3(-halfSpan, 5.12, 0).applyMatrix4(archM);
    const archPostTopPos = new THREE.Vector3(halfSpan, 5.12, 0).applyMatrix4(archM);
    // 判断哪根柱子偏北（z 较小）、哪根偏南（z 较大），准确对接东北/东南广场路灯
    const archNorthTop = archPostTopNeg.z < archPostTopPos.z ? archPostTopNeg : archPostTopPos;
    const archSouthTop = archPostTopNeg.z < archPostTopPos.z ? archPostTopPos : archPostTopNeg;

    // ==================== 3) 9 条广场上空优雅悬垂暖光灯串 ====================
    if (this.squareLampTops.length >= 4 && stallRoofAnchors.length >= 3) {
      const [lampSE, lampSW, lampNW, lampNE] = this.squareLampTops;
      const [stallNW, stallW, stallSE] = stallRoofAnchors;
      const treeMid = new THREE.Vector3(SQUARE_POS.x, getTerrainHeight(SQUARE_POS.x, SQUARE_POS.z) + 6.9, SQUARE_POS.z);

      appendCatenaryGarland(lampSE, lampSW, 0.95, 18, false);
      appendCatenaryGarland(lampSW, stallW, 0.45, 10, false);
      appendCatenaryGarland(stallW, lampNW, 0.48, 10, false);
      appendCatenaryGarland(lampNW, stallNW, 0.42, 9, false);
      appendCatenaryGarland(stallNW, lampNE, 1.05, 18, true); // 面向冰湖的北侧松枝灯帘
      appendCatenaryGarland(lampNE, archNorthTop, 0.52, 11, true);
      appendCatenaryGarland(archSouthTop, lampSE, 0.48, 10, true);
      // 两条高空星河辐射灯串连向广场圣诞巨树中冠（最低点 > 5.4m，抬头尽享欧洲圣诞集市穹顶！）
      appendCatenaryGarland(lampSE, treeMid, 0.85, 15, false);
      appendCatenaryGarland(lampNW, treeMid, 0.85, 15, false);
      // 顺带串联东南花环摊到东南路灯
      appendCatenaryGarland(stallSE, lampSE, 0.35, 8, false);
    }

    // ==================== 4) 8 张冬日北欧木长椅（广场 + 冰湖观景带 + 栈桥 + 山顶） ====================
    const benches: { x: number; z: number; rot: number }[] = [
      { x: -1.8, z: 27.2, rot: 0 }, // 广场北缘面朝圣诞树
      { x: -1.5, z: 47.6, rot: Math.PI }, // 广场南缘面朝圣诞树
      { x: -7.5, z: 44.5, rot: 2.3 }, // 广场西南角
      { x: 6.2, z: 29.8, rot: -0.6 }, // 广场东北角
      { x: -4.2, z: 18.8, rot: Math.PI }, // 冰湖南岸观景西椅（面北看极光黑冰）
      { x: 4.2, z: 18.8, rot: Math.PI }, // 冰湖南岸观景东椅
      { x: -38.5, z: -4.0, rot: 1.3 }, // 栈桥西岸入口长椅
      { x: 4.2, z: -76.5, rot: 0.1 }, // 山顶观景台长椅
    ];
    for (const b of benches) {
      const by = getTerrainHeight(b.x, b.z) + (Math.hypot(b.x - SQUARE_POS.x, b.z - SQUARE_POS.z) < 15.5 ? 0.14 : 0.02);
      const bm = new THREE.Matrix4().compose(
        new THREE.Vector3(b.x, by, b.z),
        new THREE.Quaternion().setFromAxisAngle(yAxis, b.rot),
        new THREE.Vector3(1, 1, 1),
      );
      // 3 条坐板 + 2 条靠背板
      for (const sz of [-0.17, 0, 0.17]) {
        addBoxTo(timberGeos, 1.72, 0.055, 0.13, 0, 0.46, sz, bm);
      }
      addBoxTo(timberGeos, 1.72, 0.12, 0.05, 0, 0.72, -0.24, bm, -0.18, 0, 0);
      addBoxTo(timberGeos, 1.72, 0.13, 0.05, 0, 0.9, -0.28, bm, -0.18, 0, 0);
      // 靠背顶柔塑枕状冬雪条（取代生硬白方盒）
      const benchSnow = buildSoftSnowPillowGeometry(1.74, 0.088, 0.13, b.x * 0.41 + b.z * 0.27, 8, 4);
      benchSnow.translate(0, 0.985, -0.295);
      pushTransformedGeo(snowGeos, benchSnow, bm);
      // 两侧锻铁腿与扶手
      for (const sx of [-0.72, 0.72]) {
        addBoxTo(ironGeos, 0.06, 0.46, 0.06, sx, 0.23, 0.2, bm);
        addBoxTo(ironGeos, 0.06, 0.92, 0.06, sx, 0.46, -0.23, bm);
        addBoxTo(ironGeos, 0.06, 0.05, 0.48, sx, 0.44, 0, bm);
        addBoxTo(ironGeos, 0.055, 0.045, 0.44, sx, 0.66, 0.01, bm);
      }
      this.collisions.addCircle(b.x, b.z, 0.65, true, false);
    }

    // ==================== 5) 6 处整齐堆放的带顶棚木柴垛 ====================
    const woodpiles: { x: number; z: number; rot: number }[] = [
      { x: -16.2, z: 20.4, rot: 0.92 },
      { x: -24.5, z: 33.2, rot: 1.54 },
      { x: 18.2, z: 20.5, rot: -0.68 },
      { x: -12.6, z: 62.0, rot: 2.86 },
      { x: CABIN_POS.x + 5.8, z: CABIN_POS.z - 0.5, rot: Math.PI / 2 },
      { x: CAMPFIRE_POS.x + 4.2, z: CAMPFIRE_POS.z + 3.2, rot: -0.8 },
    ];
    for (const wp of woodpiles) {
      const wy = getTerrainHeight(wp.x, wp.z);
      const wm = new THREE.Matrix4().compose(
        new THREE.Vector3(wp.x, wy, wp.z),
        new THREE.Quaternion().setFromAxisAngle(yAxis, wp.rot),
        new THREE.Vector3(1, 1, 1),
      );
      // 简易原木棚架 + 棚顶积雪
      for (const sx of [-0.82, 0.82]) {
        addBoxTo(timberGeos, 0.09, 1.18, 0.09, sx, 0.58, -0.32, wm);
        addBoxTo(timberGeos, 0.09, 1.04, 0.09, sx, 0.51, 0.32, wm);
      }
      addBoxTo(timberGeos, 1.88, 0.08, 0.92, 0, 1.14, 0, wm, 0.16, 0, 0);
      // 雕塑厚雪波浪垂檐柴棚顶（彻底消除篝火旁生硬白平板！）
      const pileSnow = buildSculptedCanopySnowGeometry(1.98, 0.22, 1.04, wp.x * 0.37 + wp.z * 0.29);
      pileSnow.rotateX(0.16);
      pileSnow.translate(0, 1.26, 0.01);
      pushTransformedGeo(snowGeos, pileSnow, wm);

      // 3 层错落叠放的劈柴圆木（端面透出温暖木色）
      for (let row = 0; row < 3; row++) {
        const logsInRow = 5 - (row % 2);
        for (let k = 0; k < logsInRow; k++) {
          const lx = (k - (logsInRow - 1) * 0.5) * 0.28;
          const ly = 0.14 + row * 0.22;
          const log = new THREE.CylinderGeometry(0.105, 0.11, 0.62, 6);
          log.rotateX(Math.PI / 2);
          log.translate(lx, ly, 0);
          pushTransformedGeo(timberGeos, log, wm);
        }
      }
      this.collisions.addCircle(wp.x, wp.z, 0.85, true, true);
    }

    // ==================== 6) 4 架斜倚在木屋门廊旁的复古木雪橇 ====================
    const sledAnchors: { x: number; z: number; rot: number }[] = [
      // 从松果面包屋、琥珀烛光屋、热可可木屋门廊外侧精确落位 + 暖炉小屋门廊西侧
      {
        x: SQUARE_HOUSES[0].x + Math.cos(SQUARE_HOUSES[0].rot) * 2.55 + Math.sin(SQUARE_HOUSES[0].rot) * 3.15,
        z: SQUARE_HOUSES[0].z - Math.sin(SQUARE_HOUSES[0].rot) * 2.55 + Math.cos(SQUARE_HOUSES[0].rot) * 3.15,
        rot: SQUARE_HOUSES[0].rot + 0.12,
      },
      {
        x: SQUARE_HOUSES[2].x - Math.cos(SQUARE_HOUSES[2].rot) * 2.55 + Math.sin(SQUARE_HOUSES[2].rot) * 3.15,
        z: SQUARE_HOUSES[2].z + Math.sin(SQUARE_HOUSES[2].rot) * 2.55 + Math.cos(SQUARE_HOUSES[2].rot) * 3.15,
        rot: SQUARE_HOUSES[2].rot - 0.12,
      },
      {
        x: SQUARE_HOUSES[3].x + Math.cos(SQUARE_HOUSES[3].rot) * 2.6 + Math.sin(SQUARE_HOUSES[3].rot) * 3.25,
        z: SQUARE_HOUSES[3].z - Math.sin(SQUARE_HOUSES[3].rot) * 2.6 + Math.cos(SQUARE_HOUSES[3].rot) * 3.25,
        rot: SQUARE_HOUSES[3].rot + 0.1,
      },
      { x: CABIN_POS.x - 3.6, z: CABIN_POS.z + CABIN_POS.depth * 0.5 + 0.42, rot: 0.18 },
    ];
    for (const sl of sledAnchors) {
      const sy = getTerrainHeight(sl.x, sl.z);
      const sm = new THREE.Matrix4().compose(
        new THREE.Vector3(sl.x, sy + 0.02, sl.z),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.34, sl.rot, 0.06, 'YXZ')),
        new THREE.Vector3(1, 1, 1),
      );
      // 金属雪橇双冰刀滑轨
      for (const sx of [-0.24, 0.24]) {
        addBoxTo(ironGeos, 0.04, 0.04, 1.32, sx, 0.06, 0, sm);
        addBoxTo(ironGeos, 0.04, 0.18, 0.04, sx, 0.15, -0.35, sm);
        addBoxTo(ironGeos, 0.04, 0.18, 0.04, sx, 0.15, 0.35, sm);
        // 前弯翘滑轨头
        addBoxTo(ironGeos, 0.04, 0.24, 0.04, sx, 0.17, 0.66, sm, -0.58, 0, 0);
      }
      // 3 条实木雪橇板 + 圣诞红前横梁
      for (const sx of [-0.18, 0, 0.18]) {
        addBoxTo(timberGeos, 0.12, 0.035, 1.12, sx, 0.24, -0.02, sm);
      }
      addColoredBox(0xb8222a, 0.56, 0.05, 0.08, 0, 0.27, 0.56, sm);
      addColoredBox(0xb8222a, 0.56, 0.04, 0.07, 0, 0.24, -0.45, sm);
    }

    // ==================== 7) 3 根关键路口彩绘北欧木质指示路牌 ====================
    const signposts: { x: number; z: number; rot: number }[] = [
      { x: 13.8, z: 45.6, rot: -0.55 }, // 广场东南出口分叉
      { x: -40.2, z: -12.8, rot: 1.15 }, // 冰湖栈桥 / 暖炉小屋分叉
      { x: 24.2, z: -41.2, rot: -2.4 }, // 雪山观景台盘山路口
    ];
    for (const sg of signposts) {
      const sy = getTerrainHeight(sg.x, sg.z);
      const gm = new THREE.Matrix4().compose(
        new THREE.Vector3(sg.x, sy, sg.z),
        new THREE.Quaternion().setFromAxisAngle(yAxis, sg.rot),
        new THREE.Vector3(1, 1, 1),
      );
      appendOctagonalColumn(timberGeos, 0, 0, 2.45, 0, 0.075, 0.095, gm);
      const sgCapSnow = buildSculptedSnowCapDomeGeometry(0.16, 0.11, sg.x * 0.53 + sg.z * 0.31);
      sgCapSnow.translate(0, 2.45, 0);
      pushTransformedGeo(snowGeos, sgCapSnow, gm);
      // 3 块错落方向彩绘木箭牌（暖奶油白 / 圣诞酒红 / 松林墨绿）+ 牌顶柔塑积雪枕
      const arrows: { y: number; yaw: number; hex: number }[] = [
        { y: 2.15, yaw: 0.2, hex: 0xefe5d2 },
        { y: 1.82, yaw: -1.45, hex: 0xa6212c },
        { y: 1.5, yaw: 2.1, hex: 0x205238 },
      ];
      for (const ar of arrows) {
        addColoredBox(ar.hex, 0.84, 0.22, 0.055, Math.sin(ar.yaw) * 0.32, ar.y, Math.cos(ar.yaw) * 0.32, gm, 0, ar.yaw + Math.PI / 2, 0);
        const arSnow = buildSoftSnowPillowGeometry(0.86, 0.068, 0.10, sg.x + ar.y * 7.1, 6, 3);
        arSnow.rotateY(ar.yaw + Math.PI / 2);
        arSnow.translate(Math.sin(ar.yaw) * 0.32, ar.y + 0.135, Math.cos(ar.yaw) * 0.32);
        pushTransformedGeo(snowGeos, arSnow, gm);
      }
      this.collisions.addCircle(sg.x, sg.z, 0.42, true, true);
    }

    // ==================== 8) 合并以上 7 种共享几何体（仅 7 次 Draw Calls！） ====================
    const addVillageMerged = (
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

    addVillageMerged(timberGeos, timberMat, true, true, true);
    addVillageMerged(ironGeos, darkIronMat, false, true, true);
    addVillageMerged(snowGeos, this.snowMat, false, true, true);
    addVillageMerged(stoneGeos, this.stoneMat, false, true, true);
    addVillageMerged(pineGeos, pineGarlandMat, false, true, true);
    addVillageMerged(cordGeos, cordMat, false, false, false, true);

    const mergedFestive = mergeColoredGeos(festiveGeos);
    if (mergedFestive) {
      const festiveMesh = new THREE.Mesh(mergedFestive, festiveAccentMat);
      festiveMesh.castShadow = true;
      festiveMesh.receiveShadow = true;
      this.group.add(festiveMesh);
    }

    // ==================== 9) 全村统一闪烁暖光彩灯 InstancedMesh（1 次 Draw Call！） ====================
    if (fairyBulbs.length > 0) {
      const fGeo = new THREE.SphereGeometry(0.056, 6, 5);
      const phases = new Float32Array(fairyBulbs.length);
      const fMat = new THREE.MeshStandardMaterial({
        color: 0xffe8be,
        emissive: 0xffffff,
        emissiveIntensity: 1.0,
        roughness: 0.22,
        metalness: 0.04,
      });
      fMat.onBeforeCompile = (shader) => {
        shader.uniforms.uTime = this.timeUniform;
        shader.uniforms.uFairyGlow = this.villageFairyGlowUniform;
        shader.vertexShader = shader.vertexShader
          .replace(
            '#include <common>',
            `#include <common>
            attribute float aFairyPhase;
            varying float vFairyPhase;`,
          )
          .replace(
            '#include <begin_vertex>',
            `#include <begin_vertex>
            vFairyPhase = aFairyPhase;`,
          );
        shader.fragmentShader = shader.fragmentShader
          .replace(
            '#include <common>',
            `#include <common>
            uniform float uTime;
            uniform float uFairyGlow;
            varying float vFairyPhase;`,
          )
          .replace(
            '#include <emissivemap_fragment>',
            `#include <emissivemap_fragment>
            float fTwinkle = 0.72 + 0.28 * sin(uTime * 2.2 + vFairyPhase);
            vec3 fTint = vec3(1.0, 0.87, 0.58);
            #if defined( USE_COLOR )
              fTint = vColor.rgb;
            #endif
            totalEmissiveRadiance = fTint * (uFairyGlow * fTwinkle);`,
          );
      };
      fMat.customProgramCacheKey = () => 'village-fairy-bulbs-instanced-v1';

      const fInst = new THREE.InstancedMesh(fGeo, fMat, fairyBulbs.length);
      const fm = new THREE.Matrix4();
      for (let i = 0; i < fairyBulbs.length; i++) {
        const fb = fairyBulbs[i];
        fm.makeTranslation(fb.x, fb.y, fb.z);
        fInst.setMatrixAt(i, fm);
        fInst.setColorAt(i, fb.color);
        phases[i] = fb.phase;
      }
      fGeo.setAttribute('aFairyPhase', new THREE.InstancedBufferAttribute(phases, 1));
      fInst.instanceMatrix.needsUpdate = true;
      if (fInst.instanceColor) fInst.instanceColor.needsUpdate = true;
      fInst.computeBoundingSphere();
      fInst.castShadow = false;
      fInst.userData.skipGTAO = true;
      this.group.add(fInst);
    }

    // ==================== 10) 22 根红白斜纹拐杖糖节日边桩 InstancedMesh（1 次 Draw Call！） ====================
    const caneCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0.72, 0),
      new THREE.Vector3(0, 0.92, 0.05),
      new THREE.Vector3(0, 0.99, 0.16),
      new THREE.Vector3(0, 0.91, 0.26),
      new THREE.Vector3(0, 0.78, 0.28),
    ]);
    const caneGeo = new THREE.TubeGeometry(caneCurve, 16, 0.042, 7, false);
    const caneTex = createCandyCaneTexture();
    const caneMat = new THREE.MeshStandardMaterial({
      map: caneTex,
      emissive: new THREE.Color('#421810'),
      emissiveMap: caneTex,
      emissiveIntensity: 0.35,
      roughness: 0.35,
      metalness: 0.05,
    });

    const caneSpots: [number, number, number][] = [
      // 东入口欢迎拱门两侧引导路径（避开中间行车道）
      [12.6, 33.6, -1.5],
      [14.8, 33.4, -1.5],
      [17.0, 33.2, -1.5],
      [12.8, 42.6, 1.5],
      [15.0, 42.4, 1.5],
      [17.2, 42.2, 1.5],
      // 圣诞广场北缘与集市步道边缘
      [-6.8, 25.8, 0.4],
      [-3.5, 25.2, 0.15],
      [0.0, 24.8, 0.0],
      [3.5, 25.2, -0.15],
      [6.8, 26.0, -0.4],
      // 西北与西侧集市摊位两翼
      [-7.6, 28.4, 0.85],
      [-11.8, 31.8, 0.95],
      [-11.4, 37.8, 1.65],
      [-10.4, 43.8, 2.05],
      // 广场南缘步道两翼
      [-6.2, 47.4, 2.8],
      [-2.8, 48.2, 3.05],
      [0.8, 48.2, -3.05],
      [4.2, 47.5, -2.7],
      [9.4, 45.4, -2.2],
      // 惊喜礼盒与领取堆外缘柔和引导
      [7.4, 32.2, -0.9],
      [8.6, 34.4, -1.2],
    ];

    const caneInst = new THREE.InstancedMesh(caneGeo, caneMat, caneSpots.length);
    caneInst.castShadow = false;
    caneInst.receiveShadow = true;
    caneInst.userData.skipGTAO = true;
    const cm = new THREE.Matrix4();
    const cq = new THREE.Quaternion();
    const cs = new THREE.Vector3(1, 1, 1);
    for (let i = 0; i < caneSpots.length; i++) {
      const [cx, cz, ry] = caneSpots[i];
      const cy = getTerrainHeight(cx, cz) + (Math.hypot(cx - SQUARE_POS.x, cz - SQUARE_POS.z) < 15.5 ? 0.14 : 0);
      cq.setFromAxisAngle(yAxis, ry);
      cm.compose(new THREE.Vector3(cx, cy, cz), cq, cs);
      caneInst.setMatrixAt(i, cm);
    }
    caneInst.instanceMatrix.needsUpdate = true;
    caneInst.computeBoundingSphere();
    this.group.add(caneInst);
  }

  /**
   * 立体凹陷北欧木窗组件收集器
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

    const pane = new THREE.PlaneGeometry(w, h);
    pane.translate(0, 0, 0.035);
    pushTransformedGeo(paneGeos, pane, wm);

    const frameThick = 0.11;
    const frameDepth = 0.16;
    addBox(trimGeos, w + frameThick * 2.2, frameThick, frameDepth, 0, h * 0.5 + frameThick * 0.45, frameDepth * 0.45);
    addBox(trimGeos, w + frameThick * 2.6, frameThick * 1.15, frameDepth + 0.1, 0, -h * 0.5 - frameThick * 0.5, frameDepth * 0.55);
    addBox(trimGeos, frameThick, h, frameDepth, -w * 0.5 - frameThick * 0.45, 0, frameDepth * 0.45);
    addBox(trimGeos, frameThick, h, frameDepth, w * 0.5 + frameThick * 0.45, 0, frameDepth * 0.45);

    addBox(trimGeos, 0.055, h, 0.05, 0, 0, 0.06);
    addBox(trimGeos, w, 0.055, 0.05, 0, 0.08, 0.06);

    const sillSnow = buildSoftSnowPillowGeometry(w + frameThick * 2.5, 0.135, 0.25, x * 2.1 + z * 1.7 + rotY, 8, 4);
    sillSnow.translate(0, -h * 0.5 + 0.035, frameDepth * 0.72);
    pushTransformedGeo(snowGeos, sillSnow, wm);
  }

  /**
   * 屋檐悬挂晶莹冰棱收集器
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
    const count = Math.max(4, Math.floor(spanLength * 2.1));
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
      this.registerContactShadow(h.x, y, h.z, 5.4 * h.scale, 5.0 * h.scale);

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

      // 4) Fix #7: 深炭染木屋檐底封板 + 封檐立板 + 门廊雨棚深色底板
      addBox(soffitGeos, 4.98, 0.18, 7.22, -2.0, 5.72, 0, 0, 0.56);
      addBox(soffitGeos, 4.98, 0.18, 7.22, 2.0, 5.72, 0, 0, -0.56);
      addBox(soffitGeos, 0.1, 0.24, 7.26, -4.11, 4.36, 0);
      addBox(soffitGeos, 0.1, 0.24, 7.26, 4.11, 4.36, 0);
      for (const zEdge of [-3.6, 3.6]) {
        addBox(soffitGeos, 4.98, 0.22, 0.1, -2.0, 5.7, zEdge, 0, 0.56);
        addBox(soffitGeos, 4.98, 0.22, 0.1, 2.0, 5.7, zEdge, 0, -0.56);
      }
      addBox(soffitGeos, 2.38, 0.14, 1.42, 0, 3.3, 3.65, 0.24, 0);

      // 5) Fix #7: 八角削边深色木门廊立柱 + 雀替斜撑
      appendOctagonalColumn(trimGeos, -0.98, 0.3, 2.94, 4.18, 0.088, 0.102, houseM);
      appendOctagonalColumn(trimGeos, 0.98, 0.3, 2.94, 4.18, 0.088, 0.102, houseM);
      addBox(trimGeos, 0.1, 0.56, 0.1, -0.82, 2.96, 4.14, 0, -0.78);
      addBox(trimGeos, 0.1, 0.56, 0.1, 0.82, 2.96, 4.14, 0, 0.78);

      // 6) Fix #7: ~20cm 雕塑厚雪坡顶 + 屋脊厚雪 + 门廊厚雪
      const houseSeed = h.x * 0.37 + h.z * 0.23;
      const slopeGeoL = buildSculptedSnowRoofGeometry(5.06, 0.38, 7.32, -1, houseSeed);
      slopeGeoL.rotateZ(0.56);
      slopeGeoL.translate(-1.98, 6.02, 0);
      pushTransformedGeo(snowGeos, slopeGeoL, houseM);

      const slopeGeoR = buildSculptedSnowRoofGeometry(5.06, 0.38, 7.32, 1, houseSeed + 13.7);
      slopeGeoR.rotateZ(-0.56);
      slopeGeoR.translate(1.98, 6.02, 0);
      pushTransformedGeo(snowGeos, slopeGeoR, houseM);

      const ridgeSnow = buildSculptedRidgeSnowGeometry(0.25, 7.42, houseSeed + 5.9);
      ridgeSnow.translate(0, 7.31, 0);
      pushTransformedGeo(snowGeos, ridgeSnow, houseM);

      const canopySnow = buildSculptedCanopySnowGeometry(2.48, 0.24, 1.5, houseSeed + 4.1);
      canopySnow.rotateX(0.24);
      canopySnow.translate(0, 3.49, 3.67);
      pushTransformedGeo(snowGeos, canopySnow, houseM);

      this.appendEaveIcicles(icicleGeos, 6.8, -4.22, 4.34, 0, true, h.x + h.z, houseM);
      this.appendEaveIcicles(icicleGeos, 6.8, 4.22, 4.34, 0, true, h.x - h.z + 3, houseM);

      // 7) 每户 5 扇凹陷木窗（保留每户独立窗光材质以支持送礼点亮 & 零点灯潮）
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
      // 为 4 座可派送木屋注册门廊节庆暖灯（动态光源池零额外 PointLight，送礼平滑点亮零卡顿！）
      let porchLight: ManagedPointLight | undefined;
      if (h.deliverable) {
        if (this.lightPool) {
          porchLight = this.lightPool.register({
            id: `town_house_porch_${h.id}`,
            position: porchWorldPos,
            color: 0xffc06a,
            intensity: 0,
            distance: 14,
            decay: 1.7,
            priority: 6,
            enabled: false,
          });
        } else {
          const pl = new THREE.PointLight(0xffc06a, 0, 14, 1.7);
          pl.position.copy(porchWorldPos);
          pl.castShadow = false;
          this.group.add(pl);
          porchLight = pl;
        }
      }

      const handle: HouseVisualHandle = {
        id: h.id,
        index: hIdx,
        winMat,
        baseEmissive: 1.05,
        porchWorldPos,
        giftLit: false,
        porchLight,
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
      this.smokeOrigins.push({ origin: smokeWorld, count: 12, maxRise: 7.2 });

      this.collisions.addCircle(h.x, h.z, 4.75 * h.scale, true, false);
      this.collisions.addCircle(h.x, h.z, 4.1 * h.scale, false, true);
    }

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
    const cx = CAMPFIRE_POS.x;
    const cz = CAMPFIRE_POS.z;
    const baseY = getTerrainHeight(cx, cz);

    const fireGroup = new THREE.Group();
    fireGroup.position.set(cx, baseY, cz);
    this.campfireGroup = fireGroup;

    // Fix #4: 暖金琥珀色篝火光源（0xffa846, 26, 26），在洁净冬雪上呈现真实温暖金橘火光，绝无粉紫偏色！
    let fireLight: ManagedPointLight;
    if (this.lightPool) {
      fireLight = this.lightPool.register({
        id: 'town_campfire_fire',
        position: new THREE.Vector3(cx, baseY + 1.35, cz),
        color: 0xffa846,
        intensity: 26,
        distance: 26,
        decay: 1.65,
        priority: 9,
      });
    } else {
      const pl = new THREE.PointLight(0xffa846, 26, 26, 1.65);
      pl.position.set(0, 1.35, 0);
      pl.castShadow = false;
      fireGroup.add(pl);
      fireLight = pl;
    }

    this.addVolumetricFire(fireGroup, new THREE.Vector3(0, 0.22, 0), 1.05, 1.45);
    const sparks = this.createRisingParticles(new THREE.Vector3(cx, baseY + 0.6, cz), 26, 2.0, 0.14, '#ffcf7a');
    this.flames.push({ light: fireLight, baseIntensity: 26, sparks });

    // 篝火旁实木茶桌与两把摇椅的 52m 距离剔除容器（Stage 2 自动热挂载）
    const propsGroup = new THREE.Group();
    this.campfirePropsGroup = propsGroup;
    fireGroup.add(propsGroup);
    this.cullGroups.push({ group: propsGroup, x: cx, z: cz, maxDistSq: 52 * 52 });

    // 桌上黄铜灯笼并入全局 InstancedMesh（CoreAssets）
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
    this.applySafePointSizeClamp(mat, 22.0, 36.0, 0.55, 1.4);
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

    // Fix #2: 栈桥原木立桩使用 3D 纵向松皮材质，彻底杜绝竹节环纹
    const postMat = this.barkMat;

    const len = PIER_BOUNDS.maxX - PIER_BOUNDS.minX;
    const cx = (PIER_BOUNDS.minX + PIER_BOUNDS.maxX) * 0.5;
    const fullW = PIER_BOUNDS.halfWidth * 2;

    const deckGeos: THREE.BufferGeometry[] = [];
    const plankCount = 38;
    const pitchX = len / plankCount;
    const plankW = pitchX - 0.026;
    for (let i = 0; i < plankCount; i++) {
      const px = PIER_BOUNDS.minX + (i + 0.5) * pitchX;
      const jitterY = Math.sin(i * 4.71) * 0.005;
      const pGeo = new THREE.BoxGeometry(plankW, 0.1, fullW);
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

    const postCoords: [number, number, number][] = [];
    let pierIdx = 0;
    for (let x = PIER_BOUNDS.minX + 2.4; x <= PIER_BOUNDS.maxX - 0.8; x += 4.6) {
      pierIdx++;
      for (const side of [-1, 1]) {
        const z = PIER_BOUNDS.centerZ + side * (PIER_BOUNDS.halfWidth - 0.22);
        postCoords.push([x, PIER_BOUNDS.deckY + 0.26, z]);
        this.queueLanternAt(x, PIER_BOUNDS.deckY + 1.29, z, 1.42);
        this.queueGlowHalo(x, PIER_BOUNDS.deckY + 1.48, z, 1.05, 0.12);
      }
      if (pierIdx === 2) {
        if (this.lightPool) {
          this.lightPool.register({
            id: 'town_pier_mid',
            position: new THREE.Vector3(x, PIER_BOUNDS.deckY + 1.7, PIER_BOUNDS.centerZ),
            color: 0xffc682,
            intensity: 7,
            distance: 19,
            decay: 1.7,
            priority: 5,
          });
        } else {
          const pl = new THREE.PointLight(0xffc682, 7, 19, 1.7);
          pl.position.set(x, PIER_BOUNDS.deckY + 1.7, PIER_BOUNDS.centerZ);
          pl.castShadow = false;
          this.group.add(pl);
        }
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

    if (this.lightPool) {
      this.lightPool.register({
        id: 'town_pier_end',
        position: new THREE.Vector3(PIER_BOUNDS.maxX - 1.5, PIER_BOUNDS.deckY + 2.0, PIER_BOUNDS.centerZ),
        color: 0xffc682,
        intensity: 9,
        distance: 22,
        decay: 1.65,
        priority: 5,
      });
    } else {
      const pierLight = new THREE.PointLight(0xffc682, 9, 22, 1.65);
      pierLight.position.set(PIER_BOUNDS.maxX - 1.5, PIER_BOUNDS.deckY + 2.0, PIER_BOUNDS.centerZ);
      pierLight.castShadow = false;
      this.group.add(pierLight);
    }

    // 栈桥尽头摇椅容器（Stage 2 自动热挂载）
    const pierProps = new THREE.Group();
    this.pierPropsGroup = pierProps;
    this.group.add(pierProps);
    this.cullGroups.push({
      group: pierProps,
      x: PIER_BOUNDS.maxX - 1.6,
      z: PIER_BOUNDS.centerZ,
      maxDistSq: 52 * 52,
    });

    this.collisions.addBox(cx, PIER_BOUNDS.centerZ, len + 1.4, PIER_BOUNDS.halfWidth * 2 + 1.1, true, false);
  }

  private buildSummitOverlook(): void {
    const sx = SUMMIT_POS.x;
    const sz = SUMMIT_POS.z;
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

    const deckGeo = new THREE.BoxGeometry(13.5, 0.36, 6.8);
    ensureUv2(deckGeo);
    const deck = new THREE.Mesh(deckGeo, deckMat);
    deck.position.set(sx, baseY + 0.16, sz + 5.8);
    deck.receiveShadow = true;
    this.group.add(deck);

    const railGeos: THREE.BufferGeometry[] = [];
    const railTop = new THREE.BoxGeometry(13.5, 0.12, 0.14);
    railTop.translate(sx, baseY + 1.3, sz + 9.1);
    railGeos.push(railTop);

    for (let i = -3; i <= 3; i++) {
      const px = sx + i * 2.08;
      const post = new THREE.CylinderGeometry(0.085, 0.095, 1.25, 8);
      post.translate(px, baseY + 0.7, sz + 9.1);
      railGeos.push(post);

      if (i % 2 === 0) {
        this.queueLanternAt(px, baseY + 1.36, sz + 9.1, 1.3);
      }
    }

    const mergedRail = mergeNormalized(railGeos, true);
    if (mergedRail) {
      const railMesh = new THREE.Mesh(mergedRail, railMat);
      railMesh.castShadow = true;
      railMesh.receiveShadow = true;
      this.group.add(railMesh);
    }

    this.placeRealisticStreetLamp(sx - 6.0, sz + 5.4, Math.PI * 0.3, true, false, true);
    this.placeRealisticStreetLamp(sx + 6.0, sz + 5.4, -Math.PI * 0.3, false, false, true);

    this.collisions.addBox(sx, sz + 9.3, 14.5, 1.2, true, true);
  }

  /**
   * 3A 写实森林暖炉木屋（永久 cabinFireLight.castShadow = false 杜绝重编译卡顿 + 恒定光源数 + Stage 2 室内家具热挂载）
   */
  private buildWalkInCabin(): void {
    const cx = CABIN_POS.x;
    const cz = CABIN_POS.z;
    const w = CABIN_POS.width;
    const d = CABIN_POS.depth;
    const baseY = getTerrainHeight(cx, cz);
    const floorY = baseY + CABIN_POS.floorHeightOffset;
    this.cabinFloorY = floorY;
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
      count: 14,
      maxRise: 8.2,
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

    // 北墙 + 东/西全景落地窗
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

    this.appendRecessedNordicWindow(trimGeos, snowGeos, frontWinPaneGeos, -2.92, 2.02, d * 0.5 + 0.16, 0, 1.05, 1.08, identityM);
    this.appendRecessedNordicWindow(trimGeos, snowGeos, frontWinPaneGeos, 2.92, 2.02, d * 0.5 + 0.16, 0, 1.05, 1.08, identityM);

    // 自动推开实木门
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

    // Fix #7: 深炭染木封檐底板 + 封檐立板 + 前后山墙斜坡封边
    addLocalBox(soffitGeos, w * 0.67, 0.18, d + 2.68, -w * 0.27, wallH + 0.92, 0.4, 0, 0.46);
    addLocalBox(soffitGeos, w * 0.67, 0.18, d + 2.68, w * 0.27, wallH + 0.92, 0.4, 0, -0.46);
    addLocalBox(soffitGeos, 0.12, 0.26, d + 2.72, -5.25, wallH - 0.48, 0.4);
    addLocalBox(soffitGeos, 0.12, 0.26, d + 2.72, 5.25, wallH - 0.48, 0.4);
    for (const gzEdge of [0.4 - (d + 2.68) * 0.5, 0.4 + (d + 2.68) * 0.5]) {
      addLocalBox(soffitGeos, w * 0.67, 0.22, 0.1, -w * 0.27, wallH + 0.9, gzEdge, 0, 0.46);
      addLocalBox(soffitGeos, w * 0.67, 0.22, 0.1, w * 0.27, wallH + 0.9, gzEdge, 0, -0.46);
    }

    // Fix #7: ~20cm 雕塑厚雪坡顶 + 屋脊厚雪条
    const cabinRoofGeoL = buildSculptedSnowRoofGeometry(w * 0.68, 0.38, d + 2.76, -1, 41.2);
    cabinRoofGeoL.rotateZ(0.46);
    cabinRoofGeoL.translate(-w * 0.27, wallH + 1.2, 0.4);
    snowGeos.push(cabinRoofGeoL);

    const cabinRoofGeoR = buildSculptedSnowRoofGeometry(w * 0.68, 0.38, d + 2.76, 1, 57.9);
    cabinRoofGeoR.rotateZ(-0.46);
    cabinRoofGeoR.translate(w * 0.27, wallH + 1.2, 0.4);
    snowGeos.push(cabinRoofGeoR);

    const cabinRidgeSnow = buildSculptedRidgeSnowGeometry(0.26, d + 2.86, 63.4);
    cabinRidgeSnow.translate(0, wallH + 2.51, 0.4);
    snowGeos.push(cabinRidgeSnow);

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

    // 室内与门廊黄铜灯笼并入全局 InstancedMesh（CoreAssets）
    this.queueLanternAt(cx + 1.9, floorY + 1.88, cz - d * 0.5 + 0.48, 1.45);
    this.queueLanternAt(cx + 1.45, floorY + 2.4, cz + d * 0.5 + 0.35, 1.55);

    // 关键反卡顿保证：全量接入 DynamicLightPool（零额外 PointLight，零阴影重编译！）
    if (this.lightPool) {
      const cabinFireLight = this.lightPool.register({
        id: 'town_cabin_fire',
        position: new THREE.Vector3(cx - 0.92, floorY + 1.25, cz - d * 0.5 + 2.35),
        color: 0xffa44c,
        intensity: 16,
        distance: 16,
        decay: 1.75,
        priority: 9,
      });
      this.cabinFireLight = cabinFireLight;
      this.flames.push({ light: cabinFireLight, baseIntensity: 16 });

      this.lightPool.register({
        id: 'town_cabin_porch',
        position: new THREE.Vector3(cx, floorY + 2.75, cz + d * 0.5 + 1.6),
        color: 0xffbe6a,
        intensity: 18,
        distance: 20,
        decay: 1.7,
        priority: 6,
      });

      this.cabinOilLampLight = this.lightPool.register({
        id: 'town_cabin_oil_lamp',
        position: new THREE.Vector3(cx + 1.32, floorY + 1.15, cz - 1.62),
        color: 0xffb562,
        intensity: 0,
        distance: 10,
        decay: 1.75,
        priority: 5,
        enabled: false,
      });
    } else {
      const cabinFireLight = new THREE.PointLight(0xffa44c, 16, 16, 1.75);
      cabinFireLight.position.set(-0.92, 1.25, -d * 0.5 + 2.35);
      cabinFireLight.castShadow = false;
      cabin.add(cabinFireLight);
      this.cabinFireLight = cabinFireLight;
      this.flames.push({ light: cabinFireLight, baseIntensity: 16 });

      const porchLight = new THREE.PointLight(0xffbe6a, 18, 20, 1.7);
      porchLight.position.set(0, 2.75, d * 0.5 + 1.6);
      porchLight.castShadow = false;
      cabin.add(porchLight);

      // 油灯点光源常驻 cabin（不放入距离剔除组），保持 NUM_POINT_LIGHTS 恒定零重编译！
      const cabinOilLampLight = new THREE.PointLight(0xffb562, 0, 10, 1.75);
      cabinOilLampLight.position.set(1.32, 1.15, -1.62);
      cabinOilLampLight.castShadow = false;
      cabin.add(cabinOilLampLight);
      this.cabinOilLampLight = cabinOilLampLight;
    }

    // 室内炉火烟管与立体火苗（Stage 1 即就绪），精细家具由 Stage 2 热挂载进同一 52m 剔除组
    const interiorGroup = new THREE.Group();
    this.cabinInteriorGroup = interiorGroup;

    const fluePipe = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.11, 2.3, 12),
      new THREE.MeshStandardMaterial({ color: 0x1b1e23, metalness: 0.72, roughness: 0.52 }),
    );
    fluePipe.position.set(-0.98, 3.85, -d * 0.5 + 0.88);
    fluePipe.castShadow = true;
    interiorGroup.add(fluePipe);

    this.addVolumetricFire(interiorGroup, new THREE.Vector3(-0.96, 0.44, -d * 0.5 + 1.72), 0.36, 0.42);

    cabin.add(interiorGroup);
    this.cullGroups.push({ group: interiorGroup, x: cx, z: cz, maxDistSq: 52 * 52 });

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
   * 紧凑 280m 冰湖岩岸与林间树桩坐标队列（Stage 1 计算碰撞与变换矩阵，Stage 2 热挂载 InstancedMesh）
   */
  private buildLakeshoreRocksAndStumps(): void {
    const net = getRoadNetwork();

    let seed = 91827364;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const dummy = new THREE.Object3D();

    // 1) 沿紧凑冰湖岸线散布 24 块覆雪花岗岩巨石（严格避开栈桥通道与南岸广场观湖走廊）
    let placedRocks = 0;
    for (let i = 0; i < 64 && placedRocks < 24; i++) {
      const ang = (i / 64) * Math.PI * 2 + (rand() - 0.5) * 0.14;
      const radialFactor = 0.96 + rand() * 0.16;
      const rx = LAKE_CENTER.x + Math.cos(ang) * LAKE_RX * radialFactor;
      const rz = LAKE_CENTER.z + Math.sin(ang) * LAKE_RZ * radialFactor;

      if (rx < -15 && rx > -44 && Math.abs(rz - PIER_BOUNDS.centerZ) < 8) continue;
      if (rz > 6 && Math.abs(rx) < 15) continue;
      if (net.distanceToRoad(rx, rz) < 6.0) continue;

      const ry = getTerrainHeight(rx, rz);
      const s = 4.0 + rand() * 4.2;
      dummy.position.set(rx, ry - 0.12, rz);
      dummy.rotation.set((rand() - 0.5) * 0.18, rand() * Math.PI * 2, (rand() - 0.5) * 0.18);
      dummy.scale.set(s * (0.9 + rand() * 0.22), s * (0.76 + rand() * 0.28), s * (0.9 + rand() * 0.22));
      dummy.updateMatrix();
      this.rockMatrices.push(dummy.matrix.clone());

      if (s > 5.6) {
        this.collisions.addCircle(rx, rz, s * 0.12, true, true);
      }
      placedRocks++;
    }

    // 2) 紧凑 280m 林缘与营地周边散布 14 个覆雪老树桩
    const stumpSpots: [number, number][] = [
      [51.5, 11.5],
      [62.0, 12.2],
      [60.5, 0.5],
      [-51.0, -47.5],
      [-65.0, -44.0],
      [-55.5, -50.2],
      [-37.5, 8.0],
      [-34.0, 26.0],
      [34.5, 42.0],
      [42.0, 18.0],
      [36.5, -28.0],
      [-24.0, -39.0],
      [18.0, -61.0],
      [-35.0, -24.0],
    ];
    for (const [sx, sz] of stumpSpots) {
      if (net.distanceToRoad(sx, sz) < 5.2 || isOnFrozenLake(sx, sz)) continue;
      const sy = getTerrainHeight(sx, sz);
      const s = 0.72 + rand() * 0.4;
      dummy.position.set(sx, sy + 0.04, sz);
      dummy.rotation.set(0, rand() * Math.PI * 2, 0);
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      this.stumpMatrices.push(dummy.matrix.clone());
    }
  }

  /**
   * 沿紧凑主干道 5 处风景弯道布置北欧路标灯柱与雪覆原木栅栏（合并为 3 次 Draw Calls）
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
      { anchorX: 24, anchorZ: 48, outX: 30, outZ: 56, withFence: true, seed: 11 },
      { anchorX: 49, anchorZ: 12, outX: 57, outZ: 15, withFence: false, seed: 23 },
      { anchorX: 43, anchorZ: -40, outX: 51, outZ: -47, withFence: true, seed: 37 },
      { anchorX: 20, anchorZ: -47, outX: 14, outZ: -55, withFence: false, seed: 53 },
      { anchorX: -42, anchorZ: 22, outX: -50, outZ: 26, withFence: true, seed: 89 },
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

      let vx = best.x + nx * side * 6.4;
      let vz = best.z + nz * side * 6.4;
      let safe = false;
      for (let offset = 6.4; offset <= 9.6; offset += 0.8) {
        const tx = best.x + nx * side * offset;
        const tz = best.z + nz * side * offset;
        if (net.distanceToRoad(tx, tz) >= 5.8 && !isOnFrozenLake(tx, tz) && lakeNormalizedDist(tx, tz) > 1.08) {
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
      const vigCapSnow = buildSculptedSnowCapDomeGeometry(0.185, 0.12, sp.seed * 0.73);
      vigCapSnow.translate(0, 2.36, 0);
      pushTransformedGeo(snowGeos, vigCapSnow, vigM);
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
          const railSnow = buildSoftSnowPillowGeometry(2.34, 0.082, 0.115, sp.seed + b * 4.3, 8, 3);
          railSnow.rotateY(Math.PI / 2);
          railSnow.translate(fenceX, 0.895, zMid);
          pushTransformedGeo(snowGeos, railSnow, vigM);
        }
      }

      const rx1 = vx + nx * side * 1.45 + best.tx * 1.15;
      const rz1 = vz + nz * side * 1.45 + best.tz * 1.15;
      if (net.distanceToRoad(rx1, rz1) >= 5.8 && !isOnFrozenLake(rx1, rz1)) {
        const s1 = 4.0 + (sp.seed % 5) * 0.4;
        dummy.position.set(rx1, getTerrainHeight(rx1, rz1) - 0.14, rz1);
        dummy.rotation.set(0.05, sp.seed * 1.3, -0.04);
        dummy.scale.set(s1, s1 * 0.82, s1 * 0.94);
        dummy.updateMatrix();
        this.rockMatrices.push(dummy.matrix.clone());
      }

      const sx2 = vx + nx * side * 1.7 - best.tx * 1.35;
      const sz2 = vz + nz * side * 1.7 - best.tz * 1.35;
      if (net.distanceToRoad(sx2, sz2) >= 5.8 && !isOnFrozenLake(sx2, sz2)) {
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
   * 全场景风蚀有机地面雪丘、路肩积雪堆、广场边缘雪堤与木屋/岩石/篝火地基雪枕（统一合批为 1 次 Draw Call！）：
   * - 每座雪丘外裙边柔滑沉入 getTerrainHeight() 以下 -0.26m，绝无硬边缘或悬浮接缝
   * - 全部复用统一程序化 PBR 雪地材质 this.snowMat（含天蓝次表面阴影与冰晶微闪），与大地形 100% 无缝融为一体
   * - 严格避开主车道、门廊入口、广场交互点、栈桥与冰湖，零碰撞穿模与零额外阴影消耗（castShadow = false）
   */
  private buildGroundSnowdrifts(): void {
    const net = getRoadNetwork();
    const driftGeos: THREE.BufferGeometry[] = [];
    let seed = 20261225;
    const rand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    const isClearForDrift = (x: number, z: number, minRoadDist: number, allowPlazaEdge = false): boolean => {
      if (Math.hypot(x, z) > 106) return false;
      if (lakeNormalizedDist(x, z) < 1.04) return false;
      if (net.distanceToRoad(x, z) < minRoadDist) return false;
      // 严禁遮挡东迎宾拱门主入口与出生点车位
      if (Math.hypot(x - 10.8, z - 38.2) < 4.8) return false;
      if (Math.hypot(x - CAR_SPAWN.x, z - CAR_SPAWN.z) < 4.8) return false;
      // 严禁遮挡广场石板区（外围雪堤严格落于 r >= 16.5 石板之外，绝不生硬横切广场石砖！）
      const dSq = Math.hypot(x - SQUARE_POS.x, z - SQUARE_POS.z);
      if (dSq < (allowPlazaEdge ? 16.5 : 17.2)) return false;
      if (Math.hypot(x - SURPRISE_GIFT_POS.x, z - SURPRISE_GIFT_POS.z) < 3.5) return false;
      if (Math.hypot(x - GIFT_PICKUP_POS.x, z - GIFT_PICKUP_POS.z) < 3.5) return false;
      if (Math.hypot(x - TREE_SWITCH_POS.x, z - TREE_SWITCH_POS.z) < 3.5) return false;
      // 严禁遮挡任何可派送木屋门廊台阶与森林暖炉小屋前廊
      for (let i = 0; i < HOUSE_DOORS.length; i++) {
        if (Math.hypot(x - HOUSE_DOORS[i].x, z - HOUSE_DOORS[i].z) < 3.2) return false;
      }
      if (Math.hypot(x - CABIN_POS.x, z - (CABIN_POS.z + CABIN_POS.depth * 0.5 + 1.4)) < 4.4) return false;
      // 严禁侵占栈桥通道与篝火炉心/山顶平台
      if (x > PIER_BOUNDS.minX - 4.2 && x < PIER_BOUNDS.maxX + 2.0 && Math.abs(z - PIER_BOUNDS.centerZ) < 5.2) return false;
      if (Math.hypot(x - CAMPFIRE_POS.x, z - CAMPFIRE_POS.z) < 4.4) return false;
      if (Math.hypot(x - SUMMIT_POS.x, z - (SUMMIT_POS.z + 5.8)) < 8.6) return false;
      return true;
    };

    const pushDrift = (x: number, z: number, len: number, wid: number, h: number, yaw: number, segs = 28, rings = 7) => {
      driftGeos.push(buildWindCarvedSnowdriftGeometry(x, z, len, wid, h, yaw, rand() * 50, segs, rings));
    };

    // 1) 圣诞广场外缘雪堤（严格落于石板外沿 r >= 16.8，高细分 32×8 顺滑羽化裙边零多边形切角！）
    const plazaEdgeAngles = [
      0.42, 0.80, 1.18, 2.02, 2.42, 2.80, 3.16, 3.52, 3.92, 4.28, 5.18, 5.58, 5.94,
    ];
    for (let i = 0; i < plazaEdgeAngles.length; i++) {
      const ang = plazaEdgeAngles[i];
      const rad = 17.25 + (rand() - 0.5) * 0.65;
      const dx = SQUARE_POS.x + Math.cos(ang) * rad;
      const dz = SQUARE_POS.z + Math.sin(ang) * rad;
      if (!isClearForDrift(dx, dz, 3.9, true)) continue;
      // 沿广场切线顺势铺展的高平滑低缓风吹雪枕
      pushDrift(dx, dz, 4.2 + rand() * 1.8, 2.1 + rand() * 0.6, 0.22 + rand() * 0.12, -ang + Math.PI * 0.5, 32, 8);
    }

    // 2) 7 座北欧圣诞木屋 & 森林暖炉小屋墙角地基护雪堆（避开正面门廊，高平滑 30×8 营造深雪拥抱木屋的温暖实感）
    for (let i = 0; i < SQUARE_HOUSES.length; i++) {
      const h = SQUARE_HOUSES[i];
      const sinR = Math.sin(h.rot);
      const cosR = Math.cos(h.rot);
      const sideOffsets: [number, number, number][] = [
        [-4.1 * h.scale, -0.4 * h.scale, h.rot + Math.PI * 0.5],
        [4.1 * h.scale, -0.4 * h.scale, h.rot + Math.PI * 0.5],
        [0, -3.55 * h.scale, h.rot],
      ];
      for (const [lx, lz, yaw] of sideOffsets) {
        const wx = h.x + lx * cosR + lz * sinR;
        const wz = h.z - lx * sinR + lz * cosR;
        if (!isClearForDrift(wx, wz, 4.2, false)) continue;
        pushDrift(wx, wz, 4.2 + rand() * 1.4, 2.3 + rand() * 0.7, 0.34 + rand() * 0.18, yaw, 30, 8);
      }
    }
    // 森林暖炉小屋西/东/北三侧壁脚积雪丘
    const cabinDrifts: [number, number, number, number, number][] = [
      [CABIN_POS.x - 5.1, CABIN_POS.z - 0.8, 5.2, 2.6, Math.PI * 0.5],
      [CABIN_POS.x + 5.1, CABIN_POS.z - 1.4, 5.0, 2.6, Math.PI * 0.5],
      [CABIN_POS.x, CABIN_POS.z - 4.7, 6.2, 2.8, 0],
    ];
    for (const [cx, cz, len, wid, yaw] of cabinDrifts) {
      if (isClearForDrift(cx, cz, 4.2, false)) {
        pushDrift(cx, cz, len, wid, 0.42 + rand() * 0.16, yaw, 30, 8);
      }
    }

    // 3) 篝火营地外围林缘与柴棚后侧柔滑雪丘（高平滑 30×8，彻底消解营地与岩石/柴棚贴平面的生硬感！）
    const campDriftSpecs: [number, number, number, number, number, number][] = [
      [CAMPFIRE_POS.x + 5.6, CAMPFIRE_POS.z + 4.4, 5.4, 2.9, 0.38, -0.75],
      [CAMPFIRE_POS.x + 6.4, CAMPFIRE_POS.z - 2.2, 5.0, 2.7, 0.32, 0.45],
      [CAMPFIRE_POS.x + 1.8, CAMPFIRE_POS.z + 6.8, 5.6, 2.8, 0.36, 0.15],
      [CAMPFIRE_POS.x - 1.5, CAMPFIRE_POS.z - 6.6, 5.2, 2.6, 0.34, -0.35],
      [CAMPFIRE_POS.x + 4.2, CAMPFIRE_POS.z - 6.8, 4.8, 2.5, 0.30, 0.9],
    ];
    for (const [cx, cz, len, wid, h, yaw] of campDriftSpecs) {
      if (isClearForDrift(cx, cz, 4.3, false)) {
        pushDrift(cx, cz, len, wid, h, yaw, 30, 8);
      }
    }

    // 4) 沿环湖主干道与盘山支路外侧的北欧清雪路肩雪堤（长条流线风蚀雪丘，严格居于路肩外侧不侵占行车道）
    const roadSamples = net.mainLoopSamples;
    for (let i = 4; i < roadSamples.length; i += 9) {
      const s = roadSamples[i];
      const side = (Math.floor(i / 9) % 2 === 0 ? 1 : -1);
      const nx = -s.tz;
      const nz = s.tx;
      const offset = 5.35 + rand() * 1.15;
      const bx = s.x + nx * side * offset;
      const bz = s.z + nz * side * offset;
      if (!isClearForDrift(bx, bz, 4.65, false)) continue;

      const roadYaw = Math.atan2(-s.tz, s.tx);
      pushDrift(bx, bz, 7.6 + rand() * 4.2, 2.7 + rand() * 1.1, 0.36 + rand() * 0.24, roadYaw, 24, 6);
    }

    const summitSamples = net.summitSamples;
    for (let i = 8; i < summitSamples.length - 8; i += 10) {
      const s = summitSamples[i];
      const side = (Math.floor(i / 10) % 2 === 0 ? 1 : -1);
      const nx = -s.tz;
      const nz = s.tx;
      const bx = s.x + nx * side * (4.95 + rand() * 0.85);
      const bz = s.z + nz * side * (4.95 + rand() * 0.85);
      if (!isClearForDrift(bx, bz, 4.35, false)) continue;

      const roadYaw = Math.atan2(-s.tz, s.tx);
      pushDrift(bx, bz, 6.4 + rand() * 2.8, 2.4 + rand() * 0.8, 0.38 + rand() * 0.22, roadYaw, 22, 6);
    }

    const mergedDrifts = mergeNormalized(driftGeos, false);
    if (mergedDrifts) {
      const driftMesh = new THREE.Mesh(mergedDrifts, this.snowMat);
      driftMesh.castShadow = false;
      driftMesh.receiveShadow = true;
      this.group.add(driftMesh);
    }
  }

  /**
   * 紧凑 280m 郁郁葱葱冷杉密林（~285 成年冷杉 + ~115 幼苗 + ~135 山坡林带 = ~535 棵，Fix #1 无宝塔分层！）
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
      // 圣诞广场与 7 座木屋周边净空
      if (Math.hypot(x - SQUARE_POS.x, z - SQUARE_POS.z) < 23.5) return true;
      for (let i = 0; i < SQUARE_HOUSES.length; i++) {
        const h = SQUARE_HOUSES[i];
        if (Math.hypot(x - h.x, z - h.z) < 6.8) return true;
      }
      // 广场向北望向冰湖的全景视廊净空 + 车辆出生与欢迎拱门入场视廊净空
      if (Math.abs(x) < 10.5 && z > 10 && z < 38) return true;
      if (Math.hypot(x - CAR_SPAWN.x, z - CAR_SPAWN.z) < 7.2) return true;
      // 篝火营地与东侧驯鹿食草空地净空
      if (Math.hypot(x - CAMPFIRE_POS.x, z - CAMPFIRE_POS.z) < 11.2) return true;
      if (Math.hypot(x - (CAMPFIRE_POS.x + 8.0), z - (CAMPFIRE_POS.z - 3.5)) < 6.8) return true;
      // 西南驯鹿空地净空
      if (Math.hypot(x + 32, z - 16.5) < 6.5) return true;
      // 山顶观景台与向南俯瞰全村的观景视廊净空
      if (Math.hypot(x - SUMMIT_POS.x, z - SUMMIT_POS.z) < 14.5) return true;
      if (z > -75 && z < -38 && x > -12 && x < 26) return true;
      // 森林暖炉小屋与冰湖栈桥岸口净空
      if (Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z) < 12.2) return true;
      if (Math.hypot(x - PIER_BOUNDS.minX, z - PIER_BOUNDS.centerZ) < 10.5) return true;

      const dhx = getTerrainHeight(x + 1.5, z) - getTerrainHeight(x - 1.5, z);
      const dhz = getTerrainHeight(x, z + 1.5) - getTerrainHeight(x, z - 1.5);
      if (Math.hypot(dhx, dhz) / 3.0 > 0.56) return true;
      return false;
    };

    // 285 棵近中景成年高矮冷杉（dist 16..92m，让 280m 山谷处处绿意盎然、松林深邃）
    let attempts = 0;
    while (tallList.length + broadList.length < 285 && attempts < 7600) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 16 + Math.pow(rand(), 0.78) * 76;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;
      if (isBlockedArea(x, z, 6.8, 1.12, 93)) continue;

      const y = getTerrainHeight(x, z);
      const tint = foliageTints[Math.floor(rand() * foliageTints.length)];
      if (rand() < 0.52) {
        tallList.push({ x, y, z, scale: 0.82 + rand() * 0.68, rot: rand() * Math.PI * 2, tint });
      } else {
        broadList.push({ x, y, z, scale: 0.76 + rand() * 0.6, rot: rand() * Math.PI * 2, tint });
      }
    }

    // 115 棵林缘低矮雪松幼苗灌木（dist 18..90m）
    attempts = 0;
    while (saplingList.length < 115 && attempts < 3600) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 18 + Math.pow(rand(), 0.82) * 72;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;
      if (isBlockedArea(x, z, 5.8, 1.07, 92)) continue;

      const y = getTerrainHeight(x, z);
      const tint = foliageTints[Math.floor(rand() * foliageTints.length)];
      saplingList.push({ x, y, z, scale: 0.68 + rand() * 0.64, rot: rand() * Math.PI * 2, tint });
    }

    // 135 棵紧凑环山林带冷杉（dist 82..114m，完整接地树干，绝无浮空叶团！）
    attempts = 0;
    while (distantRingList.length < 135 && attempts < 5200) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 82 + rand() * 32;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;
      if (isBlockedArea(x, z, 8.2, 1.22, 115)) continue;
      if (Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z) < 22) continue;
      if (Math.hypot(x - CAMPFIRE_POS.x, z - CAMPFIRE_POS.z) < 22) continue;
      if (Math.hypot(x - SUMMIT_POS.x, z - SUMMIT_POS.z) < 22) continue;
      if (Math.hypot(x - SQUARE_POS.x, z - SQUARE_POS.z) < 32) continue;
      const dhx = getTerrainHeight(x + 1.5, z) - getTerrainHeight(x - 1.5, z);
      const dhz = getTerrainHeight(x, z + 1.5) - getTerrainHeight(x, z - 1.5);
      if (Math.hypot(dhx, dhz) / 3.0 > 0.46) continue;

      const y = getTerrainHeight(x, z);
      const tint = foliageTints[Math.floor(rand() * foliageTints.length)];
      distantRingList.push({ x, y, z, scale: 1.02 + rand() * 0.56, rot: rand() * Math.PI * 2, tint });
    }

    // 移动端外圈冷杉稀疏优化：仅稀疏原点 > 58m 外围冷杉 ~35%（保留村庄内环、路边、湖岸与篝火营地周边 100% 茂密！）
    const thinOuterForMobile = (list: TreePlacement[], salt: number): TreePlacement[] => {
      if (!this.isMobile) return list;
      const kept: TreePlacement[] = [];
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        const distOrigin = Math.hypot(t.x, t.z);
        if (distOrigin <= 58) {
          kept.push(t);
          continue;
        }
        // 篝火林间营地周边 18m 保持 100% 郁郁葱葱
        if (Math.hypot(t.x - CAMPFIRE_POS.x, t.z - CAMPFIRE_POS.z) <= 18) {
          kept.push(t);
          continue;
        }
        if ((i * 37 + salt) % 100 >= 35) {
          kept.push(t);
        }
      }
      return kept;
    };

    const finalTallList = thinOuterForMobile(tallList, 11);
    const finalBroadList = thinOuterForMobile(broadList, 29);
    const finalSaplingList = thinOuterForMobile(saplingList, 53);
    const finalDistantRingList = thinOuterForMobile(distantRingList, 71);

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
        // 全平台关闭 Alpha-Test 云杉树冠阴影投射，保留实体树干、木屋、车辆阴影与树下接触阴影（每帧省去 ~180k Alpha-Test 阴影三角形，大幅提速桌面端电影级帧率！）
        crowns.castShadow = false;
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

          if (addColliders && Math.hypot(c.x, c.z) < 105) {
            this.collisions.addCircle(c.x, c.z, 0.7 * c.scale, true, true);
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

    // 变体 A：挺拔高山云杉（Fix #1 无宝塔分层 + 内部自遮挡顶点色）
    addVariant(
      finalTallList,
      10.0,
      0.35,
      buildPhotorealSpruceCrownGeometry(76, 0.72, 10.3, 2.8, 0.24, 1, 1, 2),
      4.6,
      true,
      0.35,
      true,
      true,
    );
    // 变体 B：丰满覆雪宽冠冷杉
    addVariant(
      finalBroadList,
      7.8,
      0.39,
      buildPhotorealSpruceCrownGeometry(80, 0.58, 8.1, 3.4, 0.28, 29, 1, 2),
      5.3,
      true,
      0.35,
      true,
      true,
    );
    // 变体 C：低矮雪松幼苗灌木
    addVariant(
      finalSaplingList,
      2.8,
      0.17,
      buildPhotorealSpruceCrownGeometry(38, 0.18, 3.05, 1.7, 0.24, 57, 1, 2),
      2.6,
      false,
      0.22,
      false,
      false,
    );
    // 变体 D：环山密林带冷杉（dist 82..114m，完整接地树干）
    addVariant(
      finalDistantRingList,
      9.6,
      0.36,
      buildPhotorealSpruceCrownGeometry(44, 0.62, 10.0, 3.2, 0.24, 93, 1, 1),
      0,
      false,
      0.48,
      false,
      true,
      false,
    );

    // 精选 17 棵村缘/拱门/湖岸/篝火林间冷杉点缀闪烁圣诞彩灯 + 7 颗微光树顶小星（总计仅 2 次 Draw Call，0 额外 PointLight！）
    this.buildDecoratedSpruceFairyLights(finalTallList, finalBroadList, net);
  }

  /**
   * 为精选 ~17 棵具代表性的近中景冷杉缠绕螺旋圣诞彩灯，并为其中 7 棵最醒目冷杉配迷你暖金树顶星：
   * - 全量彩灯合批为单一相机朝向广告牌 InstancedMesh（1 Draw Call，随风与枝冠同步微曳）
   * - 全量树顶星合批为单一 InstancedMesh（1 Draw Call）
   * - 0 额外 PointLight，移动端/桌面端零 FPS 回归！
   */
  private buildDecoratedSpruceFairyLights(
    tallList: { x: number; y: number; z: number; scale: number; rot: number }[],
    broadList: { x: number; y: number; z: number; scale: number; rot: number }[],
    net: ReturnType<typeof getRoadNetwork>,
  ): void {
    interface HeroTreeCandidate {
      x: number;
      y: number;
      z: number;
      scale: number;
      rot: number;
      baseY: number;
      topY: number;
      maxRadius: number;
      droop: number;
      sinkDepth: number;
      isTall: boolean;
      dSquare: number;
      dLake: number;
      lakeNorm: number;
      dArch: number;
      dCamp: number;
      dPier: number;
      dRoad: number;
      bucket: 'entrance' | 'village' | 'lake' | 'campfire' | 'roadside';
    }

    const candidates: HeroTreeCandidate[] = [];
    const collect = (
      list: { x: number; y: number; z: number; scale: number; rot: number }[],
      isTall: boolean,
    ) => {
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (t.scale < 0.85) continue;
        const dSquare = Math.hypot(t.x - SQUARE_POS.x, t.z - SQUARE_POS.z);
        const dLake = Math.hypot(t.x - LAKE_CENTER.x, t.z - LAKE_CENTER.z);
        const lakeNorm = lakeNormalizedDist(t.x, t.z);
        const dCamp = Math.hypot(t.x - CAMPFIRE_POS.x, t.z - CAMPFIRE_POS.z);
        const minCoreDist = Math.min(dSquare, dLake);
        if (minCoreDist < 12 || (minCoreDist > 68 && dCamp > 26)) continue;

        const dRoad = net.distanceToRoad(t.x, t.z);
        if (dRoad > 24 && dSquare > 46 && lakeNorm > 1.72 && dCamp > 25) continue;

        candidates.push({
          x: t.x,
          y: t.y,
          z: t.z,
          scale: t.scale,
          rot: t.rot,
          baseY: isTall ? 0.72 : 0.58,
          topY: isTall ? 10.3 : 8.1,
          maxRadius: isTall ? 2.8 : 3.4,
          droop: isTall ? 0.24 : 0.28,
          sinkDepth: 0.35,
          isTall,
          dSquare,
          dLake,
          lakeNorm,
          dArch: Math.hypot(t.x - 14.5, t.z - 37.5),
          dCamp,
          dPier: Math.hypot(t.x - -28, t.z - PIER_BOUNDS.centerZ),
          dRoad,
          bucket: 'roadside',
        });
      }
    };

    collect(tallList, true);
    collect(broadList, false);
    if (candidates.length === 0) return;

    const selected: HeroTreeCandidate[] = [];
    const used = new Set<HeroTreeCandidate>();

    const isFarEnough = (cand: HeroTreeCandidate, minSpacing: number): boolean => {
      const minSq = minSpacing * minSpacing;
      for (let i = 0; i < selected.length; i++) {
        const s = selected[i];
        const dx = cand.x - s.x;
        const dz = cand.z - s.z;
        if (dx * dx + dz * dz < minSq) return false;
      }
      return true;
    };

    const pickQuota = (
      quota: number,
      minSpacing: number,
      bucket: HeroTreeCandidate['bucket'],
      predicate: (c: HeroTreeCandidate) => boolean,
      scoreFn: (c: HeroTreeCandidate) => number,
    ) => {
      let picked = 0;
      while (picked < quota) {
        let best: HeroTreeCandidate | null = null;
        let bestScore = -Infinity;
        for (let i = 0; i < candidates.length; i++) {
          const c = candidates[i];
          if (used.has(c) || !predicate(c) || !isFarEnough(c, minSpacing)) continue;
          const sc = scoreFn(c);
          if (sc > bestScore) {
            bestScore = sc;
            best = c;
          }
        }
        if (!best) break;
        best.bucket = bucket;
        used.add(best);
        selected.push(best);
        picked++;
      }
    };

    // 1) 东侧入口拱门与广场迎宾视廊（3 棵：落地与进村即可自然映入眼帘）
    pickQuota(
      3,
      10.5,
      'entrance',
      (c) => c.x >= 7 && c.z >= 14 && c.z <= 58 && c.dSquare <= 44,
      (c) => -c.dArch * 0.95 - c.dRoad * 1.15 + c.scale * 4.5 + (c.isTall ? 2.5 : 0),
    );

    // 2) 村庄与圣诞广场四周外环（4 棵：点缀西/南/西北木屋群背衬）
    pickQuota(
      4,
      12.0,
      'village',
      (c) => c.dSquare >= 22 && c.dSquare <= 48 && c.z >= 10,
      (c) =>
        -Math.abs(c.dSquare - 31) * 1.1 -
        c.dRoad * 0.75 +
        c.scale * 4.0 +
        (c.x < 4 ? 4.5 : 0) +
        (c.isTall ? 1.8 : 0),
    );

    // 3) 冰湖岸线与栈桥视野（5 棵：沿西/北/东湖岸错落分布，与冰面倒影呼应）
    pickQuota(
      5,
      13.5,
      'lake',
      (c) => c.lakeNorm >= 1.1 && c.lakeNorm <= 1.72 && c.z <= 18,
      (c) => {
        // 鼓励绕湖各方位均匀点缀
        let minAngSep = Math.PI;
        const cAng = Math.atan2(c.z - LAKE_CENTER.z, c.x - LAKE_CENTER.x);
        for (let i = 0; i < selected.length; i++) {
          if (selected[i].bucket !== 'lake') continue;
          const sAng = Math.atan2(selected[i].z - LAKE_CENTER.z, selected[i].x - LAKE_CENTER.x);
          const diff = Math.abs(Math.atan2(Math.sin(cAng - sAng), Math.cos(cAng - sAng)));
          if (diff < minAngSep) minAngSep = diff;
        }
        const pierBonus = c.dPier < 26 ? 5.5 : 0;
        return minAngSep * 10.0 - Math.abs(c.lakeNorm - 1.26) * 20.0 - c.dRoad * 0.4 + c.scale * 3.5 + pierBonus;
      },
    );

    // 4) 东岸篝火林间营地（3 棵：柔和环绕暖炉林间）
    pickQuota(
      3,
      10.5,
      'campfire',
      (c) => c.dCamp >= 11 && c.dCamp <= 26,
      (c) => -Math.abs(c.dCamp - 16.5) * 1.25 - c.dRoad * 0.35 + c.scale * 4.0 + (c.isTall ? 1.5 : 0),
    );

    // 5) 环湖主干道沿线点缀补齐至 17 棵（总计约 16–18 棵，占森林比例 ~4%–6%）
    const targetHeroCount = 17;
    if (selected.length < targetHeroCount) {
      pickQuota(
        targetHeroCount - selected.length,
        13.5,
        'roadside',
        (c) => c.dRoad <= 15 && Math.min(c.dSquare, c.dLake) >= 12 && Math.min(c.dSquare, c.dLake) <= 68,
        (c) => -c.dRoad * 1.4 + c.scale * 4.0 + (c.isTall ? 2.0 : 0),
      );
    }
    if (selected.length < 16) {
      pickQuota(
        16 - selected.length,
        9.5,
        'roadside',
        (c) => Math.min(c.dSquare, c.dLake) >= 12 && Math.min(c.dSquare, c.dLake) <= 68,
        (c) => -c.dRoad * 0.9 + c.scale * 3.5,
      );
    }

    if (selected.length === 0) return;

    // 精选 7 棵最醒目的村口/村缘/路旁冷杉佩戴迷你暖金树顶星
    const starTrees: HeroTreeCandidate[] = [];
    const starRanked = [...selected].sort((a, b) => {
      const rankScore = (t: HeroTreeCandidate) => {
        const bucketBonus =
          t.bucket === 'entrance' ? 24 : t.bucket === 'village' ? 18 : t.bucket === 'campfire' ? 10 : 6;
        return bucketBonus - t.dRoad * 0.65 + t.scale * 4.0 + (t.isTall ? 4.0 : 0);
      };
      return rankScore(b) - rankScore(a);
    });
    for (let i = 0; i < starRanked.length && starTrees.length < 7; i++) {
      const cand = starRanked[i];
      let closeToStar = false;
      for (let j = 0; j < starTrees.length; j++) {
        if (Math.hypot(cand.x - starTrees[j].x, cand.z - starTrees[j].z) < 12) {
          closeToStar = true;
          break;
        }
      }
      if (!closeToStar) starTrees.push(cand);
    }

    // 圣诞节庆暖色调灯珠色板：暖琥珀金 45% / 柔暖白 20% / 温暖莓红 15% / 冰蓝 10% / 松翠绿 10%
    const cAmber = new THREE.Color('#ffcf70');
    const cWarmWhite = new THREE.Color('#fff1d2');
    const cCrimson = new THREE.Color('#ff4f5e');
    const cIceBlue = new THREE.Color('#78d5ff');
    const cEmerald = new THREE.Color('#62e69c');
    const cStarHalo = new THREE.Color('#ffe8a6');
    const paletteCycle: THREE.Color[] = [
      cAmber,
      cWarmWhite,
      cAmber,
      cCrimson,
      cAmber,
      cEmerald,
      cWarmWhite,
      cAmber,
      cIceBlue,
      cAmber,
      cCrimson,
      cWarmWhite,
      cAmber,
      cAmber,
      cEmerald,
      cAmber,
      cWarmWhite,
      cIceBlue,
      cAmber,
      cCrimson,
    ];

    interface SpruceBulbData {
      x: number;
      y: number;
      z: number;
      color: THREE.Color;
      size: number;
      phase: number;
      speed: number;
      haloBoost: number;
      treeX: number;
      treeZ: number;
      swayAmp: number;
      treeRot: number;
    }

    const bulbs: SpruceBulbData[] = [];
    for (let ti = 0; ti < selected.length; ti++) {
      const tree = selected[ti];
      const count = Math.round(36 + THREE.MathUtils.clamp((tree.scale - 0.85) / 0.65, 0, 1) * 12);
      const turns = 5.2 + (ti % 3) * 0.45;
      const startAngle = tree.rot + ti * 1.17;
      const heightSpan = tree.topY - tree.baseY;
      const paletteOffset = (ti * 7) % paletteCycle.length;

      for (let b = 0; b < count; b++) {
        const t = b / Math.max(1, count - 1);
        // 指数 0.84 让宽大下层树冠多分布灯珠、纤细顶梢收紧，视觉间距更均匀自然
        const f = THREE.MathUtils.clamp(
          0.08 + Math.pow(Math.max(1e-4, t), 0.84) * 0.82 + Math.sin(b * 2.3 + ti) * 0.007,
          0.06,
          0.92,
        );
        const theta = startAngle + t * Math.PI * 2 * turns;
        const skirtBoost = f < 0.22 ? 0.92 + (f / 0.22) * 0.14 : 1.06;
        const taper = Math.pow(Math.max(1e-4, 1 - f * 0.9), 0.78);
        const baseTilt = THREE.MathUtils.lerp(1.38, 0.52, f);

        // 略微贴合于外层枝梢轮廓外侧（绝不埋入树干内部），呈现真实缠绕松枝的暖光彩灯
        const boughReach = tree.maxRadius * skirtBoost * taper * 0.89;
        const rLocal = Math.max(
          0.24,
          0.12 * (1 - f * 0.85) + boughReach * Math.sin(baseTilt) * 1.03 + Math.sin(b * 3.7 + ti) * 0.055,
        );
        const yLocal =
          tree.baseY +
          f * heightSpan +
          boughReach * (Math.cos(baseTilt) * 0.36 - tree.droop * Math.sin(baseTilt) * 0.38);

        const hNorm = THREE.MathUtils.clamp(Math.max(0, yLocal) / 9.5, 0, 1.25);
        const swayAmp = hNorm * hNorm * tree.scale;

        const wx = tree.x + Math.sin(theta) * rLocal * tree.scale;
        const wy = tree.y - tree.sinkDepth + yLocal * tree.scale;
        const wz = tree.z + Math.cos(theta) * rLocal * tree.scale;

        const col = paletteCycle[(b + paletteOffset) % paletteCycle.length];
        bulbs.push({
          x: wx,
          y: wy,
          z: wz,
          color: col,
          size: (0.31 + ((b * 13 + ti * 5) % 5) * 0.025) * Math.min(1.18, 0.88 + tree.scale * 0.2),
          phase: b * 0.73 + ti * 2.41,
          speed: 1.35 + ((b * 17 + ti * 11) % 7) * 0.18,
          haloBoost: 1.0,
          treeX: tree.x,
          treeZ: tree.z,
          swayAmp,
          treeRot: tree.rot,
        });
      }
    }

    // 为 7 颗迷你树顶星各附带 1 个柔和暖金光晕（复用同一 InstancedMesh，0 额外 Draw Call！）
    for (let si = 0; si < starTrees.length; si++) {
      const tree = starTrees[si];
      const topLocalY = tree.topY + 0.48;
      const hNorm = THREE.MathUtils.clamp(topLocalY / 9.5, 0, 1.25);
      bulbs.push({
        x: tree.x,
        y: tree.y - tree.sinkDepth + topLocalY * tree.scale,
        z: tree.z,
        color: cStarHalo,
        size: 0.72 * Math.min(1.15, 0.85 + tree.scale * 0.22),
        phase: si * 1.93,
        speed: 1.05,
        haloBoost: 0.86,
        treeX: tree.x,
        treeZ: tree.z,
        swayAmp: hNorm * hNorm * tree.scale,
        treeRot: tree.rot,
      });
    }

    // ==================== Draw Call #1: 全场景云杉圣诞彩灯单一 InstancedMesh ====================
    const quadGeo = new THREE.PlaneGeometry(1, 1);
    const bulbCount = bulbs.length;
    const bulbColors = new Float32Array(bulbCount * 3);
    const bulbParams = new Float32Array(bulbCount * 4);
    const bulbSway = new Float32Array(bulbCount * 4);

    const bulbMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: this.timeUniform,
        uBoost: this.spruceLightsBoostUniform,
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.FrontSide,
      blending: THREE.AdditiveBlending,
      fog: false,
      vertexShader: /* glsl */ `
        attribute vec3 aBulbColor;
        attribute vec4 aBulbParams; // x=size, y=phase, z=speed, w=haloBoost
        attribute vec4 aTreeSway;   // x=treeX, y=treeZ, z=swayAmp, w=treeRot

        uniform float uTime;

        varying vec2 vUv;
        varying vec3 vColor;
        varying float vTwinkle;
        varying float vFade;

        void main() {
          vUv = uv;
          vColor = aBulbColor;

          // 与 enhanceWindFoliageMaterial 保持一致的柔和枝梢微风摆动
          float gustPhase = uTime * 1.12 + aTreeSway.x * 0.085 + aTreeSway.y * 0.068;
          float localDx = sin(gustPhase) * 0.105 * aTreeSway.z;
          float localDz = cos(gustPhase * 0.86 + 1.15) * 0.082 * aTreeSway.z;
          float cR = cos(aTreeSway.w);
          float sR = sin(aTreeSway.w);
          vec3 worldCenter = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          worldCenter.x += localDx * cR + localDz * sR;
          worldCenter.z += -localDx * sR + localDz * cR;

          vec4 mvCenter = viewMatrix * vec4(worldCenter, 1.0);
          float viewDist = -mvCenter.z;
          float camDist = length(mvCenter.xyz);

          if (viewDist < 0.6 || camDist < 0.8 || camDist > 170.0) {
            vTwinkle = 0.0;
            vFade = 0.0;
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          float twA = 0.64 + 0.36 * sin(uTime * aBulbParams.z + aBulbParams.y);
          float twB = 0.84 + 0.16 * cos(uTime * (aBulbParams.z * 0.53) + aBulbParams.y * 1.73);
          vTwinkle = twA * twB * aBulbParams.w;

          // 远距柔和最小角尺寸兜底 + 近距最大角尺寸钳制（贴近冷杉时杜绝数十盏灯珠叠出全屏过绘制！）
          float rawDiam = max(aBulbParams.x, camDist * 0.0102) * (0.90 + 0.16 * twA);
          float maxAngularDiam = camDist * (aBulbParams.w < 0.95 ? 0.12 : 0.055);
          float worldDiam = min(rawDiam, maxAngularDiam);
          mvCenter.xy += position.xy * worldDiam;
          gl_Position = projectionMatrix * mvCenter;

          float nearFade = smoothstep(0.8, 2.4, camDist);
          float farFade = 1.0 - smoothstep(95.0, 165.0, camDist);
          vFade = nearFade * farFade;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uBoost;

        varying vec2 vUv;
        varying vec3 vColor;
        varying float vTwinkle;
        varying float vFade;

        void main() {
          vec2 uv = clamp(vUv, 0.0, 1.0);
          vec2 d = uv * 2.0 - 1.0;
          float r2 = dot(d, d);
          float circleMask = 1.0 - smoothstep(0.75, 1.0, r2);
          float r = sqrt(clamp(r2, 1e-4, 1.0));
          float core = exp(-r2 * 16.0);
          float body = exp(-r2 * 4.4) * 0.58;
          float halo = pow(max(1e-4, 1.0 - r), 2.3) * 0.30;

          float intensity = clamp((core + body + halo) * circleMask * vTwinkle * vFade * uBoost, 0.0, 1.0);

          vec3 hotCore = mix(vColor, vec3(1.0, 0.97, 0.90), 0.72);
          vec3 col = mix(vColor, hotCore, clamp(core, 0.0, 1.0));
          // AdditiveBlending 下 alpha=0 零开销混合，无 discard 管线停顿
          gl_FragColor = vec4(clamp(col * (0.95 + core * 0.75), 0.0, 2.2), intensity);
        }
      `,
    });

    const bulbsInst = new THREE.InstancedMesh(quadGeo, bulbMat, bulbCount);
    const m = new THREE.Matrix4();
    for (let i = 0; i < bulbCount; i++) {
      const b = bulbs[i];
      m.makeTranslation(b.x, b.y, b.z);
      bulbsInst.setMatrixAt(i, m);
      bulbColors[i * 3] = b.color.r;
      bulbColors[i * 3 + 1] = b.color.g;
      bulbColors[i * 3 + 2] = b.color.b;
      bulbParams[i * 4] = b.size;
      bulbParams[i * 4 + 1] = b.phase;
      bulbParams[i * 4 + 2] = b.speed;
      bulbParams[i * 4 + 3] = b.haloBoost;
      bulbSway[i * 4] = b.treeX;
      bulbSway[i * 4 + 1] = b.treeZ;
      bulbSway[i * 4 + 2] = b.swayAmp;
      bulbSway[i * 4 + 3] = b.treeRot;
    }
    quadGeo.setAttribute('aBulbColor', new THREE.InstancedBufferAttribute(bulbColors, 3));
    quadGeo.setAttribute('aBulbParams', new THREE.InstancedBufferAttribute(bulbParams, 4));
    quadGeo.setAttribute('aTreeSway', new THREE.InstancedBufferAttribute(bulbSway, 4));
    bulbsInst.instanceMatrix.needsUpdate = true;
    bulbsInst.frustumCulled = false;
    bulbsInst.castShadow = false;
    bulbsInst.receiveShadow = false;
    bulbsInst.userData.skipGTAO = true;
    this.group.add(bulbsInst);

    // ==================== Draw Call #2: 7 颗精选冷杉迷你暖金树顶星单一 InstancedMesh ====================
    if (starTrees.length > 0) {
      const starGeo = buildMiniatureStarGeometry(0.36, 0.145, 0.085);
      const starMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(1.26, 1.04, 0.58),
      });
      const starsInst = new THREE.InstancedMesh(starGeo, starMat, starTrees.length);
      const dummy = new THREE.Object3D();
      for (let i = 0; i < starTrees.length; i++) {
        const tree = starTrees[i];
        dummy.position.set(tree.x, tree.y - tree.sinkDepth + (tree.topY + 0.48) * tree.scale, tree.z);
        dummy.rotation.set(0, tree.rot + i * 0.7, 0);
        dummy.scale.setScalar(tree.scale * 0.88);
        dummy.updateMatrix();
        starsInst.setMatrixAt(i, dummy.matrix);
      }
      starsInst.instanceMatrix.needsUpdate = true;
      starsInst.computeBoundingSphere();
      starsInst.castShadow = false;
      starsInst.receiveShadow = false;
      starsInst.userData.skipGTAO = true;
      this.group.add(starsInst);
    }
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
    // 注意：绝不在 update 中切换 cabinFireLight.castShadow！保持永久 false 杜绝卡顿
    this.syncLakeReflector(playerPos);
    if (!this.compileForceVisible) {
      this.syncCullGroups(playerPos);
    }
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
