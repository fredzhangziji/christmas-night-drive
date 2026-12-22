import * as THREE from 'three';
import type { QualityMode, WeatherMode } from '../types';
import { createGlowTexture, createSnowflakeTexture } from './textures';
import { isInsideCabin } from './terrain';

interface FireworkParticle {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  maxAge: number;
  r: number;
  g: number;
  b: number;
}

interface FireworkRocket {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  fuse: number;
  palette: THREE.Color[];
}

export class AtmosphereSystem {
  group = new THREE.Group();
  skyMat: THREE.ShaderMaterial;
  auroraMat: THREE.ShaderMaterial;

  private snowPoints!: THREE.Points;
  private snowPositions!: Float32Array;
  private snowSpeeds!: Float32Array;
  private snowPhases!: Float32Array;
  private snowCount = 2600;
  private snowBoxSize = 95;
  private snowHeight = 46;

  private fwMaxParticles = 800;
  private fwPositions: Float32Array;
  private fwColors: Float32Array;
  private fwGeometry: THREE.BufferGeometry;
  private fwParticles: FireworkParticle[] = [];
  private fwRockets: FireworkRocket[] = [];
  private onFireworkBurst?: (dist: number) => void;

  private santaGroup = new THREE.Group();
  private santaActive = false;
  private santaProgress = 0;
  private santaCooldown = 48;
  private santaTrailPositions: Float32Array;
  private santaTrailGeo: THREE.BufferGeometry;
  private santaTrailIndex = 0;
  private santaPathStart = new THREE.Vector3(-175, 42, -95);
  private santaPathEnd = new THREE.Vector3(175, 46, -28);
  private onSantaPass?: () => void;

  weather: WeatherMode = 'light_snow';
  private targetFogDensity = 0.0068;
  private targetAuroraAlpha = 0.24;
  private snowIntensity = 0.65;
  private finaleBoost = 0;

  constructor(
    scene: THREE.Scene,
    quality: QualityMode,
    callbacks?: { onFireworkBurst?: (dist: number) => void; onSantaPass?: () => void },
  ) {
    this.onFireworkBurst = callbacks?.onFireworkBurst;
    this.onSantaPass = callbacks?.onSantaPass;
    this.snowCount = quality === 'smooth' ? 1400 : 2800;

    // 超锐度深邃圣诞午夜星空穹顶（保留真实 HDRI 做物理环境光反射，背景用零像素模糊的清冽星空）
    this.skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec3 vDir;
        uniform float uTime;

        float hash3(vec3 p) {
          p = fract(p * 0.3183099 + 0.1);
          p *= 17.0;
          return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
        }

        void main() {
          vec3 d = normalize(vDir);
          float h = clamp(d.y, 0.0, 1.0);

          // 深邃清冽的北欧午夜蓝夜空渐变
          vec3 horizon = vec3(0.038, 0.072, 0.132);
          vec3 midSky  = vec3(0.015, 0.032, 0.072);
          vec3 zenith  = vec3(0.006, 0.012, 0.034);
          vec3 col = mix(horizon, midSky, smoothstep(0.0, 0.25, h));
          col = mix(col, zenith, smoothstep(0.22, 0.82, h));

          // 极细锐利星辰（小颗粒高密度网格，绝不发糊成方块）
          vec3 cell = floor(d * 420.0);
          float n = hash3(cell);
          if (n > 0.9945 && h > 0.05) {
            float twinkle = 0.72 + 0.28 * sin(uTime * (1.8 + n * 4.0) + n * 120.0);
            float star = smoothstep(0.9945, 1.0, n) * twinkle * smoothstep(0.05, 0.24, h);
            col += vec3(0.78, 0.88, 1.0) * star * 0.95;
          }

          // 柔和清冷高空月辉（不爆亮成白斑）
          vec3 moonDir = normalize(vec3(-0.42, 0.42, -0.80));
          float mDot = max(dot(d, moonDir), 0.0);
          float moonDisc = smoothstep(0.9990, 0.9994, mDot);
          float moonHalo = pow(mDot, 28.0) * 0.14 + pow(mDot, 240.0) * 0.28;
          col += vec3(0.68, 0.82, 0.98) * moonHalo + vec3(0.94, 0.97, 1.0) * moonDisc * 0.95;

          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });
    this.group.add(new THREE.Mesh(new THREE.SphereGeometry(340, 32, 20), this.skyMat));

