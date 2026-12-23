import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type {
  ActiveQuestGuide,
  ActivityPrompt,
  LandmarkState,
  PlayMode,
  QuestChecklistItem,
} from '../types';
import {
  CABIN_POS,
  CAMPFIRE_POS,
  CAR_SPAWN,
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
import { HOUSE_DOORS, type HouseDoorDef } from '../world/town';
import type { DynamicLightPool, VirtualPointLight } from '../world/lightPool';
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
const CONFETTI_PARTICLE_COUNT = 64;
const FIREFLY_TRAIL_COUNT = 14;
const UNBOX_ANIM_DURATION = 1.4;
const SURPRISE_GIFT_INTERACT_RADIUS = 6.5;
const GREET_HOP_DURATION = 1.4;

type SparkleBurstStyle = 'unbox' | 'cinnamon' | 'gold' | 'celebration';

const SPARKLE_PALETTES: Record<SparkleBurstStyle, readonly THREE.Color[]> = {
  unbox: [
    new THREE.Color(0xffe27a),
    new THREE.Color(0xffb84d),
    new THREE.Color(0xfff4d6),
    new THREE.Color(0xff7a7c),
  ],
  cinnamon: [
    new THREE.Color(0xffe08a),
    new THREE.Color(0xf0a64b),
    new THREE.Color(0xd87b36),
    new THREE.Color(0xfff1cc),
  ],
  gold: [
    new THREE.Color(0xffe38a),
    new THREE.Color(0xffbe55),
    new THREE.Color(0xfff3cf),
    new THREE.Color(0xff9e44),
  ],
  celebration: [
    new THREE.Color(0xffe38a),
    new THREE.Color(0xffb84d),
    new THREE.Color(0xfff6d8),
    new THREE.Color(0xff6e73),
    new THREE.Color(0x9cf0c2),
  ],
};

const FIREFLY_PALETTE: readonly THREE.Color[] = [
  new THREE.Color(0xffe89e),
  new THREE.Color(0xffd26e),
  new THREE.Color(0xfff2c6),
  new THREE.Color(0xffbe5c),
];

const GINGERBREAD_GREET_LINES: readonly string[] = [
  '🧸 饼饼蹦了一下：「圣诞快乐，一直陪你看雪哦～」',
  '🧸 饼饼挥挥小手：「快带我去冰湖边兜风吧！」',
  '🧸 饼饼歪歪脑袋：「今晚的雪夜暖灯好治愈呀～」',
  '🧸 饼饼晃晃蝴蝶结：「给四栋木屋送完礼，整条街会更亮哦！」',
  '🧸 饼饼举起小手：「去篝火边暖暖手，一起等零点烟花吧！」',
];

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
  mat.customProgramCacheKey = () => `act-capped-points-${maxStr}-${nearStr}-${farStr}`;
}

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
  const velvetInnerHex = 0xd6bc94;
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

  // 2) 盒内蓬松香槟奶油雪梨纸托垫（柔和哑光香槟色，避免近距离车灯与 Bloom 下过曝发白）
  const cushionParts: THREE.BufferGeometry[] = [];
  const mainPad = new THREE.CylinderGeometry(0.34, 0.36, 0.24, 16);
  mainPad.translate(0, -0.12, 0);
  cushionParts.push(toColoredGeo(mainPad, 0xdfc9a2));

  for (let i = 0; i < 8; i++) {
    const ang = (i / 8) * Math.PI * 2;
    const puff = new THREE.SphereGeometry(0.115, 9, 7);
    puff.scale(1.12, 0.62, 0.88);
    puff.translate(Math.cos(ang) * 0.24, -0.035 + (i % 2) * 0.022, Math.sin(ang) * 0.24);
    cushionParts.push(toColoredGeo(puff, i % 2 === 0 ? 0xe5d2af : 0xd4bc94));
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

/**
 * 构建极轻量的 3D 暖金菱钻向下指引信标（仅 16 个三角形，全场景共享几何体，零阴影、零 GTAO、零光照着色器开销）
 */
function buildGuideChevronGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  // 上半部切面暖金菱钻（自带顶部香槟金 -> 底部琥珀金顶点色渐变，旋转时立体感强）
  const diamond = new THREE.OctahedronGeometry(0.18, 0);
  diamond.scale(0.9, 1.38, 0.9);
  diamond.translate(0, 0.16, 0);
  parts.push(
    toColoredGeo(diamond, 0xffd56b, (_x, y, _z, col) => {
      const topT = THREE.MathUtils.clamp((y - -0.09) / 0.5, 0, 1);
      if (topT > 0.55) {
        col.lerp(new THREE.Color(0xfff7d6), (topT - 0.55) * 1.45);
      } else {
        col.lerp(new THREE.Color(0xf29f2c), (0.55 - topT) * 0.9);
      }
    }),
  );

  // 下半部向下尖锥箭头（与菱钻之间留出清爽浮空缝隙，远近皆一眼识别指向目标）
  const tip = new THREE.ConeGeometry(0.135, 0.26, 4);
  tip.rotateX(Math.PI);
  tip.rotateY(Math.PI / 4);
  tip.translate(0, -0.22, 0);
  parts.push(
    toColoredGeo(tip, 0xffc64b, (_x, y, _z, col) => {
      const t = THREE.MathUtils.clamp((y + 0.35) / 0.26, 0, 1);
      col.lerp(new THREE.Color(0xfff0b8), t * 0.45);
    }),
  );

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
  chevron: THREE.Mesh;
  sparkle: THREE.Sprite;
  sparkleBaseOpacity: number;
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
  minY: number;
  baseR: number;
  baseG: number;
  baseB: number;
  age: number;
  life: number;
}

interface FireflyMote {
  baseX: number;
  baseY: number;
  baseZ: number;
  t: number;
  phase: number;
  speedX: number;
  speedY: number;
  speedZ: number;
  baseR: number;
  baseG: number;
  baseB: number;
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
  private readonly lightPool?: DynamicLightPool;
  private readonly isMobile: boolean;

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
  private unboxAnimating = false;
  private unboxProgress = 0;
  private gingerbreadExcitedTimer = 0;
  private gingerbreadGreetHopTimer = 0;
  private gingerbreadGreetIndex = 0;
  private surpriseGiftGroup = new THREE.Group();
  private surpriseLidPivot = new THREE.Group();
  private surpriseCushionMesh!: THREE.Mesh;
  private surpriseInteriorGlowSprite!: THREE.Sprite;
  private surpriseBaseY = 0;
  private readonly surpriseInteriorWorldPos = new THREE.Vector3();
  private surpriseInteriorBaseOpacity = 0;
  private surpriseBeaconGroup = new THREE.Group();
  private surpriseBeaconRing!: THREE.Mesh;
  private surpriseBeaconChevron!: THREE.Mesh;
  private surpriseBeaconChevronMat!: THREE.MeshBasicMaterial;
  private surpriseBeaconSprite!: THREE.Sprite;
  private surpriseBeaconBaseOpacity = 0.72;
  private surpriseAccentLight: THREE.PointLight | null = null;
  private surpriseVirtualLight: VirtualPointLight | null = null;
  private gingerbreadRig!: GingerbreadPlushRig;
  private confettiParticles: ConfettiParticle[] = [];
  private confettiPositions!: Float32Array;
  private confettiColors!: Float32Array;
  private confettiPoints!: THREE.Points;
  private confettiNextCursor = 0;
  private fireflyMotes: FireflyMote[] = [];
  private fireflyPositions!: Float32Array;
  private fireflyColors!: Float32Array;
  private fireflyMat!: THREE.PointsMaterial;
  private fireflyPoints!: THREE.Points;
  private fireflyFade = 1;

  // C) 礼物任务状态与模型
  private readonly giftsTotal: number;
  private giftsPickedUp = false;
  private giftsCarried = 0;
  private giftsDelivered = 0;
  private readonly deliveredHouseIds = new Set<string>();
  private giftStackGroup = new THREE.Group();
  private giftBaseY = 0;
  private giftBeaconGroup = new THREE.Group();
  private giftBeaconChevron!: THREE.Mesh;
  private giftBeaconSprite!: THREE.Sprite;
  private giftBeaconBaseOpacity = 0.62;
  private giftBeaconRing!: THREE.Mesh;
  private doorstepMarkers: DoorstepMarker[] = [];

