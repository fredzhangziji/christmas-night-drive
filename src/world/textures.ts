import * as THREE from 'three';
import type { HeadlightMode, SurfaceType } from '../types';

export interface PBRTextureSet {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
}

function makeCanvas(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to create 2D canvas context');
  return [canvas, ctx];
}

// 确定性无缝平铺周期 2D 整数位哈希（比 Math.sin 快 4 倍且跨平台完全一致）
function tileHash(x: number, y: number, period: number, seed: number): number {
  const wx = ((x % period) + period) % period;
  const wy = ((y % period) + period) % period;
  let h = (wx * 374761393 + wy * 668265263 + Math.floor(seed * 1000) * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967296;
}

function tileNoise(u: number, v: number, freq: number, seed: number): number {
  const x = u * freq;
  const y = v * freq;
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const sx = xf * xf * (3 - 2 * xf);
  const sy = yf * yf * (3 - 2 * yf);

  const a = tileHash(xi, yi, freq, seed);
  const b = tileHash(xi + 1, yi, freq, seed);
  const c = tileHash(xi, yi + 1, freq, seed);
  const d = tileHash(xi + 1, yi + 1, freq, seed);

  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function tileFbm(u: number, v: number, baseFreq: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let freq = baseFreq;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += tileNoise(u, v, freq, seed + i * 19.3) * amp;
    norm += amp;
    freq *= 2;
    amp *= 0.5;
  }
  return sum / norm;
}

/**
 * 将高度场（Float32Array, 0..1）通过 Sobel 算子精准转换为切线空间 NormalMap
 */
function heightFieldToNormalTexture(
  heights: Float32Array,
  size: number,
  strength: number,
  repeatX = 1,
  repeatY = 1,
): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const data = img.data;

  const sample = (x: number, y: number) => {
    const wx = ((x % size) + size) % size;
    const wy = ((y % size) + size) % size;
    return heights[wy * size + wx];
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const tl = sample(x - 1, y - 1);
      const t = sample(x, y - 1);
      const tr = sample(x + 1, y - 1);
      const l = sample(x - 1, y);
      const r = sample(x + 1, y);
      const bl = sample(x - 1, y + 1);
      const b = sample(x, y + 1);
      const br = sample(x + 1, y + 1);

      const dx = (tr + 2 * r + br - (tl + 2 * l + bl)) * strength;
      const dy = (bl + 2 * b + br - (tl + 2 * t + tr)) * strength;
      const dz = 1.0;
      const invLen = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);

      const nx = -dx * invLen;
      const ny = -dy * invLen;
      const nz = dz * invLen;

      const idx = (y * size + x) * 4;
      data[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 4;
  return tex;
}

function scalarFieldToGrayTexture(
  values: Float32Array,
  size: number,
  repeatX = 1,
  repeatY = 1,
): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const data = img.data;
  for (let i = 0; i < size * size; i++) {
    const v = Math.max(0, Math.min(255, Math.round(values[i] * 255)));
    data[i * 4] = v;
    data[i * 4 + 1] = v;
    data[i * 4 + 2] = v;
    data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 4;
  return tex;
}

/**
 * 1) 积雪 PBR 套装：风吹雪浪(Sastrugi)凹凸法线 + 冰晶压实粗糙度变化
 */
export function createSnowPBR(): PBRTextureSet {
  const size = 256;
  const [canvas, ctx] = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const heights = new Float32Array(size * size);
  const rough = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // 风蚀条纹雪浪 + 细腻雪粒
      const drift = tileFbm(u * 1.0 + tileFbm(u, v, 4, 2, 1.2) * 0.14, v, 6, 4, 3.7);
      const grain = tileNoise(u, v, 64, 9.1);
      const h = drift * 0.82 + grain * 0.18;
      heights[y * size + x] = h;

      // 雪脊顶微结霜更亮更滑，凹谷更松散哑光
      rough[y * size + x] = 0.56 + (1 - drift) * 0.36 + (grain - 0.5) * 0.12;

      const shade = 0.82 + h * 0.18;
      const idx = (y * size + x) * 4;
      img.data[idx] = Math.round(202 * shade);
      img.data[idx + 1] = Math.round(218 * shade);
      img.data[idx + 2] = Math.round(238 * shade);
      img.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const map = new THREE.CanvasTexture(canvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(34, 34);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const normalMap = heightFieldToNormalTexture(heights, size, 2.4, 34, 34);
  const roughnessMap = scalarFieldToGrayTexture(rough, size, 34, 34);
  return { map, normalMap, roughnessMap };
}

/**
 * 2) 深夜湿滑压实雪路 PBR 套装（Saltline 核心视觉：压实双车辙极低粗糙度反射暖光！）
 */
export function createRoadPBR(): PBRTextureSet {
  const size = 256;
  const [canvas, ctx] = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const heights = new Float32Array(size * size);
  const rough = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const fine = tileFbm(u, v, 12, 3, 14.2);
      const micro = tileNoise(u, v, 64, 21.5);

      // 左右两条压实湿冰轮胎辙（u ≈ 0.30 和 0.70）
      const trackL = Math.exp(-Math.pow((u - 0.31) / 0.095, 2));
      const trackR = Math.exp(-Math.pow((u - 0.69) / 0.095, 2));
      const trackMask = Math.max(trackL, trackR);

      // 路边自然厚雪堆（u < 0.14 或 u > 0.86）
      const edgeDist = Math.min(u, 1 - u);
      const snowBank = Math.max(0, Math.min(1, (0.19 - edgeDist + (fine - 0.5) * 0.07) / 0.13));

      // 路心微微积雪带
      const centerSnow = Math.exp(-Math.pow((u - 0.5) / 0.08, 2)) * (0.45 + 0.45 * fine);

      // 高度：两侧雪堤高起，轮胎辙压陷
      heights[y * size + x] =
        0.45 + snowBank * 0.48 + centerSnow * 0.12 - trackMask * 0.24 + (fine - 0.5) * 0.16 + (micro - 0.5) * 0.06;

      // 粗糙度：轮胎辙压成黑冰/湿雪极度反光(0.16)，路边厚雪哑光(0.9)！
      let rVal = 0.58 - trackMask * 0.42 + snowBank * 0.36 + centerSnow * 0.24 + (fine - 0.5) * 0.12;
      rough[y * size + x] = Math.max(0.11, Math.min(0.96, rVal));

      // 颜色：深色湿沥青/黑冰 + 半掩暖黄虚线 + 路边蓝白厚雪
      let r = 30 + fine * 18;
      let g = 38 + fine * 20;
      let b = 52 + fine * 24;

      // 轮胎辙略深更透亮
      r *= 1 - trackMask * 0.28;
      g *= 1 - trackMask * 0.24;
      b *= 1 - trackMask * 0.18;

      // 道路中央若隐若现的温暖公路虚线
      const isDash = Math.abs(u - 0.5) < 0.014 && (v % 0.5) > 0.08 && (v % 0.5) < 0.38;
      if (isDash) {
        r = r * 0.45 + 215 * 0.55;
        g = g * 0.45 + 168 * 0.55;
        b = b * 0.45 + 88 * 0.55;
      }

      // 混合路心浮雪与路缘积雪
      const snowMix = Math.min(1, snowBank * 0.92 + centerSnow * 0.52);
      r = r * (1 - snowMix) + (192 + fine * 28) * snowMix;
      g = g * (1 - snowMix) + (210 + fine * 26) * snowMix;
      b = b * (1 - snowMix) + (232 + fine * 20) * snowMix;

      // 道路最外缘羽化透明度与地形雪地无缝衔接
      const edgeAlpha = Math.max(0, Math.min(1, edgeDist / 0.08));

      const idx = (y * size + x) * 4;
      img.data[idx] = Math.round(r);
      img.data[idx + 1] = Math.round(g);
      img.data[idx + 2] = Math.round(b);
      img.data[idx + 3] = Math.round(edgeAlpha * 255);
    }
  }
  ctx.putImageData(img, 0, 0);

  const map = new THREE.CanvasTexture(canvas);
  map.wrapS = THREE.ClampToEdgeWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const normalMap = heightFieldToNormalTexture(heights, size, 3.2, 1, 1);
  normalMap.wrapS = THREE.ClampToEdgeWrapping;
  const roughnessMap = scalarFieldToGrayTexture(rough, size, 1, 1);
  roughnessMap.wrapS = THREE.ClampToEdgeWrapping;

  return { map, normalMap, roughnessMap };
}

