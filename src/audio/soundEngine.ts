import type { RadioChannel, SurfaceType } from '../types';

export const RADIO_LABELS: Record<RadioChannel, string> = {
  0: '八音盒',
  1: '雪夜Lo-Fi',
  2: '圣诞颂歌',
  3: '已关闭',
};

export const RADIO_FULL_NAMES: Record<RadioChannel, string> = {
  0: 'FM 12.24 八音盒',
  1: 'FM 88.5 雪夜Lo-Fi',
  2: 'FM 96.0 圣诞颂歌',
  3: 'RADIO OFF',
};

// 音高频率辅助
function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

// 频道 0：Silent Night（温柔圣诞八音盒）
const SILENT_NIGHT_NOTES: [number, number][] = [
  [67, 1.5], [69, 0.5], [67, 1.0], [64, 3.0],
  [67, 1.5], [69, 0.5], [67, 1.0], [64, 3.0],
  [74, 2.0], [74, 1.0], [71, 3.0],
  [72, 2.0], [72, 1.0], [67, 3.0],
  [69, 2.0], [69, 1.0], [72, 1.5], [71, 0.5], [69, 1.0],
  [67, 1.5], [69, 0.5], [67, 1.0], [64, 3.0],
  [74, 2.0], [74, 1.0], [77, 1.5], [74, 0.5], [71, 1.0],
  [72, 3.0], [76, 3.0],
  [72, 1.5], [67, 0.5], [64, 1.0], [67, 1.5], [65, 0.5], [62, 1.0],
  [60, 4.0],
];

// 频道 2：Jingle Bells 温暖钟琴旋律
const JINGLE_BELLS_NOTES: [number, number][] = [
  [64, 1], [64, 1], [64, 2],
  [64, 1], [64, 1], [64, 2],
  [64, 1], [67, 1], [60, 1.5], [62, 0.5], [64, 4],
  [65, 1], [65, 1], [65, 1.5], [65, 0.5],
  [65, 1], [64, 1], [64, 1], [64, 0.5], [64, 0.5],
  [64, 1], [62, 1], [62, 1], [64, 1], [62, 2], [67, 2],
  [64, 1], [64, 1], [64, 2],
  [64, 1], [64, 1], [64, 2],
  [64, 1], [67, 1], [60, 1.5], [62, 0.5], [64, 4],
  [65, 1], [65, 1], [65, 1.5], [65, 0.5],
  [65, 1], [64, 1], [64, 1], [64, 0.5], [64, 0.5],
  [67, 1], [67, 1], [65, 1], [62, 1], [60, 4],
];

// 频道 1：雪夜 Lo-Fi 爵士暖和弦进行（Cmaj9 - Am9 - Fmaj9 - G13）
const LOFI_CHORDS: number[][] = [
  [48, 55, 59, 62, 64],
  [45, 52, 55, 59, 64],
  [41, 48, 52, 57, 60],
  [43, 50, 53, 57, 62],
];

// 篝火原声尼龙弦吉他指弹分解和弦（Cadd9 - G/B - Am7 - Fmaj7）
const CAMPFIRE_GUITAR_ARPEGGIO: number[][] = [
  [48, 55, 62, 55, 64, 62, 60, 55], // Cadd9
  [47, 55, 62, 55, 67, 62, 59, 55], // G/B
  [45, 52, 60, 55, 64, 60, 55, 52], // Am7
  [41, 53, 60, 57, 64, 60, 57, 53], // Fmaj7
];

