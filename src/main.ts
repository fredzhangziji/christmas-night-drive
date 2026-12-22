import './style.css';
import type { HudSnapshot, QualityMode } from './types';
import { ChristmasNightEngine } from './game/engine';
import { RADIO_LABELS } from './audio/soundEngine';
import { generateChristmasPostcard } from './ui/postcard';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const sceneCanvas = $<HTMLCanvasElement>('scene-canvas');
const windshieldOverlay = $<HTMLCanvasElement>('windshield-overlay');

const loadingOverlay = $<HTMLDivElement>('loading-overlay');
const loadingBarFill = $<HTMLDivElement>('loading-bar-fill');
const loadingStageEl = $<HTMLSpanElement>('loading-stage');
const loadingPercentEl = $<HTMLSpanElement>('loading-percent');

const introOverlay = $<HTMLDivElement>('intro-overlay');
const introTipEl = $<HTMLParagraphElement>('intro-tip');
const nicknameInput = $<HTMLInputElement>('nickname-input');
const startBtn = $<HTMLButtonElement>('start-btn');

const hudEl = $<HTMLDivElement>('hud');
const landmarkProgressEl = $<HTMLSpanElement>('landmark-progress');
const compassTrackEl = $<HTMLDivElement>('compass-track');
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

const steerLeftBtn = $<HTMLButtonElement>('steer-left');
const steerRightBtn = $<HTMLButtonElement>('steer-right');
const gasBtn = $<HTMLButtonElement>('gas-btn');
const brakeBtn = $<HTMLButtonElement>('brake-btn');

const joystickZone = $<HTMLDivElement>('joystick-zone');
const joystickKnob = $<HTMLDivElement>('joystick-knob');

const landmarksBtn = $<HTMLButtonElement>('landmarks-btn');
const landmarksModal = $<HTMLDivElement>('landmarks-modal');
const closeLandmarksBtn = $<HTMLButtonElement>('close-landmarks');
const landmarksListEl = $<HTMLDivElement>('landmarks-list');

const settingsModal = $<HTMLDivElement>('settings-modal');
const closeSettingsBtn = $<HTMLButtonElement>('close-settings');
const qualitySegmented = $<HTMLDivElement>('quality-segmented');
const muteToggleBtn = $<HTMLButtonElement>('mute-toggle-btn');
const resetCarBtn = $<HTMLButtonElement>('reset-car-btn');
const summonSantaBtn = $<HTMLButtonElement>('summon-santa-btn');

const postcardModal = $<HTMLDivElement>('postcard-modal');
const closePostcardBtn = $<HTMLButtonElement>('close-postcard');
const postcardImg = $<HTMLImageElement>('postcard-img');
const downloadPostcardBtn = $<HTMLButtonElement>('download-postcard-btn');
const retakePostcardBtn = $<HTMLButtonElement>('retake-postcard-btn');

const finaleModal = $<HTMLDivElement>('finale-modal');
const finalePostcardBtn = $<HTMLButtonElement>('finale-postcard-btn');
const closeFinaleBtn = $<HTMLButtonElement>('close-finale');

// 读取本地保存的昵称
const savedNick = localStorage.getItem('xmas_drive_nickname') || '';
nicknameInput.value = savedNick;

