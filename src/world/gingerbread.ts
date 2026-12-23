import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export interface GingerbreadPlushRig {
  group: THREE.Group;
  animate: (elapsed: number, excited?: boolean) => void;
}

interface SharedPlushAssets {
  furMap: THREE.CanvasTexture;
  furBump: THREE.CanvasTexture;
  plushFurMat: THREE.MeshStandardMaterial;
  bowTieMat: THREE.MeshStandardMaterial;
  eyeBeadMat: THREE.MeshPhysicalMaterial;
  catchlightMat: THREE.MeshBasicMaterial;
  smileMat: THREE.MeshStandardMaterial;
}

let cachedAssets: SharedPlushAssets | null = null;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 生成确定性 256x256 暖焦糖肉桂绒毛贴图与微起伏凹凸贴图（无缝四方连续平铺）
 */
function createPlushFleeceTextures(): {
  furMap: THREE.CanvasTexture;
  furBump: THREE.CanvasTexture;
} {
  const size = 256;
  const colCanvas = document.createElement('canvas');
  colCanvas.width = size;
  colCanvas.height = size;
  const cCtx = colCanvas.getContext('2d');

  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bCtx = bumpCanvas.getContext('2d');

  if (!cCtx || !bCtx) {
    throw new Error('GingerbreadPlush: failed to create 2D canvas context');
  }

  const rand = mulberry32(20261224);

  // 1) 温暖烘焙姜饼焦糖绒底色
  cCtx.fillStyle = '#ad6732';
  cCtx.fillRect(0, 0, size, size);

  bCtx.fillStyle = '#808080';
  bCtx.fillRect(0, 0, size, size);

  // 2) 柔和无接缝绒团云斑（模拟长毛绒抓绒的光泽明暗与毛束方向变化）
  const tileOffsets: [number, number][] = [
    [0, 0],
    [-size, 0],
    [size, 0],
    [0, -size],
    [0, size],
    [-size, -size],
    [size, -size],
    [-size, size],
    [size, size],
  ];

  const mottlePalette = ['#8f4f22', '#9c5928', '#b8723a', '#c47e44', '#86481d'];
  for (let i = 0; i < 240; i++) {
    const cx = rand() * size;
    const cy = rand() * size;
    const r = 8 + rand() * 18;
    const hex = mottlePalette[Math.floor(rand() * mottlePalette.length)];
    const alpha = 0.08 + rand() * 0.12;
    const bumpL = Math.round(92 + rand() * 76);

    for (const [ox, oy] of tileOffsets) {
      const px = cx + ox;
      const py = cy + oy;
      if (px + r < 0 || px - r > size || py + r < 0 || py - r > size) continue;

      const grad = cCtx.createRadialGradient(px, py, 0, px, py, r);
      grad.addColorStop(0, hex);
      grad.addColorStop(1, 'rgba(173, 103, 50, 0)');
      cCtx.save();
      cCtx.globalAlpha = alpha;
      cCtx.fillStyle = grad;
      cCtx.beginPath();
      cCtx.arc(px, py, r, 0, Math.PI * 2);
      cCtx.fill();
      cCtx.restore();

      const bGrad = bCtx.createRadialGradient(px, py, 0, px, py, r * 0.85);
      bGrad.addColorStop(0, `rgba(${bumpL},${bumpL},${bumpL},0.22)`);
      bGrad.addColorStop(1, 'rgba(128,128,128,0)');
      bCtx.fillStyle = bGrad;
      bCtx.beginPath();
      bCtx.arc(px, py, r * 0.85, 0, Math.PI * 2);
      bCtx.fill();
    }
  }

  // 3) 4200 根细密短弯绒毛纤维（深槽阴影 + 肉桂中层 + 暖金焦糖绒尖）
  const fiberColors = ['#783d16', '#8d4c1f', '#a25d2b', '#b56e36', '#c68145', '#d39154'];
  cCtx.lineCap = 'round';
  bCtx.lineCap = 'round';

  for (let i = 0; i < 4200; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const len = 3.2 + rand() * 6.2;
    // 绒毛整体有轻微自然流向并夹杂软蓬松微卷
    const swirl = Math.sin((x / size) * Math.PI * 4) * 0.35 + Math.cos((y / size) * Math.PI * 4) * 0.35;
    const ang = swirl + (rand() - 0.5) * Math.PI * 1.35;
    const bend = (rand() - 0.5) * 2.2;
    const dx = Math.cos(ang) * len;
    const dy = Math.sin(ang) * len;
    const mx = x + dx * 0.5 - Math.sin(ang) * bend;
    const my = y + dy * 0.5 + Math.cos(ang) * bend;
    const lw = 0.85 + rand() * 1.15;

    const shadeIdx = Math.floor(rand() * fiberColors.length);
    const fiberHex = fiberColors[shadeIdx];
    const fiberAlpha = 0.32 + rand() * 0.42;
    const bumpVal = Math.round(62 + (shadeIdx / (fiberColors.length - 1)) * 172);

    for (const [ox, oy] of tileOffsets) {
      const sx = x + ox;
      const sy = y + oy;
      if (sx < -12 || sx > size + 12 || sy < -12 || sy > size + 12) continue;

      cCtx.strokeStyle = fiberHex;
      cCtx.globalAlpha = fiberAlpha;
      cCtx.lineWidth = lw;
      cCtx.beginPath();
      cCtx.moveTo(sx, sy);
      cCtx.quadraticCurveTo(mx + ox, my + oy, sx + dx, sy + dy);
      cCtx.stroke();

      bCtx.strokeStyle = `rgba(${bumpVal},${bumpVal},${bumpVal},0.46)`;
      bCtx.lineWidth = lw * 1.05;
      bCtx.beginPath();
      bCtx.moveTo(sx, sy);
      bCtx.quadraticCurveTo(mx + ox, my + oy, sx + dx, sy + dy);
      bCtx.stroke();
    }
  }
  cCtx.globalAlpha = 1;

  const furMap = new THREE.CanvasTexture(colCanvas);
  furMap.colorSpace = THREE.SRGBColorSpace;
  furMap.wrapS = THREE.RepeatWrapping;
  furMap.wrapT = THREE.RepeatWrapping;
  furMap.repeat.set(2.4, 2.4);
  furMap.anisotropy = 4;

  const furBump = new THREE.CanvasTexture(bumpCanvas);
  furBump.wrapS = THREE.RepeatWrapping;
  furBump.wrapT = THREE.RepeatWrapping;
  furBump.repeat.set(2.4, 2.4);
  furBump.anisotropy = 4;

  return { furMap, furBump };
}

