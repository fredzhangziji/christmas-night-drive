import * as THREE from 'three';
import type { HeadlightMode, SurfaceType } from '../types';

function makeCanvas(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to create 2D canvas context');
  return [canvas, ctx];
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
  g.addColorStop(0.4, 'rgba(225, 242, 255, 0.85)');
  g.addColorStop(1, 'rgba(200, 228, 255, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 软雾粒子贴图（用于车轮动态卷雪雾、寒夜排气管白烟与木屋烟囱炊烟）
 */
export function createSoftMistTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(128, 128);
  const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 60);
  g.addColorStop(0, 'rgba(225, 238, 252, 0.72)');
  g.addColorStop(0.45, 'rgba(195, 216, 240, 0.32)');
  g.addColorStop(1, 'rgba(170, 198, 230, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 羽化胎痕贴图（消除生硬矩形块，形成连续自然双雪辙）
 */
export function createTireTrackTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(64, 128);
  const gx = ctx.createLinearGradient(0, 0, 64, 0);
  gx.addColorStop(0, 'rgba(10,18,30,0)');
  gx.addColorStop(0.22, 'rgba(10,18,30,0.65)');
  gx.addColorStop(0.5, 'rgba(10,18,30,0.85)');
  gx.addColorStop(0.78, 'rgba(10,18,30,0.65)');
  gx.addColorStop(1, 'rgba(10,18,30,0)');
  ctx.fillStyle = gx;
  ctx.fillRect(0, 0, 64, 128);

  // 细微雪地胎花纹
  ctx.fillStyle = 'rgba(180,205,230,0.22)';
  for (let y = 8; y < 120; y += 16) {
    ctx.fillRect(14, y, 14, 3);
    ctx.fillRect(36, y + 6, 14, 3);
  }

  // 上下端羽化衔接
  ctx.globalCompositeOperation = 'destination-in';
  const gy = ctx.createLinearGradient(0, 0, 0, 128);
  gy.addColorStop(0, 'rgba(0,0,0,0)');
  gy.addColorStop(0.22, 'rgba(0,0,0,1)');
  gy.addColorStop(0.78, 'rgba(0,0,0,1)');
  gy.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = gy;
  ctx.fillRect(0, 0, 64, 128);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 豪华超跑细腻斜纹编织碳纤维纹理（彻底替代 ferrari.glb 原生浅白 [0.8,0.8,0.8] Carbon_Fiber！）
 */
export function createCarbonFiberTextures(): {
  map: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
} {
  const size = 64;
  const [c1, ctx1] = makeCanvas(size, size);
  const [c2, ctx2] = makeCanvas(size, size);
  ctx1.fillStyle = '#12151a';
  ctx1.fillRect(0, 0, size, size);
  ctx2.fillStyle = '#555555';
  ctx2.fillRect(0, 0, size, size);

  const step = 8;
  for (let y = 0; y < size; y += step) {
    for (let x = 0; x < size; x += step) {
      const diag = ((x + y) / step) % 2 === 0;
      ctx1.fillStyle = diag ? '#2a303c' : '#141820';
      ctx1.fillRect(x + 1, y + 1, step - 2, step - 2);
      ctx2.fillStyle = diag ? '#2e2e2e' : '#7c7c7c';
      ctx2.fillRect(x + 1, y + 1, step - 2, step - 2);
    }
  }

  const map = new THREE.CanvasTexture(c1);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(18, 18);
  map.colorSpace = THREE.SRGBColorSpace;

  const roughnessMap = new THREE.CanvasTexture(c2);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(18, 18);
  return { map, roughnessMap };
}

/**
 * 3A 汽车远近光双光束 IES 投影贴图（SpotLight.map）：
 * 在雪夜湿滑沥青上自然投出左右双灯交汇核心、宽广铺路光带与非对称明暗截止线！
 */
export function createHeadlightIESTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(512, 512);
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, 512, 512);

  // 宽广低位铺路泛光
  const baseGrad = ctx.createRadialGradient(256, 305, 16, 256, 315, 225);
  baseGrad.addColorStop(0, 'rgba(255, 244, 224, 0.72)');
  baseGrad.addColorStop(0.55, 'rgba(255, 232, 198, 0.34)');
  baseGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, 512, 512);

  // 左右双灯高亮主核心（形成真车双束交汇感）
  for (const cx of [172, 340]) {
    const g = ctx.createRadialGradient(cx, 268, 6, cx, 274, 128);
    g.addColorStop(0, 'rgba(255, 252, 240, 0.96)');
    g.addColorStop(0.35, 'rgba(255, 236, 200, 0.65)');
    g.addColorStop(0.75, 'rgba(255, 214, 162, 0.16)');
    g.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 512, 512);
  }

  // 右侧路肩 15° 微微挑高照路牌（真实 ECE 近光截止特征）
  const shoulder = ctx.createRadialGradient(382, 234, 8, 382, 234, 96);
  shoulder.addColorStop(0, 'rgba(255, 244, 220, 0.42)');
  shoulder.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = shoulder;
  ctx.fillRect(0, 0, 512, 512);

  // 上半部物理截止遮罩（不把天空和树梢照白）
  const cut = ctx.createLinearGradient(0, 125, 0, 232);
  cut.addColorStop(0, 'rgba(0, 0, 0, 0.96)');
  cut.addColorStop(0.6, 'rgba(0, 0, 0, 0.65)');
  cut.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = cut;
  ctx.fillRect(0, 0, 512, 235);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 挡风玻璃边角冰霜与微晶贴图（数据通道打包）：
 * - R: 枝状冰花与柔和冰霜薄纱结构
 * - G: 高频微晶冰针（驱动视角相关冰晶微闪高光）
 * - B: 低频雾气凝结疏密变化（让边角霜线自然柔和不生硬）
 */