/**
 * 3) 极光结冰湖面 PBR 套装：镜面黑冰 + 尖锐白冰裂缝法线 + 风蚀冰霜粗糙度贴图
 */
export function createIcePBR(): PBRTextureSet {
  const size = 256;
  const [canvas, ctx] = makeCanvas(size, size);
  const heights = new Float32Array(size * size);
  const rough = new Float32Array(size * size);

  // 先绘深邃冰湖底层 + 风吹薄霜斑块
  const img = ctx.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const base = tileFbm(u, v, 6, 4, 41.2);
      const frost = Math.max(0, tileFbm(u, v, 10, 3, 52.8) - 0.56) * 2.1;
      const ridge = Math.abs(tileFbm(u, v, 12, 3, 73.1) - 0.5);
      const crack = Math.exp(-ridge * 38.0); // 自然多边形冰裂纹！

      heights[y * size + x] = 0.5 + frost * 0.22 - crack * 0.42 + (base - 0.5) * 0.08;
      // 裸冰极光滑(0.07)清晰映射极光与灯光，霜斑与冰裂纹略粗糙
      rough[y * size + x] = Math.min(0.82, 0.07 + frost * 0.52 + crack * 0.45);

      const r = 16 + base * 22 + frost * 145 + crack * 165;
      const g = 46 + base * 38 + frost * 155 + crack * 185;
      const b = 74 + base * 48 + frost * 150 + crack * 190;

      const idx = (y * size + x) * 4;
      img.data[idx] = Math.min(255, Math.round(r));
      img.data[idx + 1] = Math.min(255, Math.round(g));
      img.data[idx + 2] = Math.min(255, Math.round(b));
      img.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const map = new THREE.CanvasTexture(canvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(3, 3);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const normalMap = heightFieldToNormalTexture(heights, size, 3.4, 3, 3);
  const roughnessMap = scalarFieldToGrayTexture(rough, size, 3, 3);
  return { map, normalMap, roughnessMap };
}

const woodPbrCache = new Map<string, PBRTextureSet>();
const stonePbrCache = new Map<string, PBRTextureSet>();

function cloneSetWithRepeat(base: PBRTextureSet, rx: number, ry: number): PBRTextureSet {
  const map = base.map.clone();
  map.repeat.set(rx, ry);
  map.needsUpdate = true;
  const normalMap = base.normalMap.clone();
  normalMap.repeat.set(rx, ry);
  normalMap.needsUpdate = true;
  const roughnessMap = base.roughnessMap.clone();
  roughnessMap.repeat.set(rx, ry);
  roughnessMap.needsUpdate = true;
  return { map, normalMap, roughnessMap };
}

/**
 * 4) 北欧圆木/地板 PBR 套装（带缓存复用，大幅加速启动构建）
 */
export function createWoodPBR(warmth = 1.0, repeatX = 2, repeatY = 2): PBRTextureSet {
  const key = warmth.toFixed(2);
  const cached = woodPbrCache.get(key);
  if (cached) return cloneSetWithRepeat(cached, repeatX, repeatY);

  const size = 256;
  const [canvas, ctx] = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const heights = new Float32Array(size * size);
  const rough = new Float32Array(size * size);
  const planks = 6;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const plankF = v * planks;
    const plankIdx = Math.floor(plankF);
    const localV = plankF - plankIdx;
    // 每块木板边缘倒角沟槽
    const seamDist = Math.min(localV, 1 - localV);
    const seamMask = Math.min(1, seamDist / 0.065);
    const plankTone = 0.86 + tileHash(plankIdx, 3, 32, 11.4) * 0.28;

    for (let x = 0; x < size; x++) {
      const u = x / size;
      // 拉伸木纹年轮噪声
      const grain = tileFbm(u * 0.35 + plankIdx * 0.17, v * 3.8, 8, 4, 88.3);
      const rings = 0.5 + 0.5 * Math.sin((localV * 5.0 + grain * 3.2) * Math.PI * 2);
      const h = seamMask * (0.65 + rings * 0.22 + grain * 0.13);
      heights[y * size + x] = h;
      rough[y * size + x] = 0.42 + (1 - seamMask) * 0.45 + (1 - rings) * 0.28;

      const baseR = 92 * warmth * plankTone * (0.72 + rings * 0.28) * (0.35 + seamMask * 0.65);
      const baseG = 58 * warmth * plankTone * (0.72 + rings * 0.28) * (0.35 + seamMask * 0.65);
      const baseB = 36 * warmth * plankTone * (0.72 + rings * 0.28) * (0.35 + seamMask * 0.65);

      const idx = (y * size + x) * 4;
      img.data[idx] = Math.min(255, Math.round(baseR));
      img.data[idx + 1] = Math.min(255, Math.round(baseG));
      img.data[idx + 2] = Math.min(255, Math.round(baseB));
      img.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const map = new THREE.CanvasTexture(canvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(repeatX, repeatY);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const normalMap = heightFieldToNormalTexture(heights, size, 4.2, repeatX, repeatY);
  const roughnessMap = scalarFieldToGrayTexture(rough, size, repeatX, repeatY);
  const result = { map, normalMap, roughnessMap };
  woodPbrCache.set(key, result);
  return result;
}

/**
 * 5) 粗粝石砌壁炉 PBR 套装（带缓存复用）
 */
export function createStonePBR(repeatX = 2, repeatY = 2): PBRTextureSet {
  const cached = stonePbrCache.get('stone');
  if (cached) return cloneSetWithRepeat(cached, repeatX, repeatY);

  const size = 256;
  const [canvas, ctx] = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const heights = new Float32Array(size * size);
  const rough = new Float32Array(size * size);

  const rows = 6;
  const cols = 4;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const rowF = v * rows;
    const row = Math.floor(rowF);
    const rv = rowF - row;

    for (let x = 0; x < size; x++) {
      const u = x / size;
      const offset = (row % 2) * 0.5;
      const colF = (u * cols + offset) % cols;
      const col = Math.floor(colF);
      const cu = colF - col;

      const rockNoise = tileFbm(u, v, 14, 4, 131.7);
      const warp = (rockNoise - 0.5) * 0.14;
      const edgeX = Math.min(cu, 1 - cu) + warp * 0.5;
      const edgeY = Math.min(rv, 1 - rv) + warp * 0.5;
      const mortar = Math.min(1, Math.min(edgeX, edgeY) / 0.1);
      const blockTone = 0.72 + tileHash(col + row * 7, row, 32, 65.2) * 0.45;

      const h = mortar * (0.55 + rockNoise * 0.45);
      heights[y * size + x] = h;
      rough[y * size + x] = 0.58 + (1 - mortar) * 0.38 + (1 - rockNoise) * 0.24;

      // 石块深暖灰 + 浅灰凹缝
      const sr = (98 * blockTone * (0.78 + rockNoise * 0.35)) * mortar + 44 * (1 - mortar);
      const sg = (94 * blockTone * (0.78 + rockNoise * 0.35)) * mortar + 43 * (1 - mortar);
      const sb = (98 * blockTone * (0.78 + rockNoise * 0.35)) * mortar + 46 * (1 - mortar);

      const idx = (y * size + x) * 4;
      img.data[idx] = Math.min(255, Math.round(sr));
      img.data[idx + 1] = Math.min(255, Math.round(sg));
      img.data[idx + 2] = Math.min(255, Math.round(sb));
      img.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const map = new THREE.CanvasTexture(canvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(repeatX, repeatY);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const normalMap = heightFieldToNormalTexture(heights, size, 5.2, repeatX, repeatY);
  const roughnessMap = scalarFieldToGrayTexture(rough, size, repeatX, repeatY);
  const result = { map, normalMap, roughnessMap };
  stonePbrCache.set('stone', result);
  return result;
}

/**
 * 6) 车内真皮荔枝纹 PBR 套装（告别光滑塑料仪表台与方向盘！）
 */
export function createLeatherPBR(): PBRTextureSet {
  const size = 256;
  const [canvas, ctx] = makeCanvas(size, size);
  const img = ctx.createImageData(size, size);
  const heights = new Float32Array(size * size);
  const rough = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const cell = tileFbm(u, v, 32, 3, 211.4);
      const crease = Math.abs(tileFbm(u, v, 16, 2, 229.8) - 0.5);
      const h = cell * 0.72 + Math.min(1, crease * 4.5) * 0.28;
      heights[y * size + x] = h;
      rough[y * size + x] = 0.42 + (1 - h) * 0.34;

      const c = 24 + h * 16;
      const idx = (y * size + x) * 4;
      img.data[idx] = Math.round(c * 1.04);
      img.data[idx + 1] = Math.round(c * 0.98);
      img.data[idx + 2] = Math.round(c * 0.96);
      img.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const map = new THREE.CanvasTexture(canvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(4, 4);
  map.colorSpace = THREE.SRGBColorSpace;

  const normalMap = heightFieldToNormalTexture(heights, size, 2.8, 4, 4);
  const roughnessMap = scalarFieldToGrayTexture(rough, size, 4, 4);
  return { map, normalMap, roughnessMap };
}

export function createGlowTexture(innerHex = '#ffdf9e', midHex = '#ff9d3b'): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(128, 128);
  const g = ctx.createRadialGradient(64, 64, 2, 64, 64, 64);
  g.addColorStop(0, '#ffffff');
  g.addColorStop(0.2, innerHex);
  g.addColorStop(0.52, midHex + '55');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createContactShadowTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(128, 128);
  const g = ctx.createRadialGradient(64, 64, 8, 64, 64, 62);
  g.addColorStop(0, 'rgba(2, 6, 14, 0.72)');
  g.addColorStop(0.55, 'rgba(3, 8, 18, 0.34)');
  g.addColorStop(1, 'rgba(3, 8, 18, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createSnowflakeTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(64, 64);
  const g = ctx.createRadialGradient(32, 32, 1, 32, 32, 30);
  g.addColorStop(0, 'rgba(255, 255, 255, 1)');
  g.addColorStop(0.4, 'rgba(225, 242, 255, 0.88)');
  g.addColorStop(1, 'rgba(200, 228, 255, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createWindowTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(256, 256);
  // 室内温暖灯光与暗影层次（触发 Bloom 后极具温度）
  const g = ctx.createRadialGradient(128, 146, 14, 128, 128, 168);
  g.addColorStop(0, '#fff9dc');
  g.addColorStop(0.48, '#ffc366');
  g.addColorStop(0.82, '#d87628');
  g.addColorStop(1, '#7a3512');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);

  // 隐约室内柔和垂帘轮廓
  ctx.fillStyle = 'rgba(72, 28, 12, 0.35)';
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(74, 0);
  ctx.quadraticCurveTo(42, 118, 28, 256);
  ctx.lineTo(0, 256);
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(256, 0);
  ctx.lineTo(182, 0);
  ctx.quadraticCurveTo(214, 118, 228, 256);
  ctx.lineTo(256, 256);
  ctx.fill();

  // 窗台底部冰霜积雪
  const frost = ctx.createLinearGradient(0, 200, 0, 256);
  frost.addColorStop(0, 'rgba(218, 238, 255, 0)');
  frost.addColorStop(1, 'rgba(218, 238, 255, 0.55)');
  ctx.fillStyle = frost;
  ctx.fillRect(0, 200, 256, 56);

  // 立体北欧格子窗框
  ctx.fillStyle = '#241711';
  ctx.fillRect(0, 0, 256, 16);
  ctx.fillRect(0, 240, 256, 16);
  ctx.fillRect(0, 0, 16, 256);
  ctx.fillRect(240, 0, 16, 256);
  ctx.fillRect(122, 0, 12, 256);
  ctx.fillRect(0, 122, 256, 12);

  // 窗框内缘受暖光反照亮边
  ctx.strokeStyle = 'rgba(255, 212, 138, 0.45)';
  ctx.lineWidth = 2;
  ctx.strokeRect(17, 17, 104, 104);
  ctx.strokeRect(135, 17, 104, 104);
  ctx.strokeRect(17, 135, 104, 104);
  ctx.strokeRect(135, 135, 104, 104);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 1024×320 高清复古发光琥珀仪表盘（含真实刻度、模拟指针、动态电台声波条与冰面漂移告警）
 */
export class DashboardTexture {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture;
  private lastDrawTime = -1;

  constructor() {
    const [canvas, ctx] = makeCanvas(1024, 320);
    this.canvas = canvas;
    this.ctx = ctx;
    this.texture = new THREE.CanvasTexture(canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    this.update(0, 'road', 'high', true, 'FM 12.24 八音盒', 0, false, true);
  }

  update(
    speedKmh: number,
    surface: SurfaceType,
    headlight: HeadlightMode,
    wiperOn: boolean,
    radioLabel: string,
    elapsed: number,
    reversing: boolean,
    force = false,
  ): void {
    if (!force && elapsed - this.lastDrawTime < 0.055) return;
    this.lastDrawTime = elapsed;

    const ctx = this.ctx;
    ctx.clearRect(0, 0, 1024, 320);

    // 碳纤感深蓝黑玻璃仪表背景
    const bg = ctx.createLinearGradient(0, 0, 0, 320);
    bg.addColorStop(0, '#090e16');
    bg.addColorStop(1, '#0e1521');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 1024, 320);

    // 微弱暖琥珀顶缘漫反射辉光
    const topGlow = ctx.createRadialGradient(512, 0, 40, 512, 0, 480);
    topGlow.addColorStop(0, 'rgba(255, 184, 92, 0.14)');
    topGlow.addColorStop(1, 'rgba(255, 184, 92, 0)');
    ctx.fillStyle = topGlow;
    ctx.fillRect(0, 0, 1024, 320);

    // 左圆形速度表（带精细刻度线 + 红色发光指针）
    const cx = 196;
    const cy = 178;
    const r = 112;
    const startA = Math.PI * 0.78;
    const endA = Math.PI * 2.22;
    const spanA = endA - startA;

    ctx.beginPath();
    ctx.arc(cx, cy, r, startA, endA);
    ctx.strokeStyle = 'rgba(255, 200, 128, 0.16)';
    ctx.lineWidth = 14;
    ctx.stroke();

    // 刻度线
    for (let i = 0; i <= 16; i++) {
      const a = startA + (i / 16) * spanA;
      const major = i % 2 === 0;
      const rIn = r - (major ? 22 : 13);
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * rIn, cy + Math.sin(a) * rIn);
      ctx.lineTo(cx + Math.cos(a) * (r - 2), cy + Math.sin(a) * (r - 2));
      ctx.strokeStyle = major ? 'rgba(255, 224, 174, 0.72)' : 'rgba(255, 204, 138, 0.32)';
      ctx.lineWidth = major ? 3 : 1.5;
      ctx.stroke();
    }

    // 速度亮弧
    const ratio = Math.min(1, Math.abs(speedKmh) / 76);
    ctx.beginPath();
    ctx.arc(cx, cy, r, startA, startA + spanA * ratio);
    ctx.strokeStyle = surface === 'ice' ? '#7ce8ff' : '#ffbf69';
    ctx.lineWidth = 14;
    ctx.lineCap = 'round';
    ctx.stroke();

    // 发光复古指针
    const needleA = startA + spanA * ratio;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(needleA) * (r - 26), cy + Math.sin(needleA) * (r - 26));
    ctx.strokeStyle = '#ff6b4a';
    ctx.lineWidth = 5;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, 12, 0, Math.PI * 2);
    ctx.fillStyle = '#2c3544';
    ctx.fill();
    ctx.strokeStyle = '#ffc778';
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.fillStyle = '#ffe5b8';
    ctx.font = '700 62px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(String(Math.round(Math.abs(speedKmh))), cx, cy + 72);
    ctx.fillStyle = '#8fa9c4';
    ctx.font = '600 22px sans-serif';
    ctx.fillText('KM/H', cx, cy + 102);

    // 中央复古行车电脑屏
    ctx.fillStyle = '#111a28';
    ctx.beginPath();
    ctx.roundRect(356, 36, 368, 248, 18);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 198, 120, 0.28)';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    const gear = Math.abs(speedKmh) < 0.8 ? 'P' : reversing ? 'R' : 'D';
    ctx.fillStyle = gear === 'R' ? '#ff7d7d' : '#ffd285';
    ctx.font = '700 52px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(gear, 384, 102);

    ctx.fillStyle = surface === 'ice' ? '#7ce8ff' : '#c4daf0';
    ctx.font = '700 28px sans-serif';
    const surfaceLabel =
      surface === 'ice' ? '❄ ICE DRIFT' : surface === 'road' ? 'SNOW HIGHWAY' : 'DEEP SNOW';
    ctx.fillText(surfaceLabel, 444, 98);

    // 分割线
    ctx.strokeStyle = 'rgba(255, 200, 128, 0.16)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(382, 124);
    ctx.lineTo(698, 124);
    ctx.stroke();

    // 电台信息 + 动态跳动均衡器小竖条
    ctx.fillStyle = '#ffbe70';
    ctx.font = '600 26px sans-serif';
    ctx.fillText(`📻 ${radioLabel}`, 384, 174);

    const radioOn = radioLabel !== 'RADIO OFF';
    for (let i = 0; i < 12; i++) {
      const barH = radioOn ? 6 + Math.abs(Math.sin(elapsed * 5.2 + i * 0.9)) * 22 : 4;
      ctx.fillStyle = radioOn ? 'rgba(255, 196, 110, 0.72)' : 'rgba(120, 142, 168, 0.25)';
      ctx.fillRect(386 + i * 16, 212 - barH, 9, barH);
    }

    ctx.fillStyle = '#8aa8c8';
    ctx.font = '500 24px ui-monospace, monospace';
    ctx.fillText('-7°C   ·   DEC 24   23:45', 384, 256);

    // 右侧状态指示灯集群
    ctx.textAlign = 'left';
    ctx.font = '600 28px sans-serif';

    ctx.fillStyle =
      headlight === 'off' ? '#48566b' : headlight === 'high' ? '#7cd4ff' : '#ffd27f';
    ctx.fillText(
      headlight === 'high' ? '● 远光灯 HIGH' : headlight === 'low' ? '● 近光灯 LOW' : '○ 车灯 OFF',
      758,
      98,
    );

    ctx.fillStyle = wiperOn ? '#8ef5d4' : '#48566b';
    ctx.fillText(wiperOn ? '● 雨刮器 AUTO' : '○ 雨刮器 OFF', 758, 166);

    ctx.fillStyle = '#ffab66';
    ctx.fillText('🎄 NORDIC EVE', 758, 234);

    this.texture.needsUpdate = true;
  }
}