function getSharedPlushAssets(): SharedPlushAssets {
  if (cachedAssets) return cachedAssets;

  const { furMap, furBump } = createPlushFleeceTextures();

  // 1) 主体绒毛 + 奶油糖霜滚边共用材质（通过顶点属性 aPlushTrim 无缝切换焦糖绒毛与奶油绣线）
  const plushFurMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map: furMap,
    bumpMap: furBump,
    bumpScale: 0.017,
    roughness: 0.96,
    metalness: 0.0,
    envMapIntensity: 0.30,
  });
  plushFurMat.customProgramCacheKey = () => 'jellycat-gingerbread-plush-v1';
  plushFurMat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aPlushTrim;
        varying float vPlushTrim;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vPlushTrim = aPlushTrim;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying float vPlushTrim;`,
      )
      .replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
          vec4 sampledDiffuseColor = texture2D( map, vMapUv );
          diffuseColor *= mix( sampledDiffuseColor, vec4( 1.0 ), vPlushTrim );
        #endif`,
      )
      .replace(
        '#include <opaque_fragment>',
        `vec3 plushN = length( normal ) > 1e-5 ? normalize( normal ) : vec3( 0.0, 0.0, 1.0 );
        vec3 plushV = length( vViewPosition ) > 1e-5 ? normalize( vViewPosition ) : vec3( 0.0, 0.0, 1.0 );
        float plushRim = pow( max( 1e-4, 1.0 - max( dot( plushN, plushV ), 0.0 ) ), 2.2 );
        vec3 plushFuzzColor = mix( vec3( 0.28, 0.17, 0.09 ), vec3( 0.18, 0.16, 0.13 ), vPlushTrim );
        outgoingLight += plushRim * plushFuzzColor;
        #include <opaque_fragment>`,
      );
  };

  // 2) 标志性鲜红软毛毡蝴蝶结材质（深邃纯正圣诞红哑光绒感 + 边缘红丝绒微毛）
  const bowTieMat = new THREE.MeshStandardMaterial({
    color: 0xbd1222,
    bumpMap: furBump,
    bumpScale: 0.009,
    roughness: 0.92,
    metalness: 0.0,
    envMapIntensity: 0.28,
  });
  bowTieMat.customProgramCacheKey = () => 'jellycat-felt-bowtie-v1';
  bowTieMat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `vec3 feltN = length( normal ) > 1e-5 ? normalize( normal ) : vec3( 0.0, 0.0, 1.0 );
      vec3 feltV = length( vViewPosition ) > 1e-5 ? normalize( vViewPosition ) : vec3( 0.0, 0.0, 1.0 );
      float feltRim = pow( max( 1e-4, 1.0 - max( dot( feltN, feltV ), 0.0 ) ), 2.2 );
      outgoingLight += feltRim * vec3( 0.18, 0.03, 0.04 );
      #include <opaque_fragment>`,
    );
  };

  // 3) 乌黑透亮小豆眼材质
  const eyeBeadMat = new THREE.MeshPhysicalMaterial({
    color: 0x060608,
    roughness: 0.07,
    metalness: 0.04,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    envMapIntensity: 1.85,
  });

  // 4) 豆眼高光小白点（夜色下也保持水灵神采）
  const catchlightMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
  });

  // 5) 温柔黑色绣线微笑材质
  const smileMat = new THREE.MeshStandardMaterial({
    color: 0x160f0d,
    roughness: 0.9,
    metalness: 0.0,
    envMapIntensity: 0.2,
  });

  cachedAssets = {
    furMap,
    furBump,
    plushFurMat,
    bowTieMat,
    eyeBeadMat,
    catchlightMat,
    smileMat,
  };
  return cachedAssets;
}