export function createWindshieldFrostTexture(): THREE.CanvasTexture {
  const size = 512;
  const [canvas, ctx] = makeCanvas(size, size);
  ctx.fillStyle = 'rgb(18, 0, 96)';
  ctx.fillRect(0, 0, size, size);

  // 确定性伪随机，避免每次刷新冰晶图案跳变
  let seed = 12242345;
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  // 多尺度柔和凝霜云团（写入 R + B 通道，平铺无缝）
  ctx.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 68; i++) {
    const cx = rand() * size;
    const cy = rand() * size;
    const rad = 28 + rand() * 78;
    const rVal = Math.round(14 + rand() * 24);
    const bVal = Math.round(18 + rand() * 34);
    for (const ox of [-size, 0, size]) {
      for (const oy of [-size, 0, size]) {
        const px = cx + ox;
        const py = cy + oy;
        if (px + rad < 0 || px - rad > size || py + rad < 0 || py - rad > size) continue;
        const g = ctx.createRadialGradient(px, py, 2, px, py, rad);
        g.addColorStop(0, `rgba(${rVal}, 0, ${bVal}, 0.55)`);
        g.addColorStop(0.55, `rgba(${Math.round(rVal * 0.45)}, 0, ${Math.round(bVal * 0.6)}, 0.25)`);
        g.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = g;
        ctx.fillRect(px - rad, py - rad, rad * 2, rad * 2);
      }
    }
  }

  // 细腻六角枝状冰霜结晶簇（写入 R 冰霜 + G 微晶棱面）
  const drawCrystalCluster = (cx: number, cy: number, armLen: number, baseAngle: number): void => {
    const arms = 6;
    ctx.lineCap = 'round';
    for (let a = 0; a < arms; a++) {
      const ang = baseAngle + (a / arms) * Math.PI * 2 + (rand() - 0.5) * 0.14;
      const ex = cx + Math.cos(ang) * armLen;
      const ey = cy + Math.sin(ang) * armLen;
      ctx.strokeStyle = 'rgba(72, 48, 20, 0.55)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(ex, ey);
      ctx.stroke();

      const branches = 3;
      for (let b = 1; b <= branches; b++) {
        const t = b / (branches + 0.5);
        const bx = cx + Math.cos(ang) * armLen * t;
        const by = cy + Math.sin(ang) * armLen * t;
        const bLen = armLen * (0.42 - t * 0.22);
        for (const sign of [-1, 1]) {
          const bAng = ang + sign * 0.68;
          ctx.strokeStyle = 'rgba(54, 72, 12, 0.48)';
          ctx.lineWidth = 0.85;
          ctx.beginPath();
          ctx.moveTo(bx, by);
          ctx.lineTo(bx + Math.cos(bAng) * bLen, by + Math.sin(bAng) * bLen);
          ctx.stroke();
        }
      }
    }
  };

  for (let i = 0; i < 82; i++) {
    const cx = rand() * size;
    const cy = rand() * size;
    const armLen = 10 + rand() * 24;
    const ang = rand() * Math.PI * 2;
    for (const ox of [-size, 0, size]) {
      for (const oy of [-size, 0, size]) {
        const px = cx + ox;
        const py = cy + oy;
        if (px + armLen < 0 || px - armLen > size || py + armLen < 0 || py - armLen > size) continue;
        drawCrystalCluster(px, py, armLen, ang);
      }
    }
  }

  // 高频微小冰晶闪点（主要写入 G 通道，供着色器做视角微闪）
  for (let i = 0; i < 1400; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 0.6 + rand() * 1.3;
    const gIntensity = Math.round(110 + rand() * 145);
    const rIntensity = Math.round(35 + rand() * 55);
    ctx.fillStyle = `rgba(${rIntensity}, ${gIntensity}, 18, 0.65)`;
    ctx.fillRect(x, y, r, r);
  }

  ctx.globalCompositeOperation = 'source-over';
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 精准贴合 Ferrari 458 三联表结构的透明底仪表盘（正中圆形机械速度表 + 左右暗琥珀 OLED 副屏，绝不与原车圆表圈打架！）
 */
