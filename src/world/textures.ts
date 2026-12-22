import * as THREE from 'three';
import type { HeadlightMode, SurfaceType } from '../types';

function makeCanvas(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to create 2D canvas context');
  }
  return [canvas, ctx];
}

export function createSnowTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(256, 256);
  ctx.fillStyle = '#c5d8ea';
  ctx.fillRect(0, 0, 256, 256);

  // 柔软雪丘起伏阴影
  for (let i = 0; i < 60; i++) {
    const x = Math.random() * 256;
    const y = Math.random() * 256;
    const r = 18 + Math.random() * 44;
    const g = ctx.createRadialGradient(x, y, 2, x, y, r);
    const bright = Math.random() > 0.45;
    g.addColorStop(0, bright ? 'rgba(235, 245, 255, 0.25)' : 'rgba(130, 162, 196, 0.22)');
    g.addColorStop(1, 'rgba(197, 216, 234, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // 细微雪晶反光颗粒
  for (let i = 0; i < 650; i++) {
    const x = Math.random() * 256;
    const y = Math.random() * 256;
    const alpha = 0.08 + Math.random() * 0.26;
    ctx.fillStyle = Math.random() > 0.2 ? `rgba(255,255,255,${alpha})` : `rgba(110,145,185,${alpha})`;
    ctx.fillRect(x, y, 1.5, 1.5);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(36, 36);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createRoadTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(256, 256);

  // 两侧厚雪边缘 → 中央压实暗雪沥青质感
  const grad = ctx.createLinearGradient(0, 0, 256, 0);
  grad.addColorStop(0.0, 'rgba(205, 224, 242, 0.0)');
  grad.addColorStop(0.08, 'rgba(182, 204, 226, 0.92)');
  grad.addColorStop(0.18, 'rgba(46, 58, 76, 0.96)');
  grad.addColorStop(0.30, 'rgba(30, 40, 56, 0.98)');
  grad.addColorStop(0.45, 'rgba(58, 74, 96, 0.96)');
  grad.addColorStop(0.55, 'rgba(58, 74, 96, 0.96)');
  grad.addColorStop(0.70, 'rgba(30, 40, 56, 0.98)');
  grad.addColorStop(0.82, 'rgba(46, 58, 76, 0.96)');
  grad.addColorStop(0.92, 'rgba(182, 204, 226, 0.92)');
  grad.addColorStop(1.0, 'rgba(205, 224, 242, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);

  // 中央被雪半掩的温暖虚线（公路电影辨识度）
  ctx.fillStyle = 'rgba(215, 185, 128, 0.34)';
  ctx.fillRect(125, 18, 6, 86);
  ctx.fillRect(125, 148, 6, 86);

  // 道路表面轻雪粉与细微车辙纹
  for (let i = 0; i < 420; i++) {
    const x = 24 + Math.random() * 208;
    const y = Math.random() * 256;
    ctx.fillStyle = `rgba(218, 234, 250, ${0.06 + Math.random() * 0.14})`;
    ctx.fillRect(x, y, 2 + Math.random() * 4, 2 + Math.random() * 9);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createIceTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(512, 512);
  const bg = ctx.createRadialGradient(256, 256, 20, 256, 256, 360);
  bg.addColorStop(0, '#16344e');
  bg.addColorStop(0.65, '#1d4360');
  bg.addColorStop(1, '#2b5675');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 512, 512);

  // 冰面浅霜斑块
  for (let i = 0; i < 45; i++) {
    const x = Math.random() * 512;
    const y = Math.random() * 512;
    const r = 18 + Math.random() * 68;
    const g = ctx.createRadialGradient(x, y, 2, x, y, r);
    g.addColorStop(0, 'rgba(180, 224, 252, 0.14)');
    g.addColorStop(1, 'rgba(180, 224, 252, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // 冰裂纹线（真实结冰湖质感）
  ctx.strokeStyle = 'rgba(200, 236, 255, 0.28)';
  for (let i = 0; i < 28; i++) {
    ctx.lineWidth = 0.6 + Math.random() * 1.1;
    let cx = Math.random() * 512;
    let cy = Math.random() * 512;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    for (let s = 0; s < 5; s++) {
      cx += (Math.random() - 0.5) * 75;
      cy += (Math.random() - 0.5) * 75;
      ctx.lineTo(cx, cy);
    }
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 3);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createWoodPlankTexture(warmth = 1): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(256, 256);
  ctx.fillStyle = warmth > 0.8 ? '#4c3221' : '#3d2c22';
  ctx.fillRect(0, 0, 256, 256);

  const planks = 8;
  const h = 256 / planks;
  for (let i = 0; i < planks; i++) {
    const shade = (Math.random() - 0.5) * 18;
    ctx.fillStyle = `rgb(${Math.round(76 * warmth + shade)}, ${Math.round(50 * warmth + shade * 0.7)}, ${Math.round(33 * warmth + shade * 0.5)})`;
    ctx.fillRect(0, i * h + 1, 256, h - 2);
    ctx.fillStyle = 'rgba(18, 10, 6, 0.55)';
    ctx.fillRect(0, i * h, 256, 2);

    // 木纹纤维
    for (let g = 0; g < 16; g++) {
      ctx.fillStyle = `rgba(255, 220, 180, ${0.03 + Math.random() * 0.05})`;
      ctx.fillRect(Math.random() * 256, i * h + Math.random() * h, 25 + Math.random() * 60, 1);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createGlowTexture(innerHex = '#ffdf9e', midHex = '#ff9d3b'): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(128, 128);
  const g = ctx.createRadialGradient(64, 64, 2, 64, 64, 64);
  g.addColorStop(0, '#ffffff');
  g.addColorStop(0.22, innerHex);
  g.addColorStop(0.55, midHex + '66');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createSnowflakeTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(64, 64);
  const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
  g.addColorStop(0, 'rgba(255, 255, 255, 1)');
  g.addColorStop(0.45, 'rgba(225, 240, 255, 0.85)');
  g.addColorStop(1, 'rgba(200, 225, 255, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createWindowTexture(): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(128, 128);
  const g = ctx.createRadialGradient(64, 70, 10, 64, 64, 84);
  g.addColorStop(0, '#fff3c4');
  g.addColorStop(0.55, '#ffb759');
  g.addColorStop(1, '#c96b24');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);

  // 深色北欧格子窗框
  ctx.fillStyle = '#291b14';
  ctx.fillRect(0, 0, 128, 10);
  ctx.fillRect(0, 118, 128, 10);
  ctx.fillRect(0, 0, 10, 128);
  ctx.fillRect(118, 0, 10, 128);
  ctx.fillRect(60, 0, 8, 128);
  ctx.fillRect(0, 60, 128, 8);

  // 窗边微霜
  ctx.fillStyle = 'rgba(215, 236, 255, 0.35)';
  ctx.fillRect(10, 102, 108, 16);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export class DashboardTexture {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture;
  private lastDrawTime = -1;

  constructor() {
    const [canvas, ctx] = makeCanvas(512, 160);
    this.canvas = canvas;
    this.ctx = ctx;
    this.texture = new THREE.CanvasTexture(canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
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
    // 15fps 刷新仪表盘，零额外性能压力
    if (!force && elapsed - this.lastDrawTime < 0.066) return;
    this.lastDrawTime = elapsed;

    const ctx = this.ctx;
    ctx.clearRect(0, 0, 512, 160);

    // 磨砂炭黑仪表面板
    ctx.fillStyle = '#0c1018';
    ctx.fillRect(0, 0, 512, 160);
    ctx.strokeStyle = 'rgba(255, 190, 110, 0.22)';
    ctx.lineWidth = 2;
    ctx.strokeRect(4, 4, 504, 152);

    // 左表盘：时速弧
    const cx = 104;
    const cy = 92;
    const r = 56;
    ctx.beginPath();
    ctx.arc(cx, cy, r, Math.PI * 0.8, Math.PI * 2.2);
    ctx.strokeStyle = 'rgba(255, 196, 120, 0.18)';
    ctx.lineWidth = 8;
    ctx.stroke();

    const ratio = Math.min(1, Math.abs(speedKmh) / 72);
    ctx.beginPath();
    ctx.arc(cx, cy, r, Math.PI * 0.8, Math.PI * 0.8 + Math.PI * 1.4 * ratio);
    ctx.strokeStyle = surface === 'ice' ? '#7ce2ff' : '#ffbe6b';
    ctx.lineWidth = 8;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.fillStyle = '#ffdfae';
    ctx.font = '700 38px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(String(Math.round(Math.abs(speedKmh))), cx, cy + 8);
    ctx.fillStyle = '#9aaec7';
    ctx.font = '600 13px sans-serif';
    ctx.fillText('KM/H', cx, cy + 28);

    // 中央信息屏：档位 + 路面 + 电台 + 气温
    ctx.fillStyle = '#141c2a';
    ctx.fillRect(184, 20, 186, 120);
    ctx.strokeStyle = 'rgba(255, 196, 120, 0.25)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(184, 20, 186, 120);

    const gear = Math.abs(speedKmh) < 0.8 ? 'P' : reversing ? 'R' : 'D';
    ctx.fillStyle = gear === 'R' ? '#ff7c7c' : '#ffcf86';
    ctx.font = '700 26px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(gear, 200, 56);

    ctx.fillStyle = surface === 'ice' ? '#7fe7ff' : '#b7d0e8';
    ctx.font = '600 16px sans-serif';
    const surfaceLabel = surface === 'ice' ? '❄ ICE DRIFT' : surface === 'road' ? 'SNOW ROAD' : 'DEEP SNOW';
    ctx.fillText(surfaceLabel, 232, 54);

    ctx.fillStyle = '#ffbe70';
    ctx.font = '500 15px sans-serif';
    ctx.fillText(`📻 ${radioLabel}`, 198, 92);

    ctx.fillStyle = '#87a6c8';
    ctx.font = '500 14px ui-monospace, monospace';
    ctx.fillText('-7°C  ·  12/24  23:45', 198, 122);

    // 右侧状态灯
    ctx.textAlign = 'left';
    ctx.font = '600 16px sans-serif';
    ctx.fillStyle = headlight === 'off' ? '#465265' : headlight === 'high' ? '#79d0ff' : '#ffd27f';
    ctx.fillText(
      headlight === 'high' ? '● 远光灯 ON' : headlight === 'low' ? '● 近光灯 ON' : '○ 车灯 OFF',
      388,
      58,
    );

    ctx.fillStyle = wiperOn ? '#9cf2d6' : '#465265';
    ctx.fillText(wiperOn ? '● 雨刮器 ON' : '○ 雨刮器 OFF', 388, 94);

    ctx.fillStyle = '#ff9866';
    ctx.fillText('🎄 XMAS EVE', 388, 128);

    this.texture.needsUpdate = true;
  }
}
