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
  private noiseBuffer: AudioBuffer | null = null;

  muted = false;
  radioChannel: RadioChannel = 0;

  private musicTimer = 0;
  private noteIndex = 0;
  private crackleTimer = 0;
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

    // 车载电台（在车里最清晰，走进暖炉木屋时柔和播放屋内八音盒，下车在雪地远处变轻）
    if (this.radioGain) {
      let targetRadio = 0;
      if (this.radioChannel !== 3) {
        if (isDriving) targetRadio = 0.22;
        else if (inCabin) targetRadio = 0.16;
        else targetRadio = Math.max(0.05, 0.14 * (1 - Math.min(1, distToCar / 45)));
      }
      this.radioGain.gain.setTargetAtTime(targetRadio, now, 0.2);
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
}
