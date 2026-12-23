import './style.css';
import type {
  HudSnapshot,
  PhotoFilter,
  QualityMode,
  ShareBlessing,
  WorldButtonProjection,
} from './types';
import { ChristmasNightEngine } from './game/engine';
import { RADIO_LABELS } from './audio/soundEngine';
import { generateChristmasPostcard } from './ui/postcard';
import {
  buildShareBlessingUrl,
  copyTextToClipboard,
  parseShareBlessingFromUrl,
  sanitizeBlessingField,
  SHARE_BLESSING_LIMITS,
} from './ui/shareBlessing';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const sceneCanvas = $<HTMLCanvasElement>('scene-canvas');
const windshieldOverlay = $<HTMLCanvasElement>('windshield-overlay');
const shutterFlashEl = $<HTMLDivElement>('shutter-flash');

const loadingOverlay = $<HTMLDivElement>('loading-overlay');
const loadingBarFill = $<HTMLDivElement>('loading-bar-fill');
const loadingStageEl = $<HTMLSpanElement>('loading-stage');
const loadingPercentEl = $<HTMLSpanElement>('loading-percent');

const introOverlay = $<HTMLDivElement>('intro-overlay');
const introBlessingCardEl = $<HTMLDivElement>('intro-blessing-card');
const introBlessingMainEl = $<HTMLDivElement>('intro-blessing-main');
const introBlessingFromEl = $<HTMLDivElement>('intro-blessing-from');
const introTipEl = $<HTMLParagraphElement>('intro-tip');
const nicknameInput = $<HTMLInputElement>('nickname-input');
const startBtn = $<HTMLButtonElement>('start-btn');

const hudEl = $<HTMLDivElement>('hud');
const worldGiftBtn = $<HTMLButtonElement>('world-gift-btn');
const hudTopEl = hudEl.querySelector('.hud-top') as HTMLElement | null;
const landmarkProgressEl = $<HTMLSpanElement>('landmark-progress');
const clockPillEl = $<HTMLDivElement>('clock-pill');
const clockIconEl = $<HTMLSpanElement>('clock-icon');
const clockTextEl = $<HTMLSpanElement>('clock-text');
const giftPillEl = $<HTMLDivElement>('gift-pill');
const giftProgressEl = $<HTMLSpanElement>('gift-progress');
const compassTrackEl = $<HTMLDivElement>('compass-track');
const missionGuidePillEl = $<HTMLDivElement>('mission-guide-pill');
const missionGuideMainEl = $<HTMLButtonElement>('mission-guide-main');
const missionGuideIconEl = $<HTMLSpanElement>('mission-guide-icon');
const missionGuideTitleEl = $<HTMLSpanElement>('mission-guide-title');
const missionGuideProgressEl = $<HTMLSpanElement>('mission-guide-progress');
const missionGuideDistEl = $<HTMLSpanElement>('mission-guide-dist');
const missionUnpinBtn = $<HTMLButtonElement>('mission-unpin-btn');
const missionOpenBtn = $<HTMLButtonElement>('mission-open-btn');
const missionCollapseBtn = $<HTMLButtonElement>('mission-collapse-btn');
const locationBannerEl = $<HTMLDivElement>('location-banner');
const locationTitleEl = $<HTMLDivElement>('location-title');
const locationSubEl = $<HTMLDivElement>('location-sub');
const toastBarEl = $<HTMLDivElement>('toast-bar');

const interactWrapEl = $<HTMLDivElement>('interact-wrap');
const interactBtn = $<HTMLButtonElement>('interact-btn');
const interactTextEl = $<HTMLSpanElement>('interact-text');

const driveControlsEl = $<HTMLDivElement>('drive-controls');
const walkControlsEl = $<HTMLDivElement>('walk-controls');
const speedValueEl = $<HTMLSpanElement>('speed-value');
const surfaceTagEl = $<HTMLSpanElement>('surface-tag');

const weatherBtn = $<HTMLButtonElement>('weather-btn');
const weatherIconEl = $<HTMLSpanElement>('weather-icon');
const weatherLabelEl = $<HTMLSpanElement>('weather-label');
const fireworkBtn = $<HTMLButtonElement>('firework-btn');
const postcardBtn = $<HTMLButtonElement>('postcard-btn');
const shareBtn = $<HTMLButtonElement>('share-btn');
const radioBtn = $<HTMLButtonElement>('radio-btn');
const radioLabelEl = $<HTMLSpanElement>('radio-label');
const settingsBtn = $<HTMLButtonElement>('settings-btn');

const headlightBtn = $<HTMLButtonElement>('headlight-btn');
const wiperBtn = $<HTMLButtonElement>('wiper-btn');
const hornBtn = $<HTMLButtonElement>('horn-btn');
const viewToggleBtn = $<HTMLButtonElement>('view-toggle-btn');
const exitCarBtn = $<HTMLButtonElement>('exit-car-btn');
const enterCarBtn = $<HTMLButtonElement>('enter-car-btn');
const sprintBtn = $<HTMLButtonElement>('sprint-btn');
const snowPlayBarEl = $<HTMLDivElement>('snow-play-bar');
const snowmanBtn = $<HTMLButtonElement>('snowman-btn');
const snowAngelBtn = $<HTMLButtonElement>('snow-angel-btn');
const snowballBtn = $<HTMLButtonElement>('snowball-btn');
const exitCampfireBtn = $<HTMLButtonElement>('exit-campfire-btn');
const walkActionRowEl = walkControlsEl.querySelector('.walk-action-row') as HTMLDivElement | null;

const steerLeftBtn = $<HTMLButtonElement>('steer-left');
const steerRightBtn = $<HTMLButtonElement>('steer-right');
const gasBtn = $<HTMLButtonElement>('gas-btn');
const brakeBtn = $<HTMLButtonElement>('brake-btn');

const joystickZone = $<HTMLDivElement>('joystick-zone');
const joystickKnob = $<HTMLDivElement>('joystick-knob');

const photoModeUi = $<HTMLDivElement>('photo-mode-ui');
const photoExitBtn = $<HTMLButtonElement>('photo-exit-btn');
const photoFilterChips = $<HTMLDivElement>('photo-filter-chips');
const photoZoomOutBtn = $<HTMLButtonElement>('photo-zoom-out');
const photoZoomInBtn = $<HTMLButtonElement>('photo-zoom-in');
const photoShutterBtn = $<HTMLButtonElement>('photo-shutter-btn');

const debugPerfHudEl = $<HTMLDivElement>('debug-perf-hud');

const landmarksBtn = $<HTMLButtonElement>('landmarks-btn');
const landmarksModal = $<HTMLDivElement>('landmarks-modal');
const closeLandmarksBtn = $<HTMLButtonElement>('close-landmarks');
const guideModalTabsEl = $<HTMLDivElement>('guide-modal-tabs');
const tabQuestsBtn = $<HTMLButtonElement>('tab-quests');
const tabLandmarksBtn = $<HTMLButtonElement>('tab-landmarks');
const tabQuestsCountEl = $<HTMLSpanElement>('tab-quests-count');
const tabLandmarksCountEl = $<HTMLSpanElement>('tab-landmarks-count');
const guideModalDescEl = $<HTMLParagraphElement>('guide-modal-desc');
const questsListEl = $<HTMLDivElement>('quests-list');
const landmarksListEl = $<HTMLDivElement>('landmarks-list');

const settingsModal = $<HTMLDivElement>('settings-modal');
const closeSettingsBtn = $<HTMLButtonElement>('close-settings');
const qualitySegmented = $<HTMLDivElement>('quality-segmented');
const muteToggleBtn = $<HTMLButtonElement>('mute-toggle-btn');
const resetCarBtn = $<HTMLButtonElement>('reset-car-btn');
const summonSantaBtn = $<HTMLButtonElement>('summon-santa-btn');
const triggerMidnightBtn = $<HTMLButtonElement>('trigger-midnight-btn');

