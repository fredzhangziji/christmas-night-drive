import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { ActivityPrompt, PlayMode } from '../types';
import {
  CABIN_POS,
  CAMPFIRE_POS,
  CollisionWorld,
  GIFT_PICKUP_POS,
  SQUARE_POS,
  SURPRISE_GIFT_POS,
  TREE_SWITCH_POS,
  getTerrainHeight,
  isInsideCabin,
  isOnFrozenLake,
  isOnPier,
} from '../world/terrain';
import { HOUSE_DOORS } from '../world/town';
import { createGlowTexture, createSoftMistTexture } from '../world/textures';
import { createJellycatGingerbreadMan, type GingerbreadPlushRig } from '../world/gingerbread';

export interface ActivityCallbacks {
  onToast: (msg: string) => void;
  onMidnight: () => void;
  onGiftPickedUp: (total: number) => void;
  onGiftDelivered: (houseId: string, houseName: string, delivered: number, total: number) => void;
  onTreeLit: () => void;
  onCampfireSitChanged: (sitting: boolean) => void;
  onSnowBuild: (kind: 'snowman' | 'angel', count: number) => void;
  onSnowballThrow: () => void;
  onSnowballHit: () => void;
  onGingerbreadUnboxed?: () => void;
  onGingerbreadGreet?: () => void;
}

export interface ActivitiesState {
  clockText: string;
  countdownSecLeft: number;
  midnightTriggered: boolean;
  giftsCarried: number;
  giftsDelivered: number;
  giftsTotal: number;
  treeLit: boolean;
  sittingCampfire: boolean;
  snowmenCount: number;
  midnightWaveProgress: number;
  gingerbreadUnboxed: boolean;
}

const COUNTDOWN_TOTAL_REAL_SEC = 720; // 12 分钟真实时间 = 游戏内 23:40 -> 00:00 (20 分钟)
const MAX_SNOWMEN = 8;
const MAX_SNOW_ANGELS = 10;
const SNOWBALL_POOL_SIZE = 12;
const SNOWBALL_GRAVITY = -14;
const POWDER_PARTICLE_COUNT = 64;
const CONFETTI_PARTICLE_COUNT = 48;
const UNBOX_ANIM_DURATION = 1.4;

function toColoredGeo(
  raw: THREE.BufferGeometry,
  hexColor: number,
  shadeFn?: (x: number, y: number, z: number, col: THREE.Color) => void,
): THREE.BufferGeometry {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  raw.dispose();
  if (g.attributes.uv) g.deleteAttribute('uv');
  if (g.attributes.uv2) g.deleteAttribute('uv2');
  if (!g.attributes.normal) g.computeVertexNormals();

  const pos = g.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const base = new THREE.Color(hexColor);
  const tmp = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    tmp.copy(base);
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
    throw new Error('ActivitiesSystem: failed to merge BufferGeometries');
  }
  merged.computeBoundingSphere();
  merged.computeBoundingBox();
  return merged;
}

/**
 * 羽化雪天使凹印贴花贴图（头印 + 双翼扫弧 + 蓬裙雪印，带冷蓝凹陷阴影与微亮雪脊边缘）
 */
function createSnowAngelTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, size, size);

    const drawHollow = (drawPath: () => void) => {
      ctx.save();
      ctx.filter = 'blur(5px)';
      ctx.strokeStyle = 'rgba(232, 244, 255, 0.34)';
      ctx.lineWidth = 10;
      drawPath();
      ctx.stroke();
      ctx.filter = 'blur(3px)';
      ctx.fillStyle = 'rgba(26, 46, 76, 0.56)';
      drawPath();
      ctx.fill();
      ctx.restore();
    };

    for (const s of [-1, 1]) {
      drawHollow(() => {
        ctx.beginPath();
        ctx.moveTo(128 + s * 10, 86);
        ctx.bezierCurveTo(128 + s * 56, 42, 128 + s * 106, 68, 128 + s * 108, 126);
        ctx.bezierCurveTo(128 + s * 102, 152, 128 + s * 62, 150, 128 + s * 18, 134);
        ctx.closePath();
      });
    }

    drawHollow(() => {
      ctx.beginPath();
      ctx.moveTo(116, 126);
      ctx.lineTo(140, 126);
      ctx.lineTo(176, 224);
      ctx.quadraticCurveTo(128, 238, 80, 224);
      ctx.closePath();
    });

    drawHollow(() => {
      ctx.beginPath();
      ctx.ellipse(128, 108, 18, 30, 0, 0, Math.PI * 2);
    });

    drawHollow(() => {
      ctx.beginPath();
      ctx.arc(128, 56, 21, 0, Math.PI * 2);
    });
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 构建单个带缎带与蝴蝶结的圣诞礼物盒几何体（底面位于 y=0）
 */
function buildGiftBoxGeometry(
  w: number,
  h: number,
  d: number,
  wrapHex: number,
  ribbonHex: number,
): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  const box = new THREE.BoxGeometry(w, h, d);
  box.translate(0, h * 0.5, 0);
  parts.push(toColoredGeo(box, wrapHex));

  const lid = new THREE.BoxGeometry(w + 0.03, Math.min(0.11, h * 0.24), d + 0.03);
  lid.translate(0, h - Math.min(0.11, h * 0.24) * 0.42, 0);
  parts.push(toColoredGeo(lid, wrapHex));

  const rw = Math.max(0.06, Math.min(w, d) * 0.16);
  const ribX = new THREE.BoxGeometry(w + 0.045, h + 0.025, rw);
  ribX.translate(0, h * 0.5 + 0.008, 0);
  parts.push(toColoredGeo(ribX, ribbonHex));

  const ribZ = new THREE.BoxGeometry(rw, h + 0.025, d + 0.045);
  ribZ.translate(0, h * 0.5 + 0.008, 0);
  parts.push(toColoredGeo(ribZ, ribbonHex));

  for (const s of [-1, 1]) {
    const loop = new THREE.TorusGeometry(rw * 0.85, rw * 0.24, 6, 10);
    loop.rotateY(s * 0.35);
    loop.rotateZ(s * 0.52);
    loop.translate(s * rw * 0.72, h + rw * 0.65, 0);
    parts.push(toColoredGeo(loop, ribbonHex));
  }
  const knot = new THREE.SphereGeometry(rw * 0.36, 7, 6);
  knot.translate(0, h + rw * 0.38, 0);
  parts.push(toColoredGeo(knot, ribbonHex));

  return mergeStrict(parts);
}

/**
 * 构建中空豪华大号红丝绒圣诞神秘礼盒主体（0.94 × 0.74 × 0.94）+ 可分离铰链礼盒盖（带饱满金色蝴蝶结）
 */
