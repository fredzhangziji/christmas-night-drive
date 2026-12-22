import * as THREE from 'three';
import type { LandmarkDef, SurfaceType } from '../types';

export const WORLD_SIZE = 440;
export const WORLD_PLAYABLE_RADIUS = 178;

export const LAKE_CENTER = { x: 0, z: -18 } as const;
export const LAKE_RX = 52;
export const LAKE_RZ = 37;

// 森林暖炉木屋精确几何常量（室内外通行、碰撞与音频共用）
export const CABIN_POS = {
  x: -96,
  z: -66,
  width: 9.2,
  depth: 8.2,
  doorHalfWidth: 1.35,
  floorHeightOffset: 0.24,
};

// 冰湖极光木栈桥（从西岸向东伸入冰湖）
export const PIER_BOUNDS = {
  minX: -56,
  maxX: -30,
  centerZ: -12,
  halfWidth: 2.35,
  deckY: 0.72,
};

// 车辆出生点（圣诞树广场东侧公路，车头面向圣诞树广场）
export const CAR_SPAWN = {
  x: 27,
  z: 61,
  heading: -Math.PI * 0.56, // 面向西偏北，透过挡风玻璃第一眼望见广场圣诞树与雪夜公路
};

export const LANDMARK_DEFS: LandmarkDef[] = [
  {
    id: 'square',
    name: '圣诞树广场',
    shortName: '圣诞广场',
    icon: '🎄',
    x: 0,
    z: 62,
    radius: 22,
    subtitle: '巨型雪松与满镇琥珀灯火',
    blessing: '愿今夜圣诞树上的每一盏暖灯，都照亮你新一年的归途。',
  },
  {
    id: 'campfire',
    name: '林间雪夜篝火',
    shortName: '篝火营地',
    icon: '🔥',
    x: 92,
    z: 10,
    radius: 17,
    subtitle: '柴火噼啪作响，松林里最暖的一隅',
    blessing: '大雪落在松枝上，而炉火与笑声都恰逢其时。',
  },
  {
    id: 'pier',
    name: '冰湖极光栈桥',
    shortName: '冰湖栈桥',
    icon: '🌉',
    x: -35,
    z: -12,
    radius: 14,
    subtitle: '步入冰湖中央，看极光与雪影倒映',
    blessing: '世界安静下来的时候，连雪花飘落冰面都有回声。',
    walkPreferred: true,
  },
  {
    id: 'summit',
    name: '雪山星空观景台',
    shortName: '山顶观景台',
    icon: '🏔️',
    x: 12,
    z: -128,
    radius: 20,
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
    radius: 14,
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
 * 确定性雪谷高度场：确保地形、道路、建筑、树木、车辆和行人共享同一高度基准
 */
export function getTerrainHeight(x: number, z: number): number {
  // 1) 基础缓坡丘陵
  let h = 2.6 + fbm(x * 0.011, z * 0.011) * 3.1 + fbm(x * 0.028 + 4.3, z * 0.028 - 2.1) * 0.85;

  // 2) 北侧雪山抬升（通往观景台，平缓爬坡）
  const summitDist = Math.hypot((x - 12) * 0.9, z + 128);
  const northMountain = 16.5 * (1 - smoothstep(14, 96, summitDist));
  h += northMountain;

  // 观景台顶部平地压平，便于停车和散步赏景
  const summitFlat = 1 - smoothstep(12, 24, Math.hypot(x - 12, z + 128));
  h = THREE.MathUtils.lerp(h, 17.8, summitFlat);

  // 3) 圣诞树广场平地（南岸中心）
  const squareFlat = 1 - smoothstep(22, 42, Math.hypot(x - 0, z - 62));
  h = THREE.MathUtils.lerp(h, 1.9, squareFlat);

  // 4) 篝火营地平地（东岸林间）
  const campFlat = 1 - smoothstep(12, 24, Math.hypot(x - 92, z - 10));
  h = THREE.MathUtils.lerp(h, 3.0, campFlat);

  // 5) 森林暖炉小屋平地（西北松林）
  const cabinFlat = 1 - smoothstep(11, 23, Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z));
  h = THREE.MathUtils.lerp(h, 4.6, cabinFlat);

  // 6) 冰湖盆地与缓坡入湖通道（南岸/东南岸尤为平缓，开车可直接溜进冰湖）
  const lakeD = lakeNormalizedDist(x, z);
  const lakeBlend = smoothstep(0.95, 1.38, lakeD);
  h *= lakeBlend;

  // 7) 远山边界环抱（半径 > 158m 起平滑抬升为群山，封住视野边缘）
  const radial = Math.hypot(x, z);
  const rimT = smoothstep(158, 224, radial);
  if (rimT > 0) {
    const ridgeNoise = 0.65 + 0.35 * (valueNoise(x * 0.025, z * 0.025) + 0.5 * valueNoise(x * 0.06, z * 0.06));
    h += rimT * rimT * 42 * ridgeNoise;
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
    const shoreBlend = smoothstep(PIER_BOUNDS.minX, PIER_BOUNDS.minX + 3.2, x);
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

  // 环湖圣诞主干道（闭合曲线）
  const mainPoints = [
    [0, 82],      // 广场南环
    [38, 74],     // 广场东口
    [76, 46],     // 东南松林弯
    [82, 10],     // 篝火营地西侧
    [84, -30],    // 东岸光廊拱门入口
    [70, -64],    // 东北湖岸（森林灯廊段）
    [32, -74],    // 北岸分叉口（通往雪山观景台）
    [-22, -72],   // 西北湖岸
    [-68, -56],   // 暖炉小屋支路分叉
    [-76, -12],   // 冰湖栈桥岸边停车区
    [-68, 36],    // 西南雪坡弯
    [-38, 72],    // 广场西口
  ].map(([x, z]) => new THREE.Vector3(x, getTerrainHeight(x, z), z));

  const mainLoop = new THREE.CatmullRomCurve3(mainPoints, true, 'catmullrom', 0.45);

  // 盘山支路：从北岸分叉口平滑 S 弯登上雪山观景台
  const summitPoints = [
    [32, -74],
    [52, -88],
    [56, -108],
    [40, -122],
    [22, -128],
    [12, -128],
  ].map(([x, z]) => new THREE.Vector3(x, getTerrainHeight(x, z), z));
  const summitBranch = new THREE.CatmullRomCurve3(summitPoints, false, 'catmullrom', 0.45);

  // 暖炉小屋短支路（从主路拐到小屋门前空地）
  const cabinPoints = [
    [-68, -56],
    [-82, -56],
    [-94, -56],
  ].map(([x, z]) => new THREE.Vector3(x, getTerrainHeight(x, z), z));
  const cabinSpur = new THREE.CatmullRomCurve3(cabinPoints, false, 'catmullrom', 0.45);

  const mainLoopSamples = sampleCurve(mainLoop, 220);
  const summitSamples = sampleCurve(summitBranch, 72);
  const cabinSpurSamples = sampleCurve(cabinSpur, 26);
  const samples = [...mainLoopSamples, ...summitSamples, ...cabinSpurSamples];

  // 空间网格加速最近道路距离查询（避免每帧遍历 300 个点）
  const cellSize = 18;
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
  if (roadDist < 4.9) {
    return 'road';
  }
  // 广场区域路面
  if (Math.hypot(x, z - 62) < 20) {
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

    // 圆形碰撞体（大树、圣诞树、帐篷、石头、路灯柱等）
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