const shareModal = $<HTMLDivElement>('share-modal');
const closeShareBtn = $<HTMLButtonElement>('close-share');
const shareToInput = $<HTMLInputElement>('share-to-input');
const shareMsgInput = $<HTMLInputElement>('share-msg-input');
const shareFromInput = $<HTMLInputElement>('share-from-input');
const shareUrlPreview = $<HTMLInputElement>('share-url-preview');
const copyShareUrlBtn = $<HTMLButtonElement>('copy-share-url-btn');
const previewSharePostcardBtn = $<HTMLButtonElement>('preview-share-postcard-btn');

const postcardModal = $<HTMLDivElement>('postcard-modal');
const closePostcardBtn = $<HTMLButtonElement>('close-postcard');
const postcardImg = $<HTMLImageElement>('postcard-img');
const downloadPostcardBtn = $<HTMLButtonElement>('download-postcard-btn');
const retakePostcardBtn = $<HTMLButtonElement>('retake-postcard-btn');

const finaleModal = $<HTMLDivElement>('finale-modal');
const finalePostcardBtn = $<HTMLButtonElement>('finale-postcard-btn');
const finaleShareBtn = $<HTMLButtonElement>('finale-share-btn');
const closeFinaleBtn = $<HTMLButtonElement>('close-finale');

const ALL_MODALS = [
  landmarksModal,
  settingsModal,
  shareModal,
  postcardModal,
  finaleModal,
];

// 读取本地保存的昵称
const savedNick = localStorage.getItem('xmas_drive_nickname') || '';
nicknameInput.value = savedNick;

// 解析 URL 中的专属圣诞祝福 (?to=...&msg=...&from=...)
const initialShareBlessing = parseShareBlessingFromUrl();
let activeShareBlessing: ShareBlessing | null = initialShareBlessing;

if (initialShareBlessing) {
  introBlessingMainEl.textContent = `✨ 致 ${initialShareBlessing.to}：${initialShareBlessing.msg}`;
  if (initialShareBlessing.from) {
    introBlessingFromEl.textContent = `— 来自 ${initialShareBlessing.from}`;
    introBlessingFromEl.classList.remove('hidden');
  } else {
    introBlessingFromEl.classList.add('hidden');
  }
  introBlessingCardEl.classList.remove('hidden');
}

// 轻量 Toast：严格 3.0s 自动淡出，位于顶部居中垂直栈内永不重叠
let toastFadeTimer = 0;
let toastHideTimer = 0;
function showToast(msg: string): void {
  window.clearTimeout(toastFadeTimer);
  window.clearTimeout(toastHideTimer);
  toastBarEl.textContent = msg;
  toastBarEl.classList.remove('hidden', 'fading');
  updateGiftSafeBounds();
  toastFadeTimer = window.setTimeout(() => {
    toastBarEl.classList.add('fading');
  }, 2650);
  toastHideTimer = window.setTimeout(() => {
    toastBarEl.classList.add('hidden');
    toastBarEl.classList.remove('fading');
    updateGiftSafeBounds();
  }, 3000);
}

// 区域横幅平滑淡出控制（配合引擎 3.8s 自动淡出）
let locationBannerHideTimer = 0;
let lastZoneBannerKey = '';

// 3D 锚定神秘礼盒浮动按钮状态（60fps GPU 合成定位，平滑淡入淡出，零每帧布局读写）
let latestGiftOverlay: WorldButtonProjection | null = null;
let worldGiftBtnVisible = false;
let worldGiftBtnInRange = false;
let worldGiftShowRaf = 0;
let worldGiftHideTimer = 0;
let lastGiftReady: boolean | null = null;
let lastGiftLabel = '';
let lastGiftX = Number.NaN;
let lastGiftY = Number.NaN;
let cachedGiftBtnW = 0;
let cachedGiftBtnH = 0;

const giftSafeBounds = {
  topBarBottom: 56,
  hasCenterStack: false,
  centerLeft: 0,
  centerRight: 0,
  centerBottom: 56,
  controlsTop: 600,
  hasDebugHud: false,
  debugLeft: 0,
  debugRight: 0,
  debugTop: 0,
  debugBottom: 0,
};

function updateGiftSafeBounds(): void {
  if (hudEl.classList.contains('hidden')) return;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const isMobile = vw <= 720;

  if (hudTopEl) {
    const r = hudTopEl.getBoundingClientRect();
    giftSafeBounds.topBarBottom = r.height > 0 ? r.bottom : isMobile ? 74 : 50;
  } else {
    giftSafeBounds.topBarBottom = isMobile ? 74 : 50;
  }

  let hasStack = false;
  let minLeft = vw;
  let maxRight = 0;
  let maxBottom = giftSafeBounds.topBarBottom;
  const stackItems = [missionGuidePillEl, locationBannerEl, interactWrapEl, toastBarEl];
  for (let i = 0; i < stackItems.length; i++) {
    const el = stackItems[i];
    if (el.classList.contains('hidden')) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    hasStack = true;
    if (r.left < minLeft) minLeft = r.left;
    if (r.right > maxRight) maxRight = r.right;
    if (r.bottom > maxBottom) maxBottom = r.bottom;
  }
  giftSafeBounds.hasCenterStack = hasStack;
  giftSafeBounds.centerLeft = minLeft;
  giftSafeBounds.centerRight = maxRight;
  giftSafeBounds.centerBottom = maxBottom;

  const activeControls = !driveControlsEl.classList.contains('hidden')
    ? driveControlsEl
    : !walkControlsEl.classList.contains('hidden')
      ? walkControlsEl
      : null;
  if (activeControls) {
    const r = activeControls.getBoundingClientRect();
    giftSafeBounds.controlsTop = r.height > 0 ? r.top : vh - (isMobile ? 190 : 136);
  } else {
    giftSafeBounds.controlsTop = vh - (isMobile ? 190 : 136);
  }

  if (!debugPerfHudEl.classList.contains('hidden')) {
    const r = debugPerfHudEl.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      giftSafeBounds.hasDebugHud = true;
      giftSafeBounds.debugLeft = r.left;
      giftSafeBounds.debugRight = r.right;
      giftSafeBounds.debugTop = r.top;
      giftSafeBounds.debugBottom = r.bottom;
    } else {
      giftSafeBounds.hasDebugHud = false;
    }
  } else {
    giftSafeBounds.hasDebugHud = false;
  }
}

function syncInteractPrompt(hud: HudSnapshot | null): void {
  if (!hud || !hud.activePrompt || hud.photoMode) {
    interactWrapEl.classList.add('hidden');
    return;
  }
  const suppressDuplicateGift =
    hud.activePrompt.id === 'open_surprise_gift' &&
    ((worldGiftBtnVisible && worldGiftBtnInRange) || isAnyModalOpen());
  if (suppressDuplicateGift) {
    interactWrapEl.classList.add('hidden');
    return;
  }
  interactWrapEl.classList.remove('hidden');
  const promptLabel = hud.activePrompt.label.startsWith(hud.activePrompt.icon)
    ? hud.activePrompt.label
    : `${hud.activePrompt.icon} ${hud.activePrompt.label}`;
  interactTextEl.textContent = promptLabel;
}

