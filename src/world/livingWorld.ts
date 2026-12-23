import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  CAMPFIRE_POS,
  CAR_SPAWN,
  GIFT_PICKUP_POS,
  SQUARE_POS,
  SURPRISE_GIFT_POS,
  getRoadNetwork,
  getTerrainHeight,
  isOnFrozenLake,
  lakeNormalizedDist,
} from './terrain';
import { HOUSE_DOORS } from './town';
import type { DynamicLightPool, VirtualPointLight } from './lightPool';
import { createContactShadowTexture, createGlowTexture, createSoftMistTexture } from './textures';

const CULL_DIST_SQ = 85 * 85;
const PASSING_CAR_WHEEL_RADIUS = 0.37;
const PASSING_CAR_LANE_OFFSET = 1.85;

/**
 * 将几何体规范化为非索引、无 UV 的纯 BufferGeometry（用于纯色/发光合并网格）
 */
function toPlainGeo(raw: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  raw.dispose();
  if (g.attributes.uv) g.deleteAttribute('uv');
  if (g.attributes.uv2) g.deleteAttribute('uv2');
  if (g.attributes.color) g.deleteAttribute('color');
  if (!g.attributes.normal) g.computeVertexNormals();
  return g;
}

/**
 * 沿平滑 3D 样条曲线生成自然变径、无扭转的有机雕塑管体（用于驯鹿躯干四肢、脖颈与分叉鹿角）
 * 支持可选横纵椭圆压扁（scaleN / scaleB）与首尾自动封闭收口。
 */
