import * as THREE from 'three';

export interface VirtualPointLight {
  id: string;
  position: THREE.Vector3;
  color: THREE.Color;
  intensity: number;
  distance: number;
  decay: number;
  priority: number;
  enabled: boolean;
}

export interface DynamicLightPoolOptions {
  distanceScale?: number;
  maxDistance?: number;
}

interface PoolSlot {
  light: THREE.PointLight;
  ownerIndex: number;
  fade: number;
  lastBaseIntensity: number;
}

const FADE_IN_SPEED = 7.5;
const FADE_OUT_SPEED = 10.0;
const EXTRA_RANGE_METERS = 18.0;
const PROXIMITY_WEIGHT = 48.0;
const VIEW_FRONT_BONUS = 12.0;
const VIEW_BACK_PENALTY = 4.0;
const PRIORITY_WEIGHT = 6.0;
const STABILITY_HYSTERESIS = 4.0;

/**
 * 固定槽位动态点光源池：
 * - 启动时一次性向 scene 注入 poolSize 盏 THREE.PointLight（永不增删，零着色器重编译）
 * - 每帧零堆分配按距离、视锥朝向、优先级与槽位稳定性选出 Top-K 虚拟光源并平滑淡入淡出
 */
export class DynamicLightPool {
  readonly poolSize: number;
  readonly lights: THREE.PointLight[] = [];

  private readonly slots: PoolSlot[] = [];
  private readonly registered: VirtualPointLight[] = [];
  private readonly distanceScale: number;
  private readonly maxDistance: number;
  private readonly intensityComp: number;

  // 预分配每帧零 GC 复用缓冲区（仅在 register() 时扩容）
  private isWinner = new Uint8Array(0);
  private assignedSlotOfLight = new Int32Array(0);
  private readonly topIndices: Int32Array;
  private readonly topScores: Float32Array;
  private hasUpdated = false;

  constructor(scene: THREE.Scene, poolSize: number, opts?: DynamicLightPoolOptions) {
    this.poolSize = Math.max(0, Math.floor(poolSize));
    this.distanceScale =
      opts?.distanceScale !== undefined && Number.isFinite(opts.distanceScale) && opts.distanceScale > 0
        ? opts.distanceScale
        : 1.0;
    this.maxDistance =
      opts?.maxDistance !== undefined && Number.isFinite(opts.maxDistance) && opts.maxDistance > 0
        ? opts.maxDistance
        : Infinity;
    this.intensityComp = this.distanceScale < 1.0 ? 1.04 : 1.0;
    this.topIndices = new Int32Array(this.poolSize);
    this.topScores = new Float32Array(this.poolSize);

    const initDist = Math.min(this.maxDistance, 20);
    for (let i = 0; i < this.poolSize; i++) {
      const light = new THREE.PointLight(0xffffff, 0, initDist, 1.6);
      light.castShadow = false;
      scene.add(light);
      this.lights.push(light);
      this.slots.push({
        light,
        ownerIndex: -1,
        fade: 0,
        lastBaseIntensity: 0,
      });
    }
  }

  register(opts: {
    id: string;
    position: THREE.Vector3;
    color: THREE.ColorRepresentation;
    intensity: number;
    distance: number;
    decay?: number;
    priority?: number;
    enabled?: boolean;
  }): VirtualPointLight {
    const vLight: VirtualPointLight = {
      id: opts.id,
      position: opts.position.clone(),
      color: new THREE.Color(opts.color),
      intensity: opts.intensity,
      distance: opts.distance,
      decay: opts.decay ?? 1.6,
      priority: opts.priority ?? 1,
      enabled: opts.enabled ?? true,
    };

    const idx = this.registered.length;
    this.registered.push(vLight);

    if (idx >= this.isWinner.length) {
      const nextCap = Math.max(16, this.isWinner.length * 2);
      this.isWinner = new Uint8Array(nextCap);
      const nextAssigned = new Int32Array(nextCap);
      nextAssigned.fill(-1);
      nextAssigned.set(this.assignedSlotOfLight);
      this.assignedSlotOfLight = nextAssigned;
    } else {
      this.assignedSlotOfLight[idx] = -1;
    }

    return vLight;
  }