function updateWorldGiftButton(proj: WorldButtonProjection | null, immediate = false): void {
  latestGiftOverlay = proj;
  const modalOrPhoto = isAnyModalOpen() || Boolean(latestHud?.photoMode);
  const shouldShow = Boolean(proj && proj.visible) && engine.started && !modalOrPhoto;

  if (!shouldShow || !proj) {
    const hideImmediate = immediate || modalOrPhoto || !engine.started;

    if (worldGiftShowRaf) {
      cancelAnimationFrame(worldGiftShowRaf);
      worldGiftShowRaf = 0;
    }

    const wasVisible = worldGiftBtnVisible;
    const wasActiveGift = worldGiftBtnVisible && worldGiftBtnInRange;
    worldGiftBtnVisible = false;
    worldGiftBtnInRange = false;

    if (wasActiveGift) {
      syncInteractPrompt(latestHud);
    }

    if (hideImmediate) {
      window.clearTimeout(worldGiftHideTimer);
      worldGiftHideTimer = 0;
      worldGiftBtn.classList.remove('is-visible');
      worldGiftBtn.classList.add('hidden');
      lastGiftX = Number.NaN;
      lastGiftY = Number.NaN;
      return;
    }

    if (wasVisible && !worldGiftBtn.classList.contains('hidden')) {
      worldGiftBtn.classList.remove('is-visible');
      window.clearTimeout(worldGiftHideTimer);
      worldGiftHideTimer = window.setTimeout(() => {
        worldGiftHideTimer = 0;
        if (!worldGiftBtnVisible) {
          worldGiftBtn.classList.add('hidden');
          lastGiftX = Number.NaN;
          lastGiftY = Number.NaN;
        }
      }, 200);
    }
    return;
  }

  if (worldGiftHideTimer) {
    window.clearTimeout(worldGiftHideTimer);
    worldGiftHideTimer = 0;
  }

  const ready = proj.inRange;
  const label =
    proj.label ||
    (ready ? '✨ 打开神秘礼物' : `🎁 神秘礼盒 · ${Math.max(1, Math.round(proj.distanceM))}m`);

  const wasHidden = worldGiftBtn.classList.contains('hidden');
  const stateChanged = !worldGiftBtnVisible || wasHidden || ready !== lastGiftReady || label !== lastGiftLabel;

  if (ready !== lastGiftReady) {
    worldGiftBtn.classList.toggle('is-ready', ready);
    lastGiftReady = ready;
  }
  if (label !== lastGiftLabel) {
    worldGiftBtn.textContent = label;
    worldGiftBtn.setAttribute('aria-label', label);
    lastGiftLabel = label;
  }
  if (wasHidden) {
    worldGiftBtn.classList.remove('hidden');
  }

  const prevVis = worldGiftBtnVisible;
  const prevReady = worldGiftBtnInRange;
  worldGiftBtnVisible = true;
  worldGiftBtnInRange = ready;

  if (prevVis !== worldGiftBtnVisible || prevReady !== worldGiftBtnInRange) {
    syncInteractPrompt(latestHud);
    updateGiftSafeBounds();
  }

  if (stateChanged) {
    cachedGiftBtnW = worldGiftBtn.offsetWidth || (ready ? 162 : 146);
    cachedGiftBtnH = worldGiftBtn.offsetHeight || (ready ? 40 : 30);
  }

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const isMobile = vw <= 720;
  const halfW = Math.max(54, (cachedGiftBtnW || (ready ? 162 : 146)) * 0.5);
  const btnH = Math.max(28, cachedGiftBtnH || (ready ? 40 : 30));
  const topPad = btnH + (ready ? 15 : 10); // 预留浮动画与顶部安全间距
  const botPad = ready ? 18 : 16; // 预留底部小三角指针与安全间距

  const safeX = Math.max(halfW + 10, Math.min(vw - halfW - 10, proj.x));

  let minY = Math.max(isMobile ? 104 : 64, giftSafeBounds.topBarBottom + topPad);
  if (
    giftSafeBounds.hasCenterStack &&
    safeX - halfW < giftSafeBounds.centerRight + 8 &&
    safeX + halfW > giftSafeBounds.centerLeft - 8
  ) {
    minY = Math.max(minY, giftSafeBounds.centerBottom + topPad);
  }
  if (
    giftSafeBounds.hasDebugHud &&
    !isMobile &&
    safeX - halfW < giftSafeBounds.debugRight + 10 &&
    safeX + halfW > giftSafeBounds.debugLeft - 10
  ) {
    minY = Math.max(minY, giftSafeBounds.debugBottom + topPad);
  }

  let maxY = Math.min(vh - (isMobile ? 190 : 136), giftSafeBounds.controlsTop - botPad);
  if (
    giftSafeBounds.hasDebugHud &&
    isMobile &&
    safeX - halfW < giftSafeBounds.debugRight + 10 &&
    safeX + halfW > giftSafeBounds.debugLeft - 10
  ) {
    maxY = Math.min(maxY, giftSafeBounds.debugTop - botPad);
  }

  const safeY =
    minY <= maxY
      ? Math.max(minY, Math.min(maxY, proj.y))
      : Math.max(topPad + 4, Math.min(vh - botPad, proj.y));

  const rx = Math.round(safeX);
  const ry = Math.round(safeY);
  if (rx !== lastGiftX || ry !== lastGiftY) {
    lastGiftX = rx;
    lastGiftY = ry;
    worldGiftBtn.style.transform = `translate3d(${rx}px, ${ry}px, 0) translate(-50%, -100%)`;
  }

  if (wasHidden) {
    if (worldGiftShowRaf) cancelAnimationFrame(worldGiftShowRaf);
    worldGiftShowRaf = requestAnimationFrame(() => {
      worldGiftShowRaf = 0;
      if (worldGiftBtnVisible && !worldGiftBtn.classList.contains('hidden')) {
        worldGiftBtn.classList.add('is-visible');
      }
    });
  } else if (!worldGiftBtn.classList.contains('is-visible') && !worldGiftShowRaf) {
    worldGiftBtn.classList.add('is-visible');
  }
}

// 键盘与触控混合输入源状态
const keyState = {
  up: false,
  down: false,
  left: false,
  right: false,
  shift: false,
};
const touchDriveState = {
  gas: false,
  brake: false,
  left: false,
  right: false,
};
const joyState = {
  x: 0,
  y: 0,
};
let touchSprintOn = false;
let latestHud: HudSnapshot | null = null;
let missionGuideCollapsed = false;

const engine = new ChristmasNightEngine(sceneCanvas, windshieldOverlay, {
  onHudUpdate: (hud) => renderHud(hud),
  onGiftOverlayFrame: (proj) => updateWorldGiftButton(proj),
  onLandmarkDiscovered: (lm, isAllDone) => {
    showToast(`✨ 已点亮「${lm.icon} ${lm.name}」！${lm.blessing}`);
    if (isAllDone) {
      window.setTimeout(() => {
        finaleModal.classList.remove('hidden');
      }, 1400);
    }
  },
  onToast: (msg) => showToast(msg),
});

if (initialShareBlessing) {
  engine.setShareBlessing(initialShareBlessing);
}

function resetTouchControls(): void {
  touchDriveState.gas = false;
  touchDriveState.brake = false;
  touchDriveState.left = false;
  touchDriveState.right = false;
  joyState.x = 0;
  joyState.y = 0;
  joystickKnob.style.transform = 'translate(-50%, -50%)';
  [steerLeftBtn, steerRightBtn, gasBtn, brakeBtn].forEach((b) => b.classList.remove('pressed'));
  syncEngineInputs();
}

function syncEngineInputs(): void {
  if (latestHud?.photoMode) {
    engine.input.gas = 0;
    engine.input.brake = 0;
    engine.input.steer = 0;
    engine.input.moveForward = 0;
    engine.input.moveRight = 0;
    engine.input.sprint = false;
    return;
  }

  engine.input.gas = keyState.up || touchDriveState.gas ? 1 : 0;
  engine.input.brake = keyState.down || touchDriveState.brake ? 1 : 0;
  const steerDir =
    (keyState.right || touchDriveState.right ? 1 : 0) -
    (keyState.left || touchDriveState.left ? 1 : 0);
  engine.input.steer = steerDir;

  const kbFwd = (keyState.up ? 1 : 0) - (keyState.down ? 1 : 0);
  const kbRight = (keyState.right ? 1 : 0) - (keyState.left ? 1 : 0);
  engine.input.moveForward = Math.max(-1, Math.min(1, kbFwd + joyState.y));
  engine.input.moveRight = Math.max(-1, Math.min(1, kbRight + joyState.x));
  engine.input.sprint = keyState.shift || touchSprintOn;
}