/**
 * 规范化几何体以便安全合并：保留 uv，统一补齐 color 与 aPlushTrim，并转为非索引几何体
 */
function preparePlushPart(
  raw: THREE.BufferGeometry,
  hexColor: number,
  isTrim: number,
): THREE.BufferGeometry {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  raw.dispose();
  if (g.attributes.uv2) g.deleteAttribute('uv2');
  if (!g.attributes.normal) g.computeVertexNormals();

  const count = g.attributes.position.count;
  if (!g.attributes.uv) {
    const uvs = new Float32Array(count * 2);
    const pos = g.attributes.position;
    for (let i = 0; i < count; i++) {
      uvs[i * 2] = pos.getX(i) * 3.0 + 0.5;
      uvs[i * 2 + 1] = pos.getY(i) * 3.0 + 0.5;
    }
    g.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  }

  const col = new THREE.Color(hexColor);
  const colors = new Float32Array(count * 3);
  const trimAttr = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = col.r;
    colors[i * 3 + 1] = col.g;
    colors[i * 3 + 2] = col.b;
    trimAttr[i] = isTrim;
  }
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  g.setAttribute('aPlushTrim', new THREE.BufferAttribute(trimAttr, 1));
  return g;
}

function prepareSimplePart(raw: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  raw.dispose();
  if (g.attributes.uv2) g.deleteAttribute('uv2');
  if (!g.attributes.normal) g.computeVertexNormals();
  return g;
}

function mergeStrict(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(geos, false);
  for (const g of geos) g.dispose();
  if (!merged) {
    throw new Error('GingerbreadPlush: failed to merge BufferGeometries');
  }
  merged.computeBoundingSphere();
  merged.computeBoundingBox();
  return merged;
}

/**
 * 柔和手工塞棉微起伏，破除刚硬几何体轮廓
 */
function applySoftPlushPuff(geo: THREE.BufferGeometry, amp = 0.0036): void {
  geo.computeVertexNormals();
  const pos = geo.attributes.position;
  const norm = geo.attributes.normal;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const puff =
      (Math.sin(x * 23.0 + y * 17.0) * Math.cos(z * 19.0 - y * 11.0) +
        0.45 * Math.sin(x * 37.0 - z * 29.0 + y * 21.0)) *
      amp;
    pos.setXYZ(
      i,
      x + norm.getX(i) * puff,
      y + norm.getY(i) * puff,
      z + norm.getZ(i) * puff,
    );
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
}

/**
 * 生成环绕椭圆截面的波浪花边奶油糖霜滚边（Rickrack Trim）
 */
function buildWavyRickrackRing(
  rx: number,
  rz: number,
  waves: number,
  waveAmp: number,
  tubeRadius: number,
): THREE.BufferGeometry {
  const samples = Math.max(36, waves * 7);
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i < samples; i++) {
    const theta = (i / samples) * Math.PI * 2;
    const x = Math.cos(theta) * rx;
    const z = Math.sin(theta) * rz;
    const y = Math.sin(theta * waves) * waveAmp;
    pts.push(new THREE.Vector3(x, y, z));
  }
  const curve = new THREE.CatmullRomCurve3(pts, true, 'centripetal');
  return new THREE.TubeGeometry(curve, samples * 2, tubeRadius, 6, true);
}

// 头部几何参数（供头部雕塑、豆眼贴合、微笑曲线共享同一解析表面）
const HEAD_CENTER_Y = 0.186; // 相对 headPivot (0, 0.625, 0) -> 世界 y = 0.811
const HEAD_RX = 0.194;
const HEAD_RY = 0.188;
const HEAD_RZ = 0.156;