let toastTimeout = 0;
function showToast(msg: string): void {
  toastBarEl.textContent = msg;
  toastBarEl.classList.remove('hidden');
  window.clearTimeout(toastTimeout);
  toastTimeout = window.setTimeout(() => {
    toastBarEl.classList.add('hidden');
  }, 3400);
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

const engine = new ChristmasNightEngine(sceneCanvas, windshieldOverlay, {
  onHudUpdate: (hud) => renderHud(hud),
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

function syncEngineInputs(): void {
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

// ===== HUD 与罗盘渲染 =====
function renderHud(hud: HudSnapshot): void {
  landmarkProgressEl.textContent = `${hud.discoveredCount} / ${hud.totalLandmarks}`;

  const isDrive = hud.mode === 'drive';
  driveControlsEl.classList.toggle('hidden', !isDrive);
  walkControlsEl.classList.toggle('hidden', isDrive);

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

  // 区域提示横幅
  if (hud.activeZoneTitle) {
    locationBannerEl.classList.remove('hidden');
    locationTitleEl.textContent = hud.activeZoneTitle;
    locationSubEl.textContent = hud.activeZoneSub || '';
  } else {
    locationBannerEl.classList.add('hidden');
  }

  // 打卡点互动按钮
  if (hud.nearbyLandmark && !hud.nearbyLandmark.discovered) {
    interactWrapEl.classList.remove('hidden');
    interactTextEl.textContent = `✨ 点亮「${hud.nearbyLandmark.icon} ${hud.nearbyLandmark.name}」`;
  } else {
    interactWrapEl.classList.add('hidden');
  }

  renderCompass(hud);
}

function normalizeAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function renderCompass(hud: HudSnapshot): void {
  const halfSpan = Math.PI * 0.56; // 罗盘可视视场角约 200 度
  const fragments: string[] = [];
  const placedPcts: number[] = [];

  // 1) 优先排列 5 处打卡点：已钉选 > 未点亮 > 距离最近，并按最小横向间隔防重叠
  const candidates = engine.landmarks
    .map((lm) => {
      const dx = lm.x - hud.playerX;
      const dz = lm.z - hud.playerZ;
      const dist = Math.round(Math.hypot(dx, dz));
      const bearing = Math.atan2(dx, -dz);
      const diff = normalizeAngle(bearing - hud.headingRad);
      const pct = 50 + (diff / halfSpan) * 44;
      const priority =
        (engine.pinnedLandmarkId === lm.id ? 1000 : 0) +
        (lm.discovered ? 0 : 400) -
        dist;
      return { lm, dist, diff, pct, priority };
    })
    .filter((item) => Math.abs(item.diff) <= halfSpan)
    .sort((a, b) => b.priority - a.priority);

  const minGapPct = window.innerWidth <= 720 ? 22 : 18;
  for (const item of candidates) {
    if (placedPcts.some((p) => Math.abs(p - item.pct) < minGapPct)) continue;
    placedPcts.push(item.pct);
    const cls = `compass-mark landmark${item.lm.discovered ? ' done' : ''}${engine.pinnedLandmarkId === item.lm.id ? ' pinned' : ''}`;
    fragments.push(
      `<span class="${cls}" style="left:${item.pct.toFixed(1)}%">${item.lm.icon}${item.dist}m</span>`,
    );
  }

  // 2) 四个主方位（仅在不与地标重叠时显示）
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

// ===== 打卡手册列表 =====
function renderLandmarksModal(): void {
  const pos = engine.getCurrentPlayerPos();
  landmarksListEl.innerHTML = '';

  for (const lm of engine.landmarks) {
    const dist = Math.round(Math.hypot(lm.x - pos.x, lm.z - pos.z));
    const row = document.createElement('div');
    row.className = `landmark-item${lm.discovered ? ' discovered' : ''}${engine.pinnedLandmarkId === lm.id ? ' pinned' : ''}`;
    row.innerHTML = `
      <div class="landmark-meta">
        <div class="landmark-name">${lm.icon} ${lm.name}</div>
        <div class="landmark-sub">${lm.discovered ? lm.blessing : lm.subtitle}${lm.walkPreferred ? '（推荐下车步行）' : ''}</div>
      </div>
      <div class="landmark-actions">
        <button type="button" class="landmark-action-btn pin-btn">${lm.discovered ? '已点亮 ✓' : `${dist}m · 指引`}</button>
        <button type="button" class="landmark-action-btn go-btn" data-go-landmark="${lm.id}">🚗 直达</button>
      </div>
    `;
    const pinBtn = row.querySelector('.pin-btn') as HTMLButtonElement;
    const goBtn = row.querySelector('.go-btn') as HTMLButtonElement;

    pinBtn.addEventListener('click', () => {
      engine.pinLandmark(lm.id);
      landmarksModal.classList.add('hidden');
    });
    goBtn.addEventListener('click', () => {
      engine.fastTravelToLandmark(lm.id);
      landmarksModal.classList.add('hidden');
    });
    landmarksListEl.appendChild(row);
  }
}

// ===== 明信片生成与下载 =====
let latestPostcardUrl = '';
async function openPostcardModal(): Promise<void> {
  const zone = engine.getActiveZoneMeta();
  const snap = engine.getHudSnapshot();
  showToast('📸 正在冲印你的圣诞夜明信片…');
  try {
    latestPostcardUrl = await generateChristmasPostcard({
      sceneCanvas,
      locationTitle: zone.title,
      blessing: zone.blessing,
      nickname: nicknameInput.value || '',
      discoveredCount: snap.discoveredCount,
      totalLandmarks: snap.totalLandmarks,
    });
    postcardImg.src = latestPostcardUrl;
    postcardModal.classList.remove('hidden');
  } catch {
    showToast('明信片生成失败，请重试一次');
  }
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

// ===== 画布滑动/拖拽自由环顾视角 =====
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
  engine.beginLookDrag();
});

sceneCanvas.addEventListener('pointermove', (e) => {
  if (e.pointerId !== lookPointerId) return;
  const dx = e.clientX - lastLookX;
  const dy = e.clientY - lastLookY;
  lastLookX = e.clientX;
  lastLookY = e.clientY;
  engine.applyLookDelta(dx, dy);
});

const endLook = (e: PointerEvent) => {
  if (e.pointerId !== lookPointerId) return;
  lookPointerId = null;
  engine.endLookDrag();
};
sceneCanvas.addEventListener('pointerup', endLook);
sceneCanvas.addEventListener('pointercancel', endLook);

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
postcardBtn.addEventListener('click', () => void openPostcardModal());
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

interactBtn.addEventListener('click', () => {
  engine.interactWithNearbyLandmark();
});

landmarksBtn.addEventListener('click', () => {
  renderLandmarksModal();
  landmarksModal.classList.remove('hidden');
});
closeLandmarksBtn.addEventListener('click', () => landmarksModal.classList.add('hidden'));

settingsBtn.addEventListener('click', () => {
  syncQualityButtons(engine.quality);
  settingsModal.classList.remove('hidden');
});
closeSettingsBtn.addEventListener('click', () => settingsModal.classList.add('hidden'));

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
    showToast(q === 'smooth' ? '⚡ 已切换至流畅模式（省电稳帧，保留 PBR 材质）' : '🎬 已切换至电影画质（开启 HDR 辉光与实时阴影）');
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

closePostcardBtn.addEventListener('click', () => postcardModal.classList.add('hidden'));
retakePostcardBtn.addEventListener('click', () => postcardModal.classList.add('hidden'));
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
  void openPostcardModal();
});

// 点击遮罩空白关闭弹窗
[landmarksModal, settingsModal, postcardModal, finaleModal].forEach((modal) => {
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.classList.add('hidden');
  });
});

// ===== 桌面端完整键盘快捷键支持 =====
window.addEventListener('keydown', (e) => {
  if (document.activeElement === nicknameInput) return;
  const code = e.code;

  if (code === 'KeyW' || code === 'ArrowUp') keyState.up = true;
  if (code === 'KeyS' || code === 'ArrowDown') keyState.down = true;
  if (code === 'KeyA' || code === 'ArrowLeft') keyState.left = true;
  if (code === 'KeyD' || code === 'ArrowRight') keyState.right = true;
  if (code === 'ShiftLeft' || code === 'ShiftRight') keyState.shift = true;
  syncEngineInputs();

  if (!engine.started) return;
  if (e.repeat) return;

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
  } else if (code === 'KeyP') {
    void openPostcardModal();
  } else if (code === 'Space') {
    if (!interactWrapEl.classList.contains('hidden')) {
      e.preventDefault();
      engine.interactWithNearbyLandmark();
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