function syncFilterChips(filter: PhotoFilter): void {
  photoFilterChips.querySelectorAll<HTMLButtonElement>('button[data-filter]').forEach((btn) => {
    const active = btn.dataset.filter === filter;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

// ===== HUD 与罗盘渲染 =====
function renderHud(hud: HudSnapshot): void {
  latestHud = hud;

  // 实时拍照模式：隐藏常规驾驶/步行 HUD，仅保留纯净取景器
  if (hud.photoMode) {
    hudEl.classList.add('hidden');
    photoModeUi.classList.remove('hidden');
    syncFilterChips(hud.photoFilter);
  } else {
    photoModeUi.classList.add('hidden');
    if (engine.started) {
      hudEl.classList.remove('hidden');
    }
  }

  // ?debug=1 性能监控条
  if (engine.started && hud.debugStats) {
    const s = hud.debugStats;
    debugPerfHudEl.classList.remove('hidden', 'fps-good', 'fps-warn', 'fps-low');
    debugPerfHudEl.classList.add(s.fps >= 45 ? 'fps-good' : s.fps >= 25 ? 'fps-warn' : 'fps-low');
    const trisLabel =
      s.triangles >= 100000
        ? `${Math.round(s.triangles / 1000)}k`
        : s.triangles >= 1000
          ? `${(s.triangles / 1000).toFixed(1)}k`
          : String(s.triangles);
    const minFpsVal =
      typeof s.minFps === 'number' && s.minFps > 0 ? Math.round(s.minFps) : Math.round(s.fps);
    const lightsVal = typeof s.pointLightCount === 'number' ? s.pointLightCount : '--';
    const qualityLabel = s.quality === 'cinematic' ? 'Cinematic' : 'Smooth';
    const perfText =
      `FPS ${Math.round(s.fps)} (min ${minFpsVal}) · ${s.avgFrameMs.toFixed(1)}ms · Calls ${s.calls}\n` +
      `Tris ${trisLabel} · Lights ${lightsVal} · DPR ${s.pixelRatio.toFixed(2)} · ${qualityLabel}`;
    if (debugPerfHudEl.textContent !== perfText) {
      debugPerfHudEl.textContent = perfText;
    }
  } else {
    debugPerfHudEl.classList.add('hidden');
  }

  if (hud.quests && hud.quests.length > 0) {
    const completedQuests = hud.quests.filter((q) => q.done).length;
    landmarkProgressEl.textContent = `${completedQuests}/${hud.quests.length}`;
  } else {
    landmarkProgressEl.textContent = `${hud.discoveredCount}/${hud.totalLandmarks}`;
  }

  // 当前任务指引胶囊（位于 #top-center-stack 首项，零重叠）
  renderMissionGuidePill(hud);

  // 零点倒计时与跨年时钟徽章
  if (hud.midnightTriggered) {
    clockIconEl.textContent = '✨';
    clockTextEl.textContent = hud.clockText || '00:00';
    clockPillEl.classList.add('midnight');
    clockPillEl.classList.remove('countdown-urgent');
  } else {
    clockIconEl.textContent = '🕰️';
    clockTextEl.textContent = hud.clockText || '23:40';
    clockPillEl.classList.remove('midnight');
    clockPillEl.classList.toggle(
      'countdown-urgent',
      hud.countdownSecLeft > 0 && hud.countdownSecLeft <= 60,
    );
  }

  // 圣诞礼物派送进度徽章（领取或送达后显示）
  const showGifts = hud.giftsCarried > 0 || hud.giftsDelivered > 0;
  giftPillEl.classList.toggle('hidden', !showGifts);
  if (showGifts) {
    giftProgressEl.textContent = `${hud.giftsDelivered}/${hud.giftsTotal}`;
    giftPillEl.classList.toggle('done', hud.giftsTotal > 0 && hud.giftsDelivered >= hud.giftsTotal);
  }

  const isDrive = hud.mode === 'drive';
  driveControlsEl.classList.toggle('hidden', !isDrive);
  walkControlsEl.classList.toggle('hidden', isDrive);

  // 步行模式：雪地互动按钮 + 篝火烤火退出按钮
  const canSnowPlay =
    !isDrive && hud.surface === 'snow' && !hud.inCabin && !hud.sittingCampfire && !hud.photoMode;
  snowPlayBarEl.classList.toggle('hidden', !canSnowPlay);
  exitCampfireBtn.classList.toggle('hidden', isDrive || !hud.sittingCampfire);
  if (walkActionRowEl) {
    walkActionRowEl.classList.toggle('hidden', !isDrive && hud.sittingCampfire);
  }

  speedValueEl.textContent = String(hud.speedKmh);
  if (hud.surface === 'ice') {
    surfaceTagEl.textContent = hud.driftingOnIce ? '冰面漂移' : '冰湖';
  } else if (hud.surface === 'road') {
    surfaceTagEl.textContent = '雪路';
  } else if (hud.surface === 'wood') {
    surfaceTagEl.textContent = '木板';
  } else {
    surfaceTagEl.textContent = '深雪';
  }

  // 天气按钮文案
  if (hud.weather === 'light_snow') {
    weatherIconEl.textContent = '❄️';
    weatherLabelEl.textContent = '小雪';
  } else if (hud.weather === 'heavy_snow') {
    weatherIconEl.textContent = '🌨️';
    weatherLabelEl.textContent = '大雪';
  } else {
    weatherIconEl.textContent = '🌌';
    weatherLabelEl.textContent = '极光';
  }

  radioLabelEl.textContent = RADIO_LABELS[hud.radioChannel];

  // 车灯与雨刮按钮状态
  headlightBtn.textContent =
    hud.headlight === 'high' ? '💡 远光' : hud.headlight === 'low' ? '💡 近光' : '💡 关灯';
  headlightBtn.classList.toggle('active', hud.headlight !== 'off');

  wiperBtn.classList.toggle('active', hud.wiperOn);
  viewToggleBtn.textContent = hud.cockpitView ? '🪟 舱内' : '🎥 纯净';

  // 区域提示横幅（位于 #top-center-stack，3.8s 后由引擎清空并平滑淡出）
  if (hud.activeZoneTitle) {
    const zoneKey = `${hud.activeZoneTitle}|${hud.activeZoneSub || ''}`;
    window.clearTimeout(locationBannerHideTimer);
    if (zoneKey !== lastZoneBannerKey || locationBannerEl.classList.contains('hidden')) {
      lastZoneBannerKey = zoneKey;
      locationTitleEl.textContent = hud.activeZoneTitle;
      locationSubEl.textContent = hud.activeZoneSub || '';
    }
    locationBannerEl.classList.remove('hidden', 'fading');
  } else if (
    !locationBannerEl.classList.contains('hidden') &&
    !locationBannerEl.classList.contains('fading')
  ) {
    lastZoneBannerKey = '';
    locationBannerEl.classList.add('fading');
    locationBannerHideTimer = window.setTimeout(() => {
      locationBannerEl.classList.add('hidden');
      locationBannerEl.classList.remove('fading');
      updateGiftSafeBounds();
    }, 380);
  }

  // 统一场景互动提示按钮（若礼盒 3D 高亮按钮已在屏幕内且可拆开，则隐藏顶部重复按钮）
  syncInteractPrompt(hud);

  updateCompass(hud);
  updateGiftSafeBounds();
  if (hud.photoMode || isAnyModalOpen()) {
    updateWorldGiftButton(null, true);
  } else if (latestGiftOverlay === null && hud.giftOverlay) {
    updateWorldGiftButton(hud.giftOverlay);
  }
}

function renderMissionGuidePill(hud: HudSnapshot): void {
  const guide = hud.activeGuide;
  if (!guide || hud.photoMode) {
    missionGuidePillEl.classList.add('hidden');
    return;
  }

  missionGuidePillEl.classList.remove('hidden');
  missionGuideIconEl.textContent = guide.icon;
  missionGuideTitleEl.textContent = guide.title;
  missionGuideMainEl.title = guide.subtitle;
  missionGuidePillEl.title = guide.subtitle;

  if (guide.progressText) {
    missionGuideProgressEl.textContent = guide.progressText;
    missionGuideProgressEl.classList.remove('hidden');
  } else {
    missionGuideProgressEl.classList.add('hidden');
  }

  const distM = Math.max(0, Math.round(guide.distanceM));
  missionGuideDistEl.textContent = `· ${distM}m`;

  missionGuidePillEl.classList.toggle('is-onboarding', guide.kind === 'surprise');

  const isPinned = hud.pinnedTargetId !== null;
  missionGuidePillEl.classList.toggle('is-pinned', isPinned);
  missionUnpinBtn.classList.toggle('hidden', !isPinned);

  missionGuidePillEl.classList.toggle('is-collapsed', missionGuideCollapsed);
  missionCollapseBtn.textContent = missionGuideCollapsed ? `📌 ${guide.icon}` : '−';
  missionCollapseBtn.title = missionGuideCollapsed ? '展开任务指引' : '收起任务指引';
  missionCollapseBtn.setAttribute('aria-label', missionGuideCollapsed ? '展开任务指引' : '收起任务指引');
  missionCollapseBtn.setAttribute('aria-expanded', missionGuideCollapsed ? 'false' : 'true');
}

function normalizeAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function updateCompass(hud: HudSnapshot): void {
  const halfSpan = Math.PI * 0.56; // 罗盘可视视场角约 200 度
  const guideFov = (75 * Math.PI) / 180; // 当前任务指引居中显示阈值 ±75°
  const fragments: string[] = [];
  const placedPcts: number[] = [];
  const minGapPct = window.innerWidth <= 720 ? 22 : 18;

  // 0) 当前激活任务指引标记（最高优先级）
  const guide = hud.activeGuide;
  const activeGuideLandmarkId = guide && guide.kind === 'landmark' ? guide.id : null;
  if (guide) {
    const gdx = guide.targetX - hud.playerX;
    const gdz = guide.targetZ - hud.playerZ;
    const gDist = Math.max(0, Math.round(guide.distanceM ?? Math.hypot(gdx, gdz)));
    const gBearing = Math.atan2(gdx, -gdz);
    const gDiff = normalizeAngle(gBearing - hud.headingRad);
    const onboardCls = guide.kind === 'surprise' ? ' is-onboarding' : '';

    if (Math.abs(gDiff) <= guideFov) {
      const pct = Math.max(14, Math.min(86, 50 + (gDiff / halfSpan) * 44));
      placedPcts.push(pct);
      fragments.push(
        `<span class="compass-mark active-quest-pin${onboardCls}" style="left:${pct.toFixed(1)}%">${guide.icon} ${gDist}m</span>`,
      );
    } else if (gDiff < 0) {
      placedPcts.push(9);
      fragments.push(
        `<span class="compass-mark active-quest-pin edge-left${onboardCls}">◀ ${guide.icon}</span>`,
      );
    } else {
      placedPcts.push(91);
      fragments.push(
        `<span class="compass-mark active-quest-pin edge-right${onboardCls}">${guide.icon} ▶</span>`,
      );
    }
  }

  // 1) 5 处雪夜地标：已钉选 > 未点亮 > 距离最近，并按最小横向间隔防重叠
  const candidates = engine.landmarks
    .filter((lm) => lm.id !== activeGuideLandmarkId)
    .map((lm) => {
      const dx = lm.x - hud.playerX;
      const dz = lm.z - hud.playerZ;
      const dist = Math.round(Math.hypot(dx, dz));
      const bearing = Math.atan2(dx, -dz);
      const diff = normalizeAngle(bearing - hud.headingRad);
      const pct = 50 + (diff / halfSpan) * 44;
      const isPinned = hud.pinnedTargetId === lm.id;
      const priority = (isPinned ? 1000 : 0) + (lm.discovered ? 0 : 400) - dist;
      return { lm, dist, diff, pct, isPinned, priority };
    })
    .filter((item) => Math.abs(item.diff) <= halfSpan)
    .sort((a, b) => b.priority - a.priority);

  for (const item of candidates) {
    if (placedPcts.some((p) => Math.abs(p - item.pct) < minGapPct)) continue;
    placedPcts.push(item.pct);
    const cls = `compass-mark landmark${item.lm.discovered ? ' done' : ''}${item.isPinned ? ' pinned' : ''}`;
    fragments.push(
      `<span class="${cls}" style="left:${item.pct.toFixed(1)}%">${item.lm.icon}${item.dist}m</span>`,
    );
  }

  // 2) 四个主方位（仅在不与任务/地标重叠时显示）
  const cardinals: [string, number][] = [
    ['N', 0],
    ['E', Math.PI * 0.5],
    ['S', Math.PI],
    ['W', -Math.PI * 0.5],
  ];
  for (const [label, angle] of cardinals) {
    const diff = normalizeAngle(angle - hud.headingRad);
    if (Math.abs(diff) <= halfSpan) {
      const pct = 50 + (diff / halfSpan) * 46;
      if (placedPcts.some((p) => Math.abs(p - pct) < 12)) continue;
      fragments.push(`<span class="compass-mark" style="left:${pct.toFixed(1)}%">${label}</span>`);
    }
  }

  compassTrackEl.innerHTML = fragments.join('');
}

// ===== 雪夜任务与地标手册弹窗 =====
function setActiveGuideTab(tab: 'quests' | 'landmarks'): void {
  const isQuests = tab === 'quests';
  tabQuestsBtn.classList.toggle('active', isQuests);
  tabQuestsBtn.setAttribute('aria-selected', isQuests ? 'true' : 'false');
  tabLandmarksBtn.classList.toggle('active', !isQuests);
  tabLandmarksBtn.setAttribute('aria-selected', isQuests ? 'false' : 'true');

  questsListEl.classList.toggle('hidden', !isQuests);
  landmarksListEl.classList.toggle('hidden', isQuests);

  guideModalDescEl.textContent = isQuests
    ? '点「🧭 指引」锁定罗盘方向，或点「🚗 前往」直达目标附近。'
    : '点亮全部 5 处雪夜地标，即可触发山谷烟花秀与极光演出。';
}

function renderGuideModal(): void {
  const snap = engine.getHudSnapshot();
  const pos = engine.getCurrentPlayerPos();
  const quests = snap.quests ?? [];
  const doneQuests = quests.filter((q) => q.done).length;

  tabQuestsCountEl.textContent = `${doneQuests}/${quests.length}`;
  tabLandmarksCountEl.textContent = `${snap.discoveredCount}/${snap.totalLandmarks}`;

  // Tab 1: 圣诞夜任务列表
  questsListEl.innerHTML = '';
  for (const q of quests) {
    const isPinned = snap.pinnedTargetId === q.id;
    const hasCoords = q.targetX != null && q.targetZ != null;
    const distSuffix =
      hasCoords && !q.done
        ? ` · 距你 ${Math.max(0, Math.round(Math.hypot(q.targetX! - pos.x, q.targetZ! - pos.z)))}m`
        : '';

    const card = document.createElement('div');
    card.className = `guide-card${q.done ? ' is-done' : ''}${q.isPrimary && !q.done ? ' is-primary' : ''}${isPinned ? ' is-pinned' : ''}`;

    const meta = document.createElement('div');
    meta.className = 'guide-card-meta';

    const topRow = document.createElement('div');
    topRow.className = 'guide-card-top';

    const titleEl = document.createElement('span');
    titleEl.className = 'guide-card-title';
    titleEl.textContent = `${q.icon} ${q.title}`;

    const badgeEl = document.createElement('span');
    badgeEl.className = `guide-status-badge ${q.done ? 'done' : 'pending'}`;
    badgeEl.textContent = q.done ? `✓ ${q.progressText || '已完成'}` : q.progressText;

    topRow.append(titleEl, badgeEl);

    const subEl = document.createElement('div');
    subEl.className = 'guide-card-sub';
    subEl.textContent = `${q.subtitle}${distSuffix}`;

    meta.append(topRow, subEl);

    const actions = document.createElement('div');
    actions.className = 'guide-card-actions';

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = `guide-action-btn${isPinned ? ' is-pinned' : ''}`;
    pinBtn.textContent = isPinned ? '🧭 指引中' : '🧭 指引';
    pinBtn.addEventListener('click', () => {
      engine.setPinnedTarget(q.id);
      landmarksModal.classList.add('hidden');
    });
    actions.appendChild(pinBtn);

    if (hasCoords) {
      const goBtn = document.createElement('button');
      goBtn.type = 'button';
      goBtn.className = 'guide-action-btn go-btn';
      goBtn.textContent = '🚗 前往';
      goBtn.addEventListener('click', () => {
        engine.teleportToPoint(q.targetX!, q.targetZ!, q.title);
        landmarksModal.classList.add('hidden');
      });
      actions.appendChild(goBtn);
    }

    card.append(meta, actions);
    questsListEl.appendChild(card);
  }

  // Tab 2: 5 处雪夜地标列表
  landmarksListEl.innerHTML = '';
  for (const lm of engine.landmarks) {
    const dist = Math.round(Math.hypot(lm.x - pos.x, lm.z - pos.z));
    const isPinned = snap.pinnedTargetId === lm.id;

    const card = document.createElement('div');
    card.className = `guide-card${lm.discovered ? ' is-done' : ''}${isPinned ? ' is-pinned' : ''}`;

    const meta = document.createElement('div');
    meta.className = 'guide-card-meta';

    const topRow = document.createElement('div');
    topRow.className = 'guide-card-top';

    const titleEl = document.createElement('span');
    titleEl.className = 'guide-card-title';
    titleEl.textContent = `${lm.icon} ${lm.name}`;

    const badgeEl = document.createElement('span');
    badgeEl.className = `guide-status-badge ${lm.discovered ? 'done' : 'pending'}`;
    badgeEl.textContent = lm.discovered ? '✓ 已点亮' : `${dist}m`;

    topRow.append(titleEl, badgeEl);

    const subEl = document.createElement('div');
    subEl.className = 'guide-card-sub';
    subEl.textContent = `${lm.discovered ? lm.blessing : lm.subtitle}${lm.walkPreferred ? '（推荐下车步行）' : ''}`;

    meta.append(topRow, subEl);

    const actions = document.createElement('div');
    actions.className = 'guide-card-actions';

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = `guide-action-btn${isPinned ? ' is-pinned' : ''}`;
    pinBtn.textContent = isPinned ? '🧭 指引中' : '🧭 指引';
    pinBtn.addEventListener('click', () => {
      engine.setPinnedTarget(lm.id);
      landmarksModal.classList.add('hidden');
    });

    const goBtn = document.createElement('button');
    goBtn.type = 'button';
    goBtn.className = 'guide-action-btn go-btn';
    goBtn.dataset.goLandmark = lm.id;
    goBtn.textContent = '🚗 前往';
    goBtn.addEventListener('click', () => {
      engine.teleportToLandmark(lm.id);
      landmarksModal.classList.add('hidden');
    });

    actions.append(pinBtn, goBtn);
    card.append(meta, actions);
    landmarksListEl.appendChild(card);
  }
}

function openGuideModal(tab: 'quests' | 'landmarks' = 'quests'): void {
  setActiveGuideTab(tab);
  renderGuideModal();
  landmarksModal.classList.remove('hidden');
}

// ===== 专属祝福分享弹窗 =====
function readShareFormBlessing(): ShareBlessing {
  const to = sanitizeBlessingField(shareToInput.value, SHARE_BLESSING_LIMITS.to) || '你';
  const msg =
    sanitizeBlessingField(shareMsgInput.value, SHARE_BLESSING_LIMITS.msg) ||
    '圣诞快乐，愿今夜的雪与星光温暖你';
  const from = sanitizeBlessingField(shareFromInput.value, SHARE_BLESSING_LIMITS.from);
  return from ? { to, msg, from } : { to, msg };
}

function updateShareUrlPreview(): string {
  const url = buildShareBlessingUrl(readShareFormBlessing());
  shareUrlPreview.value = url;
  return url;
}

function openShareModal(): void {
  if (activeShareBlessing) {
    if (!shareToInput.value.trim()) shareToInput.value = activeShareBlessing.to;
    if (!shareMsgInput.value.trim()) shareMsgInput.value = activeShareBlessing.msg;
    if (!shareFromInput.value.trim() && activeShareBlessing.from) {
      shareFromInput.value = activeShareBlessing.from;
    }
  }
  if (!shareFromInput.value.trim() && nicknameInput.value.trim()) {
    shareFromInput.value = nicknameInput.value.trim();
  }
  updateShareUrlPreview();
  shareModal.classList.remove('hidden');
}

[shareToInput, shareMsgInput, shareFromInput].forEach((input) => {
  input.addEventListener('input', () => {
    updateShareUrlPreview();
  });
});

shareUrlPreview.addEventListener('click', () => {
  shareUrlPreview.select();
});

copyShareUrlBtn.addEventListener('click', () => {
  void (async () => {
    const blessing = readShareFormBlessing();
    const url = buildShareBlessingUrl(blessing);
    shareUrlPreview.value = url;
    activeShareBlessing = blessing;
    engine.setShareBlessing(blessing);

    const copied = await copyTextToClipboard(url);
    if (copied) {
      showToast('💌 专属祝福链接已复制，快发给好友吧！');
      shareModal.classList.add('hidden');
    } else {
      shareUrlPreview.focus();
      shareUrlPreview.select();
      showToast('已生成专属链接，请长按上方输入框手动复制');
    }
  })();
});

previewSharePostcardBtn.addEventListener('click', () => {
  const blessing = readShareFormBlessing();
  const url = buildShareBlessingUrl(blessing);
  activeShareBlessing = blessing;
  engine.setShareBlessing(blessing);
  shareModal.classList.add('hidden');
  void captureLivePostcard(false, blessing, url);
});

// ===== 拍照模式与明信片生成 =====
function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

let shutterFlashTimer = 0;
function triggerShutterFlash(): void {
  window.clearTimeout(shutterFlashTimer);
  shutterFlashEl.classList.remove('hidden');
  void shutterFlashEl.offsetWidth;
  shutterFlashEl.classList.add('active');
  shutterFlashTimer = window.setTimeout(() => {
    shutterFlashEl.classList.remove('active');
    shutterFlashTimer = window.setTimeout(() => {
      shutterFlashEl.classList.add('hidden');
    }, 250);
  }, 90);
}

let latestPostcardUrl = '';
let isCapturingPostcard = false;

async function captureLivePostcard(
  fromPhotoMode: boolean,
  overrideBlessing?: ShareBlessing | null,
  overrideShareUrl?: string,
): Promise<void> {
  if (isCapturingPostcard) return;
  isCapturingPostcard = true;

  const zone = engine.getActiveZoneMeta();
  const snap = engine.getHudSnapshot();
  const blessingToUse = overrideBlessing !== undefined ? overrideBlessing : activeShareBlessing;
  const shareUrlToUse =
    overrideShareUrl || (blessingToUse ? buildShareBlessingUrl(blessingToUse) : undefined);

  if (fromPhotoMode) {
    engine.playPhotoShutter();
    photoModeUi.classList.add('capturing');
    debugPerfHudEl.classList.add('capturing');
    await nextAnimationFrame();
  } else {
    showToast('📸 正在冲印你的圣诞夜明信片…');
  }

  try {
    // preserveDrawingBuffer: false 下必须在同步绘制 sceneCanvas 前立即渲染一帧，避免 WebGL 缓冲区被清空
    engine.renderSyncForCapture();
    latestPostcardUrl = await generateChristmasPostcard({
      sceneCanvas,
      locationTitle: zone.title,
      blessing: zone.blessing,
      nickname: nicknameInput.value || '',
      discoveredCount: snap.discoveredCount,
      totalLandmarks: snap.totalLandmarks,
      shareUrl: shareUrlToUse,
      clockText: snap.clockText,
      customBlessing: blessingToUse,
    });
    if (fromPhotoMode) {
      triggerShutterFlash();
    }
    postcardImg.src = latestPostcardUrl;
    postcardModal.classList.remove('hidden');
  } catch {
    showToast('明信片生成失败，请重试一次');
  } finally {
    photoModeUi.classList.remove('capturing');
    debugPerfHudEl.classList.remove('capturing');
    isCapturingPostcard = false;
  }
}

function enterPhotoModeFromUi(): void {
  resetTouchControls();
  engine.enterPhotoMode();
}

// ===== 事件绑定：触控驾驶踏板（支持多指同时踩油门+转向） =====
function bindHoldButton(btn: HTMLButtonElement, onChange: (active: boolean) => void): void {
  const setDown = (e: PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    btn.setPointerCapture(e.pointerId);
    btn.classList.add('pressed');
    onChange(true);
    syncEngineInputs();
  };
  const setUp = (e: PointerEvent) => {
    e.preventDefault();
    btn.classList.remove('pressed');
    onChange(false);
    syncEngineInputs();
  };
  btn.addEventListener('pointerdown', setDown);
  btn.addEventListener('pointerup', setUp);
  btn.addEventListener('pointercancel', setUp);
  btn.addEventListener('lostpointercapture', setUp);
}

bindHoldButton(steerLeftBtn, (v) => (touchDriveState.left = v));
bindHoldButton(steerRightBtn, (v) => (touchDriveState.right = v));
bindHoldButton(gasBtn, (v) => (touchDriveState.gas = v));
bindHoldButton(brakeBtn, (v) => (touchDriveState.brake = v));

// ===== 散步模式虚拟摇杆 =====
let joyPointerId: number | null = null;
let joyCenterX = 0;
let joyCenterY = 0;
const JOY_MAX_RADIUS = 36;

joystickZone.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  e.stopPropagation();
  joyPointerId = e.pointerId;
  joystickZone.setPointerCapture(e.pointerId);
  const rect = joystickZone.getBoundingClientRect();
  joyCenterX = rect.left + rect.width * 0.5;
  joyCenterY = rect.top + rect.height * 0.5;
  updateJoystick(e.clientX, e.clientY);
});

joystickZone.addEventListener('pointermove', (e) => {
  if (e.pointerId !== joyPointerId) return;
  e.preventDefault();
  updateJoystick(e.clientX, e.clientY);
});

const resetJoystick = (e: PointerEvent) => {
  if (e.pointerId !== joyPointerId) return;
  joyPointerId = null;
  joyState.x = 0;
  joyState.y = 0;
  joystickKnob.style.transform = 'translate(-50%, -50%)';
  syncEngineInputs();
};
joystickZone.addEventListener('pointerup', resetJoystick);
joystickZone.addEventListener('pointercancel', resetJoystick);

function updateJoystick(clientX: number, clientY: number): void {
  let dx = clientX - joyCenterX;
  let dy = clientY - joyCenterY;
  const dist = Math.hypot(dx, dy);
  if (dist > JOY_MAX_RADIUS) {
    dx = (dx / dist) * JOY_MAX_RADIUS;
    dy = (dy / dist) * JOY_MAX_RADIUS;
  }
  joystickKnob.style.transform = `translate(calc(-50% + ${dx.toFixed(1)}px), calc(-50% + ${dy.toFixed(1)}px))`;
  joyState.x = dx / JOY_MAX_RADIUS;
  joyState.y = -dy / JOY_MAX_RADIUS;
  syncEngineInputs();
}

// ===== 画布滑动/拖拽自由环顾视角 + 拍照模式环绕构图与滚轮变焦 =====
let lookPointerId: number | null = null;
let lastLookX = 0;
let lastLookY = 0;

sceneCanvas.addEventListener('pointerdown', (e) => {
  if (!engine.started) return;
  if (lookPointerId !== null) return;
  lookPointerId = e.pointerId;
  lastLookX = e.clientX;
  lastLookY = e.clientY;
  sceneCanvas.setPointerCapture(e.pointerId);
  if (!latestHud?.photoMode) {
    engine.beginLookDrag();
  }
});

sceneCanvas.addEventListener('pointermove', (e) => {
  if (e.pointerId !== lookPointerId) return;
  const dx = e.clientX - lastLookX;
  const dy = e.clientY - lastLookY;
  lastLookX = e.clientX;
  lastLookY = e.clientY;
  if (latestHud?.photoMode) {
    engine.adjustPhotoOrbit(dx, dy);
  } else {
    engine.applyLookDelta(dx, dy);
  }
});

const endLook = (e: PointerEvent) => {
  if (e.pointerId !== lookPointerId) return;
  lookPointerId = null;
  if (!latestHud?.photoMode) {
    engine.endLookDrag();
  }
};
sceneCanvas.addEventListener('pointerup', endLook);
sceneCanvas.addEventListener('pointercancel', endLook);

sceneCanvas.addEventListener(
  'wheel',
  (e) => {
    if (!engine.started || !latestHud?.photoMode) return;
    e.preventDefault();
    engine.adjustPhotoZoom(e.deltaY > 0 ? 1 : -1);
  },
  { passive: false },
);

// ===== 按钮交互绑定 =====
startBtn.addEventListener('click', () => {
  localStorage.setItem('xmas_drive_nickname', nicknameInput.value.trim());
  introOverlay.classList.add('hidden');
  hudEl.classList.remove('hidden');
  engine.enterGame();
  syncQualityButtons(engine.quality);
});

weatherBtn.addEventListener('click', () => engine.cycleWeather());
fireworkBtn.addEventListener('click', () => engine.launchFirework());
postcardBtn.addEventListener('click', () => enterPhotoModeFromUi());
shareBtn.addEventListener('click', () => openShareModal());
radioBtn.addEventListener('click', () => engine.cycleRadio());

headlightBtn.addEventListener('click', () => engine.cycleHeadlight());
wiperBtn.addEventListener('click', () => engine.toggleWiper());
hornBtn.addEventListener('click', () => engine.honkHorn());
viewToggleBtn.addEventListener('click', () => engine.toggleCockpitView());
exitCarBtn.addEventListener('click', () => engine.exitCar());
enterCarBtn.addEventListener('click', () => engine.enterCar());

sprintBtn.addEventListener('click', () => {
  touchSprintOn = !touchSprintOn;
  sprintBtn.classList.toggle('active', touchSprintOn);
  syncEngineInputs();
});

snowmanBtn.addEventListener('click', () => engine.buildSnowmanNow());
snowAngelBtn.addEventListener('click', () => engine.makeSnowAngelNow());
snowballBtn.addEventListener('click', () => engine.throwSnowballNow());
exitCampfireBtn.addEventListener('click', () => engine.exitCampfireSit());

interactBtn.addEventListener('click', () => {
  engine.performActiveInteraction();
  interactBtn.blur();
});

worldGiftBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const opened = engine.triggerOpenSurpriseGift();
  worldGiftBtn.blur();
  if (opened) {
    updateWorldGiftButton(null);
  }
});