function headCheekScale(ny: number): number {
  const cheekFlare = 0.058 * Math.exp(-Math.pow((ny + 0.10) / 0.44, 2));
  const chinSoft = ny < -0.52 ? -0.055 * Math.min(1, (-0.52 - ny) / 0.48) : 0;
  return 1 + cheekFlare + chinSoft;
}

function headFrontSurfaceZ(x: number, localY: number): number {
  const ny = THREE.MathUtils.clamp((localY - HEAD_CENTER_Y) / HEAD_RY, -0.96, 0.96);
  const cheekS = headCheekScale(ny);
  const nx = x / (HEAD_RX * cheekS);
  const rem = Math.max(0.02, 1 - nx * nx - ny * ny);
  return Math.sqrt(rem) * HEAD_RZ * (1 + 0.025 * cheekS);
}

// 躯干几何参数（超椭球饱满圆筒体，供躯干、肚皮纽扣与腰部糖霜滚边共享精确贴合）
const TORSO_CENTER_Y = 0.455;
const TORSO_RY = 0.175;
const TORSO_RZ = 0.102;
const TORSO_SUPER_N = 4.2;

function torsoSuperRadius(ny: number): number {
  const clamped = Math.min(0.999, Math.abs(ny));
  return Math.pow(Math.max(0, 1 - Math.pow(clamped, TORSO_SUPER_N)), 1 / TORSO_SUPER_N);
}

function torsoWidthAtNormY(ny: number): number {
  // 肩部圆润收窄、腰臀略丰满，呈现 Jellycat 标志性敦实憨萌体型
  const t = THREE.MathUtils.clamp((ny + 1) * 0.5, 0, 1); // 0=腰底, 1=肩顶
  return THREE.MathUtils.lerp(0.154, 0.136, t);
}

function torsoFrontZAtWorldY(worldY: number): number {
  const ny = THREE.MathUtils.clamp((worldY - TORSO_CENTER_Y) / TORSO_RY, -0.95, 0.95);
  const rSuper = torsoSuperRadius(ny);
  const frontBelly = 0.006 * Math.max(0, 1 - ny * ny);
  return rSuper * TORSO_RZ + frontBelly;
}

function buildHeadGeometry(): THREE.BufferGeometry {
  const geo = new THREE.SphereGeometry(1, 28, 20);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const ux = pos.getX(i);
    const uy = pos.getY(i);
    const uz = pos.getZ(i);
    const cheekS = headCheekScale(uy);
    const x = ux * HEAD_RX * cheekS;
    const y = HEAD_CENTER_Y + uy * HEAD_RY;
    const z = uz * HEAD_RZ * (1 + 0.025 * cheekS);
    pos.setXYZ(i, x, y, z);
  }
  pos.needsUpdate = true;
  applySoftPlushPuff(geo, 0.0034);
  return preparePlushPart(geo, 0xffffff, 0.0);
}

function buildTorsoLegsAndTrimGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  // 1) 圆润脖颈衔接（确保头部歪头/点头时零缝隙）
  const neck = new THREE.SphereGeometry(1, 14, 10);
  neck.scale(0.098, 0.058, 0.084);
  neck.translate(0, 0.618, 0);
  parts.push(preparePlushPart(neck, 0xffffff, 0.0));

  // 2) 敦实软萌的姜饼人躯干（超椭球圆筒枕形，从双肩顺滑延展到腰臀与双腿）
  const torso = new THREE.SphereGeometry(1, 28, 22);
  const tPos = torso.attributes.position;
  for (let i = 0; i < tPos.count; i++) {
    const ux = tPos.getX(i);
    const uy = tPos.getY(i);
    const uz = tPos.getZ(i);
    const hLen = Math.hypot(ux, uz);
    const dirX = hLen > 1e-5 ? ux / hLen : 0;
    const dirZ = hLen > 1e-5 ? uz / hLen : 0;
    const rSuper = torsoSuperRadius(uy);
    const rx = torsoWidthAtNormY(uy);
    const frontBelly = dirZ > 0 ? 0.006 * dirZ * Math.max(0, 1 - uy * uy) : 0;
    const x = dirX * rSuper * rx;
    const y = TORSO_CENTER_Y + uy * TORSO_RY;
    const z = dirZ * rSuper * TORSO_RZ + frontBelly;
    tPos.setXYZ(i, x, y, z);
  }
  tPos.needsUpdate = true;
  applySoftPlushPuff(torso, 0.0032);
  parts.push(preparePlushPart(torso, 0xffffff, 0.0));

  // 3) 微微外八站姿的双腿与胖乎乎小圆脚（脚底平整落于 y=0）
  for (const side of [-1, 1] as const) {
    const hipFiller = new THREE.SphereGeometry(0.074, 14, 10);
    hipFiller.scale(1.02, 0.94, 1.0);
    hipFiller.translate(side * 0.072, 0.298, 0.0);
    parts.push(preparePlushPart(hipFiller, 0xffffff, 0.0));

    const leg = new THREE.CylinderGeometry(0.068, 0.065, 0.238, 18, 8);
    leg.scale(1.0, 1.0, 1.04);
    leg.rotateZ(side * 0.145);
    leg.translate(side * 0.090, 0.198, 0.004);
    applySoftPlushPuff(leg, 0.0026);
    parts.push(preparePlushPart(leg, 0xffffff, 0.0));

    const foot = new THREE.SphereGeometry(1, 18, 14);
    const fPos = foot.attributes.position;
    for (let i = 0; i < fPos.count; i++) {
      const fx = fPos.getX(i) * 0.078;
      let fy = fPos.getY(i) * 0.062;
      const fz = fPos.getZ(i) * 0.092;
      // 脚底平滑压实，确保站稳 y=0 不悬空不穿地
      if (fy < -0.044) {
        fy = -0.044 + (fy + 0.044) * 0.52;
      }
      fPos.setXYZ(i, fx, fy, fz);
    }
    fPos.needsUpdate = true;
    applySoftPlushPuff(foot, 0.0022);
    foot.rotateY(side * 0.14);
    foot.translate(side * 0.114, 0.054, 0.022);
    parts.push(preparePlushPart(foot, 0xffffff, 0.0));

    // 双脚踝奶油波浪糖霜花边（紧贴斜伸脚踝外缘）
    const ankleTrim = buildWavyRickrackRing(0.069, 0.072, 7, 0.010, 0.0092);
    ankleTrim.rotateZ(side * 0.145);
    ankleTrim.translate(side * 0.103, 0.114, 0.008);
    parts.push(preparePlushPart(ankleTrim, 0xf7f2e7, 1.0));
  }

  // 4) 腰部下摆奶油波浪糖霜花边（根据精确超椭球截面紧贴腰线一周，零悬空）
  const waistY = 0.322;
  const waistNy = (waistY - TORSO_CENTER_Y) / TORSO_RY;
  const waistR = torsoSuperRadius(waistNy);
  const waistRx = waistR * torsoWidthAtNormY(waistNy) + 0.004;
  const waistRz = waistR * TORSO_RZ + 0.005;
  const waistTrim = buildWavyRickrackRing(waistRx, waistRz, 10, 0.0115, 0.0102);
  waistTrim.translate(0, waistY, 0.003);
  parts.push(preparePlushPart(waistTrim, 0xf7f2e7, 1.0));

  // 5) 胸腹两颗奶油白刺绣小圆纽扣（饱满布扣 + 深色暗绣线内圈 + 蓬松白锁边）
  const buttonHeights = [0.506, 0.404];
  for (const by of buttonHeights) {
    const bz = torsoFrontZAtWorldY(by) + 0.002;

    const btnDome = new THREE.SphereGeometry(0.029, 16, 10);
    btnDome.scale(1.0, 1.0, 0.44);
    btnDome.translate(0, by, bz);
    parts.push(preparePlushPart(btnDome, 0xf3ede0, 1.0));

    const stitchRing = new THREE.TorusGeometry(0.0205, 0.0032, 6, 18);
    stitchRing.translate(0, by, bz + 0.0112);
    parts.push(preparePlushPart(stitchRing, 0xbab09d, 1.0));

    const outerWhip = new THREE.TorusGeometry(0.0285, 0.0046, 6, 18);
    outerWhip.translate(0, by, bz + 0.0038);
    parts.push(preparePlushPart(outerWhip, 0xfaf6ee, 1.0));
  }

  return mergeStrict(parts);
}

/**
 * 构建标志性鲜红蓬松毛毡蝴蝶结（两瓣捏褶羽翼 + 中央厚实包结，带俏皮微倾）
 */
function buildCrimsonBowTieGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  for (const side of [-1, 1] as const) {
    const wing = new THREE.SphereGeometry(1, 18, 12);
    const pos = wing.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const ux = pos.getX(i); // -1..+1
      const uy = pos.getY(i); // -1..+1
      const uz = pos.getZ(i); // -1..+1
      // 左右双翼均保持 d(px)/d(ux) > 0 的正雅可比映射，杜绝负 X 镜像导致法线与绕序翻转！
      const u = side === 1 ? (ux + 1) * 0.5 : (1 - ux) * 0.5; // 0 = 靠结中心, 1 = 外翼边缘
      const px = side * (0.010 + u * 0.088);
      // 外宽内捏的经典梯形圆润蝴蝶结轮廓
      const halfH = THREE.MathUtils.lerp(0.017, 0.049, Math.pow(u, 0.72));
      // 中心水平捏褶微凹
      const pleat = 1 - 0.24 * Math.exp(-Math.pow(uy / 0.32, 2)) * (1 - u * 0.45);
      const py = uy * halfH;
      const pz = uz * THREE.MathUtils.lerp(0.014, 0.023, Math.sin(u * Math.PI * 0.85)) * pleat - u * 0.015;
      pos.setXYZ(i, px, py, pz);
    }
    pos.needsUpdate = true;
    wing.computeVertexNormals();
    parts.push(prepareSimplePart(wing));
  }

  // 中央圆润厚实红绒结扣
  const knot = new THREE.SphereGeometry(1, 14, 10);
  const kPos = knot.attributes.position;
  for (let i = 0; i < kPos.count; i++) {
    const ux = kPos.getX(i);
    const uy = kPos.getY(i);
    const uz = kPos.getZ(i);
    // 柔润圆角方枕形态
    const rx = Math.sign(ux) * Math.pow(Math.abs(ux), 0.78) * 0.020;
    const ry = Math.sign(uy) * Math.pow(Math.abs(uy), 0.78) * 0.024;
    const rz = Math.sign(uz) * Math.pow(Math.abs(uz), 0.82) * 0.023;
    kPos.setXYZ(i, rx, ry, rz + 0.005);
  }
  kPos.needsUpdate = true;
  knot.computeVertexNormals();
  parts.push(prepareSimplePart(knot));

  const merged = mergeStrict(parts);
  merged.rotateX(-0.06);
  merged.rotateZ(0.065);
  merged.translate(0, 0.602, 0.106);
  return merged;
}

/**
 * 构建单只圆胖短绒毛手臂 + 腕部奶油波浪糖霜花边（枢轴在肩关节原点 0,0,0）
 */
function buildArmWithRickrackGeometry(side: -1 | 1): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  // 1) 圆润肩关节衔接球（内收贴合躯干，挥手大幅摆动也不突兀不露缝）
  const shoulder = new THREE.SphereGeometry(0.055, 12, 10);
  shoulder.translate(side * 0.008, 0, 0);
  parts.push(preparePlushPart(shoulder, 0xffffff, 0.0));

  // 2) 圆胖小短臂 + 软萌小手套端头（保持 d(px)/d(ax) = +1 正绕序，绝不对 X 取反！）
  const arm = new THREE.CapsuleGeometry(0.056, 0.118, 10, 16);
  arm.rotateZ(Math.PI / 2);
  const aPos = arm.attributes.position;
  for (let i = 0; i < aPos.count; i++) {
    const ax = aPos.getX(i); // 居中约 -0.115..+0.115
    const ay = aPos.getY(i);
    const az = aPos.getZ(i);
    // 平移而非镜像，使左/右臂均保持正向三角面绕序与外法线！
    const px = ax + side * 0.098;
    const t = THREE.MathUtils.clamp((side * px) / 0.215, 0, 1);
    const mittenPuff = 1 + 0.11 * Math.pow(t, 1.8);
    aPos.setXYZ(i, px, ay * mittenPuff, az * mittenPuff + t * 0.016);
  }
  aPos.needsUpdate = true;
  arm.computeVertexNormals();
  applySoftPlushPuff(arm, 0.0024);
  parts.push(preparePlushPart(arm, 0xffffff, 0.0));

  // 3) 腕部奶油白波浪糖霜滚边（环绕手腕，紧贴圆胖小手之前）
  const wristRing = buildWavyRickrackRing(0.061, 0.061, 6, 0.0095, 0.0090);
  wristRing.rotateZ(Math.PI / 2);
  wristRing.translate(side * 0.128, 0, 0.010);
  parts.push(preparePlushPart(wristRing, 0xf7f2e7, 1.0));

  return mergeStrict(parts);
}

