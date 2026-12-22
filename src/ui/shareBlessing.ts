import type { ShareBlessing } from '../types';

export const SHARE_BLESSING_LIMITS = {
  to: 16,
  msg: 48,
  from: 16,
} as const;

const DEFAULT_TO = '你';
const DEFAULT_MSG = '圣诞快乐，愿今夜的雪与星光温暖你';

/**
 * 清理用户输入或 URL 参数文本：移除控制字符、压缩空白并按 Unicode 字符安全截断
 */
export function sanitizeBlessingField(value: string | null | undefined, maxLen: number): string {
  if (!value) return '';
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return Array.from(cleaned).slice(0, maxLen).join('');
}

/**
 * 从当前 URL 查询串解析 ?to=...&msg=...&from=... 专属圣诞祝福（零后端）
 */
export function parseShareBlessingFromUrl(search: string = window.location.search): ShareBlessing | null {
  try {
    const params = new URLSearchParams(search);
    const to = sanitizeBlessingField(params.get('to'), SHARE_BLESSING_LIMITS.to);
    const msg = sanitizeBlessingField(params.get('msg'), SHARE_BLESSING_LIMITS.msg);
    const from = sanitizeBlessingField(params.get('from'), SHARE_BLESSING_LIMITS.from);

    if (!to && !msg) return null;

    const blessing: ShareBlessing = {
      to: to || DEFAULT_TO,
      msg: msg || DEFAULT_MSG,
    };
    if (from) blessing.from = from;
    return blessing;
  } catch {
    return null;
  }
}

/**
 * 构造可分享的专属祝福链接（剥离 debug 参数与 hash，保持链接干净）
 */
export function buildShareBlessingUrl(
  blessing: ShareBlessing,
  baseHref: string = window.location.href,
): string {
  const url = new URL(baseHref);
  url.hash = '';
  url.search = '';

  const to = sanitizeBlessingField(blessing.to, SHARE_BLESSING_LIMITS.to) || DEFAULT_TO;
  const msg = sanitizeBlessingField(blessing.msg, SHARE_BLESSING_LIMITS.msg) || DEFAULT_MSG;
  const from = sanitizeBlessingField(blessing.from, SHARE_BLESSING_LIMITS.from);

  const params = new URLSearchParams();
  params.set('to', to);
  params.set('msg', msg);
  if (from) {
    params.set('from', from);
  }
  url.search = params.toString();
  return url.toString();
}

/**
 * 跨平台复制文本到剪贴板（优先 Clipboard API，微信/移动端 HTTP 回退 execCommand）
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 回退到 textarea 选中复制
    }
  }

  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    ta.style.fontSize = '16px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const copied = document.execCommand('copy');
    document.body.removeChild(ta);
    return copied;
  } catch {
    return false;
  }
}