window.addEventListener('resize', () => {
  updateGiftSafeBounds();
});

// 拍照模式控件
photoFilterChips.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-filter]');
  if (!btn) return;
  const f = btn.dataset.filter as PhotoFilter;
  if (f === 'none' || f === 'warm_film' || f === 'nordic_cold' || f === 'vintage_gold') {
    engine.setPhotoFilter(f);
    syncFilterChips(f);
  }
});

photoZoomOutBtn.addEventListener('click', () => engine.adjustPhotoZoom(1));
photoZoomInBtn.addEventListener('click', () => engine.adjustPhotoZoom(-1));
photoShutterBtn.addEventListener('click', () => void captureLivePostcard(true));
photoExitBtn.addEventListener('click', () => engine.exitPhotoMode());

landmarksBtn.addEventListener('click', () => openGuideModal('quests'));
missionGuideMainEl.addEventListener('click', () => openGuideModal('quests'));
missionOpenBtn.addEventListener('click', () => openGuideModal('quests'));
missionUnpinBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  engine.setPinnedTarget(null);
});
missionCollapseBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  missionGuideCollapsed = !missionGuideCollapsed;
  if (latestHud) {
    renderMissionGuidePill(latestHud);
  } else {
    missionGuidePillEl.classList.toggle('is-collapsed', missionGuideCollapsed);
  }
  updateGiftSafeBounds();
});