function buildEyesAndCatchlights(): {
  eyesGeo: THREE.BufferGeometry;
  catchlightGeo: THREE.BufferGeometry;
  smileGeo: THREE.BufferGeometry;
} {
  const eyeParts: THREE.BufferGeometry[] = [];
  const glintParts: THREE.BufferGeometry[] = [];

  const eyeY = 0.198;
  const eyeXAbs = 0.067;

  for (const side of [-1, 1] as const) {
    const ex = side * eyeXAbs;
    const ez = headFrontSurfaceZ(ex, eyeY) - 0.0015;

    const bead = new THREE.SphereGeometry(0.0155, 14, 10);
    bead.scale(1.0, 1.04, 0.85);
    bead.translate(ex, eyeY, ez);
    eyeParts.push(prepareSimplePart(bead));

    // 主高光小白点（左上角）+ 次级小反光点（右下角）
    const glintMain = new THREE.SphereGeometry(0.0044, 8, 6);
    glintMain.translate(ex - 0.0044, eyeY + 0.0052, ez + 0.0124);
    glintParts.push(prepareSimplePart(glintMain));

    const glintSub = new THREE.SphereGeometry(0.0022, 6, 5);
    glintSub.translate(ex + 0.0048, eyeY - 0.0044, ez + 0.0118);
    glintParts.push(prepareSimplePart(glintSub));
  }

  // 甜美温柔的小弧线黑绣微笑
  const smilePts: THREE.Vector3[] = [];
  const smileSteps = 9;
  for (let i = 0; i <= smileSteps; i++) {
    const t = (i / smileSteps) * 2 - 1; // -1..+1
    const sx = t * 0.034;
    const sy = 0.129 + t * t * 0.0175;
    const sz = headFrontSurfaceZ(sx, sy) + 0.0026;
    smilePts.push(new THREE.Vector3(sx, sy, sz));
  }
  const smileCurve = new THREE.CatmullRomCurve3(smilePts);
  const smileTube = new THREE.TubeGeometry(smileCurve, 20, 0.0056, 7, false);
  const smileParts: THREE.BufferGeometry[] = [prepareSimplePart(smileTube)];
  for (const endPt of [smilePts[0], smilePts[smilePts.length - 1]]) {
    const cap = new THREE.SphereGeometry(0.0056, 7, 6);
    cap.translate(endPt.x, endPt.y, endPt.z);
    smileParts.push(prepareSimplePart(cap));
  }

  return {
    eyesGeo: mergeStrict(eyeParts),
    catchlightGeo: mergeStrict(glintParts),
    smileGeo: mergeStrict(smileParts),
  };
}

/**
 * 构建 3D Jellycat "Jolly Gingerbread" 软萌姜饼人毛绒玩偶（总高归一化 1.0m，脚底落于 y=0，仅 8 Draw Calls）
 */