function buildHeroSurpriseBoxParts(): {
  baseGeo: THREE.BufferGeometry;
  cushionGeo: THREE.BufferGeometry;
  lidGeo: THREE.BufferGeometry;
} {
  const w = 0.94;
  const h = 0.74;
  const d = 0.94;
  const wall = 0.062;
  const velvetHex = 0xb81828;
  const velvetInnerHex = 0xe8d5b0;
  const goldHex = 0xf0c65a;
  const goldDeepHex = 0xd9a43c;

  // 1) 中空礼盒底座与四面丝绒厚壁 + 暖金内衬 + 外部十字丝绸金缎带
  const baseParts: THREE.BufferGeometry[] = [];

  const floor = new THREE.BoxGeometry(w, 0.07, d);
  floor.translate(0, 0.035, 0);
  baseParts.push(toColoredGeo(floor, velvetHex));

  // 四面外墙
  const frontWall = new THREE.BoxGeometry(w, h, wall);
  frontWall.translate(0, h * 0.5, d * 0.5 - wall * 0.5);
  baseParts.push(toColoredGeo(frontWall, velvetHex));

  const backWall = new THREE.BoxGeometry(w, h, wall);
  backWall.translate(0, h * 0.5, -d * 0.5 + wall * 0.5);
  baseParts.push(toColoredGeo(backWall, velvetHex));

  const leftWall = new THREE.BoxGeometry(wall, h, d - wall * 2);
  leftWall.translate(-w * 0.5 + wall * 0.5, h * 0.5, 0);
  baseParts.push(toColoredGeo(leftWall, velvetHex));

  const rightWall = new THREE.BoxGeometry(wall, h, d - wall * 2);
  rightWall.translate(w * 0.5 - wall * 0.5, h * 0.5, 0);
  baseParts.push(toColoredGeo(rightWall, velvetHex));

  // 内壁暖香槟金丝绸内衬薄板（开盒后层次丰富精致）
  const innerSize = w - wall * 2 - 0.008;
  const innerFloor = new THREE.BoxGeometry(innerSize, 0.02, innerSize);
  innerFloor.translate(0, 0.08, 0);
  baseParts.push(toColoredGeo(innerFloor, velvetInnerHex));

  for (const s of [-1, 1]) {
    const linZ = new THREE.BoxGeometry(innerSize, h - 0.1, 0.014);
    linZ.translate(0, h * 0.5 + 0.02, s * (innerSize * 0.5 - 0.006));
    baseParts.push(toColoredGeo(linZ, velvetInnerHex));

    const linX = new THREE.BoxGeometry(0.014, h - 0.1, innerSize);
    linX.translate(s * (innerSize * 0.5 - 0.006), h * 0.5 + 0.02, 0);
    baseParts.push(toColoredGeo(linX, velvetInnerHex));
  }

  // 外壁四面十字缎带 + 盒口金色滚边
  const ribW = 0.155;
  const ribThick = 0.022;
  for (const s of [-1, 1]) {
    const rFB = new THREE.BoxGeometry(ribW, h + 0.006, ribThick);
    rFB.translate(0, h * 0.5, s * (d * 0.5 + ribThick * 0.35));
    baseParts.push(toColoredGeo(rFB, goldHex));

    const rLR = new THREE.BoxGeometry(ribThick, h + 0.006, ribW);
    rLR.translate(s * (w * 0.5 + ribThick * 0.35), h * 0.5, 0);
    baseParts.push(toColoredGeo(rLR, goldHex));
  }
  // 盒口精致金镶边
  for (const s of [-1, 1]) {
    const trimZ = new THREE.BoxGeometry(w + 0.014, 0.024, 0.024);
    trimZ.translate(0, h - 0.01, s * (d * 0.5 - 0.012));
    baseParts.push(toColoredGeo(trimZ, goldDeepHex));

    const trimX = new THREE.BoxGeometry(0.024, 0.024, d + 0.014);
    trimX.translate(s * (w * 0.5 - 0.012), h - 0.01, 0);
    baseParts.push(toColoredGeo(trimX, goldDeepHex));
  }

  // 2) 盒内蓬松香槟奶油雪梨纸托垫（严格收于内壁 0.40m 以内，随拆盒轻柔承托姜饼人玩偶脚底，零穿模零悬空）
  const cushionParts: THREE.BufferGeometry[] = [];
  const mainPad = new THREE.CylinderGeometry(0.34, 0.36, 0.24, 16);
  mainPad.translate(0, -0.12, 0);
  cushionParts.push(toColoredGeo(mainPad, 0xf2e4c8));

  for (let i = 0; i < 8; i++) {
    const ang = (i / 8) * Math.PI * 2;
    const puff = new THREE.SphereGeometry(0.115, 9, 7);
    puff.scale(1.12, 0.62, 0.88);
    puff.translate(Math.cos(ang) * 0.24, -0.035 + (i % 2) * 0.022, Math.sin(ang) * 0.24);
    cushionParts.push(toColoredGeo(puff, i % 2 === 0 ? 0xf8eed9 : 0xebd8b4));
  }

  // 3) 可分离铰链礼盒盖（枢轴在后沿 z = 0，盖体向前延伸至 z = +0.98，带饱满立体金蝴蝶结）
  const lidParts: THREE.BufferGeometry[] = [];
  const lidW = w + 0.06;
  const lidH = 0.145;
  const lidD = d + 0.06;
  const lidCenterZ = lidD * 0.5 - 0.01;

  const lidCap = new THREE.BoxGeometry(lidW, lidH, lidD);
  lidCap.translate(0, lidH * 0.5 - 0.03, lidCenterZ);
  lidParts.push(toColoredGeo(lidCap, 0xc41c2c));

  // 盒盖十字金缎带
  const lidRibX = new THREE.BoxGeometry(lidW + 0.022, lidH + 0.016, ribW);
  lidRibX.translate(0, lidH * 0.5 - 0.026, lidCenterZ);
  lidParts.push(toColoredGeo(lidRibX, goldHex));

  const lidRibZ = new THREE.BoxGeometry(ribW, lidH + 0.016, lidD + 0.022);
  lidRibZ.translate(0, lidH * 0.5 - 0.026, lidCenterZ);
  lidParts.push(toColoredGeo(lidRibZ, goldHex));

  // 盒顶四瓣饱满绸缎金色大蝴蝶结 + 飘逸丝带尾 + 中央圆结
  const bowBaseY = lidH - 0.02;
  const loopAngles = [0.22, Math.PI - 0.22, -0.58, Math.PI + 0.58];
  for (let i = 0; i < loopAngles.length; i++) {
    const ang = loopAngles[i];
    const loop = new THREE.TorusGeometry(0.145, 0.042, 8, 16);
    loop.scale(1.18, 0.78, 0.72);
    loop.rotateZ(0.42);
    loop.rotateY(ang);
    loop.translate(
      Math.cos(ang) * 0.14,
      bowBaseY + 0.095 + (i >= 2 ? 0.015 : 0),
      lidCenterZ - Math.sin(ang) * 0.14,
    );
    lidParts.push(toColoredGeo(loop, i % 2 === 0 ? goldHex : 0xf6d374));
  }
  // 两条俏皮弯翘丝带尾
  for (const s of [-1, 1]) {
    const tail = new THREE.BoxGeometry(0.11, 0.022, 0.28);
    tail.rotateY(s * 0.45);
    tail.rotateX(0.18);
    tail.translate(s * 0.14, bowBaseY + 0.032, lidCenterZ + 0.18);
    lidParts.push(toColoredGeo(tail, goldDeepHex));
  }
  const knot = new THREE.SphereGeometry(0.068, 10, 8);
  knot.scale(1.08, 0.92, 1.08);
  knot.translate(0, bowBaseY + 0.062, lidCenterZ);
  lidParts.push(toColoredGeo(knot, 0xf7d87c));

  return {
    baseGeo: mergeStrict(baseParts),
    cushionGeo: mergeStrict(cushionParts),
    lidGeo: mergeStrict(lidParts),
  };
}

/**
 * 构建 3 层可爱圣诞雪人（雪球、煤块眼纽扣、胡萝卜鼻、深红围巾、树枝双臂、红色绒球冬帽，底面 y=0）
 */
function buildSnowmanGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const snowHex = 0xe9f1f9;
  const shadeSnow = (_x: number, y: number, _z: number, col: THREE.Color) => {
    const shadowT = THREE.MathUtils.smoothstep(0.32 - y, 0, 0.32);
    col.lerp(new THREE.Color(0xbdcde0), shadowT * 0.32);
  };

  const bot = new THREE.SphereGeometry(0.48, 14, 10);
  bot.scale(1.04, 0.92, 1.04);
  bot.translate(0, 0.39, 0);
  parts.push(toColoredGeo(bot, snowHex, shadeSnow));

  const mid = new THREE.SphereGeometry(0.35, 13, 10);
  mid.scale(1.02, 0.94, 1.02);
  mid.translate(0, 0.98, 0);
  parts.push(toColoredGeo(mid, snowHex, shadeSnow));

  const head = new THREE.SphereGeometry(0.24, 12, 9);
  head.translate(0, 1.44, 0);
  parts.push(toColoredGeo(head, snowHex, shadeSnow));

  const coalHex = 0x191c22;
  for (const sx of [-0.082, 0.082]) {
    const eye = new THREE.SphereGeometry(0.028, 7, 6);
    eye.translate(sx, 1.49, 0.215);
    parts.push(toColoredGeo(eye, coalHex));
  }
  for (let i = -2; i <= 2; i++) {
    const ang = i * 0.24;
    const pebble = new THREE.SphereGeometry(0.015, 5, 5);
    pebble.translate(Math.sin(ang) * 0.14, 1.37 + Math.abs(i) * 0.012, 0.215);
    parts.push(toColoredGeo(pebble, coalHex));
  }
  for (let i = 0; i < 3; i++) {
    const btn = new THREE.SphereGeometry(0.028, 6, 6);
    btn.translate(0, 1.1 - i * 0.14, 0.335 - Math.abs(i - 1) * 0.015);
    parts.push(toColoredGeo(btn, coalHex));
  }

  const carrot = new THREE.ConeGeometry(0.038, 0.24, 8);
  carrot.rotateX(Math.PI / 2);
  carrot.translate(0, 1.43, 0.31);
  parts.push(toColoredGeo(carrot, 0xeb6b1c));

  const scarfHex = 0xb8222a;
  const scarfRing = new THREE.TorusGeometry(0.215, 0.056, 8, 16);
  scarfRing.rotateX(Math.PI / 2);
  scarfRing.translate(0, 1.24, 0);
  parts.push(toColoredGeo(scarfRing, scarfHex));

  const scarfTail = new THREE.BoxGeometry(0.11, 0.34, 0.05);
  scarfTail.rotateZ(-0.18);
  scarfTail.rotateX(-0.22);
  scarfTail.translate(0.16, 1.07, 0.26);
  parts.push(toColoredGeo(scarfTail, scarfHex));

  const twigHex = 0x4c3422;
  for (const s of [-1, 1]) {
    const arm = new THREE.CylinderGeometry(0.016, 0.024, 0.62, 6);
    arm.rotateZ(-s * 1.12);
    arm.translate(s * 0.56, 1.08, 0.02);
    parts.push(toColoredGeo(arm, twigHex));

    const fork = new THREE.CylinderGeometry(0.01, 0.015, 0.2, 5);
    fork.rotateZ(-s * 0.52);
    fork.translate(s * 0.78, 1.24, 0.04);
    parts.push(toColoredGeo(fork, twigHex));
  }

  const hatBrim = new THREE.TorusGeometry(0.205, 0.042, 7, 14);
  hatBrim.rotateX(Math.PI / 2);
  hatBrim.translate(0, 1.61, 0);
  parts.push(toColoredGeo(hatBrim, 0xf2eee8));

  const hatCone = new THREE.ConeGeometry(0.2, 0.32, 10);
  hatCone.rotateZ(-0.22);
  hatCone.translate(0.03, 1.76, 0);
  parts.push(toColoredGeo(hatCone, 0xb21e28));

  const pom = new THREE.SphereGeometry(0.052, 7, 6);
  pom.translate(0.08, 1.92, 0);
  parts.push(toColoredGeo(pom, 0xf6f3ee));

  return mergeStrict(parts);
}