  update(dt: number, focusPos: THREE.Vector3, forwardXZ?: { x: number; z: number }): void {
    const poolSize = this.poolSize;
    const count = this.registered.length;
    if (poolSize === 0 || count === 0) return;

    const snap = !this.hasUpdated || !Number.isFinite(dt) || dt <= 0;
    const safeDt = snap ? 0 : Math.min(dt, 0.1);

    let hasForward = false;
    let fx = 0;
    let fz = 0;
    if (forwardXZ) {
      const fLen = Math.hypot(forwardXZ.x, forwardXZ.z);
      if (fLen > 1e-4) {
        fx = forwardXZ.x / fLen;
        fz = forwardXZ.z / fLen;
        hasForward = true;
      }
    }

    const focusX = focusPos.x;
    const focusY = focusPos.y;
    const focusZ = focusPos.z;

    let topCount = 0;

    // 1) 对所有启用的虚拟光源评分，原地插入维护前 poolSize 名（零排序数组分配）
    for (let i = 0; i < count; i++) {
      const v = this.registered[i];
      if (!v.enabled || v.intensity <= 0.01) continue;

      const dx = v.position.x - focusX;
      const dy = v.position.y - focusY;
      const dz = v.position.z - focusZ;
      const effectiveDist = Math.min(this.maxDistance, v.distance * this.distanceScale);
      const maxRange = effectiveDist + EXTRA_RANGE_METERS;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq > maxRange * maxRange) continue;

      const dist = Math.sqrt(distSq);
      const proximity = 1.0 - dist / Math.max(0.01, maxRange);

      let viewBonus = 0;
      if (hasForward) {
        const planarDist = Math.hypot(dx, dz);
        if (planarDist > 0.25) {
          const dot = (dx * fx + dz * fz) / planarDist;
          viewBonus = dot >= 0 ? dot * VIEW_FRONT_BONUS : dot * VIEW_BACK_PENALTY;
        } else {
          viewBonus = VIEW_FRONT_BONUS * 0.65;
        }
      }

      const hysteresis = this.assignedSlotOfLight[i] !== -1 ? STABILITY_HYSTERESIS : 0;
      const score = proximity * PROXIMITY_WEIGHT + viewBonus + v.priority * PRIORITY_WEIGHT + hysteresis;

      if (topCount < poolSize) {
        let pos = topCount;
        while (pos > 0 && score > this.topScores[pos - 1]) {
          this.topScores[pos] = this.topScores[pos - 1];
          this.topIndices[pos] = this.topIndices[pos - 1];
          pos--;
        }
        this.topScores[pos] = score;
        this.topIndices[pos] = i;
        topCount++;
      } else if (score > this.topScores[poolSize - 1]) {
        let pos = poolSize - 1;
        while (pos > 0 && score > this.topScores[pos - 1]) {
          this.topScores[pos] = this.topScores[pos - 1];
          this.topIndices[pos] = this.topIndices[pos - 1];
          pos--;
        }
        this.topScores[pos] = score;
        this.topIndices[pos] = i;
      }
    }

    for (let i = 0; i < count; i++) {
      this.isWinner[i] = 0;
    }
    for (let k = 0; k < topCount; k++) {
      this.isWinner[this.topIndices[k]] = 1;
    }

    // 2) 更新已有槽位：仍中选则保槽平滑淡入/同步，落选则平滑淡出直至释放（杜绝光斑飞移与突跳）
    for (let s = 0; s < poolSize; s++) {
      const slot = this.slots[s];
      const ownerIdx = slot.ownerIndex;
      if (ownerIdx === -1) continue;

      if (this.isWinner[ownerIdx] === 1) {
        const v = this.registered[ownerIdx];
        const effectiveDist = Math.min(this.maxDistance, v.distance * this.distanceScale);
        const baseIntensity = v.intensity * this.intensityComp;
        slot.fade = snap ? 1.0 : Math.min(1.0, slot.fade + safeDt * FADE_IN_SPEED);
        slot.lastBaseIntensity = baseIntensity;
        const light = slot.light;
        light.position.copy(v.position);
        light.color.copy(v.color);
        light.distance = effectiveDist;
        light.decay = v.decay;
        light.intensity = baseIntensity * slot.fade;
      } else {
        slot.fade = snap ? 0.0 : Math.max(0.0, slot.fade - safeDt * FADE_OUT_SPEED);
        if (slot.fade <= 0.005 || slot.lastBaseIntensity <= 0.01) {
          this.assignedSlotOfLight[ownerIdx] = -1;
          slot.ownerIndex = -1;
          slot.fade = 0.0;
          slot.lastBaseIntensity = 0.0;
          slot.light.intensity = 0.0;
        } else {
          slot.light.intensity = slot.lastBaseIntensity * slot.fade;
        }
      }
    }

    // 3) 将尚未入槽的新中选光源按高分顺序分配至空闲槽位，从 0 平滑淡入
    for (let k = 0; k < topCount; k++) {
      const lightIdx = this.topIndices[k];
      if (this.assignedSlotOfLight[lightIdx] !== -1) continue;

      let freeSlot = -1;
      for (let s = 0; s < poolSize; s++) {
        if (this.slots[s].ownerIndex === -1) {
          freeSlot = s;
          break;
        }
      }
      if (freeSlot === -1) break;

      const slot = this.slots[freeSlot];
      const v = this.registered[lightIdx];
      const effectiveDist = Math.min(this.maxDistance, v.distance * this.distanceScale);
      const baseIntensity = v.intensity * this.intensityComp;
      slot.ownerIndex = lightIdx;
      this.assignedSlotOfLight[lightIdx] = freeSlot;
      slot.fade = snap ? 1.0 : Math.min(1.0, safeDt * FADE_IN_SPEED);
      slot.lastBaseIntensity = baseIntensity;

      const light = slot.light;
      light.position.copy(v.position);
      light.color.copy(v.color);
      light.distance = effectiveDist;
      light.decay = v.decay;
      light.intensity = baseIntensity * slot.fade;
    }

    this.hasUpdated = true;
  }

  getActiveCount(): number {
    let active = 0;
    for (let i = 0; i < this.lights.length; i++) {
      if (this.lights[i].intensity > 0.01) active++;
    }
    return active;
  }

  getRegisteredCount(): number {
    return this.registered.length;
  }
}