export function createJellycatGingerbreadMan(scale = 1): GingerbreadPlushRig {
  const assets = getSharedPlushAssets();

  const group = new THREE.Group();
  group.name = 'jellycat_gingerbread_man';
  group.scale.setScalar(scale);

  const bodyGroup = new THREE.Group();
  group.add(bodyGroup);

  const castShadow = scale >= 0.35;

  // 1) 躯干 + 双腿双脚 + 腰/踝波浪奶油糖霜滚边 + 两颗刺绣肚皮纽扣 (1 Draw Call)
  const torsoMesh = new THREE.Mesh(buildTorsoLegsAndTrimGeometry(), assets.plushFurMat);
  torsoMesh.castShadow = castShadow;
  torsoMesh.receiveShadow = true;
  bodyGroup.add(torsoMesh);

  // 2) 鲜红毛毡蝴蝶结 (1 Draw Call)
  const bowTieMesh = new THREE.Mesh(buildCrimsonBowTieGeometry(), assets.bowTieMat);
  bowTieMesh.castShadow = castShadow;
  bowTieMesh.receiveShadow = true;
  bodyGroup.add(bowTieMesh);

  // 3) 头部活动枢轴：毛绒大圆头 + 乌黑小豆眼 + 灵动高光点 + 黑绣微笑 (4 Draw Calls)
  const headPivot = new THREE.Group();
  headPivot.position.set(0, 0.625, 0);
  bodyGroup.add(headPivot);

  const headMesh = new THREE.Mesh(buildHeadGeometry(), assets.plushFurMat);
  headMesh.castShadow = castShadow;
  headMesh.receiveShadow = true;
  headPivot.add(headMesh);

  const { eyesGeo, catchlightGeo, smileGeo } = buildEyesAndCatchlights();
  const eyesMesh = new THREE.Mesh(eyesGeo, assets.eyeBeadMat);
  const catchlightMesh = new THREE.Mesh(catchlightGeo, assets.catchlightMat);
  catchlightMesh.userData.skipGTAO = true;
  const smileMesh = new THREE.Mesh(smileGeo, assets.smileMat);
  headPivot.add(eyesMesh, catchlightMesh, smileMesh);

  // 4) 左右短绒毛手臂 + 腕部波浪糖霜花边 (2 Draw Calls，肩枢轴微内收 ±0.114 保证挥手无缝)
  const leftArmPivot = new THREE.Group();
  leftArmPivot.position.set(-0.114, 0.532, 0.0);
  const leftArmMesh = new THREE.Mesh(buildArmWithRickrackGeometry(-1), assets.plushFurMat);
  leftArmMesh.castShadow = castShadow;
  leftArmMesh.receiveShadow = true;
  leftArmPivot.add(leftArmMesh);
  leftArmPivot.rotation.z = 0.44; // 初始自然向斜下外展（贴近 Jellycat 原图萌姿）
  bodyGroup.add(leftArmPivot);

  const rightArmPivot = new THREE.Group();
  rightArmPivot.position.set(0.114, 0.532, 0.0);
  const rightArmMesh = new THREE.Mesh(buildArmWithRickrackGeometry(1), assets.plushFurMat);
  rightArmMesh.castShadow = castShadow;
  rightArmMesh.receiveShadow = true;
  rightArmPivot.add(rightArmMesh);
  rightArmPivot.rotation.z = -0.44;
  bodyGroup.add(rightArmPivot);

  // 平滑状态混合，避免待机与兴奋招手之间瞬间跳帧
  let lastElapsed = -1;
  let excitedBlend = 0;

  const animate = (elapsed: number, excited = false): void => {
    const dt = lastElapsed < 0 ? 0.016 : THREE.MathUtils.clamp(elapsed - lastElapsed, 0, 0.1);
    lastElapsed = elapsed;
    const targetExcited = excited ? 1 : 0;
    const blendRate = excited ? 5.5 : 2.6;
    excitedBlend = THREE.MathUtils.lerp(excitedBlend, targetExcited, Math.min(1, dt * blendRate));

    // 待机可爱轻晃 + 友好挥手
    const idleY = Math.abs(Math.sin(elapsed * 1.65)) * 0.008;
    const idleBodyRotZ = Math.sin(elapsed * 1.65) * 0.035;
    const idleBodyRotY = Math.sin(elapsed * 0.85) * 0.05;
    const idleHeadZ = Math.sin(elapsed * 1.35 + 0.5) * 0.085;
    const idleHeadY = Math.sin(elapsed * 0.92) * 0.14;
    const idleHeadX = Math.sin(elapsed * 1.85) * 0.038;
    const idleLeftArmZ = 0.42 + Math.sin(elapsed * 2.1) * 0.09;
    const idleRightArmZ = 0.18 + Math.sin(elapsed * 3.4) * 0.24; // 右手温柔举起小幅度招手

    // 拆箱/打招呼时的欢快蹦跳 + 双手高举热情摇摆 + 开心小转身
    const excY = Math.abs(Math.sin(elapsed * 6.8)) * 0.092;
    const excBodyRotZ = Math.sin(elapsed * 6.8) * 0.085;
    const excBodyRotY = Math.sin(elapsed * 3.4) * 0.30;
    const excHeadZ = Math.sin(elapsed * 6.8 + 0.6) * 0.14;
    const excHeadY = Math.sin(elapsed * 3.4 + 0.3) * 0.16;
    const excHeadX = -0.05 + Math.sin(elapsed * 13.6) * 0.065;
    const excLeftArmZ = -0.48 + Math.sin(elapsed * 9.6) * 0.28;
    const excRightArmZ = 0.48 + Math.sin(elapsed * 9.6 + Math.PI) * 0.28;

    bodyGroup.position.y = THREE.MathUtils.lerp(idleY, excY, excitedBlend);
    bodyGroup.rotation.z = THREE.MathUtils.lerp(idleBodyRotZ, excBodyRotZ, excitedBlend);
    bodyGroup.rotation.y = THREE.MathUtils.lerp(idleBodyRotY, excBodyRotY, excitedBlend);

    headPivot.rotation.z = THREE.MathUtils.lerp(idleHeadZ, excHeadZ, excitedBlend);
    headPivot.rotation.y = THREE.MathUtils.lerp(idleHeadY, excHeadY, excitedBlend);
    headPivot.rotation.x = THREE.MathUtils.lerp(idleHeadX, excHeadX, excitedBlend);

    leftArmPivot.rotation.z = THREE.MathUtils.lerp(idleLeftArmZ, excLeftArmZ, excitedBlend);
    rightArmPivot.rotation.z = THREE.MathUtils.lerp(idleRightArmZ, excRightArmZ, excitedBlend);
  };

  return { group, animate };
}