export class DashboardTexture {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture;
  private lastDrawTime = -1;
  private lastClockText = '';
  private lastSurface: SurfaceType | null = null;
  private lastHeadlight: HeadlightMode | null = null;
  private lastWiperOn: boolean | null = null;
  private lastRadioLabel = '';
  private lastGear: 'P' | 'R' | 'D' | null = null;
  private wasHidden = false;

  constructor() {
    // 512x160 physical canvas with 0.5x logical 1024x320 transform -> 4x smaller RGBA upload
    const [canvas, ctx] = makeCanvas(512, 160);
    this.canvas = canvas;
    this.ctx = ctx;
    this.texture = new THREE.CanvasTexture(canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    this.update(0, 'road', 'high', true, 'FM 12.24 八音盒', 0, false, true, '23:40', true);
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
    clockText = '23:40',
    visible = true,
  ): void {
    if (!visible) {
      this.wasHidden = true;
      return;
    }

    const safeClock = clockText && clockText.trim() ? clockText.trim() : '23:40';
    const gear: 'P' | 'R' | 'D' = Math.abs(speedKmh) < 0.8 ? 'P' : reversing ? 'R' : 'D';
    const stateChanged =
      this.wasHidden ||
      safeClock !== this.lastClockText ||
      headlight !== this.lastHeadlight ||
      wiperOn !== this.lastWiperOn ||
      radioLabel !== this.lastRadioLabel ||
      surface !== this.lastSurface ||
      gear !== this.lastGear;

    const minInterval = Math.abs(speedKmh) > 0.5 ? 0.12 : 0.45;
    if (!force && !stateChanged && this.lastDrawTime >= 0 && elapsed - this.lastDrawTime < minInterval) {
      return;
    }

    this.wasHidden = false;
    this.lastDrawTime = elapsed;
    this.lastClockText = safeClock;
    this.lastSurface = surface;
    this.lastHeadlight = headlight;
    this.lastWiperOn = wiperOn;
    this.lastRadioLabel = radioLabel;
    this.lastGear = gear;

    const ctx = this.ctx;
    ctx.setTransform(0.5, 0, 0, 0.5, 0, 0);
    ctx.clearRect(0, 0, 1024, 320);

    // ===== 1) 左侧信息副屏（x: 34..326）=====
    ctx.fillStyle = 'rgba(8, 12, 19, 0.94)';
    ctx.beginPath();
    ctx.roundRect(34, 48, 294, 224, 20);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 196, 120, 0.24)';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = surface === 'ice' ? '#7ce8ff' : '#c6dbf0';
    ctx.font = '700 26px sans-serif';
    const surfaceLabel =
      surface === 'ice' ? '❄ ICE DRIFT' : surface === 'road' ? 'SNOW ROAD' : 'DEEP SNOW';
    ctx.fillText(surfaceLabel, 60, 102);

    ctx.fillStyle = headlight === 'off' ? '#505c6e' : headlight === 'high' ? '#7cd4ff' : '#ffd27f';
    ctx.font = '600 24px sans-serif';
    ctx.fillText(
      headlight === 'high' ? '● 远光 HIGH' : headlight === 'low' ? '● 近光 LOW' : '○ 车灯 OFF',
      60,
      154,
    );

    ctx.fillStyle = wiperOn ? '#8ef5d4' : '#505c6e';
    ctx.fillText(wiperOn ? '● 雨刮 AUTO' : '○ 雨刮 OFF', 60, 200);

    ctx.fillStyle = safeClock === '00:00' ? '#ffd98a' : '#89a5c2';
    ctx.font = '500 22px ui-monospace, monospace';
    ctx.fillText(`-7°C · 12/24 ${safeClock}`, 60, 246);

    // ===== 2) 正中圆形超跑主表盘（严丝合缝贴合原车中央圆形表圈！）=====
    const cx = 512;
    const cy = 160;
    const r = 136;

    const dialBg = ctx.createRadialGradient(cx, cy, 18, cx, cy, r);
    dialBg.addColorStop(0, '#171c26');
    dialBg.addColorStop(0.85, '#0b0e15');
    dialBg.addColorStop(1, '#06080d');
    ctx.fillStyle = dialBg;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = 'rgba(218, 178, 108, 0.55)';
    ctx.lineWidth = 4;
    ctx.stroke();

    const startA = Math.PI * 0.76;
    const endA = Math.PI * 2.24;
    const spanA = endA - startA;

    for (let i = 0; i <= 18; i++) {
      const a = startA + (i / 18) * spanA;
      const major = i % 2 === 0;
      const rIn = r - (major ? 26 : 15);
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * rIn, cy + Math.sin(a) * rIn);
      ctx.lineTo(cx + Math.cos(a) * (r - 6), cy + Math.sin(a) * (r - 6));
      ctx.strokeStyle = i >= 15 ? '#ff5844' : major ? '#f7d89c' : 'rgba(247, 216, 156, 0.35)';
      ctx.lineWidth = major ? 3.5 : 1.5;
      ctx.stroke();
    }