    // 优雅克制的北欧极光丝带（在深蓝星空下清晰流转）
    this.auroraMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
      uniforms: {
        uTime: { value: 0 },
        uIntensity: { value: 0.34 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        uniform float uTime;
        void main() {
          vUv = uv;
          vec3 p = position;
          float wave = sin(uv.x * 10.0 + uTime * 0.24) * 9.0 + cos(uv.x * 5.0 - uTime * 0.16) * 6.0;
          p.z += wave * uv.y;
          p.y += sin(uv.x * 7.0 + uTime * 0.2) * 3.0;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform float uTime;
        uniform float uIntensity;

        void main() {
          float curtain =
            0.5 + 0.5 * sin(vUv.x * 22.0 + uTime * 0.35 + sin(vUv.x * 8.0 - uTime * 0.15) * 2.2);
          float streaks =
            0.55 + 0.45 * sin(vUv.x * 54.0 - uTime * 0.55 + vUv.y * 2.2);

          float vertFade = smoothstep(0.0, 0.24, vUv.y) * pow(1.0 - vUv.y, 1.75);
          float edgeFade = smoothstep(0.0, 0.18, vUv.x) * smoothstep(1.0, 0.82, vUv.x);

          vec3 emerald = vec3(0.12, 0.68, 0.52);
          vec3 teal    = vec3(0.14, 0.52, 0.68);
          vec3 violet  = vec3(0.38, 0.22, 0.58);

          vec3 col = mix(emerald, teal, smoothstep(0.2, 0.6, vUv.y));
          col = mix(col, violet, smoothstep(0.58, 0.94, vUv.y));

          float alpha = curtain * streaks * vertFade * edgeFade * uIntensity;
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });

    const auroraRibbon1 = this.createAuroraRibbon(320, 58, 48);
    auroraRibbon1.position.set(-10, 54, -172);
    auroraRibbon1.rotation.y = 0.16;
    this.group.add(auroraRibbon1);

    const auroraRibbon2 = this.createAuroraRibbon(260, 48, 40);
    auroraRibbon2.position.set(44, 62, -148);
    auroraRibbon2.rotation.y = -0.34;
    this.group.add(auroraRibbon2);

    this.buildSnowParticles();

    this.fwPositions = new Float32Array(this.fwMaxParticles * 3);
    this.fwColors = new Float32Array(this.fwMaxParticles * 3);
    this.fwGeometry = new THREE.BufferGeometry();
    this.fwGeometry.setAttribute('position', new THREE.BufferAttribute(this.fwPositions, 3));
    this.fwGeometry.setAttribute('color', new THREE.BufferAttribute(this.fwColors, 3));
    const fwMat = new THREE.PointsMaterial({
      size: 1.5,
      map: createGlowTexture('#ffffff', '#ffd37d'),
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    const fwPoints = new THREE.Points(this.fwGeometry, fwMat);
    fwPoints.frustumCulled = false;
    this.group.add(fwPoints);

    const trailCount = 70;
    this.santaTrailPositions = new Float32Array(trailCount * 3);
    this.santaTrailGeo = new THREE.BufferGeometry();
    this.santaTrailGeo.setAttribute('position', new THREE.BufferAttribute(this.santaTrailPositions, 3));
    this.buildSantaSleigh();

    scene.add(this.group);
    this.setWeather('light_snow');
  }

  private createAuroraRibbon(width: number, height: number, segs: number): THREE.Mesh {
    const geo = new THREE.PlaneGeometry(width, height, segs, 6);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const t = x / (width * 0.5);
      pos.setZ(i, Math.sin(t * Math.PI * 0.85) * 26 + t * t * 18);
    }
    geo.computeVertexNormals();
    return new THREE.Mesh(geo, this.auroraMat);
  }

  private buildSnowParticles(): void {
    const count = this.snowCount;
    this.snowPositions = new Float32Array(count * 3);
    this.snowSpeeds = new Float32Array(count);
    this.snowPhases = new Float32Array(count);

    for (let i = 0; i < count; i++) {
      this.snowPositions[i * 3] = (Math.random() - 0.5) * this.snowBoxSize;
      this.snowPositions[i * 3 + 1] = Math.random() * this.snowHeight;
      this.snowPositions[i * 3 + 2] = (Math.random() - 0.5) * this.snowBoxSize;
      this.snowSpeeds[i] = 1.9 + Math.random() * 2.5;
      this.snowPhases[i] = Math.random() * Math.PI * 2;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.snowPositions, 3));

    // 更真实细密的雪粒尺寸与自然冷白透明度
    const mat = new THREE.PointsMaterial({
      size: 0.22,
      map: createSnowflakeTexture(),
      transparent: true,
      opacity: 0.68,
      depthWrite: false,
      color: 0xdbe8f8,
    });

    this.snowPoints = new THREE.Points(geo, mat);
    this.snowPoints.frustumCulled = false;
    this.group.add(this.snowPoints);
  }

  private buildSantaSleigh(): void {
    const goldMat = new THREE.MeshBasicMaterial({ color: 0xdfb468 });
    const redMat = new THREE.MeshBasicMaterial({ color: 0xa83232 });
    const deerMat = new THREE.MeshBasicMaterial({ color: 0x8f6b46 });
    const glowTex = createGlowTexture('#ffe4a8', '#ff9838');
    const redGlowTex = createGlowTexture('#ff9c9c', '#ff2d2d');

    const sleighBody = new THREE.Mesh(new THREE.BoxGeometry(3.2, 1.15, 1.5), redMat);
    this.santaGroup.add(sleighBody);

    const runnerL = new THREE.Mesh(new THREE.BoxGeometry(4.2, 0.14, 0.14), goldMat);
    runnerL.position.set(0.2, -0.78, 0.8);
    this.santaGroup.add(runnerL);
    const runnerR = runnerL.clone();
    runnerR.position.z = -0.8;
    this.santaGroup.add(runnerR);

    const sleighGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: glowTex,
        transparent: true,
        opacity: 0.55,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false,
      }),
    );
    sleighGlow.scale.set(10, 10, 1);
    this.santaGroup.add(sleighGlow);

    for (let i = 0; i < 4; i++) {
      const dx = 4.5 + i * 2.8;
      const zOff = i % 2 === 0 ? 0.58 : -0.58;
      const deer = new THREE.Group();
      const body = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.6, 0.5), deerMat);
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.45, 0.36), deerMat);
      head.position.set(0.78, 0.42, 0);
      deer.add(body, head);
      deer.position.set(dx, 0.25 * Math.sin(i), zOff);
      deer.name = `deer_${i}`;
      this.santaGroup.add(deer);

      if (i === 3) {
        const noseGlow = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: redGlowTex,
            transparent: true,
            opacity: 0.72,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            fog: false,
          }),
        );
        noseGlow.position.set(1.15, 0.42, 0);
        noseGlow.scale.set(4.0, 4.0, 1);
        deer.add(noseGlow);
      }
    }

    const trailMat = new THREE.PointsMaterial({
      size: 1.5,
      map: glowTex,
      transparent: true,
      opacity: 0.65,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    const trailPoints = new THREE.Points(this.santaTrailGeo, trailMat);
    trailPoints.frustumCulled = false;
    this.group.add(trailPoints);

    this.santaGroup.visible = false;
    this.group.add(this.santaGroup);
  }

  setWeather(mode: WeatherMode): void {
    this.weather = mode;
    if (mode === 'light_snow') {
      this.targetFogDensity = 0.0065;
      this.targetAuroraAlpha = 0.34;
      this.snowIntensity = 0.62;
    } else if (mode === 'heavy_snow') {
      this.targetFogDensity = 0.0108;
      this.targetAuroraAlpha = 0.12;
      this.snowIntensity = 1.0;
    } else {
      this.targetFogDensity = 0.004;
      this.targetAuroraAlpha = 0.78;
      this.snowIntensity = 0.22;
    }
  }

  setQuality(quality: QualityMode): void {
    const mat = this.snowPoints.material as THREE.PointsMaterial;
    mat.size = quality === 'smooth' ? 0.26 : 0.21;
  }

  triggerFinaleBoost(): void {
    this.finaleBoost = 22;
    this.summonSantaSleigh();
  }

  summonSantaSleigh(): void {
    this.santaActive = true;
    this.santaProgress = 0;
    this.santaCooldown = 60 + Math.random() * 25;
    this.santaGroup.visible = true;
    const leftToRight = Math.random() > 0.3;
    const zLine = -45 + Math.random() * 65;
    this.santaPathStart.set(leftToRight ? -185 : 185, 42 + Math.random() * 10, zLine - 25);
    this.santaPathEnd.set(leftToRight ? 185 : -185, 46 + Math.random() * 10, zLine + 25);
    this.santaTrailPositions.fill(0);
    this.santaTrailGeo.attributes.position.needsUpdate = true;
    this.onSantaPass?.();
  }

  launchFirework(originX: number, originZ: number, headingRad: number): void {
    const dist = 36 + Math.random() * 38;
    const spread = (Math.random() - 0.5) * 0.6;
    const dirX = Math.sin(headingRad + spread);
    const dirZ = -Math.cos(headingRad + spread);

    const palettes = [
      [new THREE.Color('#ffd584'), new THREE.Color('#ff9d42'), new THREE.Color('#fff5dc')],
      [new THREE.Color('#ff737f'), new THREE.Color('#ffd37a'), new THREE.Color('#ffffff')],
      [new THREE.Color('#74f0cb'), new THREE.Color('#84c8ff'), new THREE.Color('#e6f8ff')],
    ];

    this.fwRockets.push({
      x: originX + dirX * dist,
      y: 4,
      z: originZ + dirZ * dist,
      vx: (Math.random() - 0.5) * 3,
      vy: 28 + Math.random() * 9,
      vz: (Math.random() - 0.5) * 3,
      fuse: 1.05 + Math.random() * 0.45,
      palette: palettes[Math.floor(Math.random() * palettes.length)],
    });
  }

  private burstFirework(rocket: FireworkRocket, playerPos: THREE.Vector3): void {
    const count = 64;
    for (let i = 0; i < count; i++) {
      if (this.fwParticles.length >= this.fwMaxParticles) {
        this.fwParticles.shift();
      }
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      const speed = 7 + Math.random() * 14;
      const color = rocket.palette[i % rocket.palette.length];
      this.fwParticles.push({
        x: rocket.x,
        y: rocket.y,
        z: rocket.z,
        vx: Math.sin(phi) * Math.cos(theta) * speed,
        vy: Math.cos(phi) * speed + 2.5,
        vz: Math.sin(phi) * Math.sin(theta) * speed,
        age: 0,
        maxAge: 1.5 + Math.random() * 0.9,
        r: color.r,
        g: color.g,
        b: color.b,
      });
    }
    const dist = Math.hypot(rocket.x - playerPos.x, rocket.z - playerPos.z);
    this.onFireworkBurst?.(dist);
  }

  getSnowIntensity(): number {
    return this.snowIntensity;
  }

  update(dt: number, elapsed: number, playerPos: THREE.Vector3, scene: THREE.Scene): void {
    this.skyMat.uniforms.uTime.value = elapsed;
    this.auroraMat.uniforms.uTime.value = elapsed;

    if (this.finaleBoost > 0) {
      this.finaleBoost = Math.max(0, this.finaleBoost - dt);
    }
    const desiredAurora = Math.min(0.82, this.targetAuroraAlpha + (this.finaleBoost > 0 ? 0.35 : 0));
    this.auroraMat.uniforms.uIntensity.value = THREE.MathUtils.lerp(
      this.auroraMat.uniforms.uIntensity.value,
      desiredAurora,
      dt * 1.4,
    );

    if (scene.fog instanceof THREE.FogExp2) {
      scene.fog.density = THREE.MathUtils.lerp(scene.fog.density, this.targetFogDensity, dt * 1.4);
    }

    const activeSnowCount = Math.floor(this.snowCount * this.snowIntensity);
    const windX = this.weather === 'heavy_snow' ? 3.8 : this.weather === 'light_snow' ? 1.2 : 0.4;
    const windZ = this.weather === 'heavy_snow' ? 1.9 : 0.6;
    const halfBox = this.snowBoxSize * 0.5;
    const pos = this.snowPositions;

    for (let i = 0; i < this.snowCount; i++) {
      const idx = i * 3;
      if (i >= activeSnowCount) {
        pos[idx + 1] = -999;
        continue;
      }

      if (pos[idx + 1] < -100) {
        pos[idx] = playerPos.x + (Math.random() - 0.5) * this.snowBoxSize;
        pos[idx + 1] = playerPos.y + Math.random() * this.snowHeight;
        pos[idx + 2] = playerPos.z + (Math.random() - 0.5) * this.snowBoxSize;
      }

      const fallMul = this.weather === 'heavy_snow' ? 1.45 : 1.0;
      pos[idx] += (windX + Math.sin(elapsed * 1.1 + this.snowPhases[i]) * 0.6) * dt;
      pos[idx + 1] -= this.snowSpeeds[i] * fallMul * dt;
      pos[idx + 2] += (windZ + Math.cos(elapsed * 0.9 + this.snowPhases[i]) * 0.5) * dt;

      const dx = pos[idx] - playerPos.x;
      const dz = pos[idx + 2] - playerPos.z;
      if (dx > halfBox) pos[idx] -= this.snowBoxSize;
      else if (dx < -halfBox) pos[idx] += this.snowBoxSize;

      if (dz > halfBox) pos[idx + 2] -= this.snowBoxSize;
      else if (dz < -halfBox) pos[idx + 2] += this.snowBoxSize;

      if (pos[idx + 1] < playerPos.y - 5) {
        pos[idx + 1] = playerPos.y + this.snowHeight - 3;
      }

      if (isInsideCabin(pos[idx], pos[idx + 2]) && pos[idx + 1] < 11) {
        pos[idx + 1] = playerPos.y + this.snowHeight - 2;
      }
    }
    this.snowPoints.geometry.attributes.position.needsUpdate = true;

    for (let i = this.fwRockets.length - 1; i >= 0; i--) {
      const r = this.fwRockets[i];
      r.x += r.vx * dt;
      r.y += r.vy * dt;
      r.z += r.vz * dt;
      r.vy -= 5.2 * dt;
      r.fuse -= dt;

      if (this.fwParticles.length < this.fwMaxParticles) {
        this.fwParticles.push({
          x: r.x,
          y: r.y,
          z: r.z,
          vx: (Math.random() - 0.5) * 1.4,
          vy: -2,
          vz: (Math.random() - 0.5) * 1.4,
          age: 0,
          maxAge: 0.32,
          r: 1.0,
          g: 0.85,
          b: 0.55,
        });
      }

      if (r.fuse <= 0) {
        this.burstFirework(r, playerPos);
        this.fwRockets.splice(i, 1);
      }
    }

    for (let i = this.fwParticles.length - 1; i >= 0; i--) {
      const p = this.fwParticles[i];
      p.age += dt;
      if (p.age >= p.maxAge) {
        this.fwParticles.splice(i, 1);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      p.vx *= 1 - dt * 0.9;
      p.vz *= 1 - dt * 0.9;
      p.vy = p.vy * (1 - dt * 0.7) - 4.8 * dt;
    }

    for (let i = 0; i < this.fwMaxParticles; i++) {
      const idx = i * 3;
      if (i < this.fwParticles.length) {
        const p = this.fwParticles[i];
        const fade = Math.max(0, 1 - p.age / p.maxAge);
        const flicker = 0.78 + 0.22 * Math.sin(elapsed * 22 + i);
        this.fwPositions[idx] = p.x;
        this.fwPositions[idx + 1] = p.y;
        this.fwPositions[idx + 2] = p.z;
        this.fwColors[idx] = p.r * fade * flicker;
        this.fwColors[idx + 1] = p.g * fade * flicker;
        this.fwColors[idx + 2] = p.b * fade * flicker;
      } else {
        this.fwPositions[idx + 1] = -999;
      }
    }
    this.fwGeometry.attributes.position.needsUpdate = true;
    this.fwGeometry.attributes.color.needsUpdate = true;

    if (!this.santaActive) {
      this.santaCooldown -= dt;
      if (this.santaCooldown <= 0) {
        this.summonSantaSleigh();
      }
    } else {
      this.santaProgress += dt / 24;
      if (this.santaProgress >= 1) {
        this.santaActive = false;
        this.santaGroup.visible = false;
      } else {
        const p = new THREE.Vector3().lerpVectors(
          this.santaPathStart,
          this.santaPathEnd,
          this.santaProgress,
        );
        p.y += Math.sin(this.santaProgress * Math.PI) * 14 + Math.sin(elapsed * 2.2) * 1.1;
        this.santaGroup.position.copy(p);

        const dir = new THREE.Vector3().subVectors(this.santaPathEnd, this.santaPathStart);
        this.santaGroup.rotation.y = Math.atan2(-dir.z, dir.x);
        this.santaGroup.rotation.z = Math.cos(this.santaProgress * Math.PI) * 0.08;

        for (let i = 0; i < 4; i++) {
          const deer = this.santaGroup.getObjectByName(`deer_${i}`);
          if (deer) {
            deer.position.y = Math.sin(elapsed * 7 + i * 1.1) * 0.45;
          }
        }

        const tIdx = (this.santaTrailIndex % 70) * 3;
        this.santaTrailPositions[tIdx] = p.x + (Math.random() - 0.5) * 1.4;
        this.santaTrailPositions[tIdx + 1] = p.y + (Math.random() - 0.5) * 1.2;
        this.santaTrailPositions[tIdx + 2] = p.z + (Math.random() - 0.5) * 1.4;
        this.santaTrailIndex++;
        this.santaTrailGeo.attributes.position.needsUpdate = true;
      }
    }
  }
}