guideModalTabsEl.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tab]');
  if (!btn) return;
  const tab = btn.dataset.tab;
  if (tab === 'quests' || tab === 'landmarks') {
    setActiveGuideTab(tab);
  }
});

closeLandmarksBtn.addEventListener('click', () => landmarksModal.classList.add('hidden'));

settingsBtn.addEventListener('click', () => {
  syncQualityButtons(engine.quality);
  settingsModal.classList.remove('hidden');
});
closeSettingsBtn.addEventListener('click', () => settingsModal.classList.add('hidden'));

closeShareBtn.addEventListener('click', () => shareModal.classList.add('hidden'));

function syncQualityButtons(q: QualityMode): void {
  qualitySegmented.querySelectorAll('button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.quality === q);
  });
}

qualitySegmented.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('button');
  if (!btn) return;
  const q = btn.dataset.quality as QualityMode;
  if (q === 'smooth' || q === 'cinematic') {
    engine.applyQuality(q);
    syncQualityButtons(q);
    showToast(
      q === 'smooth'
        ? '⚡ 已切换至流畅模式（省电稳帧）'
        : '🎬 已切换至电影画质（HDR 辉光与实时阴影）',
    );
  }
});

muteToggleBtn.addEventListener('click', () => {
  const nextMuted = !engine.sound.muted;
  engine.sound.setMuted(nextMuted);
  muteToggleBtn.textContent = nextMuted ? '🔇 已静音' : '🔊 开启中';
  muteToggleBtn.classList.toggle('active', !nextMuted);
});