interface DoorstepMarker {
  doorId: string;
  doorName: string;
  x: number;
  y: number;
  z: number;
  rotY: number;
  markerGroup: THREE.Group;
  ringMesh: THREE.Mesh;
  sparkle: THREE.Sprite;
  deliveredGift: THREE.Mesh | null;
  deliverAnim: number;
}

interface SnowmanSlot {
  x: number;
  y: number;
  z: number;
  yaw: number;
  anim: number;
}

interface SnowballSlot {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
}

interface PowderParticle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  life: number;
}

interface ConfettiParticle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  life: number;
}

/**
 * 圣诞雪夜全交互玩法系统：
 * A) 23:40 -> 00:00 零点倒计时主线与时间节点引导
 * B) 圣诞广场神秘红金大礼盒拆箱 + 3D Jellycat 姜饼人毛绒玩偶互动
 * C) 圣诞广场 4 份礼物领取与木屋门口派送任务（基于 HOUSE_DOORS）
 * D) 圣诞巨树木制拉闸开关
 * E) 林间篝火坐下烤火听吉他模式
 * F) 雪地互动（堆雪人、印雪天使、真实重力丢雪球 + 飞雪粉尘爆散）
 */
export class ActivitiesSystem {
  readonly group = new THREE.Group();

  private readonly collisions: CollisionWorld;
  private readonly callbacks: ActivityCallbacks;

  // A) 零点倒计时状态
  private countdownSecLeft = COUNTDOWN_TOTAL_REAL_SEC;
  private clockText = '23:40';
  private midnightTriggered = false;
  private midnightWaveProgress = 0;
  private toast2344Fired = false;
  private toast2350Fired = false;
  private toast2357Fired = false;

  // B) 神秘圣诞礼盒 & 3D Jellycat 姜饼人玩偶
  private gingerbreadUnboxed = false;
  private unboxProgress = 0;
  private gingerbreadExcitedTimer = 0;
  private surpriseGiftGroup = new THREE.Group();
  private surpriseLidPivot = new THREE.Group();
  private surpriseCushionMesh!: THREE.Mesh;
  private surpriseBeaconRing!: THREE.Mesh;
  private surpriseBeaconSprite!: THREE.Sprite;
  private surpriseAccentLight!: THREE.PointLight;
  private gingerbreadRig!: GingerbreadPlushRig;
  private confettiParticles: ConfettiParticle[] = [];
  private confettiPositions!: Float32Array;
  private confettiPoints!: THREE.Points;
  private confettiNextCursor = 0;

  // C) 礼物任务状态与模型
  private readonly giftsTotal: number;
  private giftsPickedUp = false;
  private giftsCarried = 0;
  private giftsDelivered = 0;
  private readonly deliveredHouseIds = new Set<string>();
  private giftStackGroup = new THREE.Group();
  private giftBeaconSprite!: THREE.Sprite;
  private giftBeaconRing!: THREE.Mesh;
  private doorstepMarkers: DoorstepMarker[] = [];

  // D) 圣诞巨树灯开关状态与模型
  private treeLit = false;
  private switchLeverPivot = new THREE.Group();
  private switchLampMat!: THREE.MeshStandardMaterial;
  private switchGlowSprite!: THREE.Sprite;
  private leverAnim = 0;

  // E) 篝火烤火坐姿状态
  private sittingCampfire = false;

  // F) 雪地互动：堆雪人 + 雪天使 + 抛物线雪球池
  private snowmenCount = 0;
  private snowmen: SnowmanSlot[] = [];
  private snowmanInstanced!: THREE.InstancedMesh;

  private snowAngelCount = 0;
  private snowAngelInstanced!: THREE.InstancedMesh;

  private snowballs: SnowballSlot[] = [];
  private snowballInstanced!: THREE.InstancedMesh;

  private powderParticles: PowderParticle[] = [];
  private powderPositions!: Float32Array;
  private powderPoints!: THREE.Points;
  private powderNextCursor = 0;