function createSculptedTube(
  points: [number, number, number][],
  radii: number[],
  tubularSegs: number,
  radialSegs: number,
  options?: {
    capStart?: boolean;
    capEnd?: boolean;
    ovalX?: number;
    ovalY?: number;
  },
): THREE.BufferGeometry {
  const vecs = points.map(([x, y, z]) => new THREE.Vector3(x, y, z));
  const curve = new THREE.CatmullRomCurve3(vecs, false, 'centripetal', 0.5);
  const capStart = options?.capStart ?? true;
  const capEnd = options?.capEnd ?? true;
  const ovalX = options?.ovalX ?? 1.0;
  const ovalY = options?.ovalY ?? 1.0;

  const sampleRadius = (t: number): number => {
    if (radii.length === 1) return radii[0];
    const scaled = THREE.MathUtils.clamp(t, 0, 1) * (radii.length - 1);
    const i0 = Math.floor(scaled);
    const i1 = Math.min(radii.length - 1, i0 + 1);
    const frac = scaled - i0;
    const s = frac * frac * (3 - 2 * frac);
    return THREE.MathUtils.lerp(radii[i0], radii[i1], s);
  };

  const centers: THREE.Vector3[] = [];
  const tangents: THREE.Vector3[] = [];
  const normals: THREE.Vector3[] = [];
  const binormals: THREE.Vector3[] = [];

  for (let i = 0; i <= tubularSegs; i++) {
    const t = i / tubularSegs;
    centers.push(curve.getPointAt(t));
    tangents.push(curve.getTangentAt(t).normalize());
  }

  // 初始参考法向：优先对齐世界 +X（横向）与正交纵向，确保椭圆截面朝向稳定且零翻转
  const initRef = Math.abs(tangents[0].x) < 0.88 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1);
  const n0 = new THREE.Vector3().copy(initRef).addScaledVector(tangents[0], -initRef.dot(tangents[0])).normalize();
  const b0 = new THREE.Vector3().crossVectors(tangents[0], n0).normalize();
  normals.push(n0);
  binormals.push(b0);

  const stepQuat = new THREE.Quaternion();
  for (let i = 1; i <= tubularSegs; i++) {
    stepQuat.setFromUnitVectors(tangents[i - 1], tangents[i]);
    const ni = normals[i - 1].clone().applyQuaternion(stepQuat);
    ni.addScaledVector(tangents[i], -ni.dot(tangents[i])).normalize();
    const bi = new THREE.Vector3().crossVectors(tangents[i], ni).normalize();
    normals.push(ni);
    binormals.push(bi);
  }

  const positions: number[] = [];
  const indices: number[] = [];
  const ringStride = radialSegs + 1;

  for (let i = 0; i <= tubularSegs; i++) {
    const t = i / tubularSegs;
    const r = Math.max(0.001, sampleRadius(t));
    const c = centers[i];
    const n = normals[i];
    const b = binormals[i];
    for (let j = 0; j <= radialSegs; j++) {
      const ang = (j / radialSegs) * Math.PI * 2;
      const ca = Math.cos(ang) * r * ovalX;
      const sa = Math.sin(ang) * r * ovalY;
      positions.push(c.x + n.x * ca + b.x * sa, c.y + n.y * ca + b.y * sa, c.z + n.z * ca + b.z * sa);
    }
  }

  for (let i = 0; i < tubularSegs; i++) {
    const row0 = i * ringStride;
    const row1 = (i + 1) * ringStride;
    for (let j = 0; j < radialSegs; j++) {
      const a = row0 + j;
      const b = row0 + j + 1;
      const c = row1 + j + 1;
      const d = row1 + j;
      // (b - a) x (d - a) = (+dAngle) x (+T) = +N（严格朝外法向）
      indices.push(a, b, d, b, c, d);
    }
  }

  if (capStart) {
    const centerIdx = positions.length / 3;
    const c0 = centers[0];
    const t0 = tangents[0];
    const capBulge = Math.min(0.015, radii[0] * 0.35);
    positions.push(c0.x - t0.x * capBulge, c0.y - t0.y * capBulge, c0.z - t0.z * capBulge);
    for (let j = 0; j < radialSegs; j++) {
      indices.push(centerIdx, j + 1, j);
    }
  }

  if (capEnd) {
    const centerIdx = positions.length / 3;
    const cN = centers[tubularSegs];
    const tN = tangents[tubularSegs];
    const lastRow = tubularSegs * ringStride;
    const capBulge = Math.min(0.014, radii[radii.length - 1] * 0.4);
    positions.push(cN.x + tN.x * capBulge, cN.y + tN.y * capBulge, cN.z + tN.z * capBulge);
    for (let j = 0; j < radialSegs; j++) {
      indices.push(centerIdx, lastRow + j, lastRow + j + 1);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * 将几何体规范化为非索引、无 UV、带顶点色的 BufferGeometry，确保 mergeGeometries 零属性冲突
 */
function toColoredGeo(
  raw: THREE.BufferGeometry,
  hexColor: number,
  shadeFn?: (x: number, y: number, z: number, base: THREE.Color) => void,
): THREE.BufferGeometry {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  raw.dispose();
  if (g.attributes.uv) g.deleteAttribute('uv');
  if (g.attributes.uv2) g.deleteAttribute('uv2');
  if (!g.attributes.normal) g.computeVertexNormals();

  const pos = g.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const c = new THREE.Color(hexColor);
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    tmp.copy(c);
    if (shadeFn) {
      shadeFn(pos.getX(i), pos.getY(i), pos.getZ(i), tmp);
    }
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return g;
}

function mergeStrict(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(geos, false);
  for (const g of geos) g.dispose();
  if (!merged) {
    throw new Error('LivingWorld: failed to merge BufferGeometries');
  }
  merged.computeBoundingSphere();
  merged.computeBoundingBox();
  return merged;
}

/**
 * 柔和汽车前照灯路面光晕贴图（零额外光源成本，营造雪夜对向车灯掠过松林的电影氛围）
 */
function createHeadlightPoolTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 128, 128);
    // 车灯近端明亮、向前渐远扩散的双束融合光带
    const g = ctx.createRadialGradient(64, 96, 4, 64, 64, 62);
    g.addColorStop(0, 'rgba(255, 236, 194, 0.56)');
    g.addColorStop(0.45, 'rgba(255, 214, 152, 0.22)');
    g.addColorStop(1, 'rgba(255, 198, 128, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

interface ReindeerInstance {
  x: number;
  y: number;
  z: number;
  baseYaw: number;
  scale: number;
  antlerScale: number;
  phase: number;
  cycleLen: number;
  neckPitch: number;
  neckYaw: number;
  noseWorld: THREE.Vector3;
  visible: boolean;
}

interface BreathPuff {
  reindeerIndex: number;
  age: number;
  life: number;
  origin: THREE.Vector3;
  vel: THREE.Vector3;
}

interface WindowSilhouetteSlot {
  wx: number;
  wy: number;
  wz: number;
  rotY: number;
  scale: number;
  phase: number;
  swayAmp: number;
}

interface CarolerSlot {
  x: number;
  y: number;
  z: number;
  rotY: number;
  scale: number;
  phase: number;
  cloakTint: THREE.Color;
}

/**
 * 圣诞村庄动态生态氛围系统（严格控制全类 Draw Calls <= 15，支持 85m 距离剔除）：
 * 1) 5 只林缘食草北欧驯鹿（有机雕塑体型 + 曲线鹿角 + 呼吸/低头啃雪/转耳 + 寒夜呼气白雾）
 * 2) 广场北欧木屋窗内温暖人物剪影（轻柔晃动，赋予小镇有人烟的温馨感）
 * 3) 圣诞广场 5 人圣诗合唱团（披冬袍捧烛光歌本，随旋律微摆 + 共享暖光）
 * 4) 环湖主干道远景巡航冬夜轿车（双暖大灯 + 双红尾灯 + 22m 主动礼让玩家绝不穿模碰撞）
 */
export class LivingWorld {
  readonly group = new THREE.Group();

  // 1) 驯鹿群（5 Draw Calls: body + head + antlers + shadows + breathPoints）
  private reindeer: ReindeerInstance[] = [];
  private reindeerBodyMesh!: THREE.InstancedMesh;
  private reindeerHeadMesh!: THREE.InstancedMesh;
  private reindeerAntlerMesh!: THREE.InstancedMesh;
  private reindeerShadowMesh!: THREE.InstancedMesh;
  private breathPoints!: THREE.Points;
  private breathPositions!: Float32Array;
  private breathPuffs: BreathPuff[] = [];

  // 2) 木屋窗内人物剪影（1 Draw Call）
  private silhouettes: WindowSilhouetteSlot[] = [];
  private silhouetteMesh!: THREE.InstancedMesh;
  private readonly squareCenter = new THREE.Vector2(SQUARE_POS.x, SQUARE_POS.z);

  // 3) 广场圣诞合唱团（3 Draw Calls: bodies + books/candles + shared glow sprite）
  private carolers: CarolerSlot[] = [];
  private carolersGroup = new THREE.Group();
  private carolerBodyMesh!: THREE.InstancedMesh;
  private carolerCandleMesh!: THREE.InstancedMesh;
  private carolerFillLight!: THREE.PointLight | VirtualPointLight;
  private lightPool?: DynamicLightPool;
  private readonly carolersCenter = new THREE.Vector2(SQUARE_POS.x - 5.2, SQUARE_POS.z - 2.6);

  // 4) 环湖巡航北欧冬季豪华旅行 SUV（Volvo V90 Cross Country 雕塑体 + 车顶滑雪箱 + 4 旋转多辐轮毂 + 近距防眩光晕）
  private passingCarGroup = new THREE.Group();
  private passingCarTaillightMat!: THREE.MeshStandardMaterial;
  private passingCarHlGlow!: THREE.Sprite;
  private passingCarWheels: THREE.Mesh[] = [];
  private mainLoop!: THREE.CatmullRomCurve3;
  private mainLoopLength = 520;
  private carCurveT = 0.52;
  private carSpeed = 9.6;
  private readonly carWorldPos = new THREE.Vector3();

  // 复用的临时变换对象，避免每帧 GC
  private readonly tmpObj = new THREE.Object3D();
  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpVecB = new THREE.Vector3();
  private readonly tmpQuatA = new THREE.Quaternion();
  private readonly tmpQuatB = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);

  private readonly warmGlowTex = createGlowTexture('#ffdf9e', '#ff9633');
  private readonly softMistTex = createSoftMistTexture();
  private readonly contactShadowTex = createContactShadowTexture();

  constructor(scene: THREE.Scene, lightPool?: DynamicLightPool) {
    this.lightPool = lightPool;
    this.buildReindeerHerd();
    this.buildCabinWindowSilhouettes();
    this.buildSquareCarolers();
    this.buildPassingWinterCar();

    scene.add(this.group);
  }

  // ==================== 1. 5 只北欧林缘驯鹿群 ====================

  private buildReindeerBodyGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const sableBackHex = 0x523928;
    const tawnyFlankHex = 0x7e5b42;
    const warmCreamHex = 0xd7cbb8;
    const lowerLegHex = 0x463123;
    const hoofHex = 0x1a1513;
    const tmpSable = new THREE.Color(sableBackHex);
    const tmpCream = new THREE.Color(warmCreamHex);
    const tmpTawny = new THREE.Color(tawnyFlankHex);
    const tmpDarkLeg = new THREE.Color(lowerLegHex);

    const shadeCoat = (x: number, y: number, z: number, col: THREE.Color) => {
      // 柔和自然冬毛色带：脊背深貂栗 -> 体侧暖棕 -> 胸领/腹下/臀缘羽化奶灰白（绝无生硬色块边界）
      const backRidge =
        THREE.MathUtils.smoothstep(y, 1.06, 1.28) *
        (1 - THREE.MathUtils.smoothstep(Math.abs(x), 0.1, 0.24));
      col.lerp(tmpSable, backRidge * 0.65);

      const bellyT = THREE.MathUtils.smoothstep(0.92 - y, 0.0, 0.24);
      // 柔和羽化的北欧驯鹿冬季胸领与浅颈肩毛带
      const chestManeT =
        THREE.MathUtils.smoothstep(z, 0.16, 0.56) *
        THREE.MathUtils.smoothstep(1.24 - y, 0.0, 0.44);
      const rumpPatchT =
        THREE.MathUtils.smoothstep(-0.48 - z, 0.0, 0.18) *
        THREE.MathUtils.smoothstep(1.16 - y, 0.0, 0.26) *
        (1 - THREE.MathUtils.smoothstep(Math.abs(x), 0.08, 0.21));
      const creamBlend = Math.min(0.92, Math.max(bellyT * 0.72, chestManeT * 0.78, rumpPatchT * 0.85));
      col.lerp(tmpCream, creamBlend);

      const furNoise = Math.sin(x * 24 + z * 13) * Math.cos(y * 20 - z * 15) * 0.028;
      col.offsetHSL(0, 0, furNoise);
    };

    // 1) 高精度一体化有机雕塑驯鹿躯干（30 站平滑样条插值 + 24 径向段，修长优雅北欧鹿体态）
    const rawSpine: [number, number][] = [
      [0.004, -0.66],
      [0.088, -0.61],
      [0.175, -0.53],
      [0.228, -0.42], // 圆润后臀
      [0.232, -0.28],
      [0.208, -0.13], // 优雅收束侧腰
      [0.218, 0.04],
      [0.238, 0.2],   // 匀称胸廓
      [0.244, 0.34],  // 肩胛与冬季绒毛胸领
      [0.21, 0.47],   // 优雅收束胸前（告别过圆鸽胸）
      [0.138, 0.56],
      [0.004, 0.61],
    ];
    const spineCurve = new THREE.SplineCurve(rawSpine.map(([r, z]) => new THREE.Vector2(r, z)));
    const lathePts = spineCurve.getPoints(30);
    for (const p of lathePts) {
      if (p.x < 0.002) p.x = 0.002;
    }
    const torso = new THREE.LatheGeometry(lathePts, 24);
    torso.rotateX(Math.PI / 2);

    const tPos = torso.attributes.position;
    for (let i = 0; i < tPos.count; i++) {
      let x = tPos.getX(i);
      let y = tPos.getY(i);
      const z = tPos.getZ(i);

      // 鹿科胸腔竖深、下胸骨柔和收束的卵圆解剖截面
      x *= 0.8;
      const lowerNarrow = y < 0 ? 1 - THREE.MathUtils.smoothstep(-y, 0.04, 0.26) * 0.18 : 1.0;
      x *= lowerNarrow;
      y *= 1.08;

      const dWithers = (z - 0.29) / 0.25;
      const dFlank = (z + 0.17) / 0.22;
      const dCroup = (z + 0.41) / 0.22;
      const dBrisket = (z - 0.3) / 0.24;
      const withers = Math.exp(-dWithers * dWithers);
      const flankTuck = Math.exp(-dFlank * dFlank);
      const croup = Math.exp(-dCroup * dCroup);
      const brisket = Math.exp(-dBrisket * dBrisket);

      if (y > 0) {
        y += withers * 0.042 + croup * 0.02;
      } else {
        y += flankTuck * 0.068 - brisket * 0.032;
      }
      x *= 1 + withers * 0.04 + croup * 0.075 - flankTuck * 0.045;

      tPos.setXYZ(i, x, y + 1.0, z);
    }
    tPos.needsUpdate = true;
    torso.computeVertexNormals();
    parts.push(toColoredGeo(torso, tawnyFlankHex, shadeCoat));

    // 2) 自然融入肩颈交界的柔和冬季胸领过渡（低头啃雪与抬头张望脊线皆浑然顺滑！）
    const shoulderBlend = new THREE.SphereGeometry(0.195, 16, 12);
    shoulderBlend.scale(0.84, 1.04, 1.08);
    shoulderBlend.translate(0, 1.06, 0.39);
    parts.push(toColoredGeo(shoulderBlend, tawnyFlankHex, shadeCoat));

    // 3) 蓬松短白鹿尾（微垂带背部暗栗毛带）
    const tail = createSculptedTube(
      [
        [0, 1.04, -0.61],
        [0, 0.98, -0.7],
        [0, 0.89, -0.74],
      ],
      [0.064, 0.054, 0.016],
      8,
      10,
      { ovalX: 0.86, ovalY: 1.0 },
    );
    parts.push(
      toColoredGeo(tail, 0xe4ddd1, (_x, y, _z, col) => {
        const topStreak = THREE.MathUtils.smoothstep(y, 0.99, 1.07);
        col.lerp(tmpSable, topStreak * 0.55);
      }),
    );

    // 4) 四条优雅流线解剖学雕塑鹿腿（肩肌/大腿自然无缝融入躯干，柔和鹿科飞节折角 + 宽阔雪地偶蹄）
    const buildHoofAndDewclaw = (hx: number, hz: number, yawBias: number) => {
      for (const toe of [-1, 1]) {
        const claw = new THREE.CylinderGeometry(0.019, 0.026, 0.072, 8);
        claw.scale(0.84, 1.0, 1.38);
        claw.rotateX(0.14);
        claw.rotateY(yawBias + toe * 0.1);
        claw.translate(hx + toe * 0.016, 0.036, hz + 0.012);
        parts.push(toColoredGeo(claw, hoofHex));
      }
      const coronet = new THREE.CylinderGeometry(0.024, 0.031, 0.038, 10);
      coronet.translate(hx, 0.076, hz - 0.002);
      parts.push(toColoredGeo(coronet, 0xd0c5b3));
      const dew = new THREE.SphereGeometry(0.013, 6, 5);
      dew.scale(1.1, 0.85, 1.2);
      dew.translate(hx, 0.102, hz - 0.026);
      parts.push(toColoredGeo(dew, hoofHex));
    };

    const shadeLeg = (x: number, y: number, z: number, col: THREE.Color) => {
      const upperBlend = THREE.MathUtils.smoothstep(y, 0.52, 0.94);
      col.copy(tmpDarkLeg).lerp(tmpTawny, upperBlend);
      // 大腿与肩根顶缘与躯干侧腹色自然衔接
      const shinDark = THREE.MathUtils.smoothstep(0.42 - y, 0.0, 0.28);
      col.multiplyScalar(1 - shinDark * 0.14);
      const innerCream =
        THREE.MathUtils.smoothstep(0.12 - Math.abs(x), 0, 0.08) *
        THREE.MathUtils.smoothstep(y, 0.62, 0.92);
      col.lerp(tmpCream, innerCream * 0.35);
      const frontCream =
        THREE.MathUtils.smoothstep(z, 0.32, 0.45) *
        THREE.MathUtils.smoothstep(y, 0.78, 0.98);
      col.lerp(tmpCream, frontCream * 0.28);
    };

    // 前左/前右腿（肩根收束深嵌胸廓零端盖外露，柔和自然错步站姿）
    const frontLegs: { x: number; zShift: number; stride: number }[] = [
      { x: -0.136, zShift: 0.025, stride: 0.045 },
      { x: 0.136, zShift: -0.025, stride: -0.035 },
    ];
    for (const fl of frontLegs) {
      const s = fl.x < 0 ? -1 : 1;
      const zBase = 0.3 + fl.zShift;
      const footZ = zBase + 0.03 + fl.stride;
      const legGeo = createSculptedTube(
        [
          [fl.x * 0.62, 1.04, zBase - 0.01],                     // 顶端收细深嵌胸廓内侧，绝不露端盖
          [fl.x * 0.88, 0.9, zBase - 0.015],                     // 饱满肩臂肌
          [fl.x * 0.98, 0.72, zBase - 0.035],                    // 肘部微收
          [fl.x * 0.98, 0.46, zBase + 0.005 + fl.stride * 0.45], // 腕关节（前膝）
          [fl.x * 0.96, 0.14, footZ - 0.024],                    // 球节
          [fl.x * 0.96, 0.068, footZ],                           // 蹄冠
        ],
        [0.062, 0.088, 0.056, 0.035, 0.024, 0.026],
        20,
        12,
        { ovalX: 0.85, ovalY: 1.08, capStart: true, capEnd: false },
      );
      parts.push(toColoredGeo(legGeo, tawnyFlankHex, shadeLeg));
      buildHoofAndDewclaw(fl.x * 0.96, footZ, s * 0.05);
    }

    // 后左/后右腿（大腿根收束深嵌后臀内侧零台阶端盖，自然舒展的鹿科飞节折角！）
    const hindLegs: { x: number; zShift: number; stride: number }[] = [
      { x: -0.142, zShift: -0.015, stride: -0.025 },
      { x: 0.142, zShift: 0.025, stride: 0.035 },
    ];
    for (const hl of hindLegs) {
      const s = hl.x < 0 ? -1 : 1;
      const zHip = -0.36 + hl.zShift;
      const footZ = zHip - 0.055 + hl.stride;
      const legGeo = createSculptedTube(
        [
          [hl.x * 0.58, 1.04, zHip + 0.02],                     // 顶端收细深嵌后臀中心，彻底杜绝髋部端盖外露！
          [hl.x * 0.88, 0.9, zHip + 0.015],                     // 饱满股部肌肉与臀廓浑然一体
          [hl.x * 0.98, 0.72, zHip + 0.038],                    // 柔和前弓膝部（Stifle）
          [hl.x * 0.98, 0.46, zHip - 0.085 + hl.stride * 0.4],  // 优雅自然飞节微折（Hock）
          [hl.x * 0.96, 0.14, footZ - 0.022],                   // 球节
          [hl.x * 0.96, 0.068, footZ],                          // 蹄冠
        ],
        [0.068, 0.104, 0.066, 0.037, 0.024, 0.026],
        22,
        12,
        { ovalX: 0.84, ovalY: 1.12, capStart: true, capEnd: false },
      );
      parts.push(toColoredGeo(legGeo, tawnyFlankHex, shadeLeg));
      buildHoofAndDewclaw(hl.x * 0.96, footZ, s * 0.06);
    }

    return mergeStrict(parts);
  }

  /**
   * 以颈根 (0, 1.1, 0.38) 为枢轴原点雕塑优雅 S 弯长颈、柔顺冬毛喉鬃、写实驯鹿首吻、温润黑眸与微凹双耳
   */
  private buildReindeerHeadGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const sableHex = 0x523928;
    const coatHex = 0x7b5840;
    const muzzleHex = 0xb9aa98;
    const maneHex = 0xd2c6b3;
    const innerEarHex = 0xcbb6a0;
    const noseHex = 0x171210;

    // 1) 优雅微向前昂的自然 S 弧肌肉脖颈（根部紧贴枢轴深嵌肩隆，低头啃雪脊线顺滑无凸起！）
    const neck = createSculptedTube(
      [
        [0, -0.04, -0.05],
        [0, 0.08, 0.04],
        [0, 0.25, 0.17],
        [0, 0.43, 0.28],
      ],
      [0.152, 0.128, 0.102, 0.088],
      18,
      14,
      { ovalX: 0.84, ovalY: 1.12 },
    );
    parts.push(
      toColoredGeo(neck, coatHex, (x, y, z, col) => {
        const backDark = THREE.MathUtils.smoothstep(y * 0.62 - z, -0.02, 0.18);
        col.lerp(new THREE.Color(sableHex), backDark * 0.48);
        // 柔和过渡的温暖灰奶白颈前冬毛（绝不生硬发白）
        const frontCream =
          THREE.MathUtils.smoothstep(z - y * 0.42, 0.0, 0.18) *
          (1 - THREE.MathUtils.smoothstep(Math.abs(x), 0.06, 0.15) * 0.65);
        col.lerp(new THREE.Color(maneHex), frontCream * 0.72);
        const fur = Math.sin(x * 26 + y * 22) * 0.022;
        col.offsetHSL(0, 0, fur);
      }),
    );

    // 柔和垂坠的冬季喉鬃毛垂（自然贴合喉下弧线，无缝融入下颌与前胸）
    const throatMane = createSculptedTube(
      [
        [0, -0.07, 0.04],
        [0, 0.06, 0.17],
        [0, 0.22, 0.25],
        [0, 0.37, 0.3],
      ],
      [0.092, 0.082, 0.056, 0.036],
      12,
      10,
      { ovalX: 0.82, ovalY: 0.96 },
    );
    parts.push(
      toColoredGeo(throatMane, maneHex, (_x, y, _z, col) => {
        const topBlend = THREE.MathUtils.smoothstep(y, 0.26, 0.38);
        col.lerp(new THREE.Color(coatHex), topBlend * 0.42);
      }),
    );

    // 2) 真实北欧驯鹿头部比例：饱满温和颅顶 + 匀称柔顺微弓鼻梁 + 圆润绒毛鹿吻
    const headProfile = createSculptedTube(
      [
        [0, 0.455, 0.22], // 后枕骨无缝承接颈顶
        [0, 0.484, 0.31], // 宽润额颅
        [0, 0.452, 0.41], // 温和微弓鼻梁
        [0, 0.41, 0.51],  // 匀称中段吻部
        [0, 0.382, 0.585], // 圆润绒毛唇吻
      ],
      [0.096, 0.112, 0.086, 0.068, 0.058],
      18,
      14,
      { ovalX: 0.9, ovalY: 1.02 },
    );
    parts.push(
      toColoredGeo(headProfile, coatHex, (x, y, z, col) => {
        const crownDark =
          THREE.MathUtils.smoothstep(y, 0.47, 0.56) *
          THREE.MathUtils.smoothstep(0.48 - z, 0, 0.22);
        col.lerp(new THREE.Color(sableHex), crownDark * 0.55);
        const bridgeDark =
          THREE.MathUtils.smoothstep(z, 0.36, 0.53) *
          THREE.MathUtils.smoothstep(y, 0.41, 0.48) *
          (1 - THREE.MathUtils.smoothstep(Math.abs(x), 0.03, 0.07));
        col.lerp(new THREE.Color(sableHex), bridgeDark * 0.35);
        // 驯鹿标志性绒毛浅灰白唇吻与下颌
        const muzzleT = THREE.MathUtils.smoothstep(z, 0.48, 0.59);
        col.lerp(new THREE.Color(muzzleHex), muzzleT * 0.72);
        const chinCream =
          THREE.MathUtils.smoothstep(0.41 - y, 0, 0.07) *
          THREE.MathUtils.smoothstep(z, 0.36, 0.56);
        col.lerp(new THREE.Color(maneHex), chinCream * 0.58);
      }),
    );

    // 3) 湿润黑亮宽润鼻头（紧贴绒吻前端）
    const nose = new THREE.SphereGeometry(0.044, 10, 8);
    nose.scale(1.12, 0.84, 0.82);
    nose.translate(0, 0.384, 0.606);
    parts.push(toColoredGeo(nose, noseHex));

    // 4) 柔和贴合颅侧的深邃黑眸与微凹叶形双耳（外毛深栗 + 内耳廓暖浅绒，零眉毛鼓包）
    for (const side of [-1, 1]) {
      const eyeSocket = new THREE.SphereGeometry(0.025, 8, 7);
      eyeSocket.scale(0.7, 0.9, 1.05);
      eyeSocket.translate(side * 0.084, 0.474, 0.382);
      parts.push(toColoredGeo(eyeSocket, 0x261b15));

      const eye = new THREE.SphereGeometry(0.021, 9, 8);
      eye.translate(side * 0.09, 0.474, 0.386);
      parts.push(toColoredGeo(eye, 0x0a0a0f));

      // 微凹警觉尖耳：饱满外耳壳 + 内耳廓微凹弧面，360° 自然立体
      const earOuter = new THREE.SphereGeometry(0.056, 12, 9);
      const ep = earOuter.attributes.position;
      for (let i = 0; i < ep.count; i++) {
        let ex = ep.getX(i);
        let ey = ep.getY(i);
        let ez = ep.getZ(i);
        const tipT = THREE.MathUtils.clamp((ey + 0.056) / 0.112, 0, 1);
        const taper = Math.sin(tipT * Math.PI * 0.88 + 0.12) * (1 - tipT * 0.35);
        ex *= 0.72 * (0.45 + 0.65 * taper);
        ey *= 1.62;
        const cup =
          ez > 0
            ? -0.015 * Math.sin(tipT * Math.PI) * (1 - Math.min(1, Math.abs(ex) / 0.035))
            : 0;
        ez = ez * 0.42 + cup;
        ep.setXYZ(i, ex, ey, ez);
      }
      ep.needsUpdate = true;
      earOuter.computeVertexNormals();
      earOuter.rotateZ(-side * 0.72);
      earOuter.rotateY(side * 0.32);
      earOuter.rotateX(-0.18);
      earOuter.translate(side * 0.118, 0.545, 0.225);
      parts.push(
        toColoredGeo(earOuter, 0x624532, (x, y, z, col) => {
          const frontFace = THREE.MathUtils.smoothstep(z, 0.22, 0.255);
          const midEar =
            THREE.MathUtils.smoothstep(y, 0.52, 0.58) *
            (1 - THREE.MathUtils.smoothstep(Math.abs(x), 0.14, 0.19));
          col.lerp(new THREE.Color(innerEarHex), frontFace * midEar * 0.85);
        }),
      );
    }

    return mergeStrict(parts);
  }

  /**
   * 以颅顶角基 (0, 0.555, 0.275) 为本地原点的宏伟曲线分叉北欧驯鹿角
   * 包含角基珠环、C 弧主干、标志性前探分叉眉叉（Brow Tine）、中段副叉与优雅上冠多叉，由暖栗渐变为象牙骨色
   */
  private buildReindeerAntlerGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const baseChestnut = new THREE.Color(0x886b52);
    const midWarmBone = new THREE.Color(0xcab99f);
    const tipIvory = new THREE.Color(0xe8decb);
    const ox = 0;
    const oy = 0.555;
    const oz = 0.275;

    const shadeAntler = (_x: number, y: number, z: number, col: THREE.Color) => {
      const h = THREE.MathUtils.clamp((y + Math.max(0, z) * 0.45) / 0.78, 0, 1);
      if (h < 0.45) {
        col.copy(baseChestnut).lerp(midWarmBone, h / 0.45);
      } else {
        col.copy(midWarmBone).lerp(tipIvory, (h - 0.45) / 0.55);
      }
    };

    const addBranch = (pts: [number, number, number][], radii: number[], segs: number) => {
      const localPts = pts.map(([x, y, z]): [number, number, number] => [x - ox, y - oy, z - oz]);
      const geo = createSculptedTube(localPts, radii, segs, 7, { capStart: true, capEnd: true });
      parts.push(toColoredGeo(geo, 0xd8cbb4, shadeAntler));
    };

    for (const s of [-1, 1]) {
      // 额骨角基小珠环（Pedicle burr）
      const burr = new THREE.TorusGeometry(0.024, 0.008, 6, 10);
      burr.rotateX(Math.PI / 2 - 0.25);
      burr.rotateZ(-s * 0.25);
      burr.translate(s * 0.052, 0.01, 0);
      parts.push(toColoredGeo(burr, 0x765b45));

      // 主角干：自额顶向后外扬再优美向前上方收出修长琴弓 C 弧
      addBranch(
        [
          [s * 0.05, 0.545, 0.275],
          [s * 0.145, 0.72, 0.15],
          [s * 0.285, 0.93, 0.145],
          [s * 0.295, 1.13, 0.29],
          [s * 0.215, 1.24, 0.47],
          [s * 0.145, 1.28, 0.56],
        ],
        [0.025, 0.021, 0.018, 0.015, 0.01, 0.0045],
        16,
      );

      // 驯鹿标志性前探眉叉（Brow Tine / 雪铲微掌叉，左右略带自然不对称感）
      const browReach = s > 0 ? 0.56 : 0.5;
      addBranch(
        [
          [s * 0.082, 0.61, 0.23],
          [s * 0.088, 0.665, 0.38],
          [s * 0.055, 0.705, browReach],
        ],
        [0.016, 0.013, 0.005],
        8,
      );
      if (s > 0) {
        addBranch(
          [
            [0.082, 0.675, 0.42],
            [0.032, 0.75, 0.51],
          ],
          [0.011, 0.0045],
          5,
        );
      }

      // 中段前伸副叉（Bez Tine）+ 副分叉
      addBranch(
        [
          [s * 0.215, 0.835, 0.15],
          [s * 0.245, 0.915, 0.31],
          [s * 0.195, 0.99, 0.455],
        ],
        [0.015, 0.011, 0.0045],
        8,
      );
      addBranch(
        [
          [s * 0.235, 0.905, 0.29],
          [s * 0.285, 1.01, 0.37],
        ],
        [0.01, 0.004],
        5,
      );

      // 后上端优雅三冠叉（Crown Forks）
      addBranch(
        [
          [s * 0.295, 1.01, 0.205],
          [s * 0.375, 1.15, 0.19],
          [s * 0.405, 1.24, 0.23],
        ],
        [0.013, 0.009, 0.004],
        7,
      );
      addBranch(
        [
          [s * 0.28, 1.115, 0.295],
          [s * 0.34, 1.255, 0.355],
          [s * 0.335, 1.32, 0.42],
        ],
        [0.012, 0.008, 0.004],
        7,
      );
      addBranch(
        [
          [s * 0.235, 1.205, 0.41],
          [s * 0.265, 1.315, 0.485],
        ],
        [0.01, 0.004],
        5,
      );
    }

    return mergeStrict(parts);
  }

  private buildReindeerHerd(): void {
    const net = getRoadNetwork();

    // 东岸篝火营地旁松林林缘 3 只 + 西南冰湖林间雪坡空地 2 只（紧凑 280m 坐标，全部避开道路与冰湖！）
    const rawSpots: { x: number; z: number; yaw: number; scale: number; antlerScale: number; phase: number; cycleLen: number }[] = [
      // 篝火营地东侧松林边缘（从篝火处望向松林即可清晰看见三只食草驯鹿）
      { x: CAMPFIRE_POS.x + 7.5, z: CAMPFIRE_POS.z - 4.0, yaw: -2.15, scale: 1.06, antlerScale: 1.12, phase: 0.4, cycleLen: 12.5 },
      { x: CAMPFIRE_POS.x + 9.8, z: CAMPFIRE_POS.z + 1.5, yaw: -1.45, scale: 0.94, antlerScale: 0.86, phase: 3.1, cycleLen: 14.2 },
      { x: CAMPFIRE_POS.x + 5.8, z: CAMPFIRE_POS.z - 8.5, yaw: -2.55, scale: 0.8, antlerScale: 0.64, phase: 5.7, cycleLen: 11.4 },
      // 西南林缘雪地空地（沿西南弯道或栈桥附近可见，同时避开 (-28.5, 16.5) 林畔木屋与道路/冰湖）
      { x: -35.5, z: 10.8, yaw: 0.85, scale: 1.04, antlerScale: 1.08, phase: 1.9, cycleLen: 13.6 },
      { x: -31.8, z: 7.4, yaw: 1.55, scale: 0.92, antlerScale: 0.82, phase: 4.6, cycleLen: 15.0 },
    ];

    for (const sp of rawSpots) {
      let rx = sp.x;
      let rz = sp.z;
      // 安全防线：确保远离道路与冰湖
      for (let attempt = 0; attempt < 3; attempt++) {
        if (net.distanceToRoad(rx, rz) < 7.2 || isOnFrozenLake(rx, rz) || lakeNormalizedDist(rx, rz) < 1.15) {
          rx += (Math.sign(rx) || 1) * 3.0;
          rz += (Math.sign(rz) || 1) * 1.8;
        } else {
          break;
        }
      }
      const ry = getTerrainHeight(rx, rz);
      this.reindeer.push({
        x: rx,
        y: ry,
        z: rz,
        baseYaw: sp.yaw,
        scale: sp.scale,
        antlerScale: sp.antlerScale,
        phase: sp.phase,
        cycleLen: sp.cycleLen,
        neckPitch: 0.1,
        neckYaw: 0,
        noseWorld: new THREE.Vector3(rx, ry + 1.4 * sp.scale, rz),
        visible: true,
      });
    }

    const count = this.reindeer.length;
    const bodyGeo = this.buildReindeerBodyGeometry();
    const headGeo = this.buildReindeerHeadGeometry();
    const antlerGeo = this.buildReindeerAntlerGeometry();

    const coatMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.02,
      envMapIntensity: 0.65,
    });
    const antlerMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.64,
      metalness: 0.05,
      envMapIntensity: 0.78,
    });

    this.reindeerBodyMesh = new THREE.InstancedMesh(bodyGeo, coatMat, count);
    this.reindeerHeadMesh = new THREE.InstancedMesh(headGeo, coatMat, count);
    this.reindeerAntlerMesh = new THREE.InstancedMesh(antlerGeo, antlerMat, count);
    this.reindeerBodyMesh.name = 'reindeer_body';
    this.reindeerHeadMesh.name = 'reindeer_head';
    this.reindeerAntlerMesh.name = 'reindeer_antlers';

    for (const m of [this.reindeerBodyMesh, this.reindeerHeadMesh, this.reindeerAntlerMesh]) {
      m.castShadow = true;
      m.receiveShadow = true;
      m.frustumCulled = false;
    }

    const shadowGeo = new THREE.PlaneGeometry(1.55, 2.05);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowMat = new THREE.MeshBasicMaterial({
      map: this.contactShadowTex,
      transparent: true,
      opacity: 0.56,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    this.reindeerShadowMesh = new THREE.InstancedMesh(shadowGeo, shadowMat, count);
    this.reindeerShadowMesh.frustumCulled = false;
    this.reindeerShadowMesh.userData.skipGTAO = true;

    // 静态初始化接触阴影位置
    const up = new THREE.Vector3(0, 1, 0);
    const slopeN = new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      const r = this.reindeer[i];
      const dhx = getTerrainHeight(r.x + 0.8, r.z) - getTerrainHeight(r.x - 0.8, r.z);
      const dhz = getTerrainHeight(r.x, r.z + 0.8) - getTerrainHeight(r.x, r.z - 0.8);
      slopeN.set(-dhx / 1.6, 1, -dhz / 1.6).normalize();
      this.tmpQuatA.setFromUnitVectors(up, slopeN);
      this.tmpQuatB.setFromAxisAngle(up, r.baseYaw);
      this.tmpObj.position.set(r.x, r.y + 0.05, r.z);
      this.tmpObj.quaternion.copy(this.tmpQuatA).multiply(this.tmpQuatB);
      this.tmpObj.scale.setScalar(r.scale);
      this.tmpObj.updateMatrix();
      this.reindeerShadowMesh.setMatrixAt(i, this.tmpObj.matrix);
    }
    this.reindeerShadowMesh.instanceMatrix.needsUpdate = true;

    // 寒夜驯鹿呼气白雾（单一 Points 渲染全部 5 只驯鹿的白气，每只 3 团循环飘散）
    const totalPuffs = count * 3;
    this.breathPositions = new Float32Array(totalPuffs * 3);
    for (let i = 0; i < totalPuffs; i++) {
      const ri = i % count;
      const life = 2.6 + (i % 3) * 0.45;
      this.breathPuffs.push({
        reindeerIndex: ri,
        age: (i / totalPuffs) * life,
        life,
        origin: this.reindeer[ri].noseWorld.clone(),
        vel: new THREE.Vector3(0, 0.24, 0),
      });
      this.breathPositions[i * 3] = this.reindeer[ri].x;
      this.breathPositions[i * 3 + 1] = -999;
      this.breathPositions[i * 3 + 2] = this.reindeer[ri].z;
    }

    const breathGeo = new THREE.BufferGeometry();
    breathGeo.setAttribute('position', new THREE.BufferAttribute(this.breathPositions, 3));
    const breathMat = new THREE.PointsMaterial({
      size: 0.42,
      map: this.softMistTex,
      color: 0xdceafb,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
    });
    this.breathPoints = new THREE.Points(breathGeo, breathMat);
    this.breathPoints.frustumCulled = false;
    this.breathPoints.userData.skipGTAO = true;

    this.group.add(
      this.reindeerBodyMesh,
      this.reindeerHeadMesh,
      this.reindeerAntlerMesh,
      this.reindeerShadowMesh,
      this.breathPoints,
    );
  }

  // ==================== 2. 广场木屋窗内人物剪影 ====================

  private buildSilhouetteGeometry(): THREE.BufferGeometry {
    // 柔和自然的人形上半身与圆头剪影（底部枢轴 y=0，便于腰部自然微摆）
    const shape = new THREE.Shape();
    // 躯干与圆润双肩
    shape.moveTo(-0.27, 0);
    shape.quadraticCurveTo(-0.26, 0.34, -0.22, 0.47);
    shape.quadraticCurveTo(-0.18, 0.56, -0.065, 0.59);
    // 颈部到头部轮廓
    shape.lineTo(-0.06, 0.64);
    shape.bezierCurveTo(-0.13, 0.68, -0.13, 0.85, 0, 0.86);
    shape.bezierCurveTo(0.13, 0.85, 0.13, 0.68, 0.06, 0.64);
    shape.lineTo(0.065, 0.59);
    // 右肩回到腰部
    shape.quadraticCurveTo(0.18, 0.56, 0.22, 0.47);
    shape.quadraticCurveTo(0.26, 0.34, 0.27, 0);
    shape.closePath();

    const geo = new THREE.ShapeGeometry(shape, 12);
    geo.computeVertexNormals();
    return geo;
  }

  private buildCabinWindowSilhouettes(): void {
    // 紧凑 280m 广场周边 5 座北欧木屋精确基准（与 town.ts SQUARE_HOUSES 一致），并按 HOUSE_DOORS 自动对齐
    const knownSquareHouses = [
      { x: -17.5, z: 25.5, rot: 0.92, scale: 0.92 },
      { x: -20.5, z: 37.5, rot: 1.54, scale: 0.9 },
      { x: 13.5, z: 22.5, rot: -0.68, scale: 0.92 },
      { x: 8.5, z: 62.8, rot: -2.96, scale: 0.94 },
      { x: -7.5, z: 62.5, rot: 2.86, scale: 0.9 },
    ];

    const matchedCenters = new Set<number>();
    const houseBases: { hx: number; hz: number; rotY: number; scale: number }[] = [];

    for (const door of HOUSE_DOORS) {
      let bestIdx = -1;
      let bestD2 = 49; // 7m 内精确匹配对应木屋中心与缩放
      for (let i = 0; i < knownSquareHouses.length; i++) {
        const kh = knownSquareHouses[i];
        const dx = door.x - kh.x;
        const dz = door.z - kh.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        matchedCenters.add(bestIdx);
        const kh = knownSquareHouses[bestIdx];
        houseBases.push({ hx: kh.x, hz: kh.z, rotY: kh.rot, scale: kh.scale });
      } else {
        const fallbackScale = 0.92;
        const doorstepLocalZ = 4.65 * fallbackScale;
        houseBases.push({
          hx: door.x - Math.sin(door.rotY) * doorstepLocalZ,
          hz: door.z - Math.cos(door.rotY) * doorstepLocalZ,
          rotY: door.rotY,
          scale: fallbackScale,
        });
      }
    }

    for (let i = 0; i < knownSquareHouses.length; i++) {
      if (!matchedCenters.has(i)) {
        const kh = knownSquareHouses[i];
        houseBases.push({ hx: kh.x, hz: kh.z, rotY: kh.rot, scale: kh.scale });
      }
    }

    // 在每座木屋正面的两扇暖光窗内（紧贴玻璃前 0.015m、深嵌在木窗棂后方）布置 1~2 个微晃剪影
    let idx = 0;
    for (const hb of houseBases) {
      const baseY = getTerrainHeight(hb.hx, hb.hz);
      const cosR = Math.cos(hb.rotY);
      const sinR = Math.sin(hb.rotY);

      const windowSideOffsets = [-2.02, 2.02];
      for (let wIdx = 0; wIdx < windowSideOffsets.length; wIdx++) {
        // 留出自然留白，避免每扇窗完全重复
        if (idx === 3 && wIdx === 1) continue;
        const lx = windowSideOffsets[wIdx] + (wIdx === 0 ? 0.14 : -0.12);
        const ly = 2.08;
        const lz = 3.05;

        const wx = hb.hx + (lx * cosR + lz * sinR) * hb.scale;
        const wz = hb.hz + (-lx * sinR + lz * cosR) * hb.scale;
        const wy = baseY + ly * hb.scale;

        this.silhouettes.push({
          wx,
          wy,
          wz,
          rotY: hb.rotY,
          scale: hb.scale * (wIdx === 0 ? 0.96 : 0.88),
          phase: idx * 1.7 + wIdx * 2.4,
          swayAmp: 0.055 + (wIdx % 2) * 0.025,
        });
      }
      idx++;
    }

    const silGeo = this.buildSilhouetteGeometry();
    const silMat = new THREE.MeshBasicMaterial({
      color: 0x1a0c06,
      transparent: true,
      opacity: 0.58,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    this.silhouetteMesh = new THREE.InstancedMesh(silGeo, silMat, this.silhouettes.length);
    this.silhouetteMesh.frustumCulled = false;
    this.silhouetteMesh.userData.skipGTAO = true;
    this.group.add(this.silhouetteMesh);
  }

  // ==================== 3. 圣诞广场 5 人圣诗合唱团 ====================

  private buildCarolerBodyGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    // 冬季披风大衣（使用白色基准顶点色，由 InstancedMesh instanceColor 染出深红/墨绿/藏青冬袍！）
    const coat = new THREE.CylinderGeometry(0.16, 0.34, 1.18, 12);
    coat.translate(0, 0.64, 0);
    parts.push(
      toColoredGeo(coat, 0xffffff, (_x, y, _z, col) => {
        // 下摆略深形成立体垂坠褶皱明暗
        const shade = THREE.MathUtils.lerp(0.68, 1.0, THREE.MathUtils.clamp(y / 1.2, 0, 1));
        col.multiplyScalar(shade);
      }),
    );

    // 披肩斗篷（柔和圆肩轮廓）
    const cape = new THREE.ConeGeometry(0.32, 0.44, 12);
    cape.translate(0, 1.14, 0);
    parts.push(toColoredGeo(cape, 0xe8e4de));

    // 厚实围巾领口
    const scarf = new THREE.TorusGeometry(0.145, 0.048, 7, 12);
    scarf.rotateX(Math.PI / 2);
    scarf.translate(0, 1.29, 0);
    parts.push(toColoredGeo(scarf, 0xd8c8b0));

    // 头部
    const head = new THREE.SphereGeometry(0.135, 10, 8);
    head.translate(0, 1.46, 0.01);
    parts.push(toColoredGeo(head, 0xcab09c));

    // 冬夜毛线帽/兜帽轮廓
    const beanie = new THREE.SphereGeometry(0.142, 10, 7, 0, Math.PI * 2, 0, Math.PI * 0.58);
    beanie.rotateX(-0.18);
    beanie.translate(0, 1.48, -0.01);
    parts.push(toColoredGeo(beanie, 0xd8d2ca));

    const pom = new THREE.SphereGeometry(0.04, 6, 6);
    pom.translate(0, 1.63, -0.04);
    parts.push(toColoredGeo(pom, 0xf2ece2));

    // 捧着歌本的前伸双臂
    for (const side of [-1, 1]) {
      const arm = new THREE.CylinderGeometry(0.052, 0.044, 0.44, 7);
      arm.rotateX(Math.PI * 0.36);
      arm.rotateZ(side * 0.24);
      arm.translate(side * 0.16, 1.06, 0.17);
      parts.push(toColoredGeo(arm, 0xeae6e0));
    }

    // 踩雪冬靴
    for (const side of [-1, 1]) {
      const boot = new THREE.CylinderGeometry(0.055, 0.068, 0.14, 7);
      boot.translate(side * 0.1, 0.07, 0.02);
      parts.push(toColoredGeo(boot, 0x26201d));
    }

    return mergeStrict(parts);
  }

  private buildCarolerCandleBookGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    // 打开的暖光圣诞颂歌本（左右两页呈 V 字夹角）
    const leftPage = new THREE.BoxGeometry(0.16, 0.018, 0.21);
    leftPage.rotateZ(0.28);
    leftPage.rotateX(-0.42);
    leftPage.translate(-0.072, 1.04, 0.36);
    parts.push(toColoredGeo(leftPage, 0xfff1d4));

    const rightPage = new THREE.BoxGeometry(0.16, 0.018, 0.21);
    rightPage.rotateZ(-0.28);
    rightPage.rotateX(-0.42);
    rightPage.translate(0.072, 1.04, 0.36);
    parts.push(toColoredGeo(rightPage, 0xfff1d4));

    // 手中温暖小烛芯与烛火珠
    const candleStick = new THREE.CylinderGeometry(0.014, 0.016, 0.11, 6);
    candleStick.translate(0, 1.08, 0.42);
    parts.push(toColoredGeo(candleStick, 0xf8ebd0));

    const flameOrb = new THREE.SphereGeometry(0.032, 7, 6);
    flameOrb.scale(0.85, 1.45, 0.85);
    flameOrb.translate(0, 1.17, 0.42);
    parts.push(toColoredGeo(flameOrb, 0xffd27a));

    return mergeStrict(parts);
  }

  private buildSquareCarolers(): void {
    const treeX = SQUARE_POS.x;
    const treeZ = SQUARE_POS.z;
    // 在 (SQUARE_POS.x - 5.2, SQUARE_POS.z - 2.6) 附近面向圣诞树围成温馨小弧，并与礼盒堆/神秘大礼盒保持充裕净空
    let arcCenterX = this.carolersCenter.x;
    let arcCenterZ = this.carolersCenter.y;
    if (Math.hypot(arcCenterX - GIFT_PICKUP_POS.x, arcCenterZ - GIFT_PICKUP_POS.z) < 2.6) {
      arcCenterX = SQUARE_POS.x - 5.7;
      arcCenterZ = SQUARE_POS.z - 1.4;
      this.carolersCenter.set(arcCenterX, arcCenterZ);
    }
    const baseAngle = Math.atan2(treeX - arcCenterX, treeZ - arcCenterZ);
    const tangentX = Math.cos(baseAngle);
    const tangentZ = -Math.sin(baseAngle);
    const fwdX = Math.sin(baseAngle);
    const fwdZ = Math.cos(baseAngle);

    const cloakPalette = [
      new THREE.Color(0x4a1d24), // 圣诞酒红大衣
      new THREE.Color(0x1f3530), // 松林墨绿斗篷
      new THREE.Color(0x212c42), // 午夜海军蓝呢大衣
      new THREE.Color(0x522e22), // 暖焦糖羊毛外套
      new THREE.Color(0x2d2438), // 深梅子冬袍
    ];
    const heights = [0.96, 1.05, 0.82, 1.02, 0.94]; // 含 1 位小个子童声合唱成员

    for (let i = 0; i < 5; i++) {
      const frac = i - 2; // -2 .. +2
      const lateral = frac * 0.72;
      const curveBack = -Math.abs(frac) * 0.22; // 面向圣诞树微弯成温馨弧形
      let cx = arcCenterX + tangentX * lateral + fwdX * curveBack;
      let cz = arcCenterZ + tangentZ * lateral + fwdZ * curveBack;
      // 避让礼物堆与神秘礼盒
      for (const avoid of [GIFT_PICKUP_POS, SURPRISE_GIFT_POS]) {
        const adx = cx - avoid.x;
        const adz = cz - avoid.z;
        const ad = Math.hypot(adx, adz);
        if (ad < 1.85 && ad > 1e-4) {
          cx = avoid.x + (adx / ad) * 1.85;
          cz = avoid.z + (adz / ad) * 1.85;
        }
      }
      const cy = getTerrainHeight(cx, cz) + 0.14; // 稳立在广场石阶平面上
      const rotY = Math.atan2(treeX - cx, treeZ - cz);

      this.carolers.push({
        x: cx,
        y: cy,
        z: cz,
        rotY,
        scale: heights[i],
        phase: i * 0.72,
        cloakTint: cloakPalette[i],
      });
    }

    const bodyGeo = this.buildCarolerBodyGeometry();
    const bodyMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.9,
      metalness: 0.02,
      envMapIntensity: 0.48,
    });
    this.carolerBodyMesh = new THREE.InstancedMesh(bodyGeo, bodyMat, this.carolers.length);
    this.carolerBodyMesh.castShadow = true;
    this.carolerBodyMesh.receiveShadow = true;
    this.carolerBodyMesh.frustumCulled = false;

    for (let i = 0; i < this.carolers.length; i++) {
      this.carolerBodyMesh.setColorAt(i, this.carolers[i].cloakTint);
    }
    if (this.carolerBodyMesh.instanceColor) {
      this.carolerBodyMesh.instanceColor.needsUpdate = true;
    }

    const candleGeo = this.buildCarolerCandleBookGeometry();
    const candleMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      emissive: new THREE.Color('#ffba5e'),
      emissiveIntensity: 1.55,
      roughness: 0.35,
    });
    this.carolerCandleMesh = new THREE.InstancedMesh(candleGeo, candleMat, this.carolers.length);
    this.carolerCandleMesh.frustumCulled = false;

    // 单一共享暖光光晕精灵 + 低开销暖色补光灯，照亮歌本与雪面
    const midY = getTerrainHeight(arcCenterX, arcCenterZ) + 0.14;
    const sharedGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.34,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    sharedGlow.position.set(arcCenterX + fwdX * 0.35, midY + 1.25, arcCenterZ + fwdZ * 0.35);
    sharedGlow.scale.set(3.8, 2.6, 1);
    sharedGlow.userData.skipGTAO = true;

    const fillPos = new THREE.Vector3(arcCenterX + fwdX * 0.55, midY + 1.45, arcCenterZ + fwdZ * 0.55);
    if (this.lightPool) {
      this.carolerFillLight = this.lightPool.register({
        id: 'living_carolers_fill',
        position: fillPos,
        color: 0xffbc68,
        intensity: 7.5,
        distance: 11.5,
        decay: 1.85,
        priority: 6,
        enabled: true,
      });
      this.carolersGroup.add(this.carolerBodyMesh, this.carolerCandleMesh, sharedGlow);
    } else {
      const fillLight = new THREE.PointLight(0xffbc68, 7.5, 11.5, 1.85);
      fillLight.position.copy(fillPos);
      fillLight.castShadow = false;
      this.carolerFillLight = fillLight;
      this.carolersGroup.add(this.carolerBodyMesh, this.carolerCandleMesh, sharedGlow, fillLight);
    }
    this.group.add(this.carolersGroup);
  }

  // ==================== 4. 环湖主干道北欧冬季豪华旅行 SUV（Volvo V90 Cross Country） ====================

  /**
   * 雕塑高精度冬季多辐轮毂：圆润倒角宽胎面冬季胎 + 凹面五双辐银色合金轮辋 + 制动盘/卡钳 + 中心轮毂盖
   * side = +1 表示左轮（轮辋朝 +X），side = -1 表示右轮（轮辋朝 -X）
   */
  private buildPassingCarWheelGeometry(side: 1 | -1): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const R = PASSING_CAR_WHEEL_RADIUS;
    const tireDark = 0x111317;
    const tireTread = 0x1a1e24;
    const alloySilver = 0xd6dfe9;
    const alloyBright = 0xe8eef6;
    const innerBarrel = 0x262d38;
    const rotorSteel = 0x677180;
    const caliperDark = 0x2c333f;

    // 1) 圆润倒角宽胎面冬季轮胎（LatheGeometry 绕 X 轴旋转，告别生硬直筒）
    const tireProfile = [
      new THREE.Vector2(0.228, -0.104),
      new THREE.Vector2(0.285, -0.122),
      new THREE.Vector2(0.348, -0.118),
      new THREE.Vector2(R - 0.006, -0.098),
      new THREE.Vector2(R, -0.052),
      new THREE.Vector2(R, 0.052),
      new THREE.Vector2(R - 0.006, 0.098),
      new THREE.Vector2(0.348, 0.118),
      new THREE.Vector2(0.285, 0.122),
      new THREE.Vector2(0.228, 0.104),
      new THREE.Vector2(0.214, 0.088),
      new THREE.Vector2(0.214, -0.088),
      new THREE.Vector2(0.228, -0.104),
    ];
    const tireGeo = new THREE.LatheGeometry(tireProfile, 24);
    // Lathe 轴为 Y，绕 Z 旋 -90° 后 Y 映射到 +X（轮轴方向）
    tireGeo.rotateZ(-Math.PI / 2);
    parts.push(
      toColoredGeo(tireGeo, tireDark, (x, y, z, col) => {
        const rad = Math.hypot(y, z);
        const onTread = THREE.MathUtils.smoothstep(rad, 0.345, R);
        const treadRib = 0.5 + 0.5 * Math.sin(Math.atan2(y, z) * 24 + Math.abs(x) * 18);
        col.lerp(new THREE.Color(tireTread), onTread * (0.45 + 0.35 * treadRib));
      }),
    );

    // 2) 外圈精车银色轮辋唇边 + 深灰内桶
    const rimLip = new THREE.TorusGeometry(0.23, 0.015, 8, 22);
    rimLip.rotateY(Math.PI / 2);
    rimLip.translate(side * 0.096, 0, 0);
    parts.push(toColoredGeo(rimLip, alloyBright));

    const barrel = new THREE.CylinderGeometry(0.216, 0.216, 0.175, 18, 1, true);
    barrel.rotateZ(Math.PI / 2);
    barrel.translate(-side * 0.006, 0, 0);
    parts.push(toColoredGeo(barrel, innerBarrel));

    // 3) 轮辐后方通风刹车盘与深灰卡钳（转轮时透出精致机械层次）
    const rotor = new THREE.CylinderGeometry(0.168, 0.168, 0.022, 16);
    rotor.rotateZ(Math.PI / 2);
    rotor.translate(side * 0.014, 0, 0);
    parts.push(toColoredGeo(rotor, rotorSteel));

    const caliper = new THREE.BoxGeometry(0.052, 0.095, 0.062);
    caliper.translate(side * 0.024, 0.03, -0.125);
    parts.push(toColoredGeo(caliper, caliperDark));

    // 4) 北欧五双辐凹面银色合金轮辐（10 根纤细斜辐组成 5 组优雅 V 辐）
    const spokeCount = 5;
    for (let i = 0; i < spokeCount; i++) {
      const baseAngle = (i / spokeCount) * Math.PI * 2;
      for (const pair of [-1, 1]) {
        const a0 = baseAngle + pair * 0.12;
        const a1 = baseAngle + pair * 0.2;
        const p0: [number, number, number] = [
          side * 0.064,
          Math.cos(a0) * 0.056,
          Math.sin(a0) * 0.056,
        ];
        const p1: [number, number, number] = [
          side * 0.094,
          Math.cos(a1) * 0.224,
          Math.sin(a1) * 0.224,
        ];
        const spoke = createSculptedTube([p0, p1], [0.014, 0.011], 3, 6, {
          capStart: true,
          capEnd: true,
        });
        parts.push(toColoredGeo(spoke, alloySilver));
      }
    }

    // 5) 中心银色轮毂凸台、5 颗轮毂螺栓与深色徽标盖
    const hubBoss = new THREE.CylinderGeometry(0.062, 0.07, 0.042, 12);
    hubBoss.rotateZ(Math.PI / 2);
    hubBoss.translate(side * 0.066, 0, 0);
    parts.push(toColoredGeo(hubBoss, alloySilver));

    const hubCap = new THREE.CylinderGeometry(0.031, 0.031, 0.012, 12);
    hubCap.rotateZ(Math.PI / 2);
    hubCap.translate(side * 0.088, 0, 0);
    parts.push(toColoredGeo(hubCap, 0x1a222c));

    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2 + 0.31;
      const lug = new THREE.CylinderGeometry(0.007, 0.007, 0.018, 6);
      lug.rotateZ(Math.PI / 2);
      lug.translate(side * 0.082, Math.cos(a) * 0.044, Math.sin(a) * 0.044);
      parts.push(toColoredGeo(lug, 0x3b4452));
    }

    return mergeStrict(parts);
  }

  /**
   * 采样主干道在指定曲线参数 t 与车道偏置上的精确雪路表面高度及轮距横向坡度（严格匹配 town.ts 5 点微拱路面带）
   */
  private samplePassingCarRoadPoint(
    tCurve: number,
    laneOffset: number,
  ): {
    wx: number;
    wy: number;
    wz: number;
    fx: number;
    fz: number;
    hLeftTrack: number;
    hRightTrack: number;
  } {
    const tWrapped = ((tCurve % 1) + 1) % 1;
    const p = this.mainLoop.getPointAt(tWrapped);
    const tan = this.mainLoop.getTangentAt(tWrapped);
    const len = Math.hypot(tan.x, tan.z) || 1;
    const fx = tan.x / len;
    const fz = tan.z / len;
    const rx = -fz;
    const rz = fx;

    const roadLiftAt = (lat: number): number => {
      const absU = Math.min(0.5, Math.abs(lat) / 8.4);
      if (absU <= 0.34) {
        return THREE.MathUtils.lerp(0.086, 0.072, absU / 0.34);
      }
      return THREE.MathUtils.lerp(0.072, 0.012, (absU - 0.34) / 0.16);
    };

    const wx = p.x + rx * laneOffset;
    const wz = p.z + rz * laneOffset;
    const trackHalf = 0.85;
    // 本地 +X 为左轮（-rx 方向），本地 -X 为右轮（+rx 方向）
    const lx = wx - rx * trackHalf;
    const lz = wz - rz * trackHalf;
    const rtx = wx + rx * trackHalf;
    const rtz = wz + rz * trackHalf;

    const hLeftTrack = getTerrainHeight(lx, lz) + roadLiftAt(laneOffset - trackHalf);
    const hRightTrack = getTerrainHeight(rtx, rtz) + roadLiftAt(laneOffset + trackHalf);
    const hCenter = getTerrainHeight(wx, wz) + roadLiftAt(laneOffset);
    const wy = Math.max(hCenter, (hLeftTrack + hRightTrack) * 0.5);
    return { wx, wy, wz, fx, fz, hLeftTrack, hRightTrack };
  }

  private buildPassingWinterCar(): void {
    const net = getRoadNetwork();
    this.mainLoop = net.mainLoop;
    this.mainLoopLength = Math.max(100, this.mainLoop.getLength());
    this.passingCarGroup.name = 'passing_touring_suv';

    const paintParts: THREE.BufferGeometry[] = [];
    const trimSnowParts: THREE.BufferGeometry[] = [];
    const glassParts: THREE.BufferGeometry[] = [];
    const ambientLitParts: THREE.BufferGeometry[] = [];
    const hlParts: THREE.BufferGeometry[] = [];
    const tlParts: THREE.BufferGeometry[] = [];

    // 北欧深松林青黛金属清漆（夜色下依然泛出高贵深邃松绿/蓝灰质感，绝不发死黑！）+ 曜石黑滑雪箱 + 拉丝铝饰件 + 越野哑光炭灰包围
    const paintHex = 0x1e4c46;
    const paintLowerHex = 0x12302d;
    const paintHighlightHex = 0x316b64;
    const skiBoxBlack = 0x11161f;
    const brushedAluminum = 0xc8d2de;
    const darkChrome = 0x525d6d;
    const claddingCharcoal = 0x1c2129;
    const interiorDark = 0x15181f;
    const interiorLeather = 0x4b3424;
    const snowWhite = 0xe4eef8;
    const snowShadow = 0xa2b8d0;

    const shadeCarPaint = (_x: number, y: number, z: number, col: THREE.Color) => {
      const lowShade = THREE.MathUtils.smoothstep(0.56 - y, 0, 0.28);
      col.lerp(new THREE.Color(paintLowerHex), lowShade * 0.5);
      const crest = THREE.MathUtils.smoothstep(y, 0.86, 1.06) * (1 - THREE.MathUtils.smoothstep(Math.abs(z), 2.15, 2.44));
      col.lerp(new THREE.Color(paintHighlightHex), crest * 0.4);
    };

    // ---------- A. 雕塑流线车身下盘（ExtrudeGeometry 侧轮廓 + 真实圆形轮拱切口 + 3D 曲面收腰/机盖穹顶） ----------
    const wheelR = PASSING_CAR_WHEEL_RADIUS;
    const archR = 0.48; // 倒角外扩 0.042 后保留充裕真实轮拱开口，搭配轮眉形成清晰悬架间隙且零蹭胎
    const archCy = wheelR;
    const axleZ = 1.46;

    const lowerProfile = new THREE.Shape();
    lowerProfile.moveTo(-2.31, 0.3);
    // 后轮拱入口钝角倒切 -> 真实半圆轮拱切口（无锐角倒角尖刺）
    lowerProfile.lineTo(-axleZ - archR - 0.03, 0.29);
    lowerProfile.lineTo(-axleZ - archR, archCy);
    lowerProfile.absarc(-axleZ, archCy, archR, Math.PI, 0, true);
    lowerProfile.lineTo(-axleZ + archR + 0.03, 0.29);
    // 越野底盘侧裙门槛
    lowerProfile.lineTo(axleZ - archR - 0.03, 0.29);
    lowerProfile.lineTo(axleZ - archR, archCy);
    // 前轮拱真实半圆切口
    lowerProfile.absarc(axleZ, archCy, archR, Math.PI, 0, true);
    lowerProfile.lineTo(axleZ + archR + 0.03, 0.29);
    // 前唇 -> 挺拔北欧直瀑车头 -> 修长流畅下倾引擎盖 -> 贯穿腰线 -> 微倾旅行车尾门
    lowerProfile.lineTo(2.26, 0.31);
    lowerProfile.quadraticCurveTo(2.38, 0.38, 2.38, 0.58);
    lowerProfile.quadraticCurveTo(2.38, 0.76, 2.26, 0.835);
    lowerProfile.quadraticCurveTo(1.74, 0.935, 1.07, 1.005);
    lowerProfile.lineTo(-0.25, 1.015);
    lowerProfile.quadraticCurveTo(-1.35, 1.028, -2.21, 1.042);
    lowerProfile.quadraticCurveTo(-2.35, 0.88, -2.38, 0.66);
    lowerProfile.quadraticCurveTo(-2.39, 0.44, -2.31, 0.3);

    const lowerBody = new THREE.ExtrudeGeometry(lowerProfile, {
      steps: 10,
      depth: 1.66,
      bevelEnabled: true,
      bevelThickness: 0.125,
      bevelSize: 0.042,
      bevelSegments: 4,
      curveSegments: 18,
    });
    lowerBody.translate(0, 0, -0.83);
    lowerBody.rotateY(-Math.PI / 2);

    // 3D 汽车曲面雕塑形变：温和圆润前/后翼子板收窄 + 引擎盖拱顶 + 极平滑车侧金属面（消除对角三角面折痕！）
    const lbPos = lowerBody.attributes.position;
    for (let i = 0; i < lbPos.count; i++) {
      let x = lbPos.getX(i);
      let y = lbPos.getY(i);
      let z = lbPos.getZ(i);

      const noseT = THREE.MathUtils.smoothstep(z, 1.72, 2.42);
      const tailT = THREE.MathUtils.smoothstep(-z, 1.76, 2.43);
      const tuckT = THREE.MathUtils.smoothstep(0.42 - y, 0, 0.18);
      const xFrac = THREE.MathUtils.clamp(Math.abs(x) / 0.94, 0, 1);

      x *= (1 - 0.1 * noseT * noseT) * (1 - 0.08 * tailT * tailT) * (1 - 0.022 * tuckT);
      if (noseT > 0) z -= 0.072 * noseT * xFrac * xFrac;
      if (tailT > 0) z += 0.062 * tailT * xFrac * xFrac;

      // 引擎盖柔和弧形隆起 + 侧翼子板顺滑过渡
      if (z > 1.04 && y > 0.78) {
        const across = 1 - THREE.MathUtils.clamp((x / 0.92) ** 2, 0, 1);
        const along =
          THREE.MathUtils.smoothstep(z, 1.04, 1.46) * (1 - THREE.MathUtils.smoothstep(z, 2.1, 2.38));
        y += 0.036 * across * along;
      }
      lbPos.setXYZ(i, x, y, z);
    }
    lbPos.needsUpdate = true;
    lowerBody.computeVertexNormals();
    paintParts.push(toColoredGeo(lowerBody, paintHex, shadeCarPaint));

    // ---------- B. 越野暗色下包围、轮拱外扩眉翼与深邃内轮旋（carTrimSnowMesh） ----------
    const underCore = new THREE.BoxGeometry(1.24, 0.56, 4.22);
    underCore.translate(0, 0.54, 0.0);
    trimSnowParts.push(toColoredGeo(underCore, 0x0e1116));

    // 四只越野 Cross Country 哑光外扩轮拱防擦眉翼 + 侧面下门槛护板
    for (const sx of [-1, 1]) {
      for (const az of [axleZ, -axleZ]) {
        const archPts: [number, number, number][] = [];
        const steps = 12;
        for (let k = 0; k <= steps; k++) {
          const ang = THREE.MathUtils.lerp(Math.PI + 0.14, -0.14, k / steps);
          archPts.push([sx * 0.945, archCy + Math.sin(ang) * 0.448, az + Math.cos(ang) * 0.448]);
        }
        const archFlare = createSculptedTube(archPts, [0.036, 0.04, 0.036], 16, 8, {
          ovalX: 1.05,
          ovalY: 1.1,
        });
        trimSnowParts.push(toColoredGeo(archFlare, claddingCharcoal));
      }

      // 越野下侧裙防擦条 + 拉丝铝侧槛饰条
      const rocker = new THREE.BoxGeometry(0.08, 0.11, 1.98);
      rocker.translate(sx * 0.915, 0.305, 0);
      trimSnowParts.push(toColoredGeo(rocker, claddingCharcoal));

      const rockerSilver = new THREE.BoxGeometry(0.026, 0.028, 1.88);
      rockerSilver.translate(sx * 0.946, 0.305, 0);
      paintParts.push(toColoredGeo(rockerSilver, brushedAluminum));

      // 纤细车身同色门把手 + 极细银色上沿饰线（精致不抢戏）
      for (const hz of [0.22, -0.74]) {
        const handleBody = new THREE.BoxGeometry(0.028, 0.024, 0.145);
        handleBody.translate(sx * 0.948, 0.875, hz);
        paintParts.push(toColoredGeo(handleBody, paintHighlightHex));

        const handleLine = new THREE.BoxGeometry(0.03, 0.008, 0.135);
        handleLine.translate(sx * 0.952, 0.885, hz);
        paintParts.push(toColoredGeo(handleLine, brushedAluminum));
      }
    }

    // 前后保险杠下围暗色越野包边 + 拉丝银色越野护板（严丝合缝贴实车头 +2.42 / 车尾 -2.42 曲面！）
    const frontLowerLip = new THREE.BoxGeometry(1.48, 0.11, 0.14);
    frontLowerLip.translate(0, 0.31, 2.345);
    trimSnowParts.push(toColoredGeo(frontLowerLip, claddingCharcoal));

    const frontSkid = new THREE.BoxGeometry(1.02, 0.084, 0.09);
    frontSkid.rotateX(0.24);
    frontSkid.translate(0, 0.302, 2.388);
    paintParts.push(toColoredGeo(frontSkid, brushedAluminum));

    const rearLowerValance = new THREE.BoxGeometry(1.5, 0.15, 0.14);
    rearLowerValance.translate(0, 0.335, -2.355);
    trimSnowParts.push(toColoredGeo(rearLowerValance, claddingCharcoal));

    const rearDiffuserSilver = new THREE.BoxGeometry(1.08, 0.09, 0.075);
    rearDiffuserSilver.rotateX(-0.14);
    rearDiffuserSilver.translate(0, 0.322, -2.405);
    paintParts.push(toColoredGeo(rearDiffuserSilver, brushedAluminum));

    for (const sx of [-0.48, 0.48]) {
      const exhaustOuter = new THREE.BoxGeometry(0.16, 0.062, 0.09);
      exhaustOuter.translate(sx, 0.328, -2.412);
      paintParts.push(toColoredGeo(exhaustOuter, brushedAluminum));

      const exhaustHole = new THREE.BoxGeometry(0.125, 0.04, 0.032);
      exhaustHole.translate(sx, 0.328, -2.448);
      trimSnowParts.push(toColoredGeo(exhaustHole, 0x090b0e));
    }

    // ---------- C. 流线旅行车温室玻璃、雕塑支柱、镀铬窗框与温暖座舱内景 ----------
    const glassProfile = new THREE.Shape();
    glassProfile.moveTo(-2.22, 1.015);
    glassProfile.lineTo(1.06, 0.99);
    glassProfile.quadraticCurveTo(0.68, 1.28, 0.26, 1.495);
    glassProfile.quadraticCurveTo(-0.55, 1.54, -1.87, 1.485);
    glassProfile.lineTo(-2.22, 1.015);

    const glassCore = new THREE.ExtrudeGeometry(glassProfile, {
      steps: 6,
      depth: 1.54,
      bevelEnabled: true,
      bevelThickness: 0.03,
      bevelSize: 0.015,
      bevelSegments: 2,
      curveSegments: 12,
    });
    glassCore.translate(0, 0, -0.77);
    glassCore.rotateY(-Math.PI / 2);

    // 温室上收内倾（Tumblehome）与前后风挡柔和弧度
    const gPos = glassCore.attributes.position;
    for (let i = 0; i < gPos.count; i++) {
      let x = gPos.getX(i);
      const y = gPos.getY(i);
      let z = gPos.getZ(i);
      const hT = THREE.MathUtils.clamp((y - 0.99) / 0.53, 0, 1);
      const tumble = THREE.MathUtils.lerp(1.0, 0.805, hT);
      const cornerCurve = Math.min(1, (Math.abs(x) / 0.8) ** 2);
      if (z > 0.35) z -= cornerCurve * 0.065;
      if (z < -1.8) z += cornerCurve * 0.055;
      x *= tumble;
      gPos.setXYZ(i, x, y, z);
    }
    gPos.needsUpdate = true;
    glassCore.computeVertexNormals();
    glassParts.push(toPlainGeo(glassCore));

    // 车身同色雕塑车顶盖 + 一体化运动尾翼
    const roofProfile = new THREE.Shape();
    roofProfile.moveTo(-2.03, 1.475);
    roofProfile.lineTo(-1.82, 1.468);
    roofProfile.quadraticCurveTo(-0.62, 1.522, 0.27, 1.482);
    roofProfile.lineTo(0.24, 1.515);
    roofProfile.quadraticCurveTo(-0.58, 1.562, -1.88, 1.516);
    roofProfile.lineTo(-2.05, 1.498);
    roofProfile.closePath();

    const roofCap = new THREE.ExtrudeGeometry(roofProfile, {
      steps: 6,
      depth: 1.24,
      bevelEnabled: true,
      bevelThickness: 0.06,
      bevelSize: 0.015,
      bevelSegments: 3,
      curveSegments: 12,
    });
    roofCap.translate(0, 0, -0.62);
    roofCap.rotateY(-Math.PI / 2);
    const rPos = roofCap.attributes.position;
    for (let i = 0; i < rPos.count; i++) {
      const rx = rPos.getX(i);
      let ry = rPos.getY(i);
      const across = 1 - THREE.MathUtils.clamp((rx / 0.68) ** 2, 0, 1);
      ry += 0.022 * across;
      rPos.setY(i, ry);
    }
    rPos.needsUpdate = true;
    roofCap.computeVertexNormals();
    paintParts.push(toColoredGeo(roofCap, paintHex, shadeCarPaint));

    // 左右雕塑 A 柱、D 柱、车顶纵梁、哑光 B/C 柱及拉丝铝镀铬侧窗框（DLO）
    for (const sx of [-1, 1]) {
      // 车身同色斜 A 柱
      const aPillar = createSculptedTube(
        [
          [sx * 0.79, 1.0, 1.03],
          [sx * 0.725, 1.25, 0.65],
          [sx * 0.65, 1.495, 0.25],
        ],
        [0.038, 0.034, 0.032],
        8,
        7,
      );
      paintParts.push(toColoredGeo(aPillar, paintHex, shadeCarPaint));

      // 标志性旅行车厚实前倾 D 柱
      const dPillar = createSculptedTube(
        [
          [sx * 0.78, 1.025, -2.14],
          [sx * 0.72, 1.26, -2.0],
          [sx * 0.645, 1.49, -1.85],
        ],
        [0.058, 0.052, 0.044],
        8,
        7,
        { ovalX: 0.75, ovalY: 1.35 },
      );
      paintParts.push(toColoredGeo(dPillar, paintHex, shadeCarPaint));

      // 哑光隐藏式 B 柱与 C 柱立柱饰板
      const bPillar = createSculptedTube(
        [
          [sx * 0.795, 1.005, -0.18],
          [sx * 0.66, 1.505, -0.22],
        ],
        [0.036, 0.032],
        4,
        6,
        { ovalX: 0.48, ovalY: 1.4 },
      );
      trimSnowParts.push(toColoredGeo(bPillar, claddingCharcoal));

      const cPillar = createSculptedTube(
        [
          [sx * 0.792, 1.018, -1.18],
          [sx * 0.658, 1.502, -1.2],
        ],
        [0.034, 0.03],
        4,
        6,
        { ovalX: 0.48, ovalY: 1.35 },
      );
      trimSnowParts.push(toColoredGeo(cPillar, claddingCharcoal));

      // 北欧精致拉丝铝侧窗环绕镀铬饰条（下沿腰线 + 上沿窗弧）
      const lowerChrome = createSculptedTube(
        [
          [sx * 0.818, 1.002, 0.96],
          [sx * 0.818, 1.015, -0.2],
          [sx * 0.812, 1.032, -1.98],
        ],
        [0.013, 0.013, 0.013],
        10,
        6,
      );
      paintParts.push(toColoredGeo(lowerChrome, brushedAluminum));

      const upperChrome = createSculptedTube(
        [
          [sx * 0.79, 1.02, 0.95],
          [sx * 0.675, 1.475, 0.24],
          [sx * 0.672, 1.505, -0.78],
          [sx * 0.668, 1.475, -1.82],
          [sx * 0.795, 1.04, -2.0],
        ],
        [0.011, 0.012, 0.012, 0.012, 0.011],
        16,
        6,
      );
      paintParts.push(toColoredGeo(upperChrome, brushedAluminum));

      // 流线后视镜（哑光支座 + 车身漆壳 + 暗色反光镜面）
      const mirrorStalk = new THREE.BoxGeometry(0.11, 0.036, 0.065);
      mirrorStalk.rotateZ(sx * 0.22);
      mirrorStalk.translate(sx * 0.915, 1.035, 0.76);
      trimSnowParts.push(toColoredGeo(mirrorStalk, claddingCharcoal));

      const mirrorCap = new THREE.SphereGeometry(0.088, 10, 8);
      mirrorCap.scale(1.18, 0.66, 0.78);
      mirrorCap.translate(sx * 1.005, 1.065, 0.745);
      paintParts.push(toColoredGeo(mirrorCap, paintHex, shadeCarPaint));
    }

    // 隐约透出暗色车窗的温馨座舱内部（座椅头枕 + 方向盘 + 暖琥珀仪表/中控微光）
    const cabinFloor = new THREE.BoxGeometry(1.26, 0.08, 2.24);
    cabinFloor.translate(0, 0.95, -0.45);
    trimSnowParts.push(toColoredGeo(cabinFloor, interiorDark));

    const dashTop = new THREE.BoxGeometry(1.22, 0.14, 0.42);
    dashTop.translate(0, 1.02, 0.65);
    trimSnowParts.push(toColoredGeo(dashTop, interiorDark));

    // 左驾方向盘轮廓（本地 +X 为车身左侧）
    const steerRing = new THREE.TorusGeometry(0.145, 0.018, 6, 14);
    steerRing.rotateX(0.32);
    steerRing.translate(0.35, 1.13, 0.42);
    trimSnowParts.push(toColoredGeo(steerRing, 0x1d2128));

    // 前排与后排真皮座椅头枕
    for (const sx of [-0.34, 0.34]) {
      const frontBack = new THREE.BoxGeometry(0.38, 0.34, 0.11);
      frontBack.rotateX(-0.18);
      frontBack.translate(sx, 1.13, -0.14);
      trimSnowParts.push(toColoredGeo(frontBack, interiorLeather));

      const frontHeadrest = new THREE.BoxGeometry(0.2, 0.14, 0.09);
      frontHeadrest.translate(sx, 1.35, -0.17);
      trimSnowParts.push(toColoredGeo(frontHeadrest, interiorLeather));

      const rearHeadrest = new THREE.BoxGeometry(0.22, 0.13, 0.09);
      rearHeadrest.translate(sx * 1.05, 1.31, -1.04);
      trimSnowParts.push(toColoredGeo(rearHeadrest, interiorLeather));
    }

    // 暖琥珀座舱氛围光（仪表屏 + 沃尔沃竖屏中控 + 仪表台/扶手箱暖光，透过暗色玻璃流露冬夜暖意！）
    const dashCluster = new THREE.BoxGeometry(0.36, 0.11, 0.04);
    dashCluster.rotateX(-0.22);
    dashCluster.translate(0.34, 1.12, 0.62);
    ambientLitParts.push(toColoredGeo(dashCluster, 0xffb34d));

    const centerScreen = new THREE.BoxGeometry(0.18, 0.22, 0.035);
    centerScreen.rotateX(-0.18);
    centerScreen.translate(0.0, 1.1, 0.64);
    ambientLitParts.push(toColoredGeo(centerScreen, 0xffc676));

    const dashGlowStrip = new THREE.BoxGeometry(1.16, 0.042, 0.05);
    dashGlowStrip.translate(0, 1.055, 0.74);
    ambientLitParts.push(toColoredGeo(dashGlowStrip, 0xff9b3a));

    const consoleWarm = new THREE.BoxGeometry(0.24, 0.05, 0.72);
    consoleWarm.translate(0, 1.01, 0.08);
    ambientLitParts.push(toColoredGeo(consoleWarm, 0xc97428));

    // 车顶暖琥珀阅读灯微晕（映亮前排座椅肩部轮廓）
    const domeWarm = new THREE.BoxGeometry(0.3, 0.025, 0.16);
    domeWarm.translate(0, 1.44, 0.06);
    ambientLitParts.push(toColoredGeo(domeWarm, 0xffbe68));

    // ---------- D. 拉丝铝行李架纵轨 + 曜石黑空气动力学滑雪箱 + 轻盈风吹积雪 ----------
    for (const sx of [-1, 1]) {
      const rail = createSculptedTube(
        [
          [sx * 0.56, 1.555, 0.18],
          [sx * 0.56, 1.602, -0.42],
          [sx * 0.56, 1.592, -1.25],
          [sx * 0.56, 1.548, -1.8],
        ],
        [0.018, 0.02, 0.02, 0.017],
        14,
        7,
      );
      paintParts.push(toColoredGeo(rail, brushedAluminum));

      for (const fz of [0.1, -0.78, -1.72]) {
        const foot = new THREE.BoxGeometry(0.04, 0.065, 0.085);
        foot.translate(sx * 0.56, 1.555, fz);
        trimSnowParts.push(toColoredGeo(foot, claddingCharcoal));
      }
    }

    // 两根低风阻横杆
    for (const cz of [-0.22, -1.26]) {
      const bar = new THREE.BoxGeometry(1.12, 0.026, 0.055);
      bar.translate(0, 1.602, cz);
      trimSnowParts.push(toColoredGeo(bar, claddingCharcoal));
    }

    // 流线空气动力学 Thule 风格车顶滑雪箱（ExtrudeGeometry 翼型侧轮廓 + 车头尖锥收窄）
    const skiBoxShape = new THREE.Shape();
    skiBoxShape.moveTo(-1.86, 1.615);
    skiBoxShape.lineTo(0.06, 1.615);
    skiBoxShape.quadraticCurveTo(0.26, 1.622, 0.24, 1.665);
    skiBoxShape.quadraticCurveTo(-0.08, 1.84, -0.58, 1.872);
    skiBoxShape.quadraticCurveTo(-1.32, 1.868, -1.8, 1.79);
    skiBoxShape.quadraticCurveTo(-1.92, 1.74, -1.86, 1.615);

    const skiBox = new THREE.ExtrudeGeometry(skiBoxShape, {
      steps: 6,
      depth: 0.62,
      bevelEnabled: true,
      bevelThickness: 0.085,
      bevelSize: 0.032,
      bevelSegments: 4,
      curveSegments: 14,
    });
    skiBox.translate(0, 0, -0.31);
    skiBox.rotateY(-Math.PI / 2);

    const sbPos = skiBox.attributes.position;
    for (let i = 0; i < sbPos.count; i++) {
      let sx = sbPos.getX(i);
      const sy = sbPos.getY(i);
      const sz = sbPos.getZ(i);
      const noseTaper = THREE.MathUtils.smoothstep(sz, -0.35, 0.28);
      const tailTaper = THREE.MathUtils.smoothstep(-sz, 1.35, 1.92);
      const crownTaper = THREE.MathUtils.clamp((sy - 1.61) / 0.28, 0, 1);
      sx *= (1 - 0.36 * noseTaper * noseTaper) * (1 - 0.14 * tailTaper * tailTaper) * (1 - 0.14 * crownTaper);
      sbPos.setX(i, sx);
    }
    sbPos.needsUpdate = true;
    skiBox.computeVertexNormals();
    paintParts.push(toColoredGeo(skiBox, skiBoxBlack));

    // 滑雪箱两侧极细拉丝铝腰线徽饰
    for (const sx of [-1, 1]) {
      const boxTrim = new THREE.BoxGeometry(0.016, 0.018, 1.24);
      boxTrim.translate(sx * 0.368, 1.685, -0.82);
      paintParts.push(toColoredGeo(boxTrim, brushedAluminum));
    }

    // 轻盈风吹冬夜积雪点缀（贴合滑雪箱拱顶、车顶左右槽及后尾翼上缘，柔软哑光雪质感清晰可见）
    const skiSnow = new THREE.SphereGeometry(0.31, 16, 10);
    skiSnow.scale(0.9, 0.14, 2.7);
    skiSnow.translate(0, 1.884, -0.84);
    trimSnowParts.push(
      toColoredGeo(skiSnow, snowWhite, (x, y, z, col) => {
        const edge =
          THREE.MathUtils.smoothstep(Math.abs(x), 0.15, 0.29) +
          THREE.MathUtils.smoothstep(1.885 - y, 0, 0.035);
        const tailDrift = THREE.MathUtils.smoothstep(-z, 1.08, 1.72) * 0.22;
        col.lerp(new THREE.Color(snowShadow), Math.min(0.6, edge * 0.4 + tailDrift));
      }),
    );

    for (const sx of [-1, 1]) {
      const roofSnow = new THREE.SphereGeometry(0.14, 12, 8);
      roofSnow.scale(0.85, 0.15, 5.2);
      roofSnow.translate(sx * 0.47, 1.555, -0.88);
      trimSnowParts.push(
        toColoredGeo(roofSnow, snowWhite, (_x, y, _z, col) => {
          col.lerp(new THREE.Color(snowShadow), THREE.MathUtils.smoothstep(1.56 - y, 0, 0.03) * 0.42);
        }),
      );
    }
    const spoilerSnow = new THREE.BoxGeometry(1.06, 0.026, 0.13);
    spoilerSnow.translate(0, 1.522, -1.96);
    trimSnowParts.push(toColoredGeo(spoilerSnow, 0xdce8f6));

    // ---------- E. 前脸直瀑暗铬格栅、双 LED 雷神之锤大灯、尾部北欧号牌与 L 形 LED 尾灯 ----------
    // 前格栅深色凹腔 + 拉丝银边框 + 11 条直瀑暗铬格栅 + 经典斜杠徽标（精准浮出 +2.422 前鼻表面 1.5~2.2cm，零掩埋零悬空！）
    const grilleBack = new THREE.BoxGeometry(0.82, 0.27, 0.07);
    grilleBack.translate(0, 0.655, 2.392);
    trimSnowParts.push(toColoredGeo(grilleBack, 0x0b0e12));

    const grilleTop = new THREE.BoxGeometry(0.86, 0.026, 0.048);
    grilleTop.translate(0, 0.795, 2.412);
    paintParts.push(toColoredGeo(grilleTop, brushedAluminum));
    const grilleBot = new THREE.BoxGeometry(0.82, 0.025, 0.048);
    grilleBot.translate(0, 0.515, 2.415);
    paintParts.push(toColoredGeo(grilleBot, brushedAluminum));
    for (const sx of [-0.42, 0.42]) {
      const grilleSide = new THREE.BoxGeometry(0.028, 0.29, 0.048);
      grilleSide.rotateZ(sx * 0.08);
      grilleSide.translate(sx, 0.655, 2.412);
      paintParts.push(toColoredGeo(grilleSide, brushedAluminum));
    }
    for (let s = -5; s <= 5; s++) {
      const slat = new THREE.BoxGeometry(0.016, 0.255, 0.036);
      slat.translate(s * 0.068, 0.655, 2.422);
      paintParts.push(toColoredGeo(slat, darkChrome));
    }
    const diagSash = new THREE.BoxGeometry(0.022, 0.36, 0.02);
    diagSash.rotateZ(-1.02);
    diagSash.translate(0, 0.655, 2.438);
    paintParts.push(toColoredGeo(diagSash, brushedAluminum));

    const frontBadge = new THREE.CylinderGeometry(0.048, 0.048, 0.02, 12);
    frontBadge.rotateX(Math.PI / 2);
    frontBadge.translate(0, 0.655, 2.444);
    paintParts.push(toColoredGeo(frontBadge, brushedAluminum));

    // 下进气口暗色横条
    const lowerIntake = new THREE.BoxGeometry(1.16, 0.095, 0.055);
    lowerIntake.translate(0, 0.425, 2.4);
    trimSnowParts.push(toColoredGeo(lowerIntake, 0x0b0e12));

    // 左右凹陷双 LED 大灯灯碗 + 沃尔沃“雷神之锤” T 形暖白 DRL 日行灯（严丝合缝贴齐前角曲面，侧视零外凸！）
    for (const sx of [-1, 1]) {
      const housing = new THREE.BoxGeometry(0.36, 0.145, 0.1);
      housing.rotateY(-sx * 0.24);
      housing.translate(sx * 0.635, 0.725, 2.332);
      trimSnowParts.push(toColoredGeo(housing, 0x0c1016));

      // 主光透镜（外侧 + 内侧双目 LED）
      const projOuter = new THREE.BoxGeometry(0.098, 0.065, 0.04);
      projOuter.rotateY(-sx * 0.26);
      projOuter.translate(sx * 0.69, 0.73, 2.362);
      hlParts.push(toPlainGeo(projOuter));

      const projInner = new THREE.BoxGeometry(0.095, 0.06, 0.04);
      projInner.rotateY(-sx * 0.18);
      projInner.translate(sx * 0.565, 0.728, 2.392);
      hlParts.push(toPlainGeo(projInner));

      // 标志性横向 T 形“雷神之锤” LED 日行灯带
      const drlBar = new THREE.BoxGeometry(0.31, 0.024, 0.036);
      drlBar.rotateY(-sx * 0.24);
      drlBar.translate(sx * 0.632, 0.725, 2.382);
      hlParts.push(toPlainGeo(drlBar));

      const drlHammerHead = new THREE.BoxGeometry(0.028, 0.1, 0.038);
      drlHammerHead.rotateY(-sx * 0.16);
      drlHammerHead.translate(sx * 0.49, 0.725, 2.412);
      hlParts.push(toPlainGeo(drlHammerHead));
    }

    // 尾部发光北欧车牌（精准浮出 -2.412 尾门表面 1.8cm，清晰锐利、零掩埋零悬空！）
    const plateFrame = new THREE.BoxGeometry(0.5, 0.125, 0.042);
    plateFrame.translate(0, 0.71, -2.408);
    trimSnowParts.push(toColoredGeo(plateFrame, claddingCharcoal));

    const plateFace = new THREE.BoxGeometry(0.46, 0.098, 0.022);
    plateFace.translate(0, 0.71, -2.426);
    ambientLitParts.push(toColoredGeo(plateFace, 0xd8e4f0));

    const euBand = new THREE.BoxGeometry(0.054, 0.098, 0.024);
    euBand.translate(0.203, 0.71, -2.429);
    ambientLitParts.push(toColoredGeo(euBand, 0x2456b2));

    for (const cx of [0.11, 0.05, -0.01, -0.08, -0.14, -0.19]) {
      const glyph = new THREE.BoxGeometry(0.027, 0.05, 0.026);
      glyph.translate(cx, 0.71, -2.431);
      ambientLitParts.push(toColoredGeo(glyph, 0x202630));
    }

    // 标志性沃尔沃 V90 璀璨宝石红纵横 L 形 LED 尾灯（完整贴齐左右 D 柱与尾门肩线，刹车时平滑增亮 2.2 -> 4.2！）
    for (const sx of [-1, 1]) {
      // 沿 D 柱后缘清晰垂落的立体红宝石灯柱（左右完全对称可见，绝不被 D 柱遮挡）
      const verticalBar = createSculptedTube(
        [
          [sx * 0.765, 0.875, -2.285],
          [sx * 0.725, 1.15, -2.142],
          [sx * 0.655, 1.435, -1.942],
        ],
        [0.032, 0.03, 0.024],
        10,
        7,
      );
      tlParts.push(toPlainGeo(verticalBar));

      // 下沿向尾门中央横折的 L 形光导灯带（严丝合缝贴实尾门拐角，侧视零外凸）
      const horizBar = new THREE.BoxGeometry(0.35, 0.06, 0.05);
      horizBar.rotateY(sx * 0.18);
      horizBar.translate(sx * 0.585, 0.875, -2.344);
      tlParts.push(toPlainGeo(horizBar));

      // 下保险杠反光红条
      const lowerRefl = new THREE.BoxGeometry(0.22, 0.026, 0.042);
      lowerRefl.rotateY(sx * 0.14);
      lowerRefl.translate(sx * 0.62, 0.455, -2.392);
      tlParts.push(toPlainGeo(lowerRefl));
    }

    // ---------- F. 按材质合批组装（极简 Draw Calls，零额外 PointLight！） ----------
    const carPaintMat = new THREE.MeshPhysicalMaterial({
      vertexColors: true,
      metalness: 0.62,
      roughness: 0.24,
      clearcoat: 0.9,
      clearcoatRoughness: 0.12,
      envMapIntensity: 1.3,
    });
    const carPaintMesh = new THREE.Mesh(mergeStrict(paintParts), carPaintMat);
    carPaintMesh.name = 'passing_suv_paint';
    carPaintMesh.castShadow = true;
    carPaintMesh.receiveShadow = true;
    this.passingCarGroup.add(carPaintMesh);

    const carTrimSnowMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.84,
      metalness: 0.05,
      envMapIntensity: 0.55,
    });
    const carTrimSnowMesh = new THREE.Mesh(mergeStrict(trimSnowParts), carTrimSnowMat);
    carTrimSnowMesh.name = 'passing_suv_trim_snow';
    carTrimSnowMesh.castShadow = true;
    carTrimSnowMesh.receiveShadow = true;
    this.passingCarGroup.add(carTrimSnowMesh);

    const carAmbientLitMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
    });
    const carAmbientLitMesh = new THREE.Mesh(mergeStrict(ambientLitParts), carAmbientLitMat);
    carAmbientLitMesh.name = 'passing_suv_cabin_and_plate';
    this.passingCarGroup.add(carAmbientLitMesh);

    const carGlassMat = new THREE.MeshPhysicalMaterial({
      color: 0x0c1929,
      metalness: 0.14,
      roughness: 0.07,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      transparent: true,
      opacity: 0.68,
      depthWrite: false,
      envMapIntensity: 1.5,
    });
    const carGlassMesh = new THREE.Mesh(mergeStrict(glassParts), carGlassMat);
    carGlassMesh.name = 'passing_suv_glass';
    carGlassMesh.renderOrder = 1;
    carGlassMesh.userData.skipGTAO = true;
    this.passingCarGroup.add(carGlassMesh);

    const hlMat = new THREE.MeshStandardMaterial({
      color: 0xfff5e0,
      emissive: new THREE.Color('#ffdfa2'),
      emissiveIntensity: 3.0,
      roughness: 0.12,
    });
    const hlMesh = new THREE.Mesh(mergeStrict(hlParts), hlMat);
    hlMesh.name = 'passing_suv_headlights';
    this.passingCarGroup.add(hlMesh);

    this.passingCarTaillightMat = new THREE.MeshStandardMaterial({
      color: 0xc40814,
      emissive: new THREE.Color('#e00210'),
      emissiveIntensity: 2.2,
      roughness: 0.16,
    });
    const tlMesh = new THREE.Mesh(mergeStrict(tlParts), this.passingCarTaillightMat);
    tlMesh.name = 'passing_suv_taillights';
    this.passingCarGroup.add(tlMesh);

    // 4 个独立旋转多辐轮毂子网格（每帧严格按车速绕 X 轴滚动，严丝合缝贴合路面 y=0）
    const wheelGeoLeft = this.buildPassingCarWheelGeometry(1);
    const wheelGeoRight = this.buildPassingCarWheelGeometry(-1);
    const wheelMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      metalness: 0.58,
      roughness: 0.36,
      envMapIntensity: 1.1,
    });
    const wheelSlots: { name: string; x: number; z: number; geo: THREE.BufferGeometry }[] = [
      { name: 'wheel_fl', x: 0.85, z: axleZ, geo: wheelGeoLeft },
      { name: 'wheel_fr', x: -0.85, z: axleZ, geo: wheelGeoRight },
      { name: 'wheel_rl', x: 0.85, z: -axleZ, geo: wheelGeoLeft },
      { name: 'wheel_rr', x: -0.85, z: -axleZ, geo: wheelGeoRight },
    ];
    for (const slot of wheelSlots) {
      const wheel = new THREE.Mesh(slot.geo, wheelMat);
      wheel.name = slot.name;
      wheel.position.set(slot.x, wheelR, slot.z);
      wheel.castShadow = true;
      wheel.receiveShadow = true;
      this.passingCarWheels.push(wheel);
      this.passingCarGroup.add(wheel);
    }

    // 车底柔和接触阴影（牢牢锚定在雪路上，零悬浮感）
    const carShadowGeo = new THREE.PlaneGeometry(2.42, 5.15);
    carShadowGeo.rotateX(-Math.PI / 2);
    const carShadowMat = new THREE.MeshBasicMaterial({
      map: this.contactShadowTex,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
    });
    const carShadowMesh = new THREE.Mesh(carShadowGeo, carShadowMat);
    carShadowMesh.position.set(0, 0.03, 0);
    carShadowMesh.userData.skipGTAO = true;
    this.passingCarGroup.add(carShadowMesh);

    // 前大灯柔和光晕精灵（随相机/玩家接近平滑淡出，绝不产生刺眼白雾眩光）
    this.passingCarHlGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.36,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    this.passingCarHlGlow.position.set(0, 0.73, 2.52);
    this.passingCarHlGlow.scale.set(2.45, 1.15, 1);
    this.passingCarHlGlow.renderOrder = 2;
    this.passingCarHlGlow.userData.skipGTAO = true;
    this.passingCarGroup.add(this.passingCarHlGlow);

    // 车头前方柔和路面暖光投射光斑（贴近雪路表面，随车灯掠过雪路）
    const poolGeo = new THREE.PlaneGeometry(5.8, 13.0);
    poolGeo.rotateX(-Math.PI / 2);
    const poolMat = new THREE.MeshBasicMaterial({
      map: createHeadlightPoolTexture(),
      transparent: true,
      opacity: 0.48,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
    const poolMesh = new THREE.Mesh(poolGeo, poolMat);
    poolMesh.position.set(0, 0.09, 7.9);
    poolMesh.userData.skipGTAO = true;
    this.passingCarGroup.add(poolMesh);

    this.group.add(this.passingCarGroup);
    const spawnPlaceholder = new THREE.Vector3(CAR_SPAWN.x, 0, CAR_SPAWN.z);
    this.syncPassingCarTransform(0, spawnPlaceholder, spawnPlaceholder);
  }

  private syncPassingCarTransform(dt: number, playerPos: THREE.Vector3, carPos: THREE.Vector3): void {
    // 1) 计算当前道路采样与外侧右车道偏置（沿主路切线向右偏 1.85m）
    const pt = this.mainLoop.getPointAt(this.carCurveT);
    const tan = this.mainLoop.getTangentAt(this.carCurveT);
    const tLen = Math.hypot(tan.x, tan.z) || 1;
    const tx = tan.x / tLen;
    const tz = tan.z / tLen;
    const rightX = -tz;
    const rightZ = tx;

    const curX = pt.x + rightX * PASSING_CAR_LANE_OFFSET;
    const curZ = pt.z + rightZ * PASSING_CAR_LANE_OFFSET;

    // 2) 检查与玩家及玩家车辆的距离（含车头前瞻 4m，确保 22m 内平滑礼让停车、绝不穿模碰撞）
    const lookAheadX = curX + tx * 4.0;
    const lookAheadZ = curZ + tz * 4.0;
    const dPlayer = Math.min(
      Math.hypot(curX - playerPos.x, curZ - playerPos.z),
      Math.hypot(lookAheadX - playerPos.x, lookAheadZ - playerPos.z),
    );
    const dCar = Math.min(
      Math.hypot(curX - carPos.x, curZ - carPos.z),
      Math.hypot(lookAheadX - carPos.x, lookAheadZ - carPos.z),
    );
    const minDist = Math.min(dPlayer, dCar);

    const cruiseSpeed = 9.8;
    let targetSpeed = cruiseSpeed;
    if (minDist < 22) {
      const yieldFactor = THREE.MathUtils.smoothstep(minDist, 10.5, 22.0);
      targetSpeed = cruiseSpeed * yieldFactor;
    }

    const rate = targetSpeed < this.carSpeed ? 4.5 : 1.8;
    this.carSpeed = THREE.MathUtils.lerp(this.carSpeed, targetSpeed, Math.min(1, dt * rate));
    const braking = targetSpeed < 2.0 || targetSpeed < this.carSpeed - 0.9;
    const targetTailEmissive = braking ? 4.2 : 2.2;
    this.passingCarTaillightMat.emissiveIntensity = THREE.MathUtils.lerp(
      this.passingCarTaillightMat.emissiveIntensity,
      targetTailEmissive,
      dt > 0 ? Math.min(1, dt * 10) : 1,
    );

    if (dt > 0 && this.carSpeed > 0.005) {
      const travelDist = this.carSpeed * dt;
      this.carCurveT = (this.carCurveT + travelDist / this.mainLoopLength) % 1;
      // 4 只轮毂严格按实际行驶速度绕 X 轴滚转（不打滑、零反旋）
      const wheelSpinDelta = travelDist / PASSING_CAR_WHEEL_RADIUS;
      for (let i = 0; i < this.passingCarWheels.length; i++) {
        this.passingCarWheels[i].rotation.x += wheelSpinDelta;
      }
    }

    // 3) 精准贴合雪路路面带高度与纵横坡度（四轮严丝合缝接地，零悬浮、零陷地）
    const halfWheelbaseT = 1.46 / this.mainLoopLength;
    const midSample = this.samplePassingCarRoadPoint(this.carCurveT, PASSING_CAR_LANE_OFFSET);
    const frontSample = this.samplePassingCarRoadPoint(
      this.carCurveT + halfWheelbaseT,
      PASSING_CAR_LANE_OFFSET,
    );
    const rearSample = this.samplePassingCarRoadPoint(
      this.carCurveT - halfWheelbaseT,
      PASSING_CAR_LANE_OFFSET,
    );

    const pitch = Math.atan2(rearSample.wy - frontSample.wy, 2.92);
    const yaw = Math.atan2(midSample.fx, midSample.fz);
    const roll = THREE.MathUtils.clamp(
      Math.atan2(midSample.hLeftTrack - midSample.hRightTrack, 1.7),
      -0.22,
      0.22,
    );

    this.carWorldPos.set(midSample.wx, midSample.wy, midSample.wz);
    this.passingCarGroup.position.copy(this.carWorldPos);
    this.passingCarGroup.rotation.order = 'YXZ';
    this.passingCarGroup.rotation.set(pitch, yaw, roll);

    // 85m 距离剔除 + 近距离平滑淡出车灯光晕精灵，贴身赏车或错车无眩光
    const dxP = midSample.wx - playerPos.x;
    const dzP = midSample.wz - playerPos.z;
    const distSq = dxP * dxP + dzP * dzP;
    const isVisible = distSq <= CULL_DIST_SQ;
    this.passingCarGroup.visible = isVisible;

    if (isVisible) {
      const glowX = midSample.wx + midSample.fx * 2.52;
      const glowY = midSample.wy + 0.73;
      const glowZ = midSample.wz + midSample.fz * 2.52;
      const glowDist = Math.hypot(glowX - playerPos.x, glowY - (playerPos.y + 1.2), glowZ - playerPos.z);
      const nearFade = THREE.MathUtils.smoothstep(glowDist, 3.2, 11.5);
      const glowMat = this.passingCarHlGlow.material as THREE.SpriteMaterial;
      glowMat.opacity = 0.36 * nearFade;
      this.passingCarHlGlow.visible = nearFade > 0.02;
    }
  }

  // ==================== 主更新循环 ====================

  update(dt: number, elapsed: number, playerPos: THREE.Vector3, carPos: THREE.Vector3): void {
    this.updateReindeer(dt, elapsed, playerPos);
    this.updateWindowSilhouettes(elapsed, playerPos);
    this.updateCarolers(elapsed, playerPos);
    this.syncPassingCarTransform(dt, playerPos, carPos);
  }

  private updateReindeer(dt: number, elapsed: number, playerPos: THREE.Vector3): void {
    let anyVisible = false;
    const up = this.tmpVecA.set(0, 1, 0);

    for (let i = 0; i < this.reindeer.length; i++) {
      const r = this.reindeer[i];
      const dx = r.x - playerPos.x;
      const dz = r.z - playerPos.z;
      const distSq = dx * dx + dz * dz;
      const isVis = distSq <= CULL_DIST_SQ;
      r.visible = isVis;

      if (!isVis) {
        this.reindeerBodyMesh.setMatrixAt(i, this.zeroMat);
        this.reindeerHeadMesh.setMatrixAt(i, this.zeroMat);
        this.reindeerAntlerMesh.setMatrixAt(i, this.zeroMat);
        continue;
      }

      anyVisible = true;

      // 呼吸起伏
      const breath = 1 + Math.sin(elapsed * 1.85 + r.phase) * 0.016;
      const bodyQuat = this.tmpQuatA.setFromAxisAngle(up, r.baseYaw);
      this.tmpObj.position.set(r.x, r.y - 0.02, r.z);
      this.tmpObj.quaternion.copy(bodyQuat);
      this.tmpObj.scale.set(r.scale * breath, r.scale * (1 + (breath - 1) * 0.5), r.scale);
      this.tmpObj.updateMatrix();
      this.reindeerBodyMesh.setMatrixAt(i, this.tmpObj.matrix);

      // 自然周期：部分时间低头在雪地啃食地衣，部分时间抬头警觉张望；玩家走近 16m 时会温柔抬头注视
      const cyclePos = ((elapsed + r.phase * 2.3) % r.cycleLen) / r.cycleLen;
      let targetPitch = 0.02;
      let targetYaw = Math.sin(elapsed * 0.55 + r.phase * 1.7) * 0.24;

      if (distSq < 16 * 16) {
        // 温柔抬头并微微转向来访者
        targetPitch = -0.06;
        const toPlayerAngle = Math.atan2(playerPos.x - r.x, playerPos.z - r.z);
        let rel = toPlayerAngle - r.baseYaw;
        while (rel > Math.PI) rel -= Math.PI * 2;
        while (rel < -Math.PI) rel += Math.PI * 2;
        targetYaw = THREE.MathUtils.clamp(rel * 0.65, -0.58, 0.58);
      } else if (cyclePos < 0.48) {
        // 低头啃雪动作 + 细微啃食律动
        const grazeEnv =
          THREE.MathUtils.smoothstep(cyclePos, 0.0, 0.1) *
          (1 - THREE.MathUtils.smoothstep(cyclePos, 0.38, 0.48));
        targetPitch = grazeEnv * (1.24 + Math.sin(elapsed * 3.4 + r.phase) * 0.06);
        targetYaw *= 0.35;
      } else {
        targetPitch = Math.sin(elapsed * 0.9 + r.phase) * 0.05;
      }

      r.neckPitch = THREE.MathUtils.lerp(r.neckPitch, targetPitch, Math.min(1, dt * 2.8));
      r.neckYaw = THREE.MathUtils.lerp(r.neckYaw, targetYaw, Math.min(1, dt * 2.4));

      // 颈部枢轴在驯鹿肩胸交界 (0, 1.1, 0.38)（低头啃雪与抬头张望皆与肩隆自然衔接无断折）
      const sinB = Math.sin(r.baseYaw);
      const cosB = Math.cos(r.baseYaw);
      const pivotX = r.x + sinB * 0.38 * r.scale;
      const pivotY = r.y - 0.02 + 1.1 * r.scale;
      const pivotZ = r.z + cosB * 0.38 * r.scale;

      this.tmpEuler.set(r.neckPitch, r.neckYaw, Math.sin(elapsed * 1.1 + r.phase) * 0.035, 'YXZ');
      this.tmpQuatB.setFromEuler(this.tmpEuler);
      const headQuat = this.tmpQuatA.multiply(this.tmpQuatB);

      this.tmpObj.position.set(pivotX, pivotY, pivotZ);
      this.tmpObj.quaternion.copy(headQuat);
      this.tmpObj.scale.setScalar(r.scale);
      this.tmpObj.updateMatrix();
      this.reindeerHeadMesh.setMatrixAt(i, this.tmpObj.matrix);

      // 鹿角严格锚定在颅顶角基 (0, 0.555, 0.275)，个体角幅缩放时零悬浮、零穿颈
      this.tmpVecB.set(0, 0.555, 0.275).multiplyScalar(r.scale).applyQuaternion(headQuat);
      this.tmpObj.position.set(pivotX + this.tmpVecB.x, pivotY + this.tmpVecB.y, pivotZ + this.tmpVecB.z);
      this.tmpObj.quaternion.copy(headQuat);
      this.tmpObj.scale.setScalar(r.scale * r.antlerScale);
      this.tmpObj.updateMatrix();
      this.reindeerAntlerMesh.setMatrixAt(i, this.tmpObj.matrix);

      // 更新鼻尖世界坐标用于发射寒夜呼气白雾
      this.tmpVecB.set(0, 0.384, 0.63).multiplyScalar(r.scale).applyQuaternion(headQuat);
      r.noseWorld.set(pivotX + this.tmpVecB.x, pivotY + this.tmpVecB.y, pivotZ + this.tmpVecB.z);
    }

    this.reindeerBodyMesh.visible = anyVisible;
    this.reindeerHeadMesh.visible = anyVisible;
    this.reindeerAntlerMesh.visible = anyVisible;
    this.reindeerShadowMesh.visible = anyVisible;
    this.breathPoints.visible = anyVisible;

    if (!anyVisible) return;

    this.reindeerBodyMesh.instanceMatrix.needsUpdate = true;
    this.reindeerHeadMesh.instanceMatrix.needsUpdate = true;
    this.reindeerAntlerMesh.instanceMatrix.needsUpdate = true;

    // 更新寒夜白气
    for (let i = 0; i < this.breathPuffs.length; i++) {
      const p = this.breathPuffs[i];
      const r = this.reindeer[p.reindeerIndex];
      p.age += dt;
      if (p.age >= p.life) {
        p.age -= p.life;
        p.origin.copy(r.noseWorld);
        const dirAngle = r.baseYaw + r.neckYaw;
        p.vel.set(Math.sin(dirAngle) * 0.24, 0.22, Math.cos(dirAngle) * 0.24);
      }

      const idx = i * 3;
      if (!r.visible || p.age > 1.35) {
        // 呼气间歇停顿，呈现真实的一呼一吸节奏
        this.breathPositions[idx] = r.x;
        this.breathPositions[idx + 1] = -999;
        this.breathPositions[idx + 2] = r.z;
      } else {
        const t = p.age;
        this.breathPositions[idx] = p.origin.x + p.vel.x * t + Math.sin(elapsed * 2.1 + i) * 0.05;
        this.breathPositions[idx + 1] = p.origin.y + p.vel.y * t + t * t * 0.05;
        this.breathPositions[idx + 2] = p.origin.z + p.vel.z * t;
      }
    }
    this.breathPoints.geometry.attributes.position.needsUpdate = true;
  }

  private updateWindowSilhouettes(elapsed: number, playerPos: THREE.Vector3): void {
    const dx = this.squareCenter.x - playerPos.x;
    const dz = this.squareCenter.y - playerPos.z;
    const visible = dx * dx + dz * dz <= CULL_DIST_SQ;
    this.silhouetteMesh.visible = visible;
    if (!visible) return;

    for (let i = 0; i < this.silhouettes.length; i++) {
      const s = this.silhouettes[i];
      const swayZ = Math.sin(elapsed * 0.85 + s.phase) * s.swayAmp;
      const bobY = Math.sin(elapsed * 1.35 + s.phase * 1.4) * 0.018;
      this.tmpObj.position.set(s.wx, s.wy + bobY, s.wz);
      this.tmpObj.rotation.order = 'YXZ';
      this.tmpObj.rotation.set(0, s.rotY, swayZ);
      this.tmpObj.scale.setScalar(s.scale);
      this.tmpObj.updateMatrix();
      this.silhouetteMesh.setMatrixAt(i, this.tmpObj.matrix);
    }
    this.silhouetteMesh.instanceMatrix.needsUpdate = true;
  }

  private updateCarolers(elapsed: number, playerPos: THREE.Vector3): void {
    const dx = this.carolersCenter.x - playerPos.x;
    const dz = this.carolersCenter.y - playerPos.z;
    const visible = dx * dx + dz * dz <= CULL_DIST_SQ;
    this.carolersGroup.visible = visible;
    if ('enabled' in this.carolerFillLight) {
      this.carolerFillLight.enabled = visible;
    }
    if (!visible) return;

    // 随圣诞颂歌柔和摇曳 + 轻柔呼吸起伏
    for (let i = 0; i < this.carolers.length; i++) {
      const c = this.carolers[i];
      const sway = Math.sin(elapsed * 1.9 + c.phase * 0.45) * 0.055;
      const nod = Math.sin(elapsed * 3.8 + c.phase) * 0.025;
      this.tmpObj.position.set(c.x, c.y, c.z);
      this.tmpObj.rotation.order = 'YXZ';
      this.tmpObj.rotation.set(nod, c.rotY, sway);
      this.tmpObj.scale.setScalar(c.scale);
      this.tmpObj.updateMatrix();
      this.carolerBodyMesh.setMatrixAt(i, this.tmpObj.matrix);
      this.carolerCandleMesh.setMatrixAt(i, this.tmpObj.matrix);
    }
    this.carolerBodyMesh.instanceMatrix.needsUpdate = true;
    this.carolerCandleMesh.instanceMatrix.needsUpdate = true;

    // 烛光暖色微弱摇曳
    this.carolerFillLight.intensity = 7.2 + Math.sin(elapsed * 7.4) * 0.55 + Math.cos(elapsed * 12.2) * 0.25;
  }
}
