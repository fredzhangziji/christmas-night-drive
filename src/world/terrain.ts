import * as THREE from 'three';
import type { LandmarkDef, SurfaceType } from '../types';

export const WORLD_SIZE = 280;
export const WORLD_PLAYABLE_RADIUS = 112;

export const LAKE_CENTER = { x: 0, z: -12 } as const;
export const LAKE_RX = 33;
export const LAKE_RZ = 24;

export const SQUARE_POS = { x: 0, z: 38 } as const;
export const CAMPFIRE_POS = { x: 56, z: 6 } as const;
export const SUMMIT_POS = { x: 8, z: -80 } as const;

// 森林暖炉木屋精确几何常量（室内外通行、碰撞与音频共用）
export const CABIN_POS = {
  x: -58,
  z: -42,
  width: 9.2,
  depth: 8.2,
  doorHalfWidth: 1.35,
  floorHeightOffset: 0.24,
};

// 冰湖极光木栈桥（从西岸向东伸入冰湖）
export const PIER_BOUNDS = {
  minX: -36,
  maxX: -19,
  centerZ: -8,
  halfWidth: 2.25,
  deckY: 0.72,
};

// 车辆出生点（圣诞广场东侧入口，车头正对节庆欢迎木拱门与广场圣诞巨树）
export const CAR_SPAWN = {
  x: 18,
  z: 37,
  heading: -Math.PI * 0.54,
};

// 圣诞广场核心互动点单源常量
export const SURPRISE_GIFT_POS = { x: 4.2, z: 33.8 } as const;
export const GIFT_PICKUP_POS = { x: -4.4, z: 33.6 } as const;
export const TREE_SWITCH_POS = { x: 3.6, z: 38.4 } as const;