  // 共享材质与临时向量
  private readonly warmGlowTex = createGlowTexture('#ffdf9e', '#ff9b3d');
  private readonly softMistTex = createSoftMistTexture();
  private readonly giftMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.42,
    metalness: 0.12,
    envMapIntensity: 0.72,
  });
  private readonly tmpObj = new THREE.Object3D();
  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpQuatA = new THREE.Quaternion();
  private readonly tmpQuatB = new THREE.Quaternion();
  private readonly zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);

  constructor(scene: THREE.Scene, collisions: CollisionWorld, callbacks: ActivityCallbacks) {
    this.collisions = collisions;
    this.callbacks = callbacks;
    this.giftsTotal = HOUSE_DOORS.length;

    this.buildSurpriseGiftBox();
    this.buildGiftPickupStack();
    this.buildDoorstepMarkers();
    this.buildTreeSwitchPost();
    this.buildSnowPlayPools();

    scene.add(this.group);
  }

  // ==================== 场景道具构建 ====================

  private buildSurpriseGiftBox(): void {
    const baseY = getTerrainHeight(SURPRISE_GIFT_POS.x, SURPRISE_GIFT_POS.z) + 0.14;
    this.surpriseGiftGroup.position.set(SURPRISE_GIFT_POS.x, baseY, SURPRISE_GIFT_POS.z);
    // 面向圣诞广场南偏东合影视角（与 Photo Mode 默认机位 photoOrbitYaw = 0.25 精准正面相对！）
    this.surpriseGiftGroup.rotation.y = 0.25;

    const { baseGeo, cushionGeo, lidGeo } = buildHeroSurpriseBoxParts();
    const heroBoxMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.38,
      metalness: 0.16,
      envMapIntensity: 0.82,
    });

    const baseMesh = new THREE.Mesh(baseGeo, heroBoxMat);
    baseMesh.castShadow = true;
    baseMesh.receiveShadow = true;
    this.surpriseGiftGroup.add(baseMesh);

    // 盒内香槟金雪梨纸软垫（拆盒时托起姜饼人至盒口高度）
    const cushionMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.02,
      envMapIntensity: 0.35,
    });
    this.surpriseCushionMesh = new THREE.Mesh(cushionGeo, cushionMat);
    this.surpriseCushionMesh.position.set(0, 0.34, 0);
    this.surpriseCushionMesh.receiveShadow = true;
    this.surpriseGiftGroup.add(this.surpriseCushionMesh);

    // 可翻开的后沿铰链礼盒盖
    this.surpriseLidPivot.position.set(0, 0.74, -0.49);
    const lidMesh = new THREE.Mesh(lidGeo, heroBoxMat);
    lidMesh.castShadow = true;
    lidMesh.receiveShadow = true;
    this.surpriseLidPivot.add(lidMesh);
    this.surpriseGiftGroup.add(this.surpriseLidPivot);

    // 预构建 3D Jellycat 姜饼人毛绒玩偶（合盖时藏于盒内，拆盒时轻盈升起挥手！）
    this.gingerbreadRig = createJellycatGingerbreadMan(0.72);
    this.gingerbreadRig.group.position.set(0, 0.10, 0.02);
    this.gingerbreadRig.group.scale.setScalar(0.46);
    this.gingerbreadRig.group.visible = false;
    this.surpriseGiftGroup.add(this.gingerbreadRig.group);

    // 地面暖金光环提示（skipGTAO）
    const ringGeo = new THREE.RingGeometry(0.84, 1.18, 32);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xffd87c,
      transparent: true,
      opacity: 0.48,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.surpriseBeaconRing = new THREE.Mesh(ringGeo, ringMat);
    this.surpriseBeaconRing.position.y = 0.03;
    this.surpriseBeaconRing.userData.skipGTAO = true;
    this.surpriseGiftGroup.add(this.surpriseBeaconRing);

    // 漂浮金色星光信标（skipGTAO）
    this.surpriseBeaconSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.76,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    this.surpriseBeaconSprite.position.set(0, 1.56, 0);
    this.surpriseBeaconSprite.scale.set(1.55, 1.55, 1);
    this.surpriseBeaconSprite.userData.skipGTAO = true;
    this.surpriseGiftGroup.add(this.surpriseBeaconSprite);

    // 柔和无阴影暖金展示补光（启动预编译一次性就位，绝不切 castShadow，夜色下清晰照亮绒毛细节！）
    this.surpriseAccentLight = new THREE.PointLight(0xffdea8, 1.6, 5.4, 1.8);
    this.surpriseAccentLight.castShadow = false;
    this.surpriseAccentLight.position.set(0.35, 1.52, 1.05);
    this.surpriseGiftGroup.add(this.surpriseAccentLight);

    // 拆盒与打招呼金色星屑彩带粒子池（1 Draw Call，skipGTAO）
    this.confettiPositions = new Float32Array(CONFETTI_PARTICLE_COUNT * 3);
    const confettiColors = new Float32Array(CONFETTI_PARTICLE_COUNT * 3);
    const sparklePalette = [
      new THREE.Color(0xffe27a),
      new THREE.Color(0xffb84d),
      new THREE.Color(0xfff4d6),
      new THREE.Color(0xff6b72),
    ];
    for (let i = 0; i < CONFETTI_PARTICLE_COUNT; i++) {
      this.confettiParticles.push({
        active: false,
        pos: new THREE.Vector3(0, -999, 0),
        vel: new THREE.Vector3(),
        age: 0,
        life: 1.4,
      });
      this.confettiPositions[i * 3 + 1] = -999;
      const col = sparklePalette[i % sparklePalette.length];
      confettiColors[i * 3] = col.r;
      confettiColors[i * 3 + 1] = col.g;
      confettiColors[i * 3 + 2] = col.b;
    }
    const confettiGeo = new THREE.BufferGeometry();
    confettiGeo.setAttribute('position', new THREE.BufferAttribute(this.confettiPositions, 3));
    confettiGeo.setAttribute('color', new THREE.BufferAttribute(confettiColors, 3));
    const confettiMat = new THREE.PointsMaterial({
      size: 0.24,
      map: this.warmGlowTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.confettiPoints = new THREE.Points(confettiGeo, confettiMat);
    this.confettiPoints.frustumCulled = false;
    this.confettiPoints.visible = false;
    this.confettiPoints.userData.skipGTAO = true;
    this.surpriseGiftGroup.add(this.confettiPoints);

    this.group.add(this.surpriseGiftGroup);
    this.collisions.addCircle(SURPRISE_GIFT_POS.x, SURPRISE_GIFT_POS.z, 0.75);
  }

  private spawnConfettiBurst(count: number, originY: number, boost = 1.0): void {
    for (let i = 0; i < count; i++) {
      const p = this.confettiParticles[this.confettiNextCursor];
      this.confettiNextCursor = (this.confettiNextCursor + 1) % CONFETTI_PARTICLE_COUNT;
      const ang = (i / Math.max(1, count)) * Math.PI * 2 + Math.random() * 0.55;
      const radialSpd = (0.65 + Math.random() * 1.45) * boost;
      p.active = true;
      p.age = 0;
      p.life = 0.95 + Math.random() * 0.75;
      p.pos.set(
        (Math.random() - 0.5) * 0.34,
        originY + Math.random() * 0.16,
        (Math.random() - 0.5) * 0.34,
      );
      p.vel.set(
        Math.cos(ang) * radialSpd,
        (2.1 + Math.random() * 2.1) * boost,
        Math.sin(ang) * radialSpd,
      );
    }
    this.confettiPoints.visible = true;
  }

  private buildGiftPickupStack(): void {
    const baseY = getTerrainHeight(GIFT_PICKUP_POS.x, GIFT_PICKUP_POS.z) + 0.14;
    this.giftStackGroup.position.set(GIFT_PICKUP_POS.x, baseY, GIFT_PICKUP_POS.z);

    const specs: {
      w: number;
      h: number;
      d: number;
      x: number;
      y: number;
      z: number;
      rotY: number;
      wrap: number;
      rib: number;
    }[] = [
      { w: 0.62, h: 0.52, d: 0.56, x: -0.34, y: 0, z: 0.12, rotY: 0.22, wrap: 0xb8222a, rib: 0xe6be5c },
      { w: 0.56, h: 0.46, d: 0.54, x: 0.34, y: 0, z: 0.08, rotY: -0.34, wrap: 0x1d5f3c, rib: 0xe8c468 },
      { w: 0.52, h: 0.42, d: 0.48, x: 0.02, y: 0, z: -0.44, rotY: 0.48, wrap: 0xc98f2e, rib: 0xb32028 },
      { w: 0.44, h: 0.38, d: 0.44, x: -0.02, y: 0.48, z: 0.06, rotY: -0.18, wrap: 0x8e2444, rib: 0xf4dca0 },
    ];

    const stackGeos: THREE.BufferGeometry[] = [];
    for (const sp of specs) {
      const g = buildGiftBoxGeometry(sp.w, sp.h, sp.d, sp.wrap, sp.rib);
      g.rotateY(sp.rotY);
      g.translate(sp.x, sp.y, sp.z);
      stackGeos.push(g);
    }

    const stackMesh = new THREE.Mesh(mergeStrict(stackGeos), this.giftMat);
    stackMesh.castShadow = true;
    stackMesh.receiveShadow = true;
    this.giftStackGroup.add(stackMesh);

    const ringGeo = new THREE.RingGeometry(0.88, 1.16, 28);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xffd27a,
      transparent: true,
      opacity: 0.42,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.giftBeaconRing = new THREE.Mesh(ringGeo, ringMat);
    this.giftBeaconRing.position.y = 0.03;
    this.giftBeaconRing.userData.skipGTAO = true;
    this.giftStackGroup.add(this.giftBeaconRing);

    this.giftBeaconSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.65,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    this.giftBeaconSprite.position.set(0, 1.38, 0);
    this.giftBeaconSprite.scale.set(1.25, 1.25, 1);
    this.giftBeaconSprite.userData.skipGTAO = true;
    this.giftStackGroup.add(this.giftBeaconSprite);

    this.group.add(this.giftStackGroup);
  }

  private buildDoorstepMarkers(): void {
    const ringGeo = new THREE.RingGeometry(0.56, 0.78, 24);
    ringGeo.rotateX(-Math.PI / 2);

    for (let i = 0; i < HOUSE_DOORS.length; i++) {
      const door = HOUSE_DOORS[i];
      const y = getTerrainHeight(door.x, door.z) + 0.04;

      const markerGroup = new THREE.Group();
      markerGroup.position.set(door.x, y, door.z);
      markerGroup.visible = false;

      const ringMat = new THREE.MeshBasicMaterial({
        color: 0xffd478,
        transparent: true,
        opacity: 0.48,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const ringMesh = new THREE.Mesh(ringGeo, ringMat);
      ringMesh.position.y = 0.03;
      ringMesh.userData.skipGTAO = true;

      const sparkle = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: this.warmGlowTex,
          transparent: true,
          opacity: 0.62,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      sparkle.position.set(0, 0.92, 0);
      sparkle.scale.set(1.15, 1.15, 1);
      sparkle.userData.skipGTAO = true;

      markerGroup.add(ringMesh, sparkle);
      this.group.add(markerGroup);

      this.doorstepMarkers.push({
        doorId: door.id,
        doorName: door.name,
        x: door.x,
        y,
        z: door.z,
        rotY: door.rotY,
        markerGroup,
        ringMesh,
        sparkle,
        deliveredGift: null,
        deliverAnim: 0,
      });
    }
  }

  private buildTreeSwitchPost(): void {
    const baseY = getTerrainHeight(TREE_SWITCH_POS.x, TREE_SWITCH_POS.z) + 0.14;
    const postGroup = new THREE.Group();
    postGroup.position.set(TREE_SWITCH_POS.x, baseY, TREE_SWITCH_POS.z);
    // 朝向圣诞树广场外侧方便拉闸操作
    postGroup.rotation.y = Math.atan2(
      TREE_SWITCH_POS.x - SQUARE_POS.x,
      TREE_SWITCH_POS.z - SQUARE_POS.z,
    );

    const postParts: THREE.BufferGeometry[] = [];
    const plinth = new THREE.CylinderGeometry(0.16, 0.2, 0.18, 8);
    plinth.translate(0, 0.09, 0);
    postParts.push(toColoredGeo(plinth, 0x3b2a1e));

    const pole = new THREE.CylinderGeometry(0.068, 0.082, 1.24, 8);
    pole.translate(0, 0.68, 0);
    postParts.push(toColoredGeo(pole, 0x4b3525));

    const box = new THREE.BoxGeometry(0.24, 0.3, 0.18);
    box.translate(0, 0.96, 0.08);
    postParts.push(toColoredGeo(box, 0x876a38));

    const cap = new THREE.CylinderGeometry(0.11, 0.12, 0.06, 8);
    cap.translate(0, 1.32, 0);
    postParts.push(toColoredGeo(cap, 0x2c1e15));

    const postMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.78,
      metalness: 0.16,
    });
    const postMesh = new THREE.Mesh(mergeStrict(postParts), postMat);
    postMesh.castShadow = true;
    postMesh.receiveShadow = true;
    postGroup.add(postMesh);

    this.switchLeverPivot.position.set(0, 0.96, 0.17);
    const leverGeos: THREE.BufferGeometry[] = [];
    const rod = new THREE.CylinderGeometry(0.016, 0.016, 0.22, 6);
    rod.translate(0, 0.11, 0);
    leverGeos.push(toColoredGeo(rod, 0xc8a258));
    const knob = new THREE.SphereGeometry(0.044, 8, 6);
    knob.translate(0, 0.22, 0);
    leverGeos.push(toColoredGeo(knob, 0xc42828));
    const leverMesh = new THREE.Mesh(mergeStrict(leverGeos), postMat);
    this.switchLeverPivot.add(leverMesh);
    this.switchLeverPivot.rotation.x = 1.15;
    postGroup.add(this.switchLeverPivot);

    this.switchLampMat = new THREE.MeshStandardMaterial({
      color: 0xffe4aa,
      emissive: new THREE.Color('#ffaa3d'),
      emissiveIntensity: 1.8,
      roughness: 0.2,
    });
    const lampBulb = new THREE.Mesh(new THREE.SphereGeometry(0.095, 10, 8), this.switchLampMat);
    lampBulb.position.set(0, 1.44, 0);
    postGroup.add(lampBulb);

    this.switchGlowSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.45,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    this.switchGlowSprite.position.set(0, 1.44, 0);
    this.switchGlowSprite.scale.set(1.1, 1.1, 1);
    this.switchGlowSprite.userData.skipGTAO = true;
    postGroup.add(this.switchGlowSprite);

    this.group.add(postGroup);
    this.collisions.addCircle(TREE_SWITCH_POS.x, TREE_SWITCH_POS.z, 0.24, true, false);
  }

  private buildSnowPlayPools(): void {
    const snowmanGeo = buildSnowmanGeometry();
    const snowmanMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.84,
      metalness: 0.02,
      envMapIntensity: 0.68,
    });
    this.snowmanInstanced = new THREE.InstancedMesh(snowmanGeo, snowmanMat, MAX_SNOWMEN);
    this.snowmanInstanced.count = 0;
    this.snowmanInstanced.castShadow = true;
    this.snowmanInstanced.receiveShadow = true;
    this.snowmanInstanced.frustumCulled = false;
    this.group.add(this.snowmanInstanced);

    const angelGeo = new THREE.PlaneGeometry(2.05, 2.25);
    angelGeo.rotateX(-Math.PI / 2);
    const angelMat = new THREE.MeshBasicMaterial({
      map: createSnowAngelTexture(),
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
    this.snowAngelInstanced = new THREE.InstancedMesh(angelGeo, angelMat, MAX_SNOW_ANGELS);
    this.snowAngelInstanced.count = 0;
    this.snowAngelInstanced.frustumCulled = false;
    this.snowAngelInstanced.userData.skipGTAO = true;
    this.group.add(this.snowAngelInstanced);

    const ballGeo = new THREE.SphereGeometry(0.088, 10, 8);
    const ballMat = new THREE.MeshStandardMaterial({
      color: 0xeef5fc,
      roughness: 0.78,
      metalness: 0.02,
    });
    this.snowballInstanced = new THREE.InstancedMesh(ballGeo, ballMat, SNOWBALL_POOL_SIZE);
    this.snowballInstanced.frustumCulled = false;
    this.snowballInstanced.visible = false;
    for (let i = 0; i < SNOWBALL_POOL_SIZE; i++) {
      this.snowballs.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        age: 0,
      });
      this.snowballInstanced.setMatrixAt(i, this.zeroMat);
    }
    this.snowballInstanced.instanceMatrix.needsUpdate = true;
    this.group.add(this.snowballInstanced);

    this.powderPositions = new Float32Array(POWDER_PARTICLE_COUNT * 3);
    for (let i = 0; i < POWDER_PARTICLE_COUNT; i++) {
      this.powderParticles.push({
        active: false,
        pos: new THREE.Vector3(0, -999, 0),
        vel: new THREE.Vector3(),
        age: 0,
        life: 0.55,
      });
      this.powderPositions[i * 3 + 1] = -999;
    }
    const powderGeo = new THREE.BufferGeometry();
    powderGeo.setAttribute('position', new THREE.BufferAttribute(this.powderPositions, 3));
    const powderMat = new THREE.PointsMaterial({
      size: 0.34,
      map: this.softMistTex,
      color: 0xeaf4ff,
      transparent: true,
      opacity: 0.68,
      depthWrite: false,
    });
    this.powderPoints = new THREE.Points(powderGeo, powderMat);
    this.powderPoints.frustumCulled = false;
    this.powderPoints.visible = false;
    this.powderPoints.userData.skipGTAO = true;
    this.group.add(this.powderPoints);
  }

  // ==================== 公共主线与玩法 API ====================

  private formatClockText(secLeft: number): string {
    if (this.midnightTriggered || secLeft <= 0) {
      return '00:00';
    }
    const elapsedReal = Math.max(0, COUNTDOWN_TOTAL_REAL_SEC - secLeft);
    const gameMinutes = Math.min(19, Math.floor((elapsedReal / COUNTDOWN_TOTAL_REAL_SEC) * 20));
    const mm = 40 + gameMinutes;
    return `23:${String(mm).padStart(2, '0')}`;
  }

  triggerMidnightNow(): void {
    this.countdownSecLeft = 0;
    this.clockText = '00:00';
    if (!this.treeLit) {
      this.treeLit = true;
    }
    if (!this.midnightTriggered) {
      this.midnightTriggered = true;
      this.callbacks.onMidnight();
    }
  }

  /**
   * 打开神秘圣诞礼盒并唤出 3D Jellycat 姜饼人玩偶（供交互触发及 QA 测试直接调用）
   */
  openSurpriseGiftNow(): boolean {
    if (this.gingerbreadUnboxed) return false;
    this.gingerbreadUnboxed = true;
    this.unboxProgress = 0.001;
    this.gingerbreadExcitedTimer = 4.5;
    this.gingerbreadRig.group.visible = true;
    this.spawnConfettiBurst(CONFETTI_PARTICLE_COUNT, 0.72, 1.15);
    this.callbacks.onGingerbreadUnboxed?.();
    return true;
  }

  exitCampfireSit(): void {
    if (!this.sittingCampfire) return;
    this.sittingCampfire = false;
    this.callbacks.onCampfireSitChanged(false);
  }

  /**
   * 在雪地前方堆砌一个三层圣诞雪人（最多 8 个）
   */
  buildSnowman(pos: THREE.Vector3, yaw: number): boolean {
    if (this.snowmenCount >= MAX_SNOWMEN) {
      this.callbacks.onToast(`⛄ 雪谷里已经堆满 ${MAX_SNOWMEN} 个可爱的雪人啦！`);
      return false;
    }

    const fwdX = -Math.sin(yaw);
    const fwdZ = -Math.cos(yaw);
    let sx = pos.x + fwdX * 1.85;
    let sz = pos.z + fwdZ * 1.85;

    const resolved = this.collisions.resolve(sx, sz, 0.58, false);
    sx = resolved.x;
    sz = resolved.z;

    const nearCabinEntry = Math.hypot(sx - CABIN_POS.x, sz - (CABIN_POS.z + CABIN_POS.depth * 0.5 + 1.2)) < 2.4;
    if (isInsideCabin(sx, sz) || nearCabinEntry || isOnPier(sx, sz) || isOnFrozenLake(sx, sz)) {
      this.callbacks.onToast('❄️ 走到户外的松软雪地上再堆雪人吧');
      return false;
    }

    const sy = getTerrainHeight(sx, sz) - 0.03;
    const facePlayerYaw = Math.atan2(pos.x - sx, pos.z - sz);
    const slot: SnowmanSlot = { x: sx, y: sy, z: sz, yaw: facePlayerYaw, anim: 0.01 };
    this.snowmen.push(slot);
    this.snowmenCount = this.snowmen.length;
    this.snowmanInstanced.count = this.snowmenCount;

    this.collisions.addCircle(sx, sz, 0.56, true, true);
    this.syncSnowmanMatrix(this.snowmenCount - 1, slot);
    this.snowmanInstanced.instanceMatrix.needsUpdate = true;

    this.callbacks.onSnowBuild('snowman', this.snowmenCount);
    return true;
  }

  /**
   * 在当前雪地位置留下一枚柔羽雪天使凹印（最多 10 枚）
   */
  makeSnowAngel(pos: THREE.Vector3, yaw: number): boolean {
    if (this.snowAngelCount >= MAX_SNOW_ANGELS) {
      this.callbacks.onToast(`❄️ 雪地上已经印满 ${MAX_SNOW_ANGELS} 枚雪天使啦！`);
      return false;
    }

    const ax = pos.x;
    const az = pos.z;
    if (isInsideCabin(ax, az) || isOnPier(ax, az) || isOnFrozenLake(ax, az)) {
      this.callbacks.onToast('❄️ 走到户外的积雪草坡上才能印出雪天使哦');
      return false;
    }

    const ay = getTerrainHeight(ax, az) + 0.055;
    const dhx = getTerrainHeight(ax + 0.9, az) - getTerrainHeight(ax - 0.9, az);
    const dhz = getTerrainHeight(ax, az + 0.9) - getTerrainHeight(ax, az - 0.9);
    const up = new THREE.Vector3(0, 1, 0);
    const normal = new THREE.Vector3(-dhx / 1.8, 1, -dhz / 1.8).normalize();
    this.tmpQuatA.setFromUnitVectors(up, normal);
    this.tmpQuatB.setFromAxisAngle(up, yaw);

    this.tmpObj.position.set(ax, ay, az);
    this.tmpObj.quaternion.copy(this.tmpQuatA).multiply(this.tmpQuatB);
    this.tmpObj.scale.setScalar(1);
    this.tmpObj.updateMatrix();

    const idx = this.snowAngelCount;
    this.snowAngelInstanced.setMatrixAt(idx, this.tmpObj.matrix);
    this.snowAngelCount++;
    this.snowAngelInstanced.count = this.snowAngelCount;
    this.snowAngelInstanced.instanceMatrix.needsUpdate = true;

    this.callbacks.onSnowBuild('angel', this.snowAngelCount);
    return true;
  }

  /**
   * 投掷一颗受真实重力 (-14 m/s²) 影响的雪球，落地或撞物激起粉雪白雾
   */
  throwSnowball(origin: THREE.Vector3, direction: THREE.Vector3): void {
    let slot = this.snowballs.find((s) => !s.active);
    if (!slot) {
      slot = this.snowballs.reduce((oldest, cur) => (cur.age > oldest.age ? cur : oldest), this.snowballs[0]);
    }

    const dir = this.tmpVec.copy(direction);
    if (dir.lengthSq() < 1e-6) {
      dir.set(0, 0, -1);
    } else {
      dir.normalize();
    }

    slot.active = true;
    slot.age = 0;
    slot.pos.copy(origin).addScaledVector(dir, 0.15);
    slot.vel.copy(dir).multiplyScalar(18.5);
    slot.vel.y += 1.4;

    this.snowballInstanced.visible = true;
    this.callbacks.onSnowballThrow();
  }

  private spawnPowderBurst(hitPos: THREE.Vector3): void {
    const burstCount = 12;
    for (let i = 0; i < burstCount; i++) {
      const p = this.powderParticles[this.powderNextCursor];
      this.powderNextCursor = (this.powderNextCursor + 1) % POWDER_PARTICLE_COUNT;
      const ang = (i / burstCount) * Math.PI * 2 + Math.random() * 0.5;
      const spd = 1.1 + Math.random() * 2.1;
      p.active = true;
      p.age = 0;
      p.life = 0.42 + Math.random() * 0.24;
      p.pos.set(
        hitPos.x + (Math.random() - 0.5) * 0.14,
        hitPos.y + 0.08,
        hitPos.z + (Math.random() - 0.5) * 0.14,
      );
      p.vel.set(Math.cos(ang) * spd, 1.3 + Math.random() * 1.9, Math.sin(ang) * spd);
    }
    this.powderPoints.visible = true;
  }

  /**
   * 统一交互提示仲裁：
   * 打开神秘圣诞礼物 (4.6m) > 未点亮地标 > 领取礼物 > 门口送礼 > 点亮巨树 > 坐下烤火 > 和姜饼人玩偶打招呼 (3.8m)
   */
  getActivePrompt(
    mode: PlayMode,
    playerPos: THREE.Vector3,
    nearbyUndiscoveredLandmark: { name: string; icon: string } | null,
  ): ActivityPrompt | null {
    const distSurprise = Math.hypot(
      playerPos.x - SURPRISE_GIFT_POS.x,
      playerPos.z - SURPRISE_GIFT_POS.z,
    );

    // 1) 靠近神秘大礼盒 (4.6m 内) 优先弹出开箱惊喜提示！
    if (!this.gingerbreadUnboxed && distSurprise <= 4.6) {
      return {
        id: 'open_surprise_gift',
        icon: '🎁',
        label: '打开神秘圣诞礼物',
      };
    }

    // 2) 未点亮地标
    if (nearbyUndiscoveredLandmark) {
      return {
        id: 'landmark',
        icon: nearbyUndiscoveredLandmark.icon,
        label: `点亮「${nearbyUndiscoveredLandmark.name}」`,
      };
    }

    // 3) 广场圣诞礼物领取（步行或驾车靠近 5.5m 均可）
    if (!this.giftsPickedUp) {
      const distGift = Math.hypot(playerPos.x - GIFT_PICKUP_POS.x, playerPos.z - GIFT_PICKUP_POS.z);
      if (distGift <= 5.5) {
        return {
          id: 'pickup_gifts',
          icon: '🎁',
          label: `领取 ${this.giftsTotal} 份圣诞礼物`,
        };
      }
    }

    // 4) 4 座木屋门口派送礼物（4.6m 内）
    if (this.giftsPickedUp && this.giftsCarried > 0) {
      let closest: DoorstepMarker | null = null;
      let bestDist = 4.6;
      for (let i = 0; i < this.doorstepMarkers.length; i++) {
        const m = this.doorstepMarkers[i];
        if (this.deliveredHouseIds.has(m.doorId)) continue;
        const d = Math.hypot(playerPos.x - m.x, playerPos.z - m.z);
        if (d <= bestDist) {
          bestDist = d;
          closest = m;
        }
      }
      if (closest) {
        return {
          id: 'deliver_gift',
          icon: '🎁',
          label: `在「${closest.doorName}」门口放下礼物`,
          targetId: closest.doorId,
        };
      }
    }

    // 5) 亲手点亮圣诞巨树（5.5m 内）
    if (!this.treeLit) {
      const distSwitch = Math.hypot(playerPos.x - TREE_SWITCH_POS.x, playerPos.z - TREE_SWITCH_POS.z);
      if (distSwitch <= 5.5) {
        return {
          id: 'light_tree',
          icon: '🎄',
          label: '亲手点亮圣诞巨树',
        };
      }
    }

    // 6) 林间篝火坐下烤火听吉他（步行模式下 4.8m 内）
    if (mode === 'walk' && !this.sittingCampfire) {
      const distCamp = Math.hypot(playerPos.x - CAMPFIRE_POS.x, playerPos.z - CAMPFIRE_POS.z);
      if (distCamp <= 4.8) {
        return {
          id: 'sit_campfire',
          icon: '🔥',
          label: '坐下烤火听吉他',
        };
      }
    }

    // 7) 拆盒后走近姜饼人玩偶打招呼（3.8m 内）
    if (this.gingerbreadUnboxed && this.unboxProgress >= 0.85 && distSurprise <= 3.8) {
      return {
        id: 'greet_gingerbread',
        icon: '🧸',
        label: '和姜饼人玩偶打招呼',
      };
    }

    return null;
  }

  executePrompt(prompt: ActivityPrompt): boolean {
    if (prompt.id === 'open_surprise_gift') {
      return this.openSurpriseGiftNow();
    }

    if (prompt.id === 'greet_gingerbread') {
      if (!this.gingerbreadUnboxed) return false;
      this.gingerbreadExcitedTimer = 3.2;
      this.spawnConfettiBurst(24, 1.05, 0.88);
      this.callbacks.onGingerbreadGreet?.();
      return true;
    }

    if (prompt.id === 'pickup_gifts') {
      if (this.giftsPickedUp) return false;
      this.giftsPickedUp = true;
      this.giftsCarried = this.giftsTotal;
      this.giftStackGroup.visible = false;
      for (const m of this.doorstepMarkers) {
        if (!this.deliveredHouseIds.has(m.doorId)) {
          m.markerGroup.visible = true;
        }
      }
      this.callbacks.onGiftPickedUp(this.giftsTotal);
      return true;
    }

    if (prompt.id === 'deliver_gift') {
      if (!this.giftsPickedUp || this.giftsCarried <= 0) return false;
      const target = this.doorstepMarkers.find(
        (m) => (!prompt.targetId || m.doorId === prompt.targetId) && !this.deliveredHouseIds.has(m.doorId),
      );
      if (!target) return false;

      this.deliveredHouseIds.add(target.doorId);
      target.markerGroup.visible = false;

      const palette: [number, number][] = [
        [0xb8222a, 0xe8c464],
        [0x1f623e, 0xe8c464],
        [0xc68e2e, 0xb5222a],
        [0x8c2344, 0xf2dba0],
      ];
      const [wrapHex, ribHex] = palette[this.giftsDelivered % palette.length];
      const giftGeo = buildGiftBoxGeometry(0.56, 0.46, 0.52, wrapHex, ribHex);
      const giftMesh = new THREE.Mesh(giftGeo, this.giftMat);
      giftMesh.position.set(target.x, target.y, target.z);
      giftMesh.rotation.y = target.rotY + 0.25;
      giftMesh.scale.setScalar(0.01);
      giftMesh.castShadow = true;
      giftMesh.receiveShadow = true;
      this.group.add(giftMesh);
      target.deliveredGift = giftMesh;
      target.deliverAnim = 0.01;

      this.giftsCarried = Math.max(0, this.giftsCarried - 1);
      this.giftsDelivered++;

      this.callbacks.onGiftDelivered(target.doorId, target.doorName, this.giftsDelivered, this.giftsTotal);
      return true;
    }

    if (prompt.id === 'light_tree') {
      if (this.treeLit) return false;
      this.treeLit = true;
      this.callbacks.onTreeLit();
      return true;
    }

    if (prompt.id === 'sit_campfire') {
      if (this.sittingCampfire) return false;
      this.sittingCampfire = true;
      this.callbacks.onCampfireSitChanged(true);
      return true;
    }

    return false;
  }

  getState(): ActivitiesState {
    return {
      clockText: this.clockText,
      countdownSecLeft: Math.round(this.countdownSecLeft * 10) / 10,
      midnightTriggered: this.midnightTriggered,
      giftsCarried: this.giftsCarried,
      giftsDelivered: this.giftsDelivered,
      giftsTotal: this.giftsTotal,
      treeLit: this.treeLit,
      sittingCampfire: this.sittingCampfire,
      snowmenCount: this.snowmenCount,
      midnightWaveProgress: this.midnightWaveProgress,
      gingerbreadUnboxed: this.gingerbreadUnboxed,
    };
  }

  // ==================== 帧更新 ====================

  private syncSnowmanMatrix(index: number, slot: SnowmanSlot): void {
    const s = slot.anim >= 1 ? 1 : Math.sin(slot.anim * Math.PI * 0.5) * (1 + Math.sin(slot.anim * Math.PI) * 0.14);
    this.tmpObj.position.set(slot.x, slot.y, slot.z);
    this.tmpObj.rotation.set(0, slot.yaw, 0);
    this.tmpObj.scale.setScalar(Math.max(0.01, s));
    this.tmpObj.updateMatrix();
    this.snowmanInstanced.setMatrixAt(index, this.tmpObj.matrix);
  }

  update(dt: number, elapsed: number, started: boolean, _playerPos: THREE.Vector3): void {
    // 1) 零点倒计时推进与时间节点引导提示
    if (started && !this.midnightTriggered) {
      this.countdownSecLeft = Math.max(0, this.countdownSecLeft - dt);
      this.clockText = this.formatClockText(this.countdownSecLeft);

      const elapsedReal = COUNTDOWN_TOTAL_REAL_SEC - this.countdownSecLeft;
      const gameMinutes = (elapsedReal / COUNTDOWN_TOTAL_REAL_SEC) * 20;

      if (!this.toast2344Fired && gameMinutes >= 4) {
        this.toast2344Fired = true;
        this.callbacks.onToast('🎁 圣诞树旁有 4 份圣诞礼物，可以领上送往各家木屋门口');
      }
      if (!this.toast2350Fired && gameMinutes >= 10) {
        this.toast2350Fired = true;
        this.callbacks.onToast('🔥 距离零点还有 10 分钟，去冰湖或篝火边坐坐吧');
      }
      if (!this.toast2357Fired && gameMinutes >= 17) {
        this.toast2357Fired = true;
        this.callbacks.onToast('✨ 快到零点钟声了！回到广场或抬头望向北面夜空');
      }

      if (this.countdownSecLeft <= 0) {
        this.triggerMidnightNow();
      }
    }

    if (this.midnightTriggered && this.midnightWaveProgress < 1) {
      this.midnightWaveProgress = Math.min(1, this.midnightWaveProgress + dt * 0.14);
    }

    // 2) 神秘圣诞礼盒开箱动画 & 3D Jellycat 姜饼人玩偶互动
    if (!this.gingerbreadUnboxed) {
      const pulse = 0.5 + 0.5 * Math.sin(elapsed * 3.0);
      this.surpriseBeaconSprite.position.y = 1.52 + Math.sin(elapsed * 2.4) * 0.14;
      (this.surpriseBeaconSprite.material as THREE.SpriteMaterial).opacity = 0.55 + pulse * 0.34;
      const rScale = 0.96 + pulse * 0.12;
      this.surpriseBeaconRing.scale.set(rScale, rScale, 1);
      (this.surpriseBeaconRing.material as THREE.MeshBasicMaterial).opacity = 0.34 + pulse * 0.28;
      this.surpriseAccentLight.intensity = 1.45 + pulse * 0.55;
    } else {
      if (this.unboxProgress < 1) {
        this.unboxProgress = Math.min(1, this.unboxProgress + dt / UNBOX_ANIM_DURATION);

        // 0.0 -> 0.44：盒盖流畅向后翻开至 -1.95 rad（带轻盈弹簧过冲回弹）
        const lidRaw = THREE.MathUtils.clamp(this.unboxProgress / 0.44, 0, 1);
        const lidEase = 1 - Math.pow(1 - lidRaw, 3);
        const lidBounce = Math.sin(lidRaw * Math.PI) * 0.12 * (1 - lidRaw * 0.5);
        this.surpriseLidPivot.rotation.x = -1.95 * (lidEase + lidBounce);

        // 0.14 -> 0.88：香槟软垫托起，Jellycat 姜饼人顺滑跃升至盒口软垫上热情挥手
        const riseRaw = THREE.MathUtils.clamp((this.unboxProgress - 0.14) / 0.74, 0, 1);
        const riseSmooth = 1 - Math.pow(1 - riseRaw, 3);
        const popArc = Math.sin(riseRaw * Math.PI) * 0.24;

        this.surpriseCushionMesh.position.y = THREE.MathUtils.lerp(0.34, 0.71, riseSmooth);
        this.gingerbreadRig.group.position.set(
          0,
          THREE.MathUtils.lerp(0.12, 0.71, riseSmooth) + popArc,
          THREE.MathUtils.lerp(0.0, 0.08, riseSmooth),
        );
        const scalePop =
          THREE.MathUtils.lerp(0.46, 0.72, riseSmooth) + Math.sin(riseRaw * Math.PI) * 0.045;
        this.gingerbreadRig.group.scale.setScalar(scalePop);

        // 淡出拆箱前的漂浮星标，柔和减弱地面光环，点亮温馨展示补光
        (this.surpriseBeaconSprite.material as THREE.SpriteMaterial).opacity = Math.max(
          0,
          0.72 * (1 - lidRaw * 1.4),
        );
        if (lidRaw >= 0.75) {
          this.surpriseBeaconSprite.visible = false;
        }
        (this.surpriseBeaconRing.material as THREE.MeshBasicMaterial).opacity = THREE.MathUtils.lerp(
          0.46,
          0.18,
          riseSmooth,
        );
        this.surpriseAccentLight.intensity = THREE.MathUtils.lerp(1.8, 4.6, riseSmooth);
      } else {
        this.surpriseLidPivot.rotation.x = -1.95;
        this.surpriseCushionMesh.position.y = 0.71;
        this.gingerbreadRig.group.position.set(0, 0.71, 0.08);
        this.gingerbreadRig.group.scale.setScalar(0.72);
        this.surpriseBeaconSprite.visible = false;
        this.surpriseAccentLight.intensity = 4.5 + Math.sin(elapsed * 2.2) * 0.25;
      }

      if (this.gingerbreadExcitedTimer > 0) {
        this.gingerbreadExcitedTimer = Math.max(0, this.gingerbreadExcitedTimer - dt);
      }
      this.gingerbreadRig.animate(elapsed, this.gingerbreadExcitedTimer > 0);
    }

    // 金色拆盒星屑粒子更新
    if (this.confettiPoints.visible) {
      let anyConfetti = false;
      for (let i = 0; i < this.confettiParticles.length; i++) {
        const p = this.confettiParticles[i];
        const idx = i * 3;
        if (!p.active) {
          this.confettiPositions[idx + 1] = -999;
          continue;
        }
        p.age += dt;
        if (p.age >= p.life) {
          p.active = false;
          this.confettiPositions[idx + 1] = -999;
          continue;
        }
        anyConfetti = true;
        p.vel.y -= 3.2 * dt;
        p.vel.multiplyScalar(1 - Math.min(0.85, dt * 1.25));
        p.pos.addScaledVector(p.vel, dt);
        this.confettiPositions[idx] = p.pos.x + Math.sin(elapsed * 5.2 + i) * 0.012;
        this.confettiPositions[idx + 1] = Math.max(0.05, p.pos.y);
        this.confettiPositions[idx + 2] = p.pos.z + Math.cos(elapsed * 4.7 + i) * 0.012;
      }
      this.confettiPoints.geometry.attributes.position.needsUpdate = true;
      if (!anyConfetti) {
        this.confettiPoints.visible = false;
      }
    }

    // 3) 广场礼物堆光环与星光呼吸动画
    if (this.giftStackGroup.visible) {
      const pulse = 0.5 + 0.5 * Math.sin(elapsed * 2.8);
      this.giftBeaconSprite.position.y = 1.32 + Math.sin(elapsed * 2.2) * 0.12;
      (this.giftBeaconSprite.material as THREE.SpriteMaterial).opacity = 0.48 + pulse * 0.3;
      const rScale = 0.96 + pulse * 0.1;
      this.giftBeaconRing.scale.set(rScale, rScale, 1);
      (this.giftBeaconRing.material as THREE.MeshBasicMaterial).opacity = 0.28 + pulse * 0.24;
    }

    // 4) 木屋门口派送指示环 + 已送达礼盒弹性弹出动画
    for (let i = 0; i < this.doorstepMarkers.length; i++) {
      const m = this.doorstepMarkers[i];
      if (m.markerGroup.visible) {
        const pulse = 0.5 + 0.5 * Math.sin(elapsed * 3.1 + i * 1.1);
        m.sparkle.position.y = 0.88 + Math.sin(elapsed * 2.4 + i) * 0.12;
        (m.sparkle.material as THREE.SpriteMaterial).opacity = 0.42 + pulse * 0.34;
        const rs = 0.94 + pulse * 0.12;
        m.ringMesh.scale.set(rs, rs, 1);
        (m.ringMesh.material as THREE.MeshBasicMaterial).opacity = 0.3 + pulse * 0.28;
      }
      if (m.deliveredGift && m.deliverAnim < 1) {
        m.deliverAnim = Math.min(1, m.deliverAnim + dt * 3.2);
        const s =
          m.deliverAnim >= 1
            ? 1
            : Math.sin(m.deliverAnim * Math.PI * 0.5) * (1 + Math.sin(m.deliverAnim * Math.PI) * 0.16);
        m.deliveredGift.scale.setScalar(s);
      }
    }

    // 5) 圣诞树开关拉闸与指示灯动画
    const targetLever = this.treeLit ? 1 : 0;
    if (Math.abs(this.leverAnim - targetLever) > 0.001) {
      this.leverAnim = THREE.MathUtils.lerp(this.leverAnim, targetLever, Math.min(1, dt * 8));
      this.switchLeverPivot.rotation.x = THREE.MathUtils.lerp(1.15, -0.52, this.leverAnim);
    }
    if (this.treeLit) {
      this.switchLampMat.emissiveIntensity = 2.6;
      (this.switchGlowSprite.material as THREE.SpriteMaterial).opacity = 0.55;
    } else {
      const blink = 0.5 + 0.5 * Math.sin(elapsed * 3.4);
      this.switchLampMat.emissiveIntensity = 1.1 + blink * 1.4;
      (this.switchGlowSprite.material as THREE.SpriteMaterial).opacity = 0.26 + blink * 0.28;
    }

    // 6) 新建雪人弹性弹出动画
    let snowmenDirty = false;
    for (let i = 0; i < this.snowmen.length; i++) {
      const sm = this.snowmen[i];
      if (sm.anim < 1) {
        sm.anim = Math.min(1, sm.anim + dt * 2.8);
        this.syncSnowmanMatrix(i, sm);
        snowmenDirty = true;
      }
    }
    if (snowmenDirty) {
      this.snowmanInstanced.instanceMatrix.needsUpdate = true;
    }

    // 7) 雪球真实抛物线飞行与碰撞检测
    let anyBallActive = false;
    for (let i = 0; i < this.snowballs.length; i++) {
      const b = this.snowballs[i];
      if (!b.active) {
        this.snowballInstanced.setMatrixAt(i, this.zeroMat);
        continue;
      }

      b.age += dt;
      b.vel.y += SNOWBALL_GRAVITY * dt;
      b.pos.addScaledVector(b.vel, dt);

      const groundY = getTerrainHeight(b.pos.x, b.pos.z) + 0.06;
      const hitGround = b.pos.y <= groundY;
      const hitObject =
        !hitGround && b.pos.y < groundY + 3.4 && this.collisions.resolve(b.pos.x, b.pos.z, 0.09, false).hit;

      if (hitGround || hitObject || b.age >= 4.0) {
        b.active = false;
        this.snowballInstanced.setMatrixAt(i, this.zeroMat);
        if (hitGround || hitObject) {
          if (hitGround) b.pos.y = groundY;
          this.spawnPowderBurst(b.pos);
          this.callbacks.onSnowballHit();
        }
      } else {
        anyBallActive = true;
        this.tmpObj.position.copy(b.pos);
        this.tmpObj.rotation.set(0, 0, 0);
        this.tmpObj.scale.setScalar(1);
        this.tmpObj.updateMatrix();
        this.snowballInstanced.setMatrixAt(i, this.tmpObj.matrix);
      }
    }
    if (this.snowballInstanced.visible) {
      this.snowballInstanced.instanceMatrix.needsUpdate = true;
      if (!anyBallActive) {
        this.snowballInstanced.visible = false;
      }
    }

    // 8) 雪球撞击飞雪粉尘爆散动画
    if (this.powderPoints.visible) {
      let anyPowder = false;
      for (let i = 0; i < this.powderParticles.length; i++) {
        const p = this.powderParticles[i];
        const idx = i * 3;
        if (!p.active) {
          this.powderPositions[idx + 1] = -999;
          continue;
        }
        p.age += dt;
        if (p.age >= p.life) {
          p.active = false;
          this.powderPositions[idx + 1] = -999;
          continue;
        }
        anyPowder = true;
        p.vel.y -= 6.5 * dt;
        p.vel.multiplyScalar(1 - Math.min(0.9, dt * 2.4));
        p.pos.addScaledVector(p.vel, dt);
        this.powderPositions[idx] = p.pos.x;
        this.powderPositions[idx + 1] = p.pos.y;
        this.powderPositions[idx + 2] = p.pos.z;
      }
      this.powderPoints.geometry.attributes.position.needsUpdate = true;
      if (!anyPowder) {
        this.powderPoints.visible = false;
      }
    }
  }
}
