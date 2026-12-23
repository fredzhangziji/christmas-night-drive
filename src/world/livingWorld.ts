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

  // 4) 环湖巡航冬夜轿车（5 Draw Calls: body + headlights + taillights + halo sprite + road pool）
  private passingCarGroup = new THREE.Group();
  private passingCarTaillightMat!: THREE.MeshStandardMaterial;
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
    const coatHex = 0x73523b;
    const creamHex = 0xd2c5b2;
    const lowerLegHex = 0x563d2c;
    const hoofHex = 0x221b17;

    const shadeBody = (_x: number, y: number, z: number, col: THREE.Color) => {
      // 柔和的腹部浅奶白渐变与背部暖栗色过渡
      const bellyT = THREE.MathUtils.smoothstep(0.95 - y, 0.0, 0.22);
      const rumpCream = THREE.MathUtils.smoothstep(-0.56 - z, 0.0, 0.16);
      const creamBlend = Math.max(bellyT * 0.78, rumpCream * 0.65);
      col.lerp(new THREE.Color(creamHex), creamBlend);
    };

    // 胸廓（略宽厚）
    const chest = new THREE.SphereGeometry(0.28, 12, 10);
    chest.scale(0.86, 1.0, 1.24);
    chest.translate(0, 1.02, 0.32);
    parts.push(toColoredGeo(chest, coatHex, shadeBody));

    // 躯干中段（修长柔顺）
    const mid = new THREE.SphereGeometry(0.26, 12, 10);
    mid.scale(0.84, 0.94, 1.85);
    mid.translate(0, 1.0, -0.02);
    parts.push(toColoredGeo(mid, coatHex, shadeBody));

    // 后臀圆润收束
    const rump = new THREE.SphereGeometry(0.26, 12, 10);
    rump.scale(0.88, 0.98, 1.28);
    rump.translate(0, 1.03, -0.39);
    parts.push(toColoredGeo(rump, coatHex, shadeBody));

    // 蓬松短白尾
    const tail = new THREE.ConeGeometry(0.068, 0.2, 8);
    tail.rotateX(-Math.PI * 0.68);
    tail.translate(0, 1.03, -0.71);
    parts.push(toColoredGeo(tail, 0xe0d8cc));

    // 颈根冬毛围领（与活动颈部衔接自然，低头抬头都不穿帮）
    const collar = new THREE.SphereGeometry(0.18, 10, 8);
    collar.scale(0.92, 1.05, 1.02);
    collar.translate(0, 1.07, 0.46);
    parts.push(toColoredGeo(collar, creamHex));

    // 四条修长优雅的鹿腿（自然错落站姿 + 上腿/下腿/深色偶蹄）
    const legs: { x: number; z: number; upperTilt: number; lowerTilt: number }[] = [
      { x: -0.145, z: 0.37, upperTilt: 0.06, lowerTilt: -0.04 },
      { x: 0.145, z: 0.32, upperTilt: -0.07, lowerTilt: 0.05 },
      { x: -0.155, z: -0.43, upperTilt: -0.14, lowerTilt: 0.1 },
      { x: 0.155, z: -0.38, upperTilt: -0.08, lowerTilt: 0.06 },
    ];

    for (const lg of legs) {
      const upper = new THREE.CylinderGeometry(0.072, 0.042, 0.5, 8);
      upper.rotateX(lg.upperTilt);
      upper.translate(lg.x, 0.75, lg.z);
      parts.push(toColoredGeo(upper, 0x684934));

      const knee = new THREE.SphereGeometry(0.044, 7, 6);
      knee.translate(lg.x, 0.5, lg.z + lg.upperTilt * 0.18);
      parts.push(toColoredGeo(knee, lowerLegHex));

      const lower = new THREE.CylinderGeometry(0.039, 0.028, 0.44, 7);
      lower.rotateX(lg.lowerTilt);
      lower.translate(lg.x, 0.28, lg.z + lg.upperTilt * 0.14);
      parts.push(toColoredGeo(lower, lowerLegHex));

      const hoof = new THREE.CylinderGeometry(0.032, 0.044, 0.085, 7);
      hoof.translate(lg.x, 0.04, lg.z + lg.upperTilt * 0.12);
      parts.push(toColoredGeo(hoof, hoofHex));
    }

    return mergeStrict(parts);
  }

  /**
   * 以颈根 (0, 1.06, 0.46) 为枢轴原点雕塑抬颈、纤长鹿首、湿润鼻尖、眼睛与灵动双耳
   */
  private buildReindeerHeadGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const coatHex = 0x73523b;
    const maneHex = 0xd6cab7;

    // 优雅微昂的脖颈
    const neckCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, -0.04, -0.03),
      new THREE.Vector3(0, 0.18, 0.11),
      new THREE.Vector3(0, 0.42, 0.24),
    ]);
    const neck = new THREE.TubeGeometry(neckCurve, 10, 0.115, 9, false);
    parts.push(
      toColoredGeo(neck, coatHex, (_x, y, z, col) => {
        const frontCream = THREE.MathUtils.smoothstep(z - y * 0.28, 0.04, 0.15);
        col.lerp(new THREE.Color(maneHex), frontCream * 0.82);
      }),
    );

    // 颈前蓬松浅色冬鬃
    const mane = new THREE.SphereGeometry(0.115, 8, 8);
    mane.scale(0.8, 1.55, 0.72);
    mane.rotateX(0.45);
    mane.translate(0, 0.16, 0.17);
    parts.push(toColoredGeo(mane, maneHex));

    // 颅骨
    const skull = new THREE.SphereGeometry(0.115, 10, 8);
    skull.scale(0.92, 0.94, 1.32);
    skull.translate(0, 0.47, 0.31);
    parts.push(toColoredGeo(skull, coatHex));

    // 修长鹿吻与浅灰绒鼻梁
    const snout = new THREE.CylinderGeometry(0.052, 0.084, 0.27, 9);
    snout.rotateX(Math.PI * 0.5 + 0.32);
    snout.translate(0, 0.41, 0.49);
    parts.push(
      toColoredGeo(snout, 0x8b6c55, (_x, _y, z, col) => {
        const tipT = THREE.MathUtils.smoothstep(z, 0.46, 0.61);
        col.lerp(new THREE.Color(0xc2b6a6), tipT * 0.68);
      }),
    );

    // 黑色湿润鼻头
    const nose = new THREE.SphereGeometry(0.048, 8, 6);
    nose.scale(1.02, 0.85, 0.86);
    nose.translate(0, 0.365, 0.62);
    parts.push(toColoredGeo(nose, 0x221b18));

    // 柔和深色双眸
    for (const side of [-1, 1]) {
      const eye = new THREE.SphereGeometry(0.021, 6, 6);
      eye.translate(side * 0.092, 0.495, 0.37);
      parts.push(toColoredGeo(eye, 0x111014));

      // 灵动叶形双耳（向外微翘）
      const ear = new THREE.SphereGeometry(0.052, 7, 6);
      ear.scale(0.45, 1.55, 0.75);
      ear.rotateZ(-side * 0.65);
      ear.rotateX(-0.22);
      ear.translate(side * 0.125, 0.57, 0.23);
      parts.push(toColoredGeo(ear, 0x694a36));
    }

    return mergeStrict(parts);
  }

  /**
   * 以颅顶角基 (0, 0.54, 0.27) 为本地原点的对称分叉曲线北欧驯鹿角（支持不同个体角幅缩放而零悬浮/穿模！）
   */
  private buildReindeerAntlerGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const antlerHex = 0xcbbda5;
    const ox = 0;
    const oy = 0.54;
    const oz = 0.27;

    const addBranch = (pts: [number, number, number][], rStart: number, rEnd: number, segs: number) => {
      const curve = new THREE.CatmullRomCurve3(pts.map(([x, y, z]) => new THREE.Vector3(x - ox, y - oy, z - oz)));
      const tube = new THREE.TubeGeometry(curve, segs, (rStart + rEnd) * 0.5, 6, false);
      // 沿曲线微收尖，让鹿角自然纤细
      const pos = tube.attributes.position;
      const center = new THREE.Vector3();
      const v = new THREE.Vector3();
      const ringSize = 7; // radialSegments + 1
      for (let i = 0; i <= segs; i++) {
        const t = i / segs;
        curve.getPointAt(t, center);
        const taper = THREE.MathUtils.lerp(rStart, rEnd, t) / ((rStart + rEnd) * 0.5);
        for (let j = 0; j < ringSize; j++) {
          const idx = i * ringSize + j;
          if (idx >= pos.count) continue;
          v.fromBufferAttribute(pos, idx).sub(center).multiplyScalar(taper).add(center);
          pos.setXYZ(idx, v.x, v.y, v.z);
        }
      }
      pos.needsUpdate = true;
      tube.computeVertexNormals();
      parts.push(toColoredGeo(tube, antlerHex));
    };

    for (const s of [-1, 1]) {
      // 主角干：从额骨向后外扬再优美向前上方弯曲成 C 弧
      addBranch(
        [
          [s * 0.055, 0.54, 0.27],
          [s * 0.15, 0.74, 0.15],
          [s * 0.28, 0.94, 0.15],
          [s * 0.27, 1.12, 0.31],
          [s * 0.19, 1.21, 0.47],
        ],
        0.022,
        0.008,
        12,
      );
      // 驯鹿标志性前探眉叉（Brow tine）
      addBranch(
        [
          [s * 0.085, 0.62, 0.23],
          [s * 0.095, 0.67, 0.38],
          [s * 0.065, 0.7, 0.51],
        ],
        0.015,
        0.007,
        6,
      );
      // 中段前伸副叉（Bez tine）
      addBranch(
        [
          [s * 0.21, 0.84, 0.15],
          [s * 0.24, 0.91, 0.3],
          [s * 0.2, 0.97, 0.42],
        ],
        0.014,
        0.006,
        6,
      );
      // 上端双冠叉
      addBranch(
        [
          [s * 0.28, 1.01, 0.21],
          [s * 0.35, 1.17, 0.22],
        ],
        0.012,
        0.005,
        5,
      );
      addBranch(
        [
          [s * 0.25, 1.1, 0.3],
          [s * 0.31, 1.25, 0.38],
        ],
        0.011,
        0.005,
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

  // ==================== 4. 环湖主干道远景冬夜巡航轿车 ====================

  private buildPassingWinterCar(): void {
    const net = getRoadNetwork();
    this.mainLoop = net.mainLoop;
    this.mainLoopLength = Math.max(100, this.mainLoop.getLength());

    const bodyParts: THREE.BufferGeometry[] = [];
    const paintHex = 0x1a2533; // 深午夜冬蓝灰金属漆
    const trimHex = 0x11151b;
    const glassHex = 0x0d1722;
    const snowCapHex = 0xc9d7e6;
    const rimHex = 0x808b9a;

    // 车身下盘与流线前舱/后备箱（车头朝 +Z）
    const lowerChassis = new THREE.BoxGeometry(1.82, 0.56, 4.38);
    lowerChassis.translate(0, 0.58, 0);
    bodyParts.push(toColoredGeo(lowerChassis, paintHex));

    // 微倾前引擎盖
    const hood = new THREE.BoxGeometry(1.74, 0.18, 1.38);
    hood.rotateX(0.08);
    hood.translate(0, 0.87, 1.35);
    bodyParts.push(toColoredGeo(hood, paintHex));

    // 座舱温室（梯形斜柱）
    const cabin = new THREE.CylinderGeometry(0.84, 1.08, 0.54, 4);
    cabin.rotateY(Math.PI / 4);
    cabin.scale(1.12, 1.0, 1.56);
    cabin.translate(0, 1.12, -0.18);
    bodyParts.push(toColoredGeo(cabin, glassHex));

    // 车顶金属盖与薄薄一层雪夜积雪
    const roof = new THREE.BoxGeometry(1.38, 0.08, 1.72);
    roof.translate(0, 1.39, -0.2);
    bodyParts.push(toColoredGeo(roof, snowCapHex));

    // 前后深色保险杠
    const frontBumper = new THREE.BoxGeometry(1.86, 0.24, 0.24);
    frontBumper.translate(0, 0.36, 2.18);
    bodyParts.push(toColoredGeo(frontBumper, trimHex));
    const rearBumper = new THREE.BoxGeometry(1.86, 0.26, 0.24);
    rearBumper.translate(0, 0.38, -2.18);
    bodyParts.push(toColoredGeo(rearBumper, trimHex));

    // 四只冬季轮胎与银色轮毂
    const wheelCoords: [number, number][] = [
      [-0.86, 1.36],
      [0.86, 1.36],
      [-0.86, -1.32],
      [0.86, -1.32],
    ];
    for (const [wx, wz] of wheelCoords) {
      const tire = new THREE.CylinderGeometry(0.34, 0.34, 0.24, 10);
      tire.rotateZ(Math.PI / 2);
      tire.translate(wx, 0.34, wz);
      bodyParts.push(toColoredGeo(tire, 0x14161a));

      const rim = new THREE.CylinderGeometry(0.19, 0.19, 0.26, 8);
      rim.rotateZ(Math.PI / 2);
      rim.translate(wx, 0.34, wz);
      bodyParts.push(toColoredGeo(rim, rimHex));
    }

    const sedanBodyMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.36,
      metalness: 0.52,
      envMapIntensity: 1.05,
    });
    const sedanBody = new THREE.Mesh(mergeStrict(bodyParts), sedanBodyMat);
    sedanBody.castShadow = true;
    sedanBody.receiveShadow = true;
    this.passingCarGroup.add(sedanBody);

    // 双暖白前大灯（合并为 1 Draw Call）
    const hlGeos: THREE.BufferGeometry[] = [];
    for (const sx of [-0.64, 0.64]) {
      const lens = new THREE.BoxGeometry(0.34, 0.13, 0.08);
      lens.translate(sx, 0.66, 2.19);
      hlGeos.push(lens);
    }
    const hlMat = new THREE.MeshStandardMaterial({
      color: 0xfff3d8,
      emissive: new THREE.Color('#ffdfa0'),
      emissiveIntensity: 3.1,
      roughness: 0.15,
    });
    const hlMesh = new THREE.Mesh(mergeStrict(hlGeos), hlMat);
    this.passingCarGroup.add(hlMesh);

    // 双深红贯穿式尾灯（刹车礼让时自动增亮，1 Draw Call）
    const tlGeos: THREE.BufferGeometry[] = [];
    for (const sx of [-0.64, 0.64]) {
      const tail = new THREE.BoxGeometry(0.38, 0.11, 0.08);
      tail.translate(sx, 0.68, -2.19);
      tlGeos.push(tail);
    }
    this.passingCarTaillightMat = new THREE.MeshStandardMaterial({
      color: 0xff4c38,
      emissive: new THREE.Color('#ff2214'),
      emissiveIntensity: 2.5,
      roughness: 0.2,
    });
    const tlMesh = new THREE.Mesh(mergeStrict(tlGeos), this.passingCarTaillightMat);
    this.passingCarGroup.add(tlMesh);

    // 前大灯柔和光晕精灵（1 Draw Call）
    const hlGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.42,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    hlGlow.position.set(0, 0.68, 2.38);
    hlGlow.scale.set(2.8, 1.5, 1);
    hlGlow.userData.skipGTAO = true;
    this.passingCarGroup.add(hlGlow);

    // 车头前方柔和路面暖光投射光斑（1 Draw Call，随车灯掠过雪路）
    const poolGeo = new THREE.PlaneGeometry(5.6, 12.5);
    poolGeo.rotateX(-Math.PI / 2);
    const poolMat = new THREE.MeshBasicMaterial({
      map: createHeadlightPoolTexture(),
      transparent: true,
      opacity: 0.5,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
    const poolMesh = new THREE.Mesh(poolGeo, poolMat);
    poolMesh.position.set(0, 0.16, 7.6);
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
    const laneOffset = 1.85;

    const curX = pt.x + rightX * laneOffset;
    const curZ = pt.z + rightZ * laneOffset;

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
    this.passingCarTaillightMat.emissiveIntensity = braking ? 4.2 : 2.4;

    if (dt > 0 && this.carSpeed > 0.02) {
      this.carCurveT = (this.carCurveT + (this.carSpeed * dt) / this.mainLoopLength) % 1;
    }

    // 3) 贴地定位与前后坡度俯仰对齐
    const pNow = this.mainLoop.getPointAt(this.carCurveT);
    const tNow = this.mainLoop.getTangentAt(this.carCurveT);
    const nLen = Math.hypot(tNow.x, tNow.z) || 1;
    const fx = tNow.x / nLen;
    const fz = tNow.z / nLen;
    const rx = -fz;
    const rz = fx;

    const wx = pNow.x + rx * laneOffset;
    const wz = pNow.z + rz * laneOffset;
    const wy = getTerrainHeight(wx, wz) + 0.08;
    const hFront = getTerrainHeight(wx + fx * 1.4, wz + fz * 1.4);
    const hRear = getTerrainHeight(wx - fx * 1.4, wz - fz * 1.4);
    const pitch = Math.atan2(hRear - hFront, 2.8);
    const yaw = Math.atan2(fx, fz);

    this.carWorldPos.set(wx, wy, wz);
    this.passingCarGroup.position.copy(this.carWorldPos);
    this.passingCarGroup.rotation.order = 'YXZ';
    this.passingCarGroup.rotation.set(pitch, yaw, 0);

    // 85m 距离剔除
    const distSq = (wx - playerPos.x) * (wx - playerPos.x) + (wz - playerPos.z) * (wz - playerPos.z);
    this.passingCarGroup.visible = distSq <= CULL_DIST_SQ;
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

      // 颈部枢轴在驯鹿局部空间 (0, 1.06, 0.46)
      const sinB = Math.sin(r.baseYaw);
      const cosB = Math.cos(r.baseYaw);
      const pivotX = r.x + sinB * 0.46 * r.scale;
      const pivotY = r.y - 0.02 + 1.06 * r.scale;
      const pivotZ = r.z + cosB * 0.46 * r.scale;

      this.tmpEuler.set(r.neckPitch, r.neckYaw, Math.sin(elapsed * 1.1 + r.phase) * 0.035, 'YXZ');
      this.tmpQuatB.setFromEuler(this.tmpEuler);
      const headQuat = this.tmpQuatA.multiply(this.tmpQuatB);

      this.tmpObj.position.set(pivotX, pivotY, pivotZ);
      this.tmpObj.quaternion.copy(headQuat);
      this.tmpObj.scale.setScalar(r.scale);
      this.tmpObj.updateMatrix();
      this.reindeerHeadMesh.setMatrixAt(i, this.tmpObj.matrix);

      // 鹿角严格锚定在颅顶角基 (0, 0.54, 0.27)，个体角幅缩放时零悬浮、零穿颈
      this.tmpVecB.set(0, 0.54, 0.27).multiplyScalar(r.scale).applyQuaternion(headQuat);
      this.tmpObj.position.set(pivotX + this.tmpVecB.x, pivotY + this.tmpVecB.y, pivotZ + this.tmpVecB.z);
      this.tmpObj.quaternion.copy(headQuat);
      this.tmpObj.scale.setScalar(r.scale * r.antlerScale);
      this.tmpObj.updateMatrix();
      this.reindeerAntlerMesh.setMatrixAt(i, this.tmpObj.matrix);

      // 更新鼻尖世界坐标用于发射寒夜呼气白雾
      this.tmpVecB.set(0, 0.365, 0.65).multiplyScalar(r.scale).applyQuaternion(headQuat);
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