export const LANDMARK_DEFS: LandmarkDef[] = [
  {
    id: 'square',
    name: '圣诞树广场',
    shortName: '圣诞广场',
    icon: '🎄',
    x: SQUARE_POS.x,
    z: SQUARE_POS.z,
    radius: 18,
    subtitle: '巨型雪松、圣诞集市与满镇琥珀灯火',
    blessing: '愿今夜圣诞树上的每一盏暖灯，都照亮你新一年的归途。',
  },
  {
    id: 'campfire',
    name: '林间雪夜篝火',
    shortName: '篝火营地',
    icon: '🔥',
    x: CAMPFIRE_POS.x,
    z: CAMPFIRE_POS.z,
    radius: 14,
    subtitle: '柴火噼啪作响，松林里最暖的一隅',
    blessing: '大雪落在松枝上，而炉火与笑声都恰逢其时。',
  },
  {
    id: 'pier',
    name: '冰湖极光栈桥',
    shortName: '冰湖栈桥',
    icon: '🌉',
    x: -22,
    z: PIER_BOUNDS.centerZ,
    radius: 12,
    subtitle: '步入冰湖中央，看极光与雪影倒映',
    blessing: '世界安静下来的时候，连雪花飘落冰面都有回声。',
    walkPreferred: true,
  },
  {
    id: 'summit',
    name: '雪山星空观景台',
    shortName: '山顶观景台',
    icon: '🏔️',
    x: SUMMIT_POS.x,
    z: SUMMIT_POS.z,
    radius: 16,
    subtitle: '俯瞰整座圣诞灯火山谷',
    blessing: '翻过积雪盘山弯道，整片圣诞星夜都在你脚下闪光。',
  },
  {
    id: 'cabin',
    name: '森林暖炉小屋',
    shortName: '暖炉小屋',
    icon: '🏠',
    x: CABIN_POS.x,
    z: CABIN_POS.z,
    radius: 13,
    subtitle: '推门入室，守壁炉看窗外大雪',
    blessing: '外面风雪再大，总有一扇暖黄的窗和一炉热火为你留着。',
    walkPreferred: true,
  },
];

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function hash2D(x: number, z: number): number {
  const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function valueNoise(x: number, z: number): number {
  const xi = Math.floor(x);
  const zi = Math.floor(z);
  const xf = x - xi;
  const zf = z - zi;
  const u = xf * xf * (3 - 2 * xf);
  const v = zf * zf * (3 - 2 * zf);

  const a = hash2D(xi, zi);
  const b = hash2D(xi + 1, zi);
  const c = hash2D(xi, zi + 1);
  const d = hash2D(xi + 1, zi + 1);

  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm(x: number, z: number): number {
  let value = 0;
  let amp = 0.5;
  let freq = 1;
  for (let i = 0; i < 3; i++) {
    value += amp * (valueNoise(x * freq, z * freq) * 2 - 1);
    freq *= 2.05;
    amp *= 0.48;
  }
  return value;
}

export function lakeNormalizedDist(x: number, z: number): number {
  const dx = (x - LAKE_CENTER.x) / LAKE_RX;
  const dz = (z - LAKE_CENTER.z) / LAKE_RZ;
  return Math.sqrt(dx * dx + dz * dz);
}

export function isOnFrozenLake(x: number, z: number): boolean {
  return lakeNormalizedDist(x, z) < 0.96;
}

export function isOnPier(x: number, z: number): boolean {
  return (
    x >= PIER_BOUNDS.minX &&
    x <= PIER_BOUNDS.maxX &&
    Math.abs(z - PIER_BOUNDS.centerZ) <= PIER_BOUNDS.halfWidth
  );
}

export function isInsideCabin(x: number, z: number): boolean {
  const hw = CABIN_POS.width * 0.5 - 0.35;
  const hd = CABIN_POS.depth * 0.5 - 0.35;
  return Math.abs(x - CABIN_POS.x) < hw && Math.abs(z - CABIN_POS.z) < hd;
}

export function isNearCabinPorch(x: number, z: number): boolean {
  const dx = x - CABIN_POS.x;
  const dz = z - (CABIN_POS.z + CABIN_POS.depth * 0.5 + 1.4);
  return Math.abs(dx) < 3.6 && Math.abs(dz) < 2.2;
}

/**
 * 确定性 280m 紧凑北欧圣诞雪谷高度场：确保地形、道路、建筑、树木、车辆和行人共享同一高度基准
 */
export function getTerrainHeight(x: number, z: number): number {
  // 1) 基础紧凑丘陵起伏
  let h = 2.4 + fbm(x * 0.015, z * 0.015) * 2.5 + fbm(x * 0.036 + 4.3, z * 0.036 - 2.1) * 0.72;

  // 2) 北侧雪山抬升（以 SUMMIT_POS 为峰顶平缓爬坡）
  const summitDist = Math.hypot((x - SUMMIT_POS.x) * 0.9, z - SUMMIT_POS.z);
  const northMountain = 14.5 * (1 - smoothstep(12, 62, summitDist));
  h += northMountain;

  // 观景台顶部平地压平，便于停车和散步俯瞰灯火山谷
  const summitFlat = 1 - smoothstep(10, 20, Math.hypot(x - SUMMIT_POS.x, z - SUMMIT_POS.z));
  h = THREE.MathUtils.lerp(h, 15.8, summitFlat);

  // 3) 圣诞树广场平地（南岸中心，紧密拥抱集市与木屋群）
  const squareFlat = 1 - smoothstep(18, 30, Math.hypot(x - SQUARE_POS.x, z - SQUARE_POS.z));
  h = THREE.MathUtils.lerp(h, 1.9, squareFlat);

  // 4) 篝火营地平地（东岸松林空地）
  const campFlat = 1 - smoothstep(10, 18, Math.hypot(x - CAMPFIRE_POS.x, z - CAMPFIRE_POS.z));
  h = THREE.MathUtils.lerp(h, 2.8, campFlat);

  // 5) 森林暖炉小屋平地（西北松林缓台）
  const cabinFlat = 1 - smoothstep(10, 19, Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z));
  h = THREE.MathUtils.lerp(h, 4.2, cabinFlat);

  // 6) 冰湖盆地与缓坡入湖通道（南岸开阔平缓，开车可直接溜进冰湖）
  const lakeD = lakeNormalizedDist(x, z);
  const lakeBlend = smoothstep(0.95, 1.36, lakeD);
  h *= lakeBlend;

  // 7) 高山碗状群峰环抱（半径 92..136m 拔起至 ~38m，将整座 280m 圣诞村庄温柔环抱在雪山盆地中）
  const radial = Math.hypot(x, z);
  const rimT = smoothstep(92, 136, radial);
  if (rimT > 0) {
    const ridgeNoise =
      0.65 + 0.35 * (valueNoise(x * 0.032, z * 0.032) + 0.5 * valueNoise(x * 0.075, z * 0.075));
    h += rimT * rimT * 38 * ridgeNoise;
  }

  return h;
}

/**
 * 供玩家步行使用的地面高度（包含冰湖栈桥桥面、木屋室内抬高木地板）
 */
export function getWalkGroundHeight(x: number, z: number): number {
  const baseH = getTerrainHeight(x, z);

  // 冰湖栈桥（从西岸缓步走上木栈桥）
  if (isOnPier(x, z)) {
    const shoreBlend = smoothstep(PIER_BOUNDS.minX, PIER_BOUNDS.minX + 3.0, x);
    return Math.max(baseH, THREE.MathUtils.lerp(baseH, PIER_BOUNDS.deckY, shoreBlend));
  }

  // 暖炉木屋室内与门廊地板
  if (isInsideCabin(x, z) || isNearCabinPorch(x, z)) {
    const cabinBase = getTerrainHeight(CABIN_POS.x, CABIN_POS.z);
    return cabinBase + CABIN_POS.floorHeightOffset;
  }

  return baseH;
}

export interface RoadSample {
  x: number;
  z: number;
  y: number;
  tx: number;
  tz: number;
}

export interface RoadNetwork {
  mainLoop: THREE.CatmullRomCurve3;
  summitBranch: THREE.CatmullRomCurve3;
  cabinSpur: THREE.CatmullRomCurve3;
  samples: RoadSample[];
  mainLoopSamples: RoadSample[];
  summitSamples: RoadSample[];
  cabinSpurSamples: RoadSample[];
  distanceToRoad: (x: number, z: number) => number;
}

let cachedRoadNetwork: RoadNetwork | null = null;

function sampleCurve(curve: THREE.CatmullRomCurve3, segments: number): RoadSample[] {
  const arr: RoadSample[] = [];
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const p = curve.getPointAt(t);
    const tan = curve.getTangentAt(t);
    const len = Math.hypot(tan.x, tan.z) || 1;
    arr.push({
      x: p.x,
      z: p.z,
      y: getTerrainHeight(p.x, p.z),
      tx: tan.x / len,
      tz: tan.z / len,
    });
  }
  return arr;
}

