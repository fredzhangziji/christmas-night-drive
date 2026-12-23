import QRCode from 'qrcode';
import type { ShareBlessing } from '../types';

export interface PostcardOptions {
  sceneCanvas: HTMLCanvasElement;
  locationTitle: string;
  blessing: string;
  nickname: string;
  discoveredCount: number;
  totalLandmarks: number;
  shareUrl?: string;
  clockText?: string;
  customBlessing?: ShareBlessing | null;
}

/**
 * 将当前实时 3D 圣诞雪夜画面合成为一张暗蓝烫金电影感圣诞明信片（附二维码，支持微信长按转发）
 */
export async function generateChristmasPostcard(opts: PostcardOptions): Promise<string> {
  const W = 900;
  const H = 1200;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable');

  // 深蓝夜色卡纸背景
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#071120');
  bg.addColorStop(0.65, '#0b1729');
  bg.addColorStop(1, '#101d30');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // 精致烫金外框线
  ctx.strokeStyle = 'rgba(246, 206, 134, 0.36)';
  ctx.lineWidth = 2;
  ctx.strokeRect(28, 28, W - 56, H - 56);
  ctx.strokeStyle = 'rgba(246, 206, 134, 0.14)';
  ctx.lineWidth = 1;
  ctx.strokeRect(38, 38, W - 76, H - 76);

  // 顶部电影刊头
  ctx.fillStyle = '#f2c880';
  ctx.font = '600 18px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';
  ctx.fillText('CHRISTMAS NIGHT DRIVE · POSTCARD', 62, 82);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#9bb5d1';
  ctx.fillText(`DEC 24 · ❄️ ${opts.discoveredCount}/${opts.totalLandmarks}`, W - 62, 82);

  // 主画面：居中裁剪 3D 实时画布为 16:11 宽银幕画幅
  const photoX = 58;
  const photoY = 108;
  const photoW = W - 116;
  const photoH = 590;

  ctx.save();
  ctx.beginPath();
  ctx.roundRect(photoX, photoY, photoW, photoH, 16);
  ctx.clip();

  const srcW = opts.sceneCanvas.width || 1;
  const srcH = opts.sceneCanvas.height || 1;
  const srcRatio = srcW / srcH;
  const dstRatio = photoW / photoH;

  let sx = 0;
  let sy = 0;
  let sw = srcW;
  let sh = srcH;
  if (srcRatio > dstRatio) {
    sw = srcH * dstRatio;
    sx = (srcW - sw) * 0.5;
  } else {
    sh = srcW / dstRatio;
    sy = (srcH - sh) * 0.5;
  }
  // 必须保持同步执行（位于任何 await 之前！），确保在 preserveDrawingBuffer: false 下立即捕获刚渲染好的 WebGL 画面
  ctx.drawImage(opts.sceneCanvas, sx, sy, sw, sh, photoX, photoY, photoW, photoH);

  // 电影柔光暗角
  const vig = ctx.createRadialGradient(
    photoX + photoW * 0.5,
    photoY + photoH * 0.48,
    photoW * 0.25,
    photoX + photoW * 0.5,
    photoY + photoH * 0.5,
    photoW * 0.72,
  );
  vig.addColorStop(0, 'rgba(0,0,0,0)');
  vig.addColorStop(1, 'rgba(3, 8, 16, 0.46)');
  ctx.fillStyle = vig;
  ctx.fillRect(photoX, photoY, photoW, photoH);

  // 照片右下角胶片风日期时间戳（同步实时游戏零点时钟）
  const clockStamp = opts.clockText && opts.clockText.trim() ? opts.clockText.trim() : '23:45';
  ctx.fillStyle = 'rgba(255, 198, 118, 0.92)';
  ctx.font = '600 22px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'right';
  ctx.fillText(`2026 · 12 · 24  ${clockStamp}`, photoX + photoW - 22, photoY + photoH - 22);
  ctx.restore();

  // 照片细金描边
  ctx.strokeStyle = 'rgba(246, 206, 134, 0.45)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(photoX, photoY, photoW, photoH, 16);
  ctx.stroke();

  // 文案区域
  const custom = opts.customBlessing;
  const hasCustom = Boolean(custom && (custom.to.trim() || custom.msg.trim()));

  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffe1a8';
  ctx.font = '700 40px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.fillText(`雪夜驰行 · ${opts.locationTitle}`, 62, 774, W - 124);

  // 祝福语自动换行（优先渲染专属定制祝福）
  ctx.fillStyle = '#d8e6f5';
  ctx.font = '400 26px "PingFang SC", "Noto Sans SC", sans-serif';
  const maxTextW = W - 124;
  const blessingCopy = hasCustom && custom
    ? `致 ${custom.to.trim() || '你'}：“${custom.msg.trim() || opts.blessing}”`
    : `“${opts.blessing}”`;
  const lines = wrapText(ctx, blessingCopy, maxTextW);
  let textY = 834;
  for (const line of lines.slice(0, 3)) {
    ctx.fillText(line, 62, textY);
    textY += 42;
  }

  // 分割细线
  ctx.strokeStyle = 'rgba(246, 206, 134, 0.22)';
  ctx.beginPath();
  ctx.moveTo(62, 976);
  ctx.lineTo(W - 62, 976);
  ctx.stroke();

  // 左下角署名与邀请语
  const signerName = (hasCustom && custom?.from?.trim()) || opts.nickname.trim();
  const signer = signerName ? `From ${signerName}` : 'From 圣诞夜的雪谷旅人';
  ctx.fillStyle = '#f5ca7d';
  ctx.font = '600 26px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.fillText(signer, 62, 1036, W - 300);

  ctx.fillStyle = '#97b2cf';
  ctx.font = '400 21px "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.fillText('长按识别右侧二维码，微信直接打开', 62, 1084);
  ctx.fillText(
    hasCustom
      ? '打开专属雪夜祝福，零点星空为你点亮'
      : '一起来雪夜开车兜风、踩雪散步、看极光烟花',
    62,
    1118,
  );

  // 右下角游戏链接二维码（定制祝福时自动编码专属祝福链接）
  const qrUrl = opts.shareUrl && opts.shareUrl.trim()
    ? opts.shareUrl.trim()
    : window.location.href.split('#')[0];
  try {
    const qrDataUrl = await QRCode.toDataURL(qrUrl, {
      width: 148,
      margin: 1,
      color: {
        dark: '#081221',
        light: '#f7f1e3',
      },
    });
    const img = await loadImage(qrDataUrl);
    ctx.fillStyle = '#f7f1e3';
    ctx.beginPath();
    ctx.roundRect(W - 216, 998, 154, 154, 12);
    ctx.fill();
    ctx.drawImage(img, W - 210, 1004, 142, 142);
  } catch {
    // 忽略二维码异常，保证明信片正常出图
  }

  return canvas.toDataURL('image/png');
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  let current = '';
  for (const ch of text) {
    if (ctx.measureText(current + ch).width > maxWidth && current) {
      lines.push(current);
      current = ch;
    } else {
      current += ch;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}