resetCarBtn.addEventListener('click', () => {
  engine.resetCarToSquare();
  settingsModal.classList.add('hidden');
});

summonSantaBtn.addEventListener('click', () => {
  engine.summonSanta();
  settingsModal.classList.add('hidden');
});

triggerMidnightBtn.addEventListener('click', () => {
  engine.triggerMidnightNow();
  settingsModal.classList.add('hidden');
});

closePostcardBtn.addEventListener('click', () => postcardModal.classList.add('hidden'));
retakePostcardBtn.addEventListener('click', () => {
  postcardModal.classList.add('hidden');
  if (latestHud?.photoMode) {
    engine.exitPhotoMode();
  }
});
downloadPostcardBtn.addEventListener('click', () => {
  if (!latestPostcardUrl) return;
  const a = document.createElement('a');
  a.href = latestPostcardUrl;
  a.download = `christmas-night-drive-${Date.now()}.png`;
  a.click();
});

closeFinaleBtn.addEventListener('click', () => finaleModal.classList.add('hidden'));
finalePostcardBtn.addEventListener('click', () => {
  finaleModal.classList.add('hidden');
  void captureLivePostcard(false);
});
finaleShareBtn.addEventListener('click', () => {
  finaleModal.classList.add('hidden');
  openShareModal();
});