  // D) 圣诞巨树灯开关状态与模型
  private treeLit = false;
  private treeSwitchBaseY = 0;
  private switchLeverPivot = new THREE.Group();
  private switchLampMat!: THREE.MeshStandardMaterial;
  private switchGlowSprite!: THREE.Sprite;
  private switchGlowBaseOpacity = 0.45;
  private treeSwitchBeaconGroup = new THREE.Group();
  private treeSwitchBeaconRing!: THREE.Mesh;
  private treeSwitchBeaconChevron!: THREE.Mesh;
  private treeSwitchBeaconSprite!: THREE.Sprite;
  private treeSwitchBeaconBaseOpacity = 0.58;
  private leverAnim = 0;

  // E) 篝火烤火坐姿状态
  private sittingCampfire = false;
  private campfireVisited = false;

  // 引导追踪上下文（由 update / getActiveGuide 实时同步，用于最近目标计算与手动锁定信标联动）
  private lastPlayerX: number = CAR_SPAWN.x;
  private lastPlayerZ: number = CAR_SPAWN.z;
  private lastPinnedTargetId: string | null = null;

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

  // 共享材质、信标几何体与临时向量
  private readonly warmGlowTex = createGlowTexture('#ffdf9e', '#ff9b3d');
  private readonly softMistTex = createSoftMistTexture();
  private readonly guideChevronGeo = buildGuideChevronGeometry();
  private readonly sharedBeaconChevronMat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
  });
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

  constructor(
    scene: THREE.Scene,
    collisions: CollisionWorld,
    callbacks: ActivityCallbacks,
    lightPool?: DynamicLightPool,
    isMobile = false,
  ) {
    this.collisions = collisions;
    this.callbacks = callbacks;
    this.lightPool = lightPool;
    this.isMobile = isMobile;
    this.giftsTotal = HOUSE_DOORS.length;

    this.buildSurpriseGiftBox();
    this.buildFireflyGuideTrail();
    this.buildGiftPickupStack();
    this.buildDoorstepMarkers();
    this.buildTreeSwitchPost();
    this.buildSnowPlayPools();

    scene.add(this.group);
  }

  private setSurpriseLight(intensity: number, priority: number): void {
    if (this.surpriseVirtualLight) {
      this.surpriseVirtualLight.intensity = intensity;
      this.surpriseVirtualLight.priority = priority;
    } else if (this.surpriseAccentLight) {
      this.surpriseAccentLight.intensity = intensity;
    }
  }

  // ==================== 场景道具构建 ====================

  private buildSurpriseGiftBox(): void {
    const baseY = getTerrainHeight(SURPRISE_GIFT_POS.x, SURPRISE_GIFT_POS.z) + 0.14;
    this.surpriseBaseY = baseY;
    this.surpriseGiftGroup.position.set(SURPRISE_GIFT_POS.x, baseY, SURPRISE_GIFT_POS.z);
    // 面向圣诞广场南偏东合影视角（与 Photo Mode 默认机位 photoOrbitYaw = 0.25 精准正面相对！）
    this.surpriseGiftGroup.rotation.y = 0.25;
    this.surpriseInteriorWorldPos
      .set(0, 0.78, -0.12)
      .applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.25)
      .add(this.surpriseGiftGroup.position);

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
      roughness: 0.92,
      metalness: 0.01,
      envMapIntensity: 0.24,
    });
    this.surpriseCushionMesh = new THREE.Mesh(cushionGeo, cushionMat);
    this.surpriseCushionMesh.position.set(0, 0.34, 0);
    this.surpriseCushionMesh.receiveShadow = true;
    this.surpriseGiftGroup.add(this.surpriseCushionMesh);

    // 盒口后缘柔和暖金背光晕（开盒后衰减至 <=0.22 轻暖边光，既烘托仪式感又绝不糊白姜饼人五官与绒毛）
    this.surpriseInteriorGlowSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        color: 0xffbe78,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    this.surpriseInteriorGlowSprite.position.set(0, 0.78, -0.12);
    this.surpriseInteriorGlowSprite.scale.set(1.18, 0.88, 1);
    this.surpriseInteriorGlowSprite.visible = false;
    this.surpriseInteriorGlowSprite.userData.skipGTAO = true;
    this.surpriseGiftGroup.add(this.surpriseInteriorGlowSprite);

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

    // 落地即亮的柔和 3D 暖金引导信标组（雪地光环 + 悬空 2.15m 菱钻箭头 + 柔光晕，从出生点 14m 外清晰可见）
    this.surpriseBeaconGroup.visible = true;

    const ringGeo = new THREE.RingGeometry(0.86, 1.18, 28);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xffd87c,
      transparent: true,
      opacity: 0.5,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.surpriseBeaconRing = new THREE.Mesh(ringGeo, ringMat);
    this.surpriseBeaconRing.position.y = 0.03;
    this.surpriseBeaconRing.castShadow = false;
    this.surpriseBeaconRing.receiveShadow = false;
    this.surpriseBeaconRing.userData.skipGTAO = true;
    this.surpriseBeaconGroup.add(this.surpriseBeaconRing);

    this.surpriseBeaconChevronMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.94,
      depthWrite: false,
    });
    this.surpriseBeaconChevron = new THREE.Mesh(
      this.guideChevronGeo,
      this.surpriseBeaconChevronMat,
    );
    this.surpriseBeaconChevron.position.set(0, 2.15, 0);
    this.surpriseBeaconChevron.scale.setScalar(1.12);
    this.surpriseBeaconChevron.castShadow = false;
    this.surpriseBeaconChevron.receiveShadow = false;
    this.surpriseBeaconChevron.userData.skipGTAO = true;
    this.surpriseBeaconGroup.add(this.surpriseBeaconChevron);

    this.surpriseBeaconSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.72,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    this.surpriseBeaconSprite.position.set(0, 2.15, 0);
    this.surpriseBeaconSprite.scale.set(1.75, 1.75, 1);
    this.surpriseBeaconSprite.userData.skipGTAO = true;
    this.surpriseBeaconGroup.add(this.surpriseBeaconSprite);

    this.surpriseGiftGroup.add(this.surpriseBeaconGroup);

    // 柔和无阴影暖琥珀展示补光（克制强度 1.2–1.5 + 8m 柔衰，与法拉利车灯叠加时亦绝不过曝发白）
    if (this.lightPool) {
      const accentWorldPos = new THREE.Vector3(0.35, 1.52, 1.05)
        .applyAxisAngle(new THREE.Vector3(0, 1, 0), this.surpriseGiftGroup.rotation.y)
        .add(this.surpriseGiftGroup.position);
      this.surpriseVirtualLight = this.lightPool.register({
        id: 'surprise_gift_accent',
        position: accentWorldPos,
        color: 0xffbe78,
        intensity: 1.35,
        distance: 8,
        decay: 1.8,
        priority: 11,
        enabled: true,
      });
    } else {
      this.surpriseAccentLight = new THREE.PointLight(0xffbe78, 1.35, 8, 1.8);
      this.surpriseAccentLight.castShadow = false;
      this.surpriseAccentLight.position.set(0.35, 1.52, 1.05);
      this.surpriseGiftGroup.add(this.surpriseAccentLight);
    }

    // 世界空间共用金色星屑庆典粒子池（拆盒 / 姜饼人打招呼 / 木屋送礼复用同一 Draw Call，skipGTAO）
    this.confettiPositions = new Float32Array(CONFETTI_PARTICLE_COUNT * 3);
    this.confettiColors = new Float32Array(CONFETTI_PARTICLE_COUNT * 3);
    for (let i = 0; i < CONFETTI_PARTICLE_COUNT; i++) {
      this.confettiParticles.push({
        active: false,
        pos: new THREE.Vector3(0, -999, 0),
        vel: new THREE.Vector3(),
        minY: 0,
        baseR: 1,
        baseG: 0.85,
        baseB: 0.48,
        age: 0,
        life: 1.4,
      });
      this.confettiPositions[i * 3 + 1] = -999;
    }
    const confettiGeo = new THREE.BufferGeometry();
    confettiGeo.setAttribute('position', new THREE.BufferAttribute(this.confettiPositions, 3));
    confettiGeo.setAttribute('color', new THREE.BufferAttribute(this.confettiColors, 3));
    const confettiMat = new THREE.PointsMaterial({
      size: this.isMobile ? 0.22 : 0.25,
      map: this.warmGlowTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    applyCappedPointsShader(confettiMat, this.isMobile ? 22 : 34, 0.45, 1.25);
    this.confettiPoints = new THREE.Points(confettiGeo, confettiMat);
    this.confettiPoints.frustumCulled = false;
    this.confettiPoints.visible = false;
    this.confettiPoints.userData.skipGTAO = true;
    this.group.add(this.confettiPoints);

    this.group.add(this.surpriseGiftGroup);
    this.collisions.addCircle(SURPRISE_GIFT_POS.x, SURPRISE_GIFT_POS.z, 0.75);
  }

  /**
   * 出生点附近 (15.5, 36.5) 弯向圣诞神秘礼盒 (4.2, 33.8) 的童话金色萤火引导微尘（仅 1 Draw Call，开盒即柔和淡出隐藏）
   */
  private buildFireflyGuideTrail(): void {
    this.fireflyPositions = new Float32Array(FIREFLY_TRAIL_COUNT * 3);
    this.fireflyColors = new Float32Array(FIREFLY_TRAIL_COUNT * 3);

    const startX = 15.5;
    const startZ = 36.5;
    const ctrlX = 10.1;
    const ctrlZ = 34.3;
    const endX = SURPRISE_GIFT_POS.x + 0.45;
    const endZ = SURPRISE_GIFT_POS.z + 0.12;

    for (let i = 0; i < FIREFLY_TRAIL_COUNT; i++) {
      const t = i / (FIREFLY_TRAIL_COUNT - 1);
      const omt = 1 - t;
      let bx = omt * omt * startX + 2 * omt * t * ctrlX + t * t * endX;
      let bz = omt * omt * startZ + 2 * omt * t * ctrlZ + t * t * endZ;

      // 沿法线微幅错落排布，营造自然漂浮的童话萤火感而非死板直线
      const tx = 2 * omt * (ctrlX - startX) + 2 * t * (endX - ctrlX);
      const tz = 2 * omt * (ctrlZ - startZ) + 2 * t * (endZ - ctrlZ);
      const tLen = Math.hypot(tx, tz) || 1;
      const nx = -tz / tLen;
      const nz = tx / tLen;
      const meander = Math.sin(i * 1.85 + 0.4) * 0.28 * Math.sin(t * Math.PI);
      bx += nx * meander;
      bz += nz * meander;

      const hoverOffset = 0.36 + ((i * 3) % 5) * 0.045;
      const by = getTerrainHeight(bx, bz) + hoverOffset;
      const col = FIREFLY_PALETTE[i % FIREFLY_PALETTE.length];

      this.fireflyMotes.push({
        baseX: bx,
        baseY: by,
        baseZ: bz,
        t,
        phase: i * 0.93 + 0.35,
        speedX: 0.95 + (i % 4) * 0.22,
        speedY: 1.45 + (i % 3) * 0.28,
        speedZ: 0.88 + ((i + 2) % 4) * 0.21,
        baseR: col.r,
        baseG: col.g,
        baseB: col.b,
      });

      const idx = i * 3;
      this.fireflyPositions[idx] = bx;
      this.fireflyPositions[idx + 1] = by;
      this.fireflyPositions[idx + 2] = bz;
      this.fireflyColors[idx] = col.r;
      this.fireflyColors[idx + 1] = col.g;
      this.fireflyColors[idx + 2] = col.b;
    }

    const fireflyGeo = new THREE.BufferGeometry();
    fireflyGeo.setAttribute('position', new THREE.BufferAttribute(this.fireflyPositions, 3));
    fireflyGeo.setAttribute('color', new THREE.BufferAttribute(this.fireflyColors, 3));

    this.fireflyMat = new THREE.PointsMaterial({
      size: this.isMobile ? 0.30 : 0.34,
      map: this.warmGlowTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.88,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    applyCappedPointsShader(this.fireflyMat, this.isMobile ? 22 : 34, 0.55, 1.35);

    this.fireflyPoints = new THREE.Points(fireflyGeo, this.fireflyMat);
    this.fireflyPoints.frustumCulled = false;
    this.fireflyPoints.visible = !this.gingerbreadUnboxed;
    this.fireflyPoints.userData.skipGTAO = true;
    this.group.add(this.fireflyPoints);
  }

  private spawnSparkleBurst(
    worldX: number,
    worldY: number,
    worldZ: number,
    count: number,
    boost = 1.0,
    style: SparkleBurstStyle = 'gold',
  ): void {
    const palette = SPARKLE_PALETTES[style];
    const groundMinY = getTerrainHeight(worldX, worldZ) + 0.08;
    for (let i = 0; i < count; i++) {
      const p = this.confettiParticles[this.confettiNextCursor];
      this.confettiNextCursor = (this.confettiNextCursor + 1) % CONFETTI_PARTICLE_COUNT;
      const ang = (i / Math.max(1, count)) * Math.PI * 2 + Math.random() * 0.55;
      const radialSpd = (0.65 + Math.random() * 1.45) * boost;
      const col = palette[i % palette.length];
      p.active = true;
      p.age = 0;
      p.life = 0.9 + Math.random() * 0.72;
      p.minY = groundMinY;
      p.baseR = col.r;
      p.baseG = col.g;
      p.baseB = col.b;
      p.pos.set(
        worldX + (Math.random() - 0.5) * 0.36,
        worldY + Math.random() * 0.18,
        worldZ + (Math.random() - 0.5) * 0.36,
      );
      p.vel.set(
        Math.cos(ang) * radialSpd,
        (2.0 + Math.random() * 2.1) * boost,
        Math.sin(ang) * radialSpd,
      );
    }
    this.confettiPoints.visible = true;
  }

  private buildGiftPickupStack(): void {
    const baseY = getTerrainHeight(GIFT_PICKUP_POS.x, GIFT_PICKUP_POS.z) + 0.14;
    this.giftBaseY = baseY;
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

    // 4 份礼物堆引导信标：拆开姜饼人礼盒后再柔和亮起，领取后立刻隐藏
    this.giftBeaconGroup.visible = false;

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
    this.giftBeaconRing.castShadow = false;
    this.giftBeaconRing.receiveShadow = false;
    this.giftBeaconRing.userData.skipGTAO = true;
    this.giftBeaconGroup.add(this.giftBeaconRing);

    this.giftBeaconChevron = new THREE.Mesh(this.guideChevronGeo, this.sharedBeaconChevronMat);
    this.giftBeaconChevron.position.set(0, 2.05, 0);
    this.giftBeaconChevron.scale.setScalar(0.96);
    this.giftBeaconChevron.castShadow = false;
    this.giftBeaconChevron.receiveShadow = false;
    this.giftBeaconChevron.userData.skipGTAO = true;
    this.giftBeaconGroup.add(this.giftBeaconChevron);

    this.giftBeaconSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.62,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    this.giftBeaconSprite.position.set(0, 2.05, 0);
    this.giftBeaconSprite.scale.set(1.4, 1.4, 1);
    this.giftBeaconSprite.userData.skipGTAO = true;
    this.giftBeaconGroup.add(this.giftBeaconSprite);

    this.giftStackGroup.add(this.giftBeaconGroup);
    this.group.add(this.giftStackGroup);
  }

  private buildDoorstepMarkers(): void {
    const ringGeo = new THREE.RingGeometry(0.66, 0.96, 24);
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
      ringMesh.castShadow = false;
      ringMesh.receiveShadow = false;
      ringMesh.userData.skipGTAO = true;

      const chevron = new THREE.Mesh(this.guideChevronGeo, this.sharedBeaconChevronMat);
      chevron.position.set(0, 2.8, 0);
      chevron.scale.setScalar(1.05);
      chevron.castShadow = false;
      chevron.receiveShadow = false;
      chevron.userData.skipGTAO = true;

      const sparkle = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: this.warmGlowTex,
          transparent: true,
          opacity: 0.62,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      sparkle.position.set(0, 2.8, 0);
      sparkle.scale.set(1.48, 1.48, 1);
      sparkle.userData.skipGTAO = true;

      markerGroup.add(ringMesh, chevron, sparkle);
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
        chevron,
        sparkle,
        sparkleBaseOpacity: 0.62,
        deliveredGift: null,
        deliverAnim: 0,
      });
    }
  }

  private buildTreeSwitchPost(): void {
    const baseY = getTerrainHeight(TREE_SWITCH_POS.x, TREE_SWITCH_POS.z) + 0.14;
    this.treeSwitchBaseY = baseY;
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

    // 圣诞树开关引导信标：拆开姜饼人礼盒（或手动锁定）且未点亮时显示，点亮后立刻隐藏
    this.treeSwitchBeaconGroup.visible = false;

    const switchRingGeo = new THREE.RingGeometry(0.62, 0.88, 24);
    switchRingGeo.rotateX(-Math.PI / 2);
    const switchRingMat = new THREE.MeshBasicMaterial({
      color: 0xffd478,
      transparent: true,
      opacity: 0.44,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.treeSwitchBeaconRing = new THREE.Mesh(switchRingGeo, switchRingMat);
    this.treeSwitchBeaconRing.position.y = 0.03;
    this.treeSwitchBeaconRing.castShadow = false;
    this.treeSwitchBeaconRing.receiveShadow = false;
    this.treeSwitchBeaconRing.userData.skipGTAO = true;
    this.treeSwitchBeaconGroup.add(this.treeSwitchBeaconRing);

    this.treeSwitchBeaconChevron = new THREE.Mesh(
      this.guideChevronGeo,
      this.sharedBeaconChevronMat,
    );
    this.treeSwitchBeaconChevron.position.set(0, 2.35, 0);
    this.treeSwitchBeaconChevron.scale.setScalar(0.92);
    this.treeSwitchBeaconChevron.castShadow = false;
    this.treeSwitchBeaconChevron.receiveShadow = false;
    this.treeSwitchBeaconChevron.userData.skipGTAO = true;
    this.treeSwitchBeaconGroup.add(this.treeSwitchBeaconChevron);

    this.treeSwitchBeaconSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.58,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    this.treeSwitchBeaconSprite.position.set(0, 2.35, 0);
    this.treeSwitchBeaconSprite.scale.set(1.35, 1.35, 1);
    this.treeSwitchBeaconSprite.userData.skipGTAO = true;
    this.treeSwitchBeaconGroup.add(this.treeSwitchBeaconSprite);

    postGroup.add(this.treeSwitchBeaconGroup);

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
    applyCappedPointsShader(powderMat, this.isMobile ? 26 : 40, 0.55, 1.4);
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
      this.treeSwitchBeaconGroup.visible = false;
    }
    if (!this.midnightTriggered) {
      this.midnightTriggered = true;
      this.callbacks.onMidnight();
    }
  }

  /**
   * 写入神秘礼盒蝴蝶结顶部的世界空间锚点（供 3D 屏幕投影高亮按钮精准贴合）
   */
  getSurpriseGiftAnchorWorld(out: THREE.Vector3): THREE.Vector3 {
    out.set(
      SURPRISE_GIFT_POS.x,
      getTerrainHeight(SURPRISE_GIFT_POS.x, SURPRISE_GIFT_POS.z) + 1.18,
      SURPRISE_GIFT_POS.z,
    );
    return out;
  }

  /**
   * 判断玩家当前是否在神秘礼盒 6.5m 可开启范围内（驾车与步行通用）
   */
  isSurpriseGiftOpenable(playerX: number, playerZ: number): boolean {
    return (
      !this.gingerbreadUnboxed &&
      !this.unboxAnimating &&
      Math.hypot(playerX - SURPRISE_GIFT_POS.x, playerZ - SURPRISE_GIFT_POS.z) <=
        SURPRISE_GIFT_INTERACT_RADIUS
    );
  }

  /**
   * 直接触发神秘礼盒开箱动画与回调（供 3D 礼盒高亮按钮点击调用）
   */
  openSurpriseGiftDirect(): boolean {
    if (this.gingerbreadUnboxed || this.unboxAnimating) return false;
    return this.openSurpriseGiftNow();
  }

  /**
   * 打开神秘圣诞礼盒并唤出 3D Jellycat 姜饼人玩偶（供交互触发及 QA 测试直接调用）
   */
  openSurpriseGiftNow(): boolean {
    if (this.gingerbreadUnboxed || this.unboxAnimating) return false;
    this.gingerbreadUnboxed = true;
    this.unboxAnimating = true;
    this.unboxProgress = 0.001;
    this.gingerbreadExcitedTimer = 4.5;
    this.gingerbreadRig.group.visible = true;
    this.surpriseInteriorGlowSprite.visible = true;
    this.spawnSparkleBurst(
      SURPRISE_GIFT_POS.x,
      this.surpriseGiftGroup.position.y + 0.72,
      SURPRISE_GIFT_POS.z,
      44,
      1.12,
      'unbox',
    );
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
   * 打开神秘圣诞礼物 (6.5m) > 未点亮地标 > 领取礼物 > 门口送礼 > 点亮巨树 > 坐下烤火 > 和姜饼人玩偶打招呼 (4.2m)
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

    // 1) 靠近神秘大礼盒 (6.5m 内，驾车与步行通用) 优先弹出开箱惊喜提示！
    if (this.isSurpriseGiftOpenable(playerPos.x, playerPos.z)) {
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

    // 7) 拆盒后走近饼饼打招呼（4.2m 内）
    if (this.gingerbreadUnboxed && this.unboxProgress >= 0.85 && distSurprise <= 4.2) {
      return {
        id: 'greet_gingerbread',
        icon: '🧸',
        label: '和饼饼打招呼',
      };
    }

    return null;
  }

  executePrompt(prompt: ActivityPrompt): boolean {
    if (prompt.id === 'open_surprise_gift') {
      return this.openSurpriseGiftDirect();
    }

    if (prompt.id === 'greet_gingerbread') {
      if (!this.gingerbreadUnboxed) return false;
      this.gingerbreadExcitedTimer = Math.max(this.gingerbreadExcitedTimer, 1.55);
      this.gingerbreadGreetHopTimer = GREET_HOP_DURATION;
      this.spawnSparkleBurst(
        SURPRISE_GIFT_POS.x,
        this.surpriseGiftGroup.position.y + 1.05,
        SURPRISE_GIFT_POS.z,
        26,
        0.86,
        'cinnamon',
      );
      const line = GINGERBREAD_GREET_LINES[this.gingerbreadGreetIndex];
      this.gingerbreadGreetIndex = (this.gingerbreadGreetIndex + 1) % GINGERBREAD_GREET_LINES.length;
      this.callbacks.onGingerbreadGreet?.();
      this.callbacks.onToast(line);
      return true;
    }

    if (prompt.id === 'pickup_gifts') {
      if (this.giftsPickedUp) return false;
      this.giftsPickedUp = true;
      this.giftsCarried = this.giftsTotal;
      this.giftStackGroup.visible = false;
      this.giftBeaconGroup.visible = false;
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

      this.spawnSparkleBurst(target.x, target.y + 0.52, target.z, 22, 0.85, 'gold');
      this.callbacks.onGiftDelivered(target.doorId, target.doorName, this.giftsDelivered, this.giftsTotal);
      if (this.giftsDelivered === this.giftsTotal) {
        this.spawnSparkleBurst(target.x, target.y + 0.78, target.z, 36, 1.32, 'celebration');
        this.callbacks.onToast(
          `🎉 圣诞派送大圆满！全部 ${this.giftsTotal} 户木屋都收到礼物啦，满街暖灯与星火为你点亮！`,
        );
      }
      return true;
    }

    if (prompt.id === 'light_tree') {
      if (this.treeLit) return false;
      this.treeLit = true;
      this.treeSwitchBeaconGroup.visible = false;
      this.callbacks.onTreeLit();
      return true;
    }

    if (prompt.id === 'sit_campfire') {
      if (this.sittingCampfire) return false;
      this.sittingCampfire = true;
      this.campfireVisited = true;
      this.callbacks.onCampfireSitChanged(true);
      return true;
    }

    return false;
  }

  private findNearestUndeliveredHouse(playerX: number, playerZ: number): HouseDoorDef | null {
    let best: HouseDoorDef | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < HOUSE_DOORS.length; i++) {
      const door = HOUSE_DOORS[i];
      if (this.deliveredHouseIds.has(door.id)) continue;
      const d = Math.hypot(door.x - playerX, door.z - playerZ);
      if (d < bestDist) {
        bestDist = d;
        best = door;
      }
    }
    return best;
  }

  private findNearestUndiscoveredLandmark(
    landmarks: LandmarkState[],
    playerX: number,
    playerZ: number,
  ): LandmarkState | null {
    let best: LandmarkState | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < landmarks.length; i++) {
      const lm = landmarks[i];
      if (lm.discovered) continue;
      const d = Math.hypot(lm.x - playerX, lm.z - playerZ);
      if (d < bestDist) {
        bestDist = d;
        best = lm;
      }
    }
    return best;
  }

  /**
   * 6 项圣诞夜全任务清单与实时进度（供 HUD 任务手册与自动清除锁定使用）
   */
  getQuestChecklist(
    landmarks: LandmarkState[],
    playerX = this.lastPlayerX,
    playerZ = this.lastPlayerZ,
  ): QuestChecklistItem[] {
    let discoveredCount = 0;
    for (let i = 0; i < landmarks.length; i++) {
      if (landmarks[i].discovered) discoveredCount++;
    }

    const giftsDone = this.giftsDelivered >= this.giftsTotal;
    const nearestHouse = this.giftsCarried > 0 ? this.findNearestUndeliveredHouse(playerX, playerZ) : null;
    const giftTarget = giftsDone
      ? SQUARE_POS
      : this.giftsCarried === 0
        ? GIFT_PICKUP_POS
        : nearestHouse ?? SQUARE_POS;

    const nearestLandmark = this.findNearestUndiscoveredLandmark(landmarks, playerX, playerZ);
    const landmarkTarget = nearestLandmark ?? SQUARE_POS;
    const totalLandmarks = landmarks.length;

    return [
      {
        id: 'open_surprise_gift',
        icon: this.gingerbreadUnboxed ? '🧸' : '🎁',
        title: this.gingerbreadUnboxed ? '拆开圣诞树下的饼饼礼盒' : '拆开圣诞树下的神秘礼盒',
        subtitle: this.gingerbreadUnboxed
          ? '饼饼正站在盒里招手，也在副驾陪你兜风'
          : '圣诞树东侧发光礼盒，靠近点击即可打开',
        done: this.gingerbreadUnboxed,
        progressText: this.gingerbreadUnboxed ? '饼饼已解锁' : '等你开启',
        targetX: SURPRISE_GIFT_POS.x,
        targetZ: SURPRISE_GIFT_POS.z,
        isPrimary: !this.gingerbreadUnboxed,
      },
      {
        id: 'deliver_gifts',
        icon: '🎁',
        title: `给 ${this.giftsTotal} 户雪夜木屋送礼物`,
        subtitle:
          this.giftsCarried === 0 && !giftsDone
            ? `先去圣诞树西侧领取礼物，再送往 ${this.giftsTotal} 栋木屋门口`
            : this.giftsCarried > 0
              ? '前往发光门廊的木屋门口送出礼物'
              : `${this.giftsTotal} 户木屋已全部点亮暖灯`,
        done: giftsDone,
        progressText: `${this.giftsDelivered}/${this.giftsTotal}`,
        targetX: giftTarget.x,
        targetZ: giftTarget.z,
      },
      {
        id: 'light_tree',
        icon: '🎄',
        title: '点亮广场圣诞巨树',
        subtitle: '圣诞树底座旁的复古拉杆开关',
        done: this.treeLit,
        progressText: this.treeLit ? '已点亮' : '待点亮',
        targetX: TREE_SWITCH_POS.x,
        targetZ: TREE_SWITCH_POS.z,
      },
      {
        id: 'visit_landmarks',
        icon: '🗺️',
        title: `打卡 ${totalLandmarks || 5} 处雪夜地标`,
        subtitle: '漫游小镇广场、冰湖栈桥、松林篝火、雪岭与木屋',
        done: totalLandmarks > 0 && discoveredCount >= totalLandmarks,
        progressText: `${discoveredCount}/${totalLandmarks}`,
        targetX: landmarkTarget.x,
        targetZ: landmarkTarget.z,
      },
      {
        id: 'campfire_sit',
        icon: '🔥',
        title: '松林篝火旁坐下听吉他',
        subtitle: '在松林篝火营地木凳坐下小憩',
        done: this.campfireVisited,
        progressText: this.campfireVisited ? '已体验' : '待体验',
        targetX: CAMPFIRE_POS.x,
        targetZ: CAMPFIRE_POS.z,
      },
      {
        id: 'midnight_finale',
        icon: '🕰️',
        title: '迎接零点圣诞钟声',
        subtitle: '零点将响起钟声并绽放满天圣诞烟花',
        done: this.midnightTriggered,
        progressText: this.midnightTriggered ? '盛典已开启' : this.clockText,
        targetX: SQUARE_POS.x,
        targetZ: SQUARE_POS.z,
      },
    ];
  }

  /**
   * 实时动态主线/手动锁定引导目标计算（含平面实时距离、手动 Pin 与渐进优先级自动切换）
   */
  getActiveGuide(
    playerX: number,
    playerZ: number,
    landmarks: LandmarkState[],
    pinnedTargetId: string | null,
  ): ActiveQuestGuide | null {
    this.lastPlayerX = playerX;
    this.lastPlayerZ = playerZ;
    this.lastPinnedTargetId = pinnedTargetId;

    const distTo = (tx: number, tz: number) => Math.round(Math.hypot(tx - playerX, tz - playerZ));
    let discoveredCount = 0;
    for (let i = 0; i < landmarks.length; i++) {
      if (landmarks[i].discovered) discoveredCount++;
    }

    // 1) 优先响应玩家手动锁定的地标或任务目标
    if (pinnedTargetId) {
      const pinnedLandmark = landmarks.find((lm) => lm.id === pinnedTargetId);
      if (pinnedLandmark) {
        return {
          id: pinnedLandmark.id,
          icon: pinnedLandmark.icon,
          title: pinnedLandmark.discovered
            ? `前往「${pinnedLandmark.name}」`
            : `打卡「${pinnedLandmark.name}」`,
          subtitle: pinnedLandmark.subtitle,
          targetX: pinnedLandmark.x,
          targetZ: pinnedLandmark.z,
          distanceM: distTo(pinnedLandmark.x, pinnedLandmark.z),
          progressText: `${discoveredCount}/${landmarks.length}`,
          kind: 'landmark',
        };
      }

      if (pinnedTargetId === 'open_surprise_gift' && !this.gingerbreadUnboxed) {
        return {
          id: 'open_surprise_gift',
          icon: '🎁',
          title: '拆开圣诞树下的神秘礼盒',
          subtitle: '靠近点击礼盒上的高亮按钮即可打开',
          targetX: SURPRISE_GIFT_POS.x,
          targetZ: SURPRISE_GIFT_POS.z,
          distanceM: distTo(SURPRISE_GIFT_POS.x, SURPRISE_GIFT_POS.z),
          kind: 'surprise',
        };
      }

      if (pinnedTargetId === 'deliver_gifts' && this.giftsDelivered < this.giftsTotal) {
        if (this.giftsCarried > 0) {
          const nearest = this.findNearestUndeliveredHouse(playerX, playerZ);
          if (nearest) {
            return {
              id: 'deliver_gifts',
              icon: '🎁',
              title: `送礼物给「${nearest.name}」`,
              subtitle: '沿罗盘方向前往发光木屋门廊',
              targetX: nearest.x,
              targetZ: nearest.z,
              distanceM: distTo(nearest.x, nearest.z),
              progressText: `${this.giftsDelivered}/${this.giftsTotal}`,
              kind: 'house',
            };
          }
        } else {
          return {
            id: 'deliver_gifts',
            icon: '🎁',
            title: `圣诞树下领取 ${this.giftsTotal} 份礼物`,
            subtitle: `领取后依次送到 ${this.giftsTotal} 栋木屋门口`,
            targetX: GIFT_PICKUP_POS.x,
            targetZ: GIFT_PICKUP_POS.z,
            distanceM: distTo(GIFT_PICKUP_POS.x, GIFT_PICKUP_POS.z),
            progressText: `${this.giftsDelivered}/${this.giftsTotal}`,
            kind: 'gift',
          };
        }
      }

      if (pinnedTargetId === 'light_tree') {
        return {
          id: 'light_tree',
          icon: '🎄',
          title: this.treeLit ? '前往广场圣诞巨树' : '点亮广场圣诞巨树开关',
          subtitle: this.treeLit ? '欣赏已经点亮的暖金圣诞巨树' : '在巨树底座旁按下彩灯开关',
          targetX: TREE_SWITCH_POS.x,
          targetZ: TREE_SWITCH_POS.z,
          distanceM: distTo(TREE_SWITCH_POS.x, TREE_SWITCH_POS.z),
          progressText: this.treeLit ? '已点亮' : '待点亮',
          kind: 'tree',
        };
      }

      if (pinnedTargetId === 'visit_landmarks') {
        const nearestLm = this.findNearestUndiscoveredLandmark(landmarks, playerX, playerZ);
        if (nearestLm) {
          return {
            id: nearestLm.id,
            icon: nearestLm.icon,
            title: `打卡「${nearestLm.name}」`,
            subtitle: nearestLm.subtitle,
            targetX: nearestLm.x,
            targetZ: nearestLm.z,
            distanceM: distTo(nearestLm.x, nearestLm.z),
            progressText: `${discoveredCount}/${landmarks.length}`,
            kind: 'landmark',
          };
        }
      }

      if (pinnedTargetId === 'campfire_sit') {
        return {
          id: 'campfire_sit',
          icon: '🔥',
          title: '去松林篝火旁坐下听吉他',
          subtitle: '篝火边可落座烤火并欣赏吉他独奏',
          targetX: CAMPFIRE_POS.x,
          targetZ: CAMPFIRE_POS.z,
          distanceM: distTo(CAMPFIRE_POS.x, CAMPFIRE_POS.z),
          progressText: this.campfireVisited ? '已体验' : '待体验',
          kind: 'campfire',
        };
      }

      if (pinnedTargetId === 'midnight_finale') {
        return {
          id: 'midnight_finale',
          icon: '🕰️',
          title: this.midnightTriggered
            ? '圣诞广场零点烟花盛典'
            : '自由雪夜漫游 · 静候零点钟声',
          subtitle: this.midnightTriggered
            ? '回到广场抬头欣赏满天圣诞烟花与雪橇'
            : '也可在雪地堆雪人、扔雪球或开启拍照模式',
          targetX: SQUARE_POS.x,
          targetZ: SQUARE_POS.z,
          distanceM: distTo(SQUARE_POS.x, SQUARE_POS.z),
          progressText: this.midnightTriggered ? '盛典已开启' : this.clockText,
          kind: 'midnight',
        };
      }
    }

    // 2) 自动渐进引导优先级：神秘礼盒开箱 > 手持礼物派送 > 点亮巨树 > 领取礼物 > 打卡地标 > 篝火坐下 > 静候零点
    if (!this.gingerbreadUnboxed) {
      return {
        id: 'open_surprise_gift',
        icon: '🎁',
        title: '拆开圣诞树下的神秘礼盒',
        subtitle: '靠近点击礼盒上的高亮按钮即可打开',
        targetX: SURPRISE_GIFT_POS.x,
        targetZ: SURPRISE_GIFT_POS.z,
        distanceM: distTo(SURPRISE_GIFT_POS.x, SURPRISE_GIFT_POS.z),
        kind: 'surprise',
      };
    }

    if (this.giftsCarried > 0) {
      const nearestHouse = this.findNearestUndeliveredHouse(playerX, playerZ);
      if (nearestHouse) {
        return {
          id: 'deliver_gifts',
          icon: '🎁',
          title: `送礼物给「${nearestHouse.name}」`,
          subtitle: '沿罗盘方向前往发光木屋门廊',
          targetX: nearestHouse.x,
          targetZ: nearestHouse.z,
          distanceM: distTo(nearestHouse.x, nearestHouse.z),
          progressText: `${this.giftsDelivered}/${this.giftsTotal}`,
          kind: 'house',
        };
      }
    }

    if (!this.treeLit) {
      return {
        id: 'light_tree',
        icon: '🎄',
        title: '点亮广场圣诞巨树开关',
        subtitle: '在巨树底座旁按下彩灯开关',
        targetX: TREE_SWITCH_POS.x,
        targetZ: TREE_SWITCH_POS.z,
        distanceM: distTo(TREE_SWITCH_POS.x, TREE_SWITCH_POS.z),
        kind: 'tree',
      };
    }

    if (this.giftsDelivered < this.giftsTotal) {
      return {
        id: 'deliver_gifts',
        icon: '🎁',
        title: `圣诞树下领取 ${this.giftsTotal} 份礼物`,
        subtitle: `领取后依次送到 ${this.giftsTotal} 栋木屋门口`,
        targetX: GIFT_PICKUP_POS.x,
        targetZ: GIFT_PICKUP_POS.z,
        distanceM: distTo(GIFT_PICKUP_POS.x, GIFT_PICKUP_POS.z),
        progressText: `${this.giftsDelivered}/${this.giftsTotal}`,
        kind: 'gift',
      };
    }

    const nearestLandmark = this.findNearestUndiscoveredLandmark(landmarks, playerX, playerZ);
    if (nearestLandmark) {
      return {
        id: nearestLandmark.id,
        icon: nearestLandmark.icon,
        title: `打卡「${nearestLandmark.name}」`,
        subtitle: nearestLandmark.subtitle,
        targetX: nearestLandmark.x,
        targetZ: nearestLandmark.z,
        distanceM: distTo(nearestLandmark.x, nearestLandmark.z),
        progressText: `${discoveredCount}/${landmarks.length}`,
        kind: 'landmark',
      };
    }

    if (!this.campfireVisited) {
      return {
        id: 'campfire_sit',
        icon: '🔥',
        title: '去松林篝火旁坐下听吉他',
        subtitle: '篝火边可落座烤火并欣赏吉他独奏',
        targetX: CAMPFIRE_POS.x,
        targetZ: CAMPFIRE_POS.z,
        distanceM: distTo(CAMPFIRE_POS.x, CAMPFIRE_POS.z),
        kind: 'campfire',
      };
    }

    if (!this.midnightTriggered) {
      return {
        id: 'midnight_finale',
        icon: '🕰️',
        title: '自由雪夜漫游 · 静候零点钟声',
        subtitle: '也可在雪地堆雪人、扔雪球或开启拍照模式',
        targetX: SQUARE_POS.x,
        targetZ: SQUARE_POS.z,
        distanceM: distTo(SQUARE_POS.x, SQUARE_POS.z),
        progressText: this.clockText,
        kind: 'midnight',
      };
    }

    return null;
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

  private applyNearCameraGlowSprite(
    sprite: THREE.Sprite,
    wx: number,
    wy: number,
    wz: number,
    baseScaleX: number,
    baseScaleY: number,
    baseOpacity: number,
    camPos: THREE.Vector3,
    fadeStart = 0.72,
    fadeEnd = 2.0,
  ): void {
    if (baseOpacity <= 0.002) {
      sprite.visible = false;
      return;
    }
    const dist = Math.hypot(camPos.x - wx, camPos.y - wy, camPos.z - wz);
    const nearMul = THREE.MathUtils.smoothstep(dist, fadeStart, fadeEnd);
    if (nearMul < 0.02) {
      sprite.visible = false;
      return;
    }
    sprite.visible = true;
    const scaleMul = dist < fadeEnd ? Math.max(0.32, dist / fadeEnd) : 1.0;
    sprite.scale.set(baseScaleX * scaleMul, baseScaleY * scaleMul, 1);
    (sprite.material as THREE.SpriteMaterial).opacity = baseOpacity * nearMul;
  }

  /**
   * 玩家步行贴近任意活动光晕精灵（< 2.0m）时平滑衰减透明度并钳制屏幕占比，
   * 杜绝近距叠加光晕撑满屏幕造成的移动端掉帧（幂等、零堆分配）。
   */
  updateCameraProximity(cameraPos: THREE.Vector3): void {
    if (this.gingerbreadUnboxed && this.surpriseInteriorBaseOpacity > 0.002) {
      this.applyNearCameraGlowSprite(
        this.surpriseInteriorGlowSprite,
        this.surpriseInteriorWorldPos.x,
        this.surpriseInteriorWorldPos.y,
        this.surpriseInteriorWorldPos.z,
        1.18,
        0.88,
        this.surpriseInteriorBaseOpacity,
        cameraPos,
        0.65,
        2.0,
      );
    } else {
      this.surpriseInteriorGlowSprite.visible = false;
    }

    if (this.surpriseBeaconGroup.visible) {
      this.applyNearCameraGlowSprite(
        this.surpriseBeaconSprite,
        SURPRISE_GIFT_POS.x,
        this.surpriseBaseY + this.surpriseBeaconSprite.position.y,
        SURPRISE_GIFT_POS.z,
        1.75,
        1.75,
        this.surpriseBeaconBaseOpacity,
        cameraPos,
      );
    }

    if (this.giftBeaconGroup.visible) {
      this.applyNearCameraGlowSprite(
        this.giftBeaconSprite,
        GIFT_PICKUP_POS.x,
        this.giftBaseY + this.giftBeaconSprite.position.y,
        GIFT_PICKUP_POS.z,
        1.4,
        1.4,
        this.giftBeaconBaseOpacity,
        cameraPos,
      );
    }

    for (let i = 0; i < this.doorstepMarkers.length; i++) {
      const m = this.doorstepMarkers[i];
      if (!m.markerGroup.visible) continue;
      this.applyNearCameraGlowSprite(
        m.sparkle,
        m.x,
        m.y + m.sparkle.position.y,
        m.z,
        1.48,
        1.48,
        m.sparkleBaseOpacity,
        cameraPos,
      );
    }

    this.applyNearCameraGlowSprite(
      this.switchGlowSprite,
      TREE_SWITCH_POS.x,
      this.treeSwitchBaseY + 1.44,
      TREE_SWITCH_POS.z,
      1.1,
      1.1,
      this.switchGlowBaseOpacity,
      cameraPos,
    );

    if (this.treeSwitchBeaconGroup.visible) {
      this.applyNearCameraGlowSprite(
        this.treeSwitchBeaconSprite,
        TREE_SWITCH_POS.x,
        this.treeSwitchBaseY + this.treeSwitchBeaconSprite.position.y,
        TREE_SWITCH_POS.z,
        1.35,
        1.35,
        this.treeSwitchBeaconBaseOpacity,
        cameraPos,
      );
    }
  }

  update(
    dt: number,
    elapsed: number,
    started: boolean,
    playerPos: THREE.Vector3,
    cameraPos?: THREE.Vector3,
  ): void {
    this.lastPlayerX = playerPos.x;
    this.lastPlayerZ = playerPos.z;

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

    // 2) 神秘圣诞礼盒开箱动画 & 3D Jellycat 姜饼人「饼饼」互动 + 暖金悬空信标
    if (!this.gingerbreadUnboxed) {
      this.surpriseBeaconGroup.visible = true;
      this.surpriseInteriorBaseOpacity = 0;
      this.surpriseInteriorGlowSprite.visible = false;
      const pulse = 0.5 + 0.5 * Math.sin(elapsed * 3.0);
      const bob = Math.sin(elapsed * 2.5) * 0.14;
      this.surpriseBeaconChevron.position.y = 2.15 + bob;
      this.surpriseBeaconChevron.rotation.y = elapsed * 1.35;
      this.surpriseBeaconChevronMat.opacity = 0.86 + pulse * 0.12;
      this.surpriseBeaconSprite.position.y = 2.15 + bob;
      this.surpriseBeaconBaseOpacity = 0.56 + pulse * 0.3;
      (this.surpriseBeaconSprite.material as THREE.SpriteMaterial).opacity =
        this.surpriseBeaconBaseOpacity;
      const rScale = 0.96 + pulse * 0.14;
      this.surpriseBeaconRing.scale.set(rScale, rScale, 1);
      (this.surpriseBeaconRing.material as THREE.MeshBasicMaterial).opacity = 0.38 + pulse * 0.28;
      this.setSurpriseLight(1.25 + pulse * 0.32, 11);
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

        // 礼盒刚开启时柔和淡出并隐藏引导信标（悬空菱钻 + 柔光晕 + 地面光环），为姜饼人近景留白
        const fadeT = THREE.MathUtils.clamp(this.unboxProgress / 0.42, 0, 1);
        const fadeRemain = 1 - fadeT;
        if (fadeRemain <= 0.01) {
          this.surpriseBeaconBaseOpacity = 0;
          this.surpriseBeaconGroup.visible = false;
        } else {
          const liftY = 2.15 + fadeT * 0.45;
          this.surpriseBeaconChevron.position.y = liftY;
          this.surpriseBeaconChevron.rotation.y = elapsed * 2.2;
          this.surpriseBeaconChevronMat.opacity = 0.92 * fadeRemain;
          this.surpriseBeaconSprite.position.y = liftY;
          this.surpriseBeaconBaseOpacity = 0.72 * fadeRemain;
          (this.surpriseBeaconSprite.material as THREE.SpriteMaterial).opacity =
            this.surpriseBeaconBaseOpacity;
          (this.surpriseBeaconRing.material as THREE.MeshBasicMaterial).opacity = 0.48 * fadeRemain;
        }

        // 盒口内侧微暖背光：随盒盖揭开轻闪一下后平滑回落至 <= 0.20 柔暖边光，杜绝过曝
        this.surpriseInteriorGlowSprite.visible = true;
        const rimFlash = Math.sin(riseRaw * Math.PI) * 0.22;
        const rimBase = THREE.MathUtils.lerp(0.04, 0.19, riseSmooth);
        this.surpriseInteriorBaseOpacity = rimBase + rimFlash;
        (this.surpriseInteriorGlowSprite.material as THREE.SpriteMaterial).opacity =
          this.surpriseInteriorBaseOpacity;

        const openLight = THREE.MathUtils.lerp(1.45, 1.35, riseSmooth) + Math.sin(riseRaw * Math.PI) * 0.26;
        this.setSurpriseLight(openLight, 11);

        if (this.unboxProgress >= 1) {
          this.unboxAnimating = false;
        }
      } else {
        this.unboxAnimating = false;
        this.surpriseLidPivot.rotation.x = -1.95;
        this.surpriseCushionMesh.position.y = 0.71;
        this.surpriseBeaconBaseOpacity = 0;
        this.surpriseBeaconGroup.visible = false;

        if (this.gingerbreadGreetHopTimer > 0) {
          this.gingerbreadGreetHopTimer = Math.max(0, this.gingerbreadGreetHopTimer - dt);
          const hopT = 1 - this.gingerbreadGreetHopTimer / GREET_HOP_DURATION;
          const hopArc = Math.abs(Math.sin(hopT * Math.PI * 2)) * 0.16 * (1 - hopT * 0.25);
          const squash = Math.sin(hopT * Math.PI * 4) * 0.045 * (1 - hopT);
          this.gingerbreadRig.group.position.set(0, 0.71 + hopArc, 0.08);
          this.gingerbreadRig.group.scale.set(
            0.72 * (1 - squash),
            0.72 * (1 + squash * 1.25),
            0.72 * (1 - squash),
          );
        } else {
          this.gingerbreadRig.group.position.set(0, 0.71, 0.08);
          this.gingerbreadRig.group.scale.setScalar(0.72);
        }

        // 开盒后维持克制的暖琥珀背光晕（opacity <= 0.21）与 1.2–1.44 柔光，让肉桂绒毛与黑豆眼始终锐利立体
        this.surpriseInteriorGlowSprite.visible = true;
        this.surpriseInteriorBaseOpacity = 0.18 + Math.sin(elapsed * 2.1) * 0.03;
        (this.surpriseInteriorGlowSprite.material as THREE.SpriteMaterial).opacity =
          this.surpriseInteriorBaseOpacity;

        const exciteRatio = THREE.MathUtils.clamp(this.gingerbreadExcitedTimer / 4.5, 0, 1);
        const unboxedPriority = THREE.MathUtils.lerp(5, 11, exciteRatio);
        this.setSurpriseLight(1.32 + Math.sin(elapsed * 2.2) * 0.12, unboxedPriority);
      }

      if (this.gingerbreadExcitedTimer > 0) {
        this.gingerbreadExcitedTimer = Math.max(0, this.gingerbreadExcitedTimer - dt);
      }
      this.gingerbreadRig.animate(
        elapsed,
        this.gingerbreadExcitedTimer > 0 || this.gingerbreadGreetHopTimer > 0,
      );
    }

    // 2b) 出生点 -> 神秘礼盒童话金色萤火微尘更新（开盒后 0.55s 内柔和淡出并彻底隐藏）
    if (this.fireflyPoints.visible) {
      if (this.gingerbreadUnboxed) {
        this.fireflyFade = Math.max(0, this.fireflyFade - dt * 1.85);
        if (this.fireflyFade <= 0.005) {
          this.fireflyFade = 0;
          this.fireflyMat.opacity = 0;
          this.fireflyPoints.visible = false;
        }
      }
      if (this.fireflyPoints.visible) {
        const lift = (1 - this.fireflyFade) * 0.42;
        for (let i = 0; i < this.fireflyMotes.length; i++) {
          const m = this.fireflyMotes[i];
          const idx = i * 3;
          this.fireflyPositions[idx] = m.baseX + Math.sin(elapsed * m.speedX + m.phase) * 0.14;
          this.fireflyPositions[idx + 1] =
            m.baseY + Math.sin(elapsed * m.speedY + m.phase * 1.37) * 0.08 + lift;
          this.fireflyPositions[idx + 2] =
            m.baseZ + Math.cos(elapsed * m.speedZ + m.phase * 0.83) * 0.14;

          const wave = 0.5 + 0.5 * Math.sin(elapsed * 2.5 - m.t * 5.8);
          const twinkle = 0.5 + 0.5 * Math.sin(elapsed * (3.1 + (i % 4) * 0.6) + m.phase);
          const lum = (0.48 + 0.34 * wave + 0.22 * twinkle) * this.fireflyFade;
          this.fireflyColors[idx] = m.baseR * lum;
          this.fireflyColors[idx + 1] = m.baseG * lum;
          this.fireflyColors[idx + 2] = m.baseB * lum;
        }
        this.fireflyMat.opacity = 0.88 * this.fireflyFade;
        this.fireflyPoints.geometry.attributes.position.needsUpdate = true;
        this.fireflyPoints.geometry.attributes.color.needsUpdate = true;
      }
    }

    // 世界空间星屑粒子更新（拆盒 / 姜饼人打招呼 / 木屋送礼庆典共用，带柔和淡入淡出闪烁）
    if (this.confettiPoints.visible) {
      let anyConfetti = false;
      for (let i = 0; i < this.confettiParticles.length; i++) {
        const p = this.confettiParticles[i];
        const idx = i * 3;
        if (!p.active) {
          this.confettiPositions[idx + 1] = -999;
          this.confettiColors[idx] = 0;
          this.confettiColors[idx + 1] = 0;
          this.confettiColors[idx + 2] = 0;
          continue;
        }
        p.age += dt;
        if (p.age >= p.life) {
          p.active = false;
          this.confettiPositions[idx + 1] = -999;
          this.confettiColors[idx] = 0;
          this.confettiColors[idx + 1] = 0;
          this.confettiColors[idx + 2] = 0;
          continue;
        }
        anyConfetti = true;
        p.vel.y -= 3.2 * dt;
        p.vel.multiplyScalar(1 - Math.min(0.85, dt * 1.25));
        p.pos.addScaledVector(p.vel, dt);
        this.confettiPositions[idx] = p.pos.x + Math.sin(elapsed * 5.2 + i) * 0.012;
        this.confettiPositions[idx + 1] = Math.max(p.minY, p.pos.y);
        this.confettiPositions[idx + 2] = p.pos.z + Math.cos(elapsed * 4.7 + i) * 0.012;

        const lifeT = Math.min(1, p.age / p.life);
        const fade = lifeT < 0.1 ? lifeT / 0.1 : Math.pow(1 - (lifeT - 0.1) / 0.9, 1.35);
        const twinkle = 0.78 + 0.22 * Math.sin(elapsed * 14 + i * 2.1);
        const lum = fade * twinkle;
        this.confettiColors[idx] = p.baseR * lum;
        this.confettiColors[idx + 1] = p.baseG * lum;
        this.confettiColors[idx + 2] = p.baseB * lum;
      }
      this.confettiPoints.geometry.attributes.position.needsUpdate = true;
      this.confettiPoints.geometry.attributes.color.needsUpdate = true;
      if (!anyConfetti) {
        this.confettiPoints.visible = false;
      }
    }

    // 3) 广场礼物堆引导信标（拆开姜饼人礼盒或手动锁定后亮起，领取后立刻隐藏）
    const showGiftBeacon =
      this.giftStackGroup.visible &&
      this.giftsCarried === 0 &&
      this.giftsDelivered < this.giftsTotal &&
      (this.gingerbreadUnboxed || this.lastPinnedTargetId === 'deliver_gifts');
    this.giftBeaconGroup.visible = showGiftBeacon;
    if (showGiftBeacon) {
      const pulse = 0.5 + 0.5 * Math.sin(elapsed * 2.8);
      const bob = Math.sin(elapsed * 2.3) * 0.12;
      this.giftBeaconChevron.position.y = 2.05 + bob;
      this.giftBeaconChevron.rotation.y = elapsed * 1.25;
      this.giftBeaconSprite.position.y = 2.05 + bob;
      this.giftBeaconBaseOpacity = 0.48 + pulse * 0.28;
      (this.giftBeaconSprite.material as THREE.SpriteMaterial).opacity =
        this.giftBeaconBaseOpacity;
      const rScale = 0.96 + pulse * 0.11;
      this.giftBeaconRing.scale.set(rScale, rScale, 1);
      (this.giftBeaconRing.material as THREE.MeshBasicMaterial).opacity = 0.3 + pulse * 0.24;
    }

    // 4) 木屋门口派送指示环 + 2.8m 悬空暖金箭头 + 已送达礼盒弹性弹出动画
    for (let i = 0; i < this.doorstepMarkers.length; i++) {
      const m = this.doorstepMarkers[i];
      const shouldShow = this.giftsCarried > 0 && !this.deliveredHouseIds.has(m.doorId);
      m.markerGroup.visible = shouldShow;
      if (shouldShow) {
        const pulse = 0.5 + 0.5 * Math.sin(elapsed * 3.0 + i * 1.1);
        const bob = Math.sin(elapsed * 2.4 + i * 0.9) * 0.14;
        m.chevron.position.y = 2.8 + bob;
        m.chevron.rotation.y = elapsed * 1.3 + i * 0.7;
        m.sparkle.position.y = 2.8 + bob;
        m.sparkleBaseOpacity = 0.46 + pulse * 0.32;
        (m.sparkle.material as THREE.SpriteMaterial).opacity = m.sparkleBaseOpacity;
        const rs = 0.94 + pulse * 0.14;
        m.ringMesh.scale.set(rs, rs, 1);
        (m.ringMesh.material as THREE.MeshBasicMaterial).opacity = 0.34 + pulse * 0.28;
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

    // 5) 圣诞树开关拉闸、指示灯与暖金引导信标动画
    const targetLever = this.treeLit ? 1 : 0;
    if (Math.abs(this.leverAnim - targetLever) > 0.001) {
      this.leverAnim = THREE.MathUtils.lerp(this.leverAnim, targetLever, Math.min(1, dt * 8));
      this.switchLeverPivot.rotation.x = THREE.MathUtils.lerp(1.15, -0.52, this.leverAnim);
    }
    if (this.treeLit) {
      this.switchLampMat.emissiveIntensity = 2.6;
      this.switchGlowBaseOpacity = 0.55;
      (this.switchGlowSprite.material as THREE.SpriteMaterial).opacity =
        this.switchGlowBaseOpacity;
      this.treeSwitchBeaconGroup.visible = false;
    } else {
      const blink = 0.5 + 0.5 * Math.sin(elapsed * 3.4);
      this.switchLampMat.emissiveIntensity = 1.1 + blink * 1.4;
      this.switchGlowBaseOpacity = 0.26 + blink * 0.28;
      (this.switchGlowSprite.material as THREE.SpriteMaterial).opacity =
        this.switchGlowBaseOpacity;

      const showTreeBeacon = this.gingerbreadUnboxed || this.lastPinnedTargetId === 'light_tree';
      this.treeSwitchBeaconGroup.visible = showTreeBeacon;
      if (showTreeBeacon) {
        const pulse = 0.5 + 0.5 * Math.sin(elapsed * 2.9 + 0.7);
        const bob = Math.sin(elapsed * 2.35 + 0.5) * 0.12;
        this.treeSwitchBeaconChevron.position.y = 2.35 + bob;
        this.treeSwitchBeaconChevron.rotation.y = elapsed * 1.25;
        this.treeSwitchBeaconSprite.position.y = 2.35 + bob;
        this.treeSwitchBeaconBaseOpacity = 0.46 + pulse * 0.28;
        (this.treeSwitchBeaconSprite.material as THREE.SpriteMaterial).opacity =
          this.treeSwitchBeaconBaseOpacity;
        const rs = 0.95 + pulse * 0.12;
        this.treeSwitchBeaconRing.scale.set(rs, rs, 1);
        (this.treeSwitchBeaconRing.material as THREE.MeshBasicMaterial).opacity = 0.3 + pulse * 0.26;
      }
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

    if (cameraPos) {
      this.updateCameraProximity(cameraPos);
    }
  }
}