    const ratio = Math.min(1, Math.abs(speedKmh) / 78);
    ctx.beginPath();
    ctx.arc(cx, cy, r - 11, startA, startA + spanA * ratio);
    ctx.strokeStyle = surface === 'ice' ? '#72e6ff' : '#ffba5c';
    ctx.lineWidth = 7;
    ctx.lineCap = 'round';
    ctx.stroke();

    // 真实发光红针
    const needleA = startA + spanA * ratio;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(needleA) * (r - 30), cy + Math.sin(needleA) * (r - 30));
    ctx.strokeStyle = '#ff4b36';
    ctx.lineWidth = 5;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, 11, 0, Math.PI * 2);
    ctx.fillStyle = '#252c38';
    ctx.fill();
    ctx.strokeStyle = '#e8c076';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    // 中央数字时速与档位
    ctx.textAlign = 'center';
    ctx.fillStyle = gear === 'R' ? '#ff7d7d' : '#ffd285';
    ctx.font = '700 30px ui-monospace, monospace';
    ctx.fillText(gear, cx, cy - 38);

    ctx.fillStyle = '#ffebca';
    ctx.font = '700 54px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(String(Math.round(Math.abs(speedKmh))), cx, cy + 68);
    ctx.fillStyle = '#8fa8c2';
    ctx.font = '600 18px sans-serif';
    ctx.fillText('KM/H', cx, cy + 94);

    // ===== 3) 右侧电台与雪夜氛围副屏（x: 696..990）=====
    ctx.fillStyle = 'rgba(8, 12, 19, 0.94)';
    ctx.beginPath();
    ctx.roundRect(696, 48, 294, 224, 20);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 196, 120, 0.24)';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffbe70';
    ctx.font = '600 24px sans-serif';
    ctx.fillText(`📻 ${radioLabel}`, 720, 108);

    const radioOn = radioLabel !== 'RADIO OFF';
    for (let i = 0; i < 12; i++) {
      const barH = radioOn ? 6 + Math.abs(Math.sin(elapsed * 5.2 + i * 0.9)) * 34 : 5;
      ctx.fillStyle = radioOn ? 'rgba(255, 196, 110, 0.78)' : 'rgba(120, 142, 168, 0.25)';
      ctx.fillRect(722 + i * 19, 184 - barH, 11, barH);
    }

    ctx.fillStyle = '#e5b870';
    ctx.font = '600 22px sans-serif';
    ctx.fillText('🎄 CHRISTMAS EVE', 720, 240);

    this.texture.needsUpdate = true;
  }
}