export class SoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private windGain: GainNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private engineOsc: OscillatorNode | null = null;
  private engineSubOsc: OscillatorNode | null = null;
  private engineGain: GainNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private radioGain: GainNode | null = null;
  private campfireGuitarGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  muted = false;
  radioChannel: RadioChannel = 0;

  private musicTimer = 0;
  private noteIndex = 0;
  private crackleTimer = 0;
  private campfireAcousticActive = false;
  private campfireGuitarMix = 0;
  private guitarTimer = 0;
  private guitarStep = 0;
  private unlocked = false;

  unlock(): void {
    if (this.unlocked && this.ctx) {
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      return;
    }

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    this.ctx = ctx;

    const master = ctx.createGain();
    master.gain.value = this.muted ? 0 : 0.72;
    master.connect(ctx.destination);
    this.masterGain = master;

    // 预生成 2 秒柔和白噪缓冲（供风声、踩雪、篝火、雨刮、烟花复用）
    const sr = ctx.sampleRate;
    const buf = ctx.createBuffer(1, sr * 2, sr);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    this.noiseBuffer = buf;

    // 1) 持续雪夜微风
    const windSrc = ctx.createBufferSource();
    windSrc.buffer = buf;
    windSrc.loop = true;
    const windFilter = ctx.createBiquadFilter();
    windFilter.type = 'bandpass';
    windFilter.frequency.value = 340;
    windFilter.Q.value = 1.6;
    const windGain = ctx.createGain();
    windGain.gain.value = 0.045;
    windSrc.connect(windFilter);
    windFilter.connect(windGain);
    windGain.connect(master);
    windSrc.start();
    this.windFilter = windFilter;
    this.windGain = windGain;

    // 2) 柔和低沉汽车引擎声
    const engineFilter = ctx.createBiquadFilter();
    engineFilter.type = 'lowpass';
    engineFilter.frequency.value = 140;
    const engineGain = ctx.createGain();
    engineGain.gain.value = 0.03;

    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = 46;
    const subOsc = ctx.createOscillator();
    subOsc.type = 'triangle';
    subOsc.frequency.value = 23;

    osc.connect(engineFilter);
    subOsc.connect(engineFilter);
    engineFilter.connect(engineGain);
    engineGain.connect(master);
    osc.start();
    subOsc.start();
    this.engineOsc = osc;
    this.engineSubOsc = subOsc;
    this.engineFilter = engineFilter;
    this.engineGain = engineGain;

    // 3) 车载电台通道总增益
    const radioGain = ctx.createGain();
    radioGain.gain.value = 0.24;
    radioGain.connect(master);
    this.radioGain = radioGain;

    // 4) 篝火原声指弹吉他独立通道（坐下烤火时温柔淡入）
    const campfireGuitarGain = ctx.createGain();
    campfireGuitarGain.gain.value = 0.0001;
    campfireGuitarGain.connect(master);
    this.campfireGuitarGain = campfireGuitarGain;

    this.unlocked = true;
    if (ctx.state === 'suspended') {
      void ctx.resume();
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(muted ? 0 : 0.72, this.ctx.currentTime, 0.06);
    }
  }

  cycleRadio(): RadioChannel {
    this.radioChannel = ((this.radioChannel + 1) % 4) as RadioChannel;
    this.noteIndex = 0;
    this.musicTimer = 0.15;
    this.playClick();
    return this.radioChannel;
  }

  update(
    dt: number,
    speedKmh: number,
    isDriving: boolean,
    inCabin: boolean,
    distToCar: number,
    fireProximity: number, // 0..1，靠近篝火或壁炉
    snowIntensity: number,
  ): void {
    if (!this.ctx || !this.unlocked || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;

    // 引擎声随速度平滑变化；下车后离车越远越轻
    if (this.engineOsc && this.engineSubOsc && this.engineGain && this.engineFilter) {
      const speedNorm = Math.min(1, Math.abs(speedKmh) / 68);
      const targetFreq = 44 + speedNorm * 68;
      this.engineOsc.frequency.setTargetAtTime(targetFreq, now, 0.08);
      this.engineSubOsc.frequency.setTargetAtTime(targetFreq * 0.5, now, 0.08);
      this.engineFilter.frequency.setTargetAtTime(isDriving ? 130 + speedNorm * 220 : 105, now, 0.1);

      const distAtten = isDriving ? 1 : Math.max(0, 1 - distToCar / 26) * 0.48;
      const targetVol = (0.022 + speedNorm * 0.036) * distAtten * (inCabin ? 0.15 : 1);
      this.engineGain.gain.setTargetAtTime(targetVol, now, 0.1);
    }

    // 雪夜风声（室内自动闷化减弱，大雪时略增）
    if (this.windGain && this.windFilter) {
      const baseWind = (0.028 + snowIntensity * 0.045) * (isDriving ? 0.75 : 1.0);
      const vol = inCabin ? baseWind * 0.25 : baseWind;
      const freq = inCabin ? 180 : 320 + Math.abs(speedKmh) * 6;
      this.windGain.gain.setTargetAtTime(vol, now, 0.18);
      this.windFilter.frequency.setTargetAtTime(freq, now, 0.18);
    }

    // 车载电台（在车里最清晰，走进暖炉木屋时柔和播放屋内八音盒，坐下听篝火吉他时柔和避让）
    if (this.radioGain) {
      let targetRadio = 0;
      if (this.radioChannel !== 3) {
        if (isDriving) targetRadio = 0.22;
        else if (inCabin) targetRadio = 0.16;
        else targetRadio = Math.max(0.05, 0.14 * (1 - Math.min(1, distToCar / 45)));
        if (this.campfireAcousticActive) {
          targetRadio *= 0.18;
        }
      }
      this.radioGain.gain.setTargetAtTime(targetRadio, now, 0.25);
    }

    // 篝火指弹原声吉他平滑交叉淡入淡出与步进
    const guitarTarget = this.campfireAcousticActive ? 1 : 0;
    this.campfireGuitarMix += (guitarTarget - this.campfireGuitarMix) * Math.min(1, dt * 2.2);
    if (this.campfireGuitarGain) {
      const targetVol = this.campfireAcousticActive ? 0.30 : 0.0001;
      this.campfireGuitarGain.gain.setTargetAtTime(targetVol, now, this.campfireAcousticActive ? 0.55 : 0.42);
    }
    if (this.campfireAcousticActive || this.campfireGuitarMix > 0.03) {
      this.guitarTimer -= dt;
      if (this.guitarTimer <= 0) {
        this.playNextCampfireGuitarNote();
      }
    }

    // 电台音序步进
    if (this.radioChannel !== 3) {
      this.musicTimer -= dt;
      if (this.musicTimer <= 0) {
        this.playNextMusicStep();
      }
    }

    // 靠近篝火或暖炉壁炉时，柔和随机柴火噼啪声
    if (fireProximity > 0.06) {
      this.crackleTimer -= dt;
      if (this.crackleTimer <= 0) {
        this.crackleTimer = 0.07 + Math.random() * 0.24;
        this.playFireCrackle(fireProximity);
      }
    }
  }

  private playNextMusicStep(): void {
    if (!this.ctx || !this.radioGain) return;
    const now = this.ctx.currentTime;

    if (this.radioChannel === 0) {
      // 八音盒：柔和清脆正弦+泛音
      const [midi, beats] = SILENT_NIGHT_NOTES[this.noteIndex % SILENT_NIGHT_NOTES.length];
      this.noteIndex++;
      const dur = beats * 0.44;
      this.musicTimer = dur;
      this.triggerBellNote(midiToFreq(midi), now, dur * 1.4, 0.22);
      // 柔和低八度伴奏
      if (this.noteIndex % 3 === 1) {
        this.triggerSoftPad(midiToFreq(midi - 12), now, dur * 2.2, 0.08);
      }
    } else if (this.radioChannel === 1) {
      // 雪夜 Lo-Fi：暖 Rhodes 和弦慢摇
      const chord = LOFI_CHORDS[this.noteIndex % LOFI_CHORDS.length];
      this.noteIndex++;
      const dur = 2.6;
      this.musicTimer = dur;
      chord.forEach((m, idx) => {
        this.triggerSoftPad(midiToFreq(m), now + idx * 0.045, dur * 0.95, 0.075);
      });
      // 轻轻一点高音装饰音
      const topMidi = chord[chord.length - 1] + 12;
      this.triggerBellNote(midiToFreq(topMidi), now + 1.15, 0.9, 0.07);
    } else if (this.radioChannel === 2) {
      // 圣诞颂歌：欢快温暖钟琴
      const [midi, beats] = JINGLE_BELLS_NOTES[this.noteIndex % JINGLE_BELLS_NOTES.length];
      this.noteIndex++;
      const dur = beats * 0.28;
      this.musicTimer = dur;
      this.triggerBellNote(midiToFreq(midi), now, dur * 1.35, 0.19);
      if (this.noteIndex % 4 === 1) {
        this.triggerSoftPad(midiToFreq(midi - 12), now, dur * 2.0, 0.07);
      }
    }
  }

  private triggerBellNote(freq: number, time: number, dur: number, vol: number): void {
    if (!this.ctx || !this.radioGain) return;
    const osc = this.ctx.createOscillator();
    const overtone = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, time);
    overtone.type = 'triangle';
    overtone.frequency.setValueAtTime(freq * 2, time);

    const overGain = this.ctx.createGain();
    overGain.gain.value = 0.16;

    gain.gain.setValueAtTime(0.0001, time);
    gain.gain.linearRampToValueAtTime(vol, time + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0008, time + dur);

    osc.connect(gain);
    overtone.connect(overGain);
    overGain.connect(gain);
    gain.connect(this.radioGain);

    osc.start(time);
    overtone.start(time);
    osc.stop(time + dur + 0.05);
    overtone.stop(time + dur + 0.05);
  }

  private triggerSoftPad(freq: number, time: number, dur: number, vol: number): void {
    if (!this.ctx || !this.radioGain) return;
    const osc = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, time);
    filter.type = 'lowpass';
    filter.frequency.value = 680;

    gain.gain.setValueAtTime(0.0001, time);
    gain.gain.linearRampToValueAtTime(vol, time + 0.18);
    gain.gain.exponentialRampToValueAtTime(0.0008, time + dur);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.radioGain);
    osc.start(time);
    osc.stop(time + dur + 0.05);
  }

  private playFireCrackle(intensity: number): void {
    if (!this.ctx || !this.masterGain || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 1800 + Math.random() * 2400;
    filter.Q.value = 3.2;

    const gain = this.ctx.createGain();
    const vol = (0.04 + Math.random() * 0.08) * intensity;
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.035 + Math.random() * 0.035);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.masterGain);
    src.start(now, Math.random() * 1.5, 0.08);
  }

  playFootstep(surface: SurfaceType): void {
    if (!this.ctx || !this.masterGain || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;

    if (surface === 'wood') {
      // 栈桥/木屋地板：温润木板闷敲声
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(145 + Math.random() * 35, now);
      osc.frequency.exponentialRampToValueAtTime(62, now + 0.075);
      gain.gain.setValueAtTime(0.14, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.085);
      osc.connect(gain);
      gain.connect(this.masterGain);
      osc.start(now);
      osc.stop(now + 0.1);
    } else {
      // 雪地/冰面：细腻咯吱踩雪声
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const filter = this.ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = surface === 'ice' ? 2400 : 1250 + Math.random() * 380;
      filter.Q.value = 1.4;
      const gain = this.ctx.createGain();
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.11, now + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.15);

      src.connect(filter);
      filter.connect(gain);
      gain.connect(this.masterGain);
      src.start(now, Math.random() * 1.4, 0.18);
    }
  }

  playHorn(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    // 复古双音汽车喇叭
    for (const freq of [392, 493.88]) {
      const osc = this.ctx.createOscillator();
      const filter = this.ctx.createBiquadFilter();
      const gain = this.ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(freq, now);
      filter.type = 'lowpass';
      filter.frequency.value = 1100;
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.11, now + 0.03);
      gain.gain.setValueAtTime(0.11, now + 0.24);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.36);
      osc.connect(filter);
      filter.connect(gain);
      gain.connect(this.masterGain);
      osc.start(now);
      osc.stop(now + 0.4);
    }
  }

  playWiperSweep(): void {
    if (!this.ctx || !this.masterGain || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(620, now);
    filter.frequency.linearRampToValueAtTime(420, now + 0.22);
    filter.Q.value = 2.5;
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.035, now + 0.08);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.masterGain);
    src.start(now, Math.random(), 0.26);
  }

  playCarDoor(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(115, now);
    osc.frequency.exponentialRampToValueAtTime(38, now + 0.14);
    gain.gain.setValueAtTime(0.24, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.18);
  }

  playClick(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(720, now);
    gain.gain.setValueAtTime(0.06, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.045);
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.05);
  }

  playLandmarkChime(isFinal = false): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const notes = isFinal ? [60, 64, 67, 72, 76, 79, 84] : [64, 67, 71, 76];
    notes.forEach((m, idx) => {
      const osc = this.ctx!.createOscillator();
      const gain = this.ctx!.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(midiToFreq(m), now + idx * 0.09);
      gain.gain.setValueAtTime(0.001, now + idx * 0.09);
      gain.gain.linearRampToValueAtTime(0.15, now + idx * 0.09 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.09 + 1.15);
      osc.connect(gain);
      gain.connect(this.masterGain!);
      osc.start(now + idx * 0.09);
      osc.stop(now + idx * 0.09 + 1.2);
    });
  }

  playFireworkBurst(dist: number): void {
    if (!this.ctx || !this.masterGain || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    const atten = Math.max(0.18, 1 - dist / 140);
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(920, now);
    filter.frequency.exponentialRampToValueAtTime(160, now + 0.75);
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.28 * atten, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.85);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.masterGain);
    src.start(now, Math.random() * 0.8, 0.9);
  }

  playSantaBells(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    // 一串清脆雪橇摇铃
    for (let i = 0; i < 8; i++) {
      const t = now + i * 0.16;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(2200 + (i % 3) * 360, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.055, t + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.22);
      osc.connect(gain);
      gain.connect(this.masterGain);
      osc.start(t);
      osc.stop(t + 0.24);
    }
  }

  /**
   * 00:00 午夜教堂青铜大钟：经典非谐波教堂钟泛音列（1.0, 2.0, 2.4, 3.0, 4.2）+ 雪谷温暖低通衰减
   */
  playChurchBell(chimes = 4): void {
    if (!this.ctx || !this.masterGain) return;
    const ctx = this.ctx;
    const master = this.masterGain;
    const now = ctx.currentTime;
    const count = Math.max(1, Math.min(12, Math.round(chimes)));

    const fundamental = 196.0; // G3 — 醇厚浑厚且手机/笔记本扬声器均清晰饱满
    const partials: Array<{ ratio: number; amp: number; decay: number; type: OscillatorType; detuneHz?: number }> = [
      { ratio: 1.0, amp: 0.20, decay: 4.6, type: 'sine' },
      { ratio: 2.0, amp: 0.145, decay: 3.8, type: 'sine', detuneHz: 0.42 },
      { ratio: 2.4, amp: 0.095, decay: 3.1, type: 'sine' },
      { ratio: 3.0, amp: 0.062, decay: 2.3, type: 'sine' },
      { ratio: 4.2, amp: 0.042, decay: 1.45, type: 'triangle' },
    ];

    for (let c = 0; c < count; c++) {
      const strikeTime = now + c * 2.15;
      const bellFilter = ctx.createBiquadFilter();
      bellFilter.type = 'lowpass';
      bellFilter.frequency.setValueAtTime(2200, strikeTime);
      bellFilter.frequency.exponentialRampToValueAtTime(580, strikeTime + 3.4);
      bellFilter.Q.value = 0.7;

      const bellBus = ctx.createGain();
      const chimeScale = c === count - 1 ? 1.06 : 0.94 + (c % 2) * 0.06;
      bellBus.gain.setValueAtTime(chimeScale, strikeTime);
      bellFilter.connect(bellBus);
      bellBus.connect(master);

      for (const p of partials) {
        const osc = ctx.createOscillator();
        const pGain = ctx.createGain();
        osc.type = p.type;
        osc.frequency.setValueAtTime(fundamental * p.ratio + (p.detuneHz ?? 0), strikeTime);

        pGain.gain.setValueAtTime(0.0001, strikeTime);
        pGain.gain.linearRampToValueAtTime(p.amp, strikeTime + 0.014);
        pGain.gain.exponentialRampToValueAtTime(0.0006, strikeTime + p.decay);

        osc.connect(pGain);
        pGain.connect(bellFilter);
        osc.start(strikeTime);
        osc.stop(strikeTime + p.decay + 0.08);
      }

      // 柔和的青铜钟锤敲击瞬间泛音
      if (this.noiseBuffer) {
        const clapper = ctx.createBufferSource();
        clapper.buffer = this.noiseBuffer;
        const cFilter = ctx.createBiquadFilter();
        cFilter.type = 'bandpass';
        cFilter.frequency.setValueAtTime(1550, strikeTime);
        cFilter.Q.value = 2.4;
        const cGain = ctx.createGain();
        cGain.gain.setValueAtTime(0.0001, strikeTime);
        cGain.gain.linearRampToValueAtTime(0.032, strikeTime + 0.006);
        cGain.gain.exponentialRampToValueAtTime(0.0005, strikeTime + 0.048);
        clapper.connect(cFilter);
        cFilter.connect(cGain);
        cGain.connect(bellBus);
        clapper.start(strikeTime, Math.random() * 1.2, 0.06);
      }
    }
  }

  /**
   * 领取/送达圣诞礼物时的欢快雪橇铃 + 钢片琴温暖和弦
   */
  playGiftChime(): void {
    if (!this.ctx || !this.masterGain) return;
    const ctx = this.ctx;
    const master = this.masterGain;
    const now = ctx.currentTime;

    // 1) 钢片琴上行大九和弦（C5 - E5 - G5 - B5 - D6）
    const notes = [72, 76, 79, 83, 86];
    notes.forEach((midi, idx) => {
      const t = now + idx * 0.062;
      const freq = midiToFreq(midi);
      const osc = ctx.createOscillator();
      const over = ctx.createOscillator();
      const gain = ctx.createGain();
      const overGain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);
      over.type = 'sine';
      over.frequency.setValueAtTime(freq * 2.0, t);
      overGain.gain.value = 0.22;

      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.115, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0007, t + 0.82);

      osc.connect(gain);
      over.connect(overGain);
      overGain.connect(gain);
      gain.connect(master);

      osc.start(t);
      over.start(t);
      osc.stop(t + 0.88);
      over.stop(t + 0.88);
    });

    // 2) 清脆雪橇摇铃点缀
    for (let i = 0; i < 4; i++) {
      const t = now + 0.03 + i * 0.075;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(3100 + (i % 3) * 420, t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.038, t + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0006, t + 0.16);
      osc.connect(gain);
      gain.connect(master);
      osc.start(t);
      osc.stop(t + 0.18);
    }
  }

  /**
   * 丢雪球时的轻快破风呼啸声
   */
  playSnowballThrow(): void {
    if (!this.ctx || !this.masterGain || !this.noiseBuffer) return;
    const ctx = this.ctx;
    const master = this.masterGain;
    const now = ctx.currentTime;

    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(480, now);
    filter.frequency.exponentialRampToValueAtTime(1480, now + 0.075);
    filter.frequency.exponentialRampToValueAtTime(360, now + 0.20);
    filter.Q.value = 1.7;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.16, now + 0.045);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.21);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(master);
    src.start(now, Math.random() * 1.3, 0.24);

    // 极轻挥臂空气滑音
    const whip = ctx.createOscillator();
    const wGain = ctx.createGain();
    whip.type = 'sine';
    whip.frequency.setValueAtTime(250, now);
    whip.frequency.exponentialRampToValueAtTime(105, now + 0.14);
    wGain.gain.setValueAtTime(0.0001, now);
    wGain.gain.linearRampToValueAtTime(0.04, now + 0.025);
    wGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.15);
    whip.connect(wGain);
    wGain.connect(master);
    whip.start(now);
    whip.stop(now + 0.17);
  }

  /**
   * 雪球落地/击中时的松软蓬雪闷扑声
   */
  playSnowballHit(): void {
    if (!this.ctx || !this.masterGain || !this.noiseBuffer) return;
    const ctx = this.ctx;
    const master = this.masterGain;
    const now = ctx.currentTime;

    // 1) 蓬松低沉雪团闷响
    const osc = ctx.createOscillator();
    const lpf = ctx.createBiquadFilter();
    const tGain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(118, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + 0.11);
    lpf.type = 'lowpass';
    lpf.frequency.value = 260;
    tGain.gain.setValueAtTime(0.15, now);
    tGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.12);
    osc.connect(lpf);
    lpf.connect(tGain);
    tGain.connect(master);
    osc.start(now);
    osc.stop(now + 0.14);

    // 2) 细雪粉尘散开噗声
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(960, now);
    filter.frequency.exponentialRampToValueAtTime(420, now + 0.16);
    filter.Q.value = 1.1;
    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.0001, now);
    nGain.gain.linearRampToValueAtTime(0.14, now + 0.015);
    nGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.18);
    src.connect(filter);
    filter.connect(nGain);
    nGain.connect(master);
    src.start(now, Math.random() * 1.2, 0.21);
  }

  /**
   * 堆雪人 / 印雪天使时的清爽压雪咯吱声 + 冬夜温暖微光和弦
   */
  playSnowBuild(): void {
    if (!this.ctx || !this.masterGain) return;
    const ctx = this.ctx;
    const master = this.masterGain;
    const now = ctx.currentTime;

    // 1) 两段清脆拍雪/压雪声
    if (this.noiseBuffer) {
      [0, 0.11].forEach((offset, i) => {
        const t = now + offset;
        const src = ctx.createBufferSource();
        src.buffer = this.noiseBuffer!;
        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.setValueAtTime(i === 0 ? 1480 : 1920, t);
        filter.Q.value = 1.6;
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.linearRampToValueAtTime(0.125, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.125);
        src.connect(filter);
        filter.connect(gain);
        gain.connect(master);
        src.start(t, Math.random() * 1.2, 0.15);
      });
    }

    // 2) 温暖闪烁风铃音（G5 - B5 - D6 - G6）
    const sparkleNotes = [79, 83, 86, 91];
    sparkleNotes.forEach((midi, idx) => {
      const t = now + 0.14 + idx * 0.055;
      const freq = midiToFreq(midi);
      const osc = ctx.createOscillator();
      const over = ctx.createOscillator();
      const overGain = ctx.createGain();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);
      over.type = 'sine';
      over.frequency.setValueAtTime(freq * 2.0, t);
      overGain.gain.value = 0.18;

      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.088, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0006, t + 0.68);

      osc.connect(gain);
      over.connect(overGain);
      overGain.connect(gain);
      gain.connect(master);
      osc.start(t);
      over.start(t);
      osc.stop(t + 0.72);
      over.stop(t + 0.72);
    });
  }

  /**
   * 拍照模式清脆机械双帘相机快门声
   */
  playShutterClick(): void {
    if (!this.ctx || !this.masterGain) return;
    const ctx = this.ctx;
    const master = this.masterGain;
    const now = ctx.currentTime;

    const triggerStage = (t: number, noiseFreq: number, bodyStart: number, bodyEnd: number, vol: number): void => {
      if (this.noiseBuffer) {
        const src = ctx.createBufferSource();
        src.buffer = this.noiseBuffer;
        const filter = ctx.createBiquadFilter();
        filter.type = 'highpass';
        filter.frequency.setValueAtTime(noiseFreq, t);
        const nGain = ctx.createGain();
        nGain.gain.setValueAtTime(0.0001, t);
        nGain.gain.linearRampToValueAtTime(vol, t + 0.0025);
        nGain.gain.exponentialRampToValueAtTime(0.0006, t + 0.022);
        src.connect(filter);
        filter.connect(nGain);
        nGain.connect(master);
        src.start(t, Math.random() * 1.4, 0.03);
      }

      const body = ctx.createOscillator();
      const bGain = ctx.createGain();
      body.type = 'triangle';
      body.frequency.setValueAtTime(bodyStart, t);
      body.frequency.exponentialRampToValueAtTime(bodyEnd, t + 0.018);
      bGain.gain.setValueAtTime(0.0001, t);
      bGain.gain.linearRampToValueAtTime(vol * 0.58, t + 0.002);
      bGain.gain.exponentialRampToValueAtTime(0.0006, t + 0.022);
      body.connect(bGain);
      bGain.connect(master);
      body.start(t);
      body.stop(t + 0.028);
    };

    // 前帘开启 + 55ms 后帘复位
    triggerStage(now, 3100, 1420, 380, 0.19);
    triggerStage(now + 0.055, 2200, 880, 260, 0.135);
  }

  /**
   * 坐下烤火时切换篝火原声指弹吉他模式（柔和交叉淡入/淡出）
   */
  setCampfireAcousticMode(active: boolean): void {
    if (active && !this.campfireAcousticActive) {
      this.guitarTimer = 0.12;
      this.guitarStep = 0;
    }
    this.campfireAcousticActive = active;
    if (this.ctx && this.campfireGuitarGain) {
      const now = this.ctx.currentTime;
      this.campfireGuitarGain.gain.setTargetAtTime(
        active ? 0.30 : 0.0001,
        now,
        active ? 0.55 : 0.42,
      );
    }
  }

  private playNextCampfireGuitarNote(): void {
    if (!this.ctx || !this.campfireGuitarGain) return;
    const now = this.ctx.currentTime;
    const barIdx = Math.floor(this.guitarStep / 8) % CAMPFIRE_GUITAR_ARPEGGIO.length;
    const beatIdx = this.guitarStep % 8;
    const midi = CAMPFIRE_GUITAR_ARPEGGIO[barIdx][beatIdx];
    this.guitarStep = (this.guitarStep + 1) % (CAMPFIRE_GUITAR_ARPEGGIO.length * 8);

    // 轻柔微呼吸感指弹节拍（~88 BPM 八分音符）
    const isBass = beatIdx === 0;
    const isAccent = beatIdx === 4;
    this.guitarTimer = beatIdx === 7 ? 0.37 : 0.335;

    const freq = midiToFreq(midi);
    const dur = isBass ? 2.35 : isAccent ? 1.85 : 1.45;
    const vol = isBass ? 0.24 : isAccent ? 0.19 : 0.145;
    this.triggerAcousticGuitarPluck(freq, now, dur, vol);
  }

  private triggerAcousticGuitarPluck(freq: number, time: number, dur: number, vol: number): void {
    if (!this.ctx || !this.campfireGuitarGain) return;
    const ctx = this.ctx;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    const startCut = Math.min(2800, Math.max(700, freq * 5.2));
    const endCut = Math.max(320, freq * 1.45);
    filter.frequency.setValueAtTime(startCut, time);
    filter.frequency.exponentialRampToValueAtTime(endCut, time + 0.48);
    filter.Q.value = 0.85;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, time);
    env.gain.linearRampToValueAtTime(vol, time + 0.007);
    env.gain.exponentialRampToValueAtTime(vol * 0.42, time + 0.24);
    env.gain.exponentialRampToValueAtTime(0.0006, time + dur);

    // 温暖尼龙弦基频 + 二/三次泛音
    const osc1 = ctx.createOscillator();
    osc1.type = 'triangle';
    osc1.frequency.setValueAtTime(freq, time);

    const osc2 = ctx.createOscillator();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(freq * 2.0, time);
    const g2 = ctx.createGain();
    g2.gain.value = 0.28;

    const osc3 = ctx.createOscillator();
    osc3.type = 'sine';
    osc3.frequency.setValueAtTime(freq * 3.0, time);
    const g3 = ctx.createGain();
    g3.gain.value = 0.09;

    osc1.connect(filter);
    osc2.connect(g2);
    g2.connect(filter);
    osc3.connect(g3);
    g3.connect(filter);
    filter.connect(env);
    env.connect(this.campfireGuitarGain);

    osc1.start(time);
    osc2.start(time);
    osc3.start(time);
    osc1.stop(time + dur + 0.06);
    osc2.stop(time + dur + 0.06);
    osc3.stop(time + dur + 0.06);

    // 极细腻指腹拨弦瞬态
    if (this.noiseBuffer) {
      const pluck = ctx.createBufferSource();
      pluck.buffer = this.noiseBuffer;
      const pFilter = ctx.createBiquadFilter();
      pFilter.type = 'bandpass';
      pFilter.frequency.setValueAtTime(1750, time);
      pFilter.Q.value = 1.8;
      const pGain = ctx.createGain();
      pGain.gain.setValueAtTime(0.0001, time);
      pGain.gain.linearRampToValueAtTime(0.016, time + 0.003);
      pGain.gain.exponentialRampToValueAtTime(0.0004, time + 0.018);
      pluck.connect(pFilter);
      pFilter.connect(pGain);
      pGain.connect(this.campfireGuitarGain);
      pluck.start(time, Math.random() * 1.4, 0.025);
    }
  }

  /**
   * 拆开神秘圣诞礼盒时的欢庆序曲：
   * 丝带弹开脆响 + 钢片琴/竖琴星光上行琶音（C5-E5-G5-B5-C6-E6-G6）+ 温暖柔和八音盒大九和弦
   */
  playGiftUnboxFanfare(): void {
    if (!this.ctx || !this.masterGain) return;
    const ctx = this.ctx;
    const master = this.masterGain;
    const now = ctx.currentTime;

    // 1) 明亮欢快的丝带弹开噪声爆点 + 盒盖轻脆“啵”声
    if (this.noiseBuffer) {
      const ribbon = ctx.createBufferSource();
      ribbon.buffer = this.noiseBuffer;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1600, now);
      filter.frequency.exponentialRampToValueAtTime(4200, now + 0.09);
      filter.Q.value = 1.8;

      const rGain = ctx.createGain();
      rGain.gain.setValueAtTime(0.0001, now);
      rGain.gain.linearRampToValueAtTime(0.18, now + 0.006);
      rGain.gain.exponentialRampToValueAtTime(0.0006, now + 0.14);

      ribbon.connect(filter);
      filter.connect(rGain);
      rGain.connect(master);
      ribbon.start(now, Math.random() * 1.2, 0.16);
    }

    const pop = ctx.createOscillator();
    const popGain = ctx.createGain();
    pop.type = 'sine';
    pop.frequency.setValueAtTime(220, now + 0.015);
    pop.frequency.exponentialRampToValueAtTime(640, now + 0.06);
    popGain.gain.setValueAtTime(0.0001, now + 0.015);
    popGain.gain.linearRampToValueAtTime(0.11, now + 0.022);
    popGain.gain.exponentialRampToValueAtTime(0.0006, now + 0.088);
    pop.connect(popGain);
    popGain.connect(master);
    pop.start(now + 0.015);
    pop.stop(now + 0.1);

    // 2) 晶莹上行钢片琴/竖琴琶音（C5-E5-G5-B5-C6-E6-G6）
    const arpNotes = [72, 76, 79, 83, 84, 88, 91];
    arpNotes.forEach((midi, idx) => {
      const t = now + 0.07 + idx * 0.068;
      const isPeak = idx === arpNotes.length - 1;
      const freq = midiToFreq(midi);
      const dur = isPeak ? 1.35 : 0.92;
      const amp = isPeak ? 0.13 : 0.105;

      const osc = ctx.createOscillator();
      const over2 = ctx.createOscillator();
      const over3 = ctx.createOscillator();
      const g2 = ctx.createGain();
      const g3 = ctx.createGain();
      const env = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);
      over2.type = 'sine';
      over2.frequency.setValueAtTime(freq * 2.0, t);
      g2.gain.value = 0.24;

      over3.type = 'triangle';
      over3.frequency.setValueAtTime(freq * 3.0, t);
      g3.gain.setValueAtTime(0.08, t);
      g3.gain.exponentialRampToValueAtTime(0.0005, t + 0.22);

      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(amp, t + 0.008);
      env.gain.exponentialRampToValueAtTime(0.0006, t + dur);

      osc.connect(env);
      over2.connect(g2);
      g2.connect(env);
      over3.connect(g3);
      g3.connect(env);
      env.connect(master);

      osc.start(t);
      over2.start(t);
      over3.start(t);
      osc.stop(t + dur + 0.05);
      over2.stop(t + dur + 0.05);
      over3.stop(t + 0.26);
    });

    // 3) 温暖柔和八音盒大九和弦（Cmaj9：C4-E4-G4-B4-D5）
    const chordStart = now + 0.56;
    const chordFilter = ctx.createBiquadFilter();
    chordFilter.type = 'lowpass';
    chordFilter.frequency.setValueAtTime(1450, chordStart);
    chordFilter.frequency.exponentialRampToValueAtTime(660, chordStart + 1.55);
    chordFilter.Q.value = 0.7;
    chordFilter.connect(master);

    const chordNotes = [60, 64, 67, 71, 74];
    chordNotes.forEach((midi, idx) => {
      const t = chordStart + idx * 0.022;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(midiToFreq(midi), t);

      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.052, t + 0.085);
      gain.gain.exponentialRampToValueAtTime(0.0005, t + 1.65);

      osc.connect(gain);
      gain.connect(chordFilter);
      osc.start(t);
      osc.stop(t + 1.72);
    });
  }

  /**
   * 与姜饼人玩偶打招呼时的软萌俏皮三音木琴/铃铛弹跳声（G5-B5-D6）
   */
  playGingerbreadGiggle(): void {
    if (!this.ctx || !this.masterGain) return;
    const ctx = this.ctx;
    const master = this.masterGain;
    const now = ctx.currentTime;

    const bounceNotes: Array<{ midi: number; offset: number; dur: number; amp: number }> = [
      { midi: 79, offset: 0.0, dur: 0.28, amp: 0.13 },    // G5
      { midi: 83, offset: 0.085, dur: 0.28, amp: 0.135 }, // B5
      { midi: 86, offset: 0.175, dur: 0.54, amp: 0.145 }, // D6
    ];

    for (const note of bounceNotes) {
      const t = now + note.offset;
      const freq = midiToFreq(note.midi);

      // 木琴温润基频（带极轻可爱上滑音）
      const body = ctx.createOscillator();
      body.type = 'sine';
      body.frequency.setValueAtTime(freq * 0.985, t);
      body.frequency.exponentialRampToValueAtTime(freq, t + 0.015);

      // 马林巴木条特征 4 倍泛音（快速收敛）
      const woodBar = ctx.createOscillator();
      woodBar.type = 'sine';
      woodBar.frequency.setValueAtTime(freq * 3.98, t);
      const woodGain = ctx.createGain();
      woodGain.gain.setValueAtTime(0.16, t);
      woodGain.gain.exponentialRampToValueAtTime(0.0006, t + 0.068);

      // 清脆铃铛 2 倍泛音余韵
      const bell = ctx.createOscillator();
      bell.type = 'sine';
      bell.frequency.setValueAtTime(freq * 2.0, t);
      const bellGain = ctx.createGain();
      bellGain.gain.setValueAtTime(0.18, t);
      bellGain.gain.exponentialRampToValueAtTime(0.0006, t + note.dur * 0.9);

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(note.amp, t + 0.006);
      env.gain.exponentialRampToValueAtTime(0.0006, t + note.dur);

      body.connect(env);
      woodBar.connect(woodGain);
      woodGain.connect(env);
      bell.connect(bellGain);
      bellGain.connect(env);
      env.connect(master);

      body.start(t);
      woodBar.start(t);
      bell.start(t);
      body.stop(t + note.dur + 0.04);
      woodBar.stop(t + 0.085);
      bell.stop(t + note.dur + 0.04);
    }
  }
}