// 点击遮罩空白关闭弹窗
ALL_MODALS.forEach((modal) => {
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.classList.add('hidden');
  });
});

function isAnyModalOpen(): boolean {
  return ALL_MODALS.some((m) => !m.classList.contains('hidden'));
}

// ===== 桌面端完整键盘快捷键支持 =====
window.addEventListener('keydown', (e) => {
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;

  const code = e.code;

  if (code === 'Escape') {
    if (isAnyModalOpen()) {
      ALL_MODALS.forEach((m) => m.classList.add('hidden'));
      return;
    }
    if (latestHud?.photoMode) {
      engine.exitPhotoMode();
      return;
    }
    if (latestHud?.sittingCampfire) {
      engine.exitCampfireSit();
      return;
    }
  }

  if (isAnyModalOpen()) return;

  if (code === 'KeyW' || code === 'ArrowUp') keyState.up = true;
  if (code === 'KeyS' || code === 'ArrowDown') keyState.down = true;
  if (code === 'KeyA' || code === 'ArrowLeft') keyState.left = true;
  if (code === 'KeyD' || code === 'ArrowRight') keyState.right = true;
  if (code === 'ShiftLeft' || code === 'ShiftRight') keyState.shift = true;
  syncEngineInputs();

  if (!engine.started) return;
  if (e.repeat) return;

  if (latestHud?.photoMode) {
    if (code === 'KeyP') {
      engine.exitPhotoMode();
    } else if (code === 'Space' || code === 'Enter') {
      e.preventDefault();
      void captureLivePostcard(true);
    } else if (code === 'Equal' || code === 'NumpadAdd') {
      engine.adjustPhotoZoom(-1);
    } else if (code === 'Minus' || code === 'NumpadSubtract') {
      engine.adjustPhotoZoom(1);
    }
    return;
  }

  if (code === 'KeyE') {
    if (engine.mode === 'drive') engine.exitCar();
    else engine.enterCar();
  } else if (code === 'KeyL') {
    engine.cycleHeadlight();
  } else if (code === 'KeyR') {
    engine.toggleWiper();
  } else if (code === 'KeyH') {
    engine.honkHorn();
  } else if (code === 'KeyV') {
    engine.toggleCockpitView();
  } else if (code === 'KeyM') {
    engine.cycleRadio();
  } else if (code === 'KeyF') {
    engine.launchFirework();
  } else if (code === 'KeyG') {
    if (engine.mode === 'walk') engine.throwSnowballNow();
  } else if (code === 'KeyB') {
    if (engine.mode === 'walk') engine.buildSnowmanNow();
  } else if (code === 'KeyP') {
    enterPhotoModeFromUi();
  } else if (code === 'Space' || code === 'Enter') {
    const canTriggerPrompt =
      !interactWrapEl.classList.contains('hidden') ||
      (worldGiftBtnVisible && worldGiftBtnInRange);
    if (canTriggerPrompt && document.activeElement?.tagName !== 'BUTTON') {
      e.preventDefault();
      engine.performActiveInteraction();
    }
  }
});

window.addEventListener('keyup', (e) => {
  const code = e.code;
  if (code === 'KeyW' || code === 'ArrowUp') keyState.up = false;
  if (code === 'KeyS' || code === 'ArrowDown') keyState.down = false;
  if (code === 'KeyA' || code === 'ArrowLeft') keyState.left = false;
  if (code === 'KeyD' || code === 'ArrowRight') keyState.right = false;
  if (code === 'ShiftLeft' || code === 'ShiftRight') keyState.shift = false;
  syncEngineInputs();
});

// 防止微信浏览器手势误缩放或页面拖动
document.addEventListener('gesturestart', (e) => e.preventDefault());

// 分阶段异步初始化 3D 电影场景，更新进度屏并记录实际初始化耗时
void (async () => {
  try {
    const ms = await engine.initAsync((percent, stageText) => {
      loadingBarFill.style.width = `${percent}%`;
      loadingStageEl.textContent = stageText;
      loadingPercentEl.textContent = `${percent}%`;
    });
    engine.startLoop();
    introTipEl.textContent = `电影级 PBR 场景已就绪（构建耗时 ${(ms / 1000).toFixed(2)}s） · 手机横竖屏自适应 · 电脑支持 WASD + 鼠标环顾`;
    introOverlay.classList.remove('hidden');
    loadingOverlay.classList.add('fade-out');
    window.setTimeout(() => loadingOverlay.classList.add('hidden'), 460);
  } catch (err) {
    loadingStageEl.textContent = `渲染初始化异常：${err instanceof Error ? err.message : String(err)}`;
  }
})();