export function getRoadNetwork(): RoadNetwork {
  if (cachedRoadNetwork) return cachedRoadNetwork;

  // 紧凑环湖圣诞主干道（闭合曲线，紧密串联 5 大地标）
  const mainPoints = [
    [0, 54],      // 广场南环
    [24, 48],     // 广场东南弯
    [46, 28],     // 东南松林弯
    [49, 6],      // 篝火营地西侧
    [51, -18],    // 东岸林道
    [43, -40],    // 东北湖岸
    [20, -47],    // 北岸分叉口（通往雪山观景台）
    [-14, -46],   // 西北湖岸
    [-42, -35],   // 暖炉小屋支路分叉
    [-47, -8],    // 冰湖栈桥岸边停车区
    [-42, 22],    // 西南雪坡弯
    [-24, 46],    // 广场西南口
  ].map(([x, z]) => new THREE.Vector3(x, getTerrainHeight(x, z), z));

  const mainLoop = new THREE.CatmullRomCurve3(mainPoints, true, 'catmullrom', 0.45);

  // 盘山支路：从北岸分叉口平滑 S 弯登上雪山观景台
  const summitPoints = [
    [20, -47],
    [33, -55],
    [35, -67],
    [25, -76],
    [14, -80],
    [8, -80],
  ].map(([x, z]) => new THREE.Vector3(x, getTerrainHeight(x, z), z));
  const summitBranch = new THREE.CatmullRomCurve3(summitPoints, false, 'catmullrom', 0.45);

  // 暖炉小屋短支路（从主路拐到小屋门前空地）
  const cabinPoints = [
    [-42, -35],
    [-50, -35],
    [-57, -35],
  ].map(([x, z]) => new THREE.Vector3(x, getTerrainHeight(x, z), z));
  const cabinSpur = new THREE.CatmullRomCurve3(cabinPoints, false, 'catmullrom', 0.45);

  const mainLoopSamples = sampleCurve(mainLoop, 200);
  const summitSamples = sampleCurve(summitBranch, 64);
  const cabinSpurSamples = sampleCurve(cabinSpur, 22);
  const samples = [...mainLoopSamples, ...summitSamples, ...cabinSpurSamples];

  // 空间网格加速最近道路距离查询（避免每帧遍历数百个点）
  const cellSize = 14;
  const grid = new Map<string, RoadSample[]>();
  for (const s of samples) {
    const cx = Math.floor(s.x / cellSize);
    const cz = Math.floor(s.z / cellSize);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const key = `${cx + dx},${cz + dz}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(s);
      }
    }
  }

  const distanceToRoad = (x: number, z: number): number => {
    const cx = Math.floor(x / cellSize);
    const cz = Math.floor(z / cellSize);
    const bucket = grid.get(`${cx},${cz}`);
    if (!bucket) return 999;
    let minSq = 999999;
    for (let i = 0; i < bucket.length; i++) {
      const dx = x - bucket[i].x;
      const dz = z - bucket[i].z;
      const d2 = dx * dx + dz * dz;
      if (d2 < minSq) minSq = d2;
    }
    return Math.sqrt(minSq);
  };

  cachedRoadNetwork = {
    mainLoop,
    summitBranch,
    cabinSpur,
    samples,
    mainLoopSamples,
    summitSamples,
    cabinSpurSamples,
    distanceToRoad,
  };
  return cachedRoadNetwork;
}

export function getSurfaceType(x: number, z: number, isWalking: boolean): SurfaceType {
  if (isWalking && (isOnPier(x, z) || isInsideCabin(x, z) || isNearCabinPorch(x, z))) {
    return 'wood';
  }
  if (isOnFrozenLake(x, z)) {
    return 'ice';
  }
  const roadDist = getRoadNetwork().distanceToRoad(x, z);
  if (roadDist < 4.5) {
    return 'road';
  }
  // 广场区域路面
  if (Math.hypot(x - SQUARE_POS.x, z - SQUARE_POS.z) < 16.5) {
    return 'road';
  }
  return 'snow';
}

export interface CircleCollider {
  x: number;
  z: number;
  radius: number;
  blocksCar: boolean;
  blocksWalker: boolean;
}

export interface BoxCollider {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  blocksCar: boolean;
  blocksWalker: boolean;
}

export class CollisionWorld {
  circles: CircleCollider[] = [];
  boxes: BoxCollider[] = [];

  addCircle(x: number, z: number, radius: number, blocksCar = true, blocksWalker = true): void {
    this.circles.push({ x, z, radius, blocksCar, blocksWalker });
  }

  addBox(
    cx: number,
    cz: number,
    width: number,
    depth: number,
    blocksCar = true,
    blocksWalker = true,
  ): void {
    this.boxes.push({
      minX: cx - width * 0.5,
      maxX: cx + width * 0.5,
      minZ: cz - depth * 0.5,
      maxZ: cz + depth * 0.5,
      blocksCar,
      blocksWalker,
    });
  }

  resolve(
    x: number,
    z: number,
    entityRadius: number,
    isCar: boolean,
  ): { x: number; z: number; hit: boolean } {
    let rx = x;
    let rz = z;
    let hit = false;

    // 圆形碰撞体（大树、圣诞树、摊位、石头、路灯柱等）
    for (let i = 0; i < this.circles.length; i++) {
      const c = this.circles[i];
      if (isCar ? !c.blocksCar : !c.blocksWalker) continue;
      const dx = rx - c.x;
      const dz = rz - c.z;
      const minDist = entityRadius + c.radius;
      const distSq = dx * dx + dz * dz;
      if (distSq < minDist * minDist) {
        const dist = Math.sqrt(distSq) || 0.001;
        const push = minDist - dist;
        rx += (dx / dist) * push;
        rz += (dz / dist) * push;
        hit = true;
      }
    }

    // 矩形碰撞体（木屋外墙、可步入小屋的分段墙体等）
    for (let i = 0; i < this.boxes.length; i++) {
      const b = this.boxes[i];
      if (isCar ? !b.blocksCar : !b.blocksWalker) continue;
      const closestX = Math.max(b.minX, Math.min(rx, b.maxX));
      const closestZ = Math.max(b.minZ, Math.min(rz, b.maxZ));
      const dx = rx - closestX;
      const dz = rz - closestZ;
      const distSq = dx * dx + dz * dz;
      if (distSq < entityRadius * entityRadius) {
        if (distSq > 1e-6) {
          const dist = Math.sqrt(distSq);
          const push = entityRadius - dist;
          rx += (dx / dist) * push;
          rz += (dz / dist) * push;
        } else {
          // 实体中心落入箱内，推向最近边
          const dLeft = Math.abs(rx - b.minX);
          const dRight = Math.abs(b.maxX - rx);
          const dTop = Math.abs(rz - b.minZ);
          const dBottom = Math.abs(b.maxZ - rz);
          const m = Math.min(dLeft, dRight, dTop, dBottom);
          if (m === dLeft) rx = b.minX - entityRadius;
          else if (m === dRight) rx = b.maxX + entityRadius;
          else if (m === dTop) rz = b.minZ - entityRadius;
          else rz = b.maxZ + entityRadius;
        }
        hit = true;
      }
    }

    // 世界山谷软边界
    const radial = Math.hypot(rx, rz);
    if (radial > WORLD_PLAYABLE_RADIUS) {
      const scale = WORLD_PLAYABLE_RADIUS / radial;
      rx *= scale;
      rz *= scale;
      hit = true;
    }

    return { x: rx, z: rz, hit };
  }
}
