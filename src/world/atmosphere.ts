import * as THREE from 'three';
import type { QualityMode, WeatherMode } from '../types';
import { createGlowTexture, createSnowflakeTexture } from './textures';
import { isInsideCabin } from './terrain';

interface FireworkParticle {
  meshIndex: number;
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
  auroraMat: THREE.ShaderMaterial;
  skyMat: THREE.ShaderMaterial;

  private snowPoints!: THREE.Points;
  private snowPositions!: Float32Array;
  private snowSpeeds!: Float32Array;
  private snowPhases!: Float32Array;
  private snowCount = 2600;
  private snowBoxSize = 110;
  private snowHeight = 52;

  // 烟花粒子缓冲
  private fwMaxParticles = 900;
  private fwPositions: Float32Array;
  private fwColors: Float32Array;
  private fwGeometry: THREE.BufferGeometry;
  private fwParticles: FireworkParticle[] = [];
  private fwRockets: FireworkRocket[] = [];
  private onFireworkBurst?: (dist: number) => void;

  // 圣诞老人驯鹿雪橇演出
  private santaGroup = new THREE.Group();
  private santaActive = false;
  private santaProgress = 0;
  private santaCooldown = 36;
  private santaTrailPositions: Float32Array;
  private santaTrailGeo: THREE.BufferGeometry;
  private santaTrailIndex = 0;
  private santaPathStart = new THREE.Vector3(-175, 42, -95);
  private santaPathEnd = new THREE.Vector3(175, 46, -28);
  private onSantaPass?: () => void;

  // 当前天气与过渡目标
  weather: WeatherMode = 'light_snow';
  private targetFogDensity = 0.0085;
  private targetAuroraAlpha = 0.52;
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

    // 1) GLSL 午夜星空与冷蓝雾气天穹
    this.skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        uTime: { value: 0 },
      },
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

        float hash(vec3 p) {
          p = fract(p * 0.3183099 + 0.1);
          p *= 17.0;
          return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
        }

        void main() {
          float h = clamp(vDir.y, 0.0, 1.0);
          vec3 horizon = vec3(0.055, 0.115, 0.21);
          vec3 midSky  = vec3(0.025, 0.058, 0.13);
          vec3 zenith  = vec3(0.012, 0.024, 0.062);

          vec3 col = mix(horizon, midSky, smoothstep(0.0, 0.26, h));
          col = mix(col, zenith, smoothstep(0.24, 0.85, h));

          // 繁星闪烁
          vec3 grid = floor(vDir * 240.0);
          float n = hash(grid);
          if (n > 0.992 && h > 0.06) {
            float twinkle = 0.65 + 0.35 * sin(uTime * (2.0 + n * 5.0) + n * 90.0);
            float brightness = smoothstep(0.992, 1.0, n) * twinkle * smoothstep(0.06, 0.28, h);
            col += vec3(0.85, 0.93, 1.0) * brightness * 1.4;
          }

          // 冷月与清辉月晕
          vec3 moonDir = normalize(vec3(-0.42, 0.38, -0.82));
          float mDot = max(dot(normalize(vDir), moonDir), 0.0);
          float moonDisc = smoothstep(0.9986, 0.9992, mDot);
          float moonHalo = pow(mDot, 22.0) * 0.28 + pow(mDot, 160.0) * 0.45;
          col += vec3(0.76, 0.88, 1.0) * moonHalo;
          col += vec3(0.96, 0.98, 1.0) * moonDisc * 1.25;

          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });
    const skyMesh = new THREE.Mesh(new THREE.SphereGeometry(320, 32, 20), this.skyMat);
    this.group.add(skyMesh);

    // 2) 动态 GLSL 极光幕（两道交错弯曲的极光丝带，横跨北侧冰湖与雪山上空）
    this.auroraMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
      uniforms: {
        uTime: { value: 0 },
        uIntensity: { value: 0.55 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        uniform float uTime;
        void main() {
          vUv = uv;
          vec3 p = position;
          float wave = sin(uv.x * 11.0 + uTime * 0.32) * 8.0 + cos(uv.x * 6.0 - uTime * 0.21) * 5.0;
          p.z += wave * uv.y;
          p.y += sin(uv.x * 8.0 + uTime * 0.26) * 3.5;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform float uTime;
        uniform float uIntensity;

        void main() {
          float curtain =
            0.5 + 0.5 * sin(vUv.x * 26.0 + uTime * 0.45 + sin(vUv.x * 9.0 - uTime * 0.2) * 2.5);
          float streaks =
            0.55 + 0.45 * sin(vUv.x * 64.0 - uTime * 0.72 + vUv.y * 2.5);

          float vertFade = smoothstep(0.0, 0.22, vUv.y) * pow(1.0 - vUv.y, 1.55);
          float edgeFade = smoothstep(0.0, 0.14, vUv.x) * smoothstep(1.0, 0.86, vUv.x);

          vec3 emerald = vec3(0.14, 0.96, 0.68);
          vec3 teal    = vec3(0.18, 0.78, 0.98);
          vec3 violet  = vec3(0.62, 0.34, 0.92);

          vec3 col = mix(emerald, teal, smoothstep(0.15, 0.55, vUv.y));
          col = mix(col, violet, smoothstep(0.5, 0.92, vUv.y));

          float alpha = curtain * streaks * vertFade * edgeFade * uIntensity;
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });

    const auroraRibbon1 = this.createAuroraRibbon(300, 62, 48);
    auroraRibbon1.position.set(-10, 46, -162);
    auroraRibbon1.rotation.y = 0.16;
    this.group.add(auroraRibbon1);

    const auroraRibbon2 = this.createAuroraRibbon(260, 50, 40);
    auroraRibbon2.position.set(38, 56, -138);
    auroraRibbon2.rotation.y = -0.34;
    this.group.add(auroraRibbon2);

    // 南北双侧远空环抱极光带，无论面向雪山还是面向圣诞广场都能隐约看见极光流动
    const auroraRibbon3 = this.createAuroraRibbon(280, 52, 40);
    auroraRibbon3.position.set(-12, 54, 168);
    auroraRibbon3.rotation.y = Math.PI + 0.12;
    this.group.add(auroraRibbon3);

    // 3) 3D 飘雪粒子系统
    this.buildSnowParticles();

    // 4) 烟花粒子系统
    this.fwPositions = new Float32Array(this.fwMaxParticles * 3);
    this.fwColors = new Float32Array(this.fwMaxParticles * 3);
    this.fwGeometry = new THREE.BufferGeometry();
    this.fwGeometry.setAttribute('position', new THREE.BufferAttribute(this.fwPositions, 3));
    this.fwGeometry.setAttribute('color', new THREE.BufferAttribute(this.fwColors, 3));
    const fwMat = new THREE.PointsMaterial({
      size: 1.9,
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

    // 5) 圣诞老人驯鹿雪橇 + 星尘拖尾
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
      // 弯成柔和弧形包裹山谷北侧夜空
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
      this.snowSpeeds[i] = 2.4 + Math.random() * 3.1;
      this.snowPhases[i] = Math.random() * Math.PI * 2;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.snowPositions, 3));

    const mat = new THREE.PointsMaterial({
      size: 0.42,
      map: createSnowflakeTexture(),
      transparent: true,
      opacity: 0.84,
      depthWrite: false,
      color: 0xeaf4ff,
    });

    this.snowPoints = new THREE.Points(geo, mat);
    this.snowPoints.frustumCulled = false;
    this.group.add(this.snowPoints);
  }

  private buildSantaSleigh(): void {
    const goldMat = new THREE.MeshBasicMaterial({ color: 0xffd27a });
    const redMat = new THREE.MeshBasicMaterial({ color: 0xe84848 });
    const deerMat = new THREE.MeshBasicMaterial({ color: 0xc99c68 });
    const glowTex = createGlowTexture('#ffe4a8', '#ff9838');
    const redGlowTex = createGlowTexture('#ff9c9c', '#ff2d2d');

    // 雪橇机身（朝 +X 飞行）
    const sleighBody = new THREE.Mesh(new THREE.BoxGeometry(3.4, 1.3, 1.7), redMat);
    this.santaGroup.add(sleighBody);

    const runnerL = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.16, 0.16), goldMat);
    runnerL.position.set(0.2, -0.85, 0.85);
    this.santaGroup.add(runnerL);
    const runnerR = runnerL.clone();
    runnerR.position.z = -0.85;
    this.santaGroup.add(runnerR);

    // 圣诞老人剪影 + 礼物袋
    const santaTorso = new THREE.Mesh(new THREE.ConeGeometry(0.65, 1.6, 8), redMat);
    santaTorso.position.set(-0.2, 1.2, 0);
    this.santaGroup.add(santaTorso);

    const giftBag = new THREE.Mesh(new THREE.DodecahedronGeometry(0.85), goldMat);
    giftBag.position.set(-1.15, 0.9, 0);
    this.santaGroup.add(giftBag);

    // 雪橇暖金大光晕
    const sleighGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: glowTex,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false,
      }),
    );
    sleighGlow.scale.set(14, 14, 1);
    this.santaGroup.add(sleighGlow);

    // 4 只牵引驯鹿 + 领头红鼻鲁道夫
    for (let i = 0; i < 4; i++) {
      const dx = 4.6 + i * 2.9;
      const zOff = i % 2 === 0 ? 0.6 : -0.6;
      const deer = new THREE.Group();
      const body = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.65, 0.55), deerMat);
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.5, 0.4), deerMat);
      head.position.set(0.82, 0.45, 0);
      deer.add(body, head);
      deer.position.set(dx, 0.25 * Math.sin(i), zOff);
      deer.name = `deer_${i}`;
      this.santaGroup.add(deer);

      if (i === 3) {
        // 鲁道夫红鼻子发光
        const noseGlow = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: redGlowTex,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            fog: false,
          }),
        );
        noseGlow.position.set(1.2, 0.45, 0);
        noseGlow.scale.set(5.5, 5.5, 1);
        deer.add(noseGlow);
      }
    }

    // 璀璨金尘尾迹
    const trailMat = new THREE.PointsMaterial({
      size: 2.1,
      map: glowTex,
      transparent: true,
      opacity: 0.85,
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
      this.targetFogDensity = 0.0082;
      this.targetAuroraAlpha = 0.52;
      this.snowIntensity = 0.68;
    } else if (mode === 'heavy_snow') {
      this.targetFogDensity = 0.0128;
      this.targetAuroraAlpha = 0.24;
      this.snowIntensity = 1.0;
    } else {
      this.targetFogDensity = 0.0052;
      this.targetAuroraAlpha = 0.96;
      this.snowIntensity = 0.26;
    }
  }

  setQuality(quality: QualityMode): void {
    const mat = this.snowPoints.material as THREE.PointsMaterial;
    mat.size = quality === 'smooth' ? 0.48 : 0.4;
  }

  triggerFinaleBoost(): void {
    this.finaleBoost = 22;
    this.summonSantaSleigh();
  }

  summonSantaSleigh(): void {
    this.santaActive = true;
    this.santaProgress = 0;
    this.santaCooldown = 55 + Math.random() * 25;
    this.santaGroup.visible = true;
    // 从西向东或东向西随机掠过湖与广场上空
    const leftToRight = Math.random() > 0.3;
    const zLine = -45 + Math.random() * 65;
    this.santaPathStart.set(leftToRight ? -185 : 185, 38 + Math.random() * 10, zLine - 25);
    this.santaPathEnd.set(leftToRight ? 185 : -185, 42 + Math.random() * 10, zLine + 25);
    this.santaTrailPositions.fill(0);
    this.santaTrailGeo.attributes.position.needsUpdate = true;
    this.onSantaPass?.();
  }

  launchFirework(originX: number, originZ: number, headingRad: number): void {
    const dist = 34 + Math.random() * 38;
    const spread = (Math.random() - 0.5) * 0.65;
    const dirX = Math.sin(headingRad + spread);
    const dirZ = -Math.cos(headingRad + spread);

    const palettes = [
      [new THREE.Color('#ffda7a'), new THREE.Color('#ff9d42'), new THREE.Color('#fff5d6')],
      [new THREE.Color('#ff6e7f'), new THREE.Color('#ffd37a'), new THREE.Color('#ffffff')],
      [new THREE.Color('#64ffda'), new THREE.Color('#7cc8ff'), new THREE.Color('#e0ffff')],
      [new THREE.Color('#c892ff'), new THREE.Color('#ff9be4'), new THREE.Color('#fff1c7')],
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
        meshIndex: 0,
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
    const desiredAurora = Math.min(1.08, this.targetAuroraAlpha + (this.finaleBoost > 0 ? 0.45 : 0));
    this.auroraMat.uniforms.uIntensity.value = THREE.MathUtils.lerp(
      this.auroraMat.uniforms.uIntensity.value,
      desiredAurora,
      dt * 1.6,
    );

    if (scene.fog instanceof THREE.FogExp2) {
      scene.fog.density = THREE.MathUtils.lerp(scene.fog.density, this.targetFogDensity, dt * 1.4);
    }

    // 更新漫天飘雪（紧随玩家区域循环，且自动过滤暖炉小屋内部）
    const activeSnowCount = Math.floor(this.snowCount * this.snowIntensity);
    const windX = this.weather === 'heavy_snow' ? 4.4 : this.weather === 'light_snow' ? 1.5 : 0.6;
    const windZ = this.weather === 'heavy_snow' ? 2.2 : 0.8;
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

      const fallMul = this.weather === 'heavy_snow' ? 1.55 : 1.0;
      pos[idx] += (windX + Math.sin(elapsed * 1.1 + this.snowPhases[i]) * 0.7) * dt;
      pos[idx + 1] -= this.snowSpeeds[i] * fallMul * dt;
      pos[idx + 2] += (windZ + Math.cos(elapsed * 0.9 + this.snowPhases[i]) * 0.6) * dt;

      // 环形包裹在玩家周围
      let dx = pos[idx] - playerPos.x;
      let dz = pos[idx + 2] - playerPos.z;
      if (dx > halfBox) pos[idx] -= this.snowBoxSize;
      else if (dx < -halfBox) pos[idx] += this.snowBoxSize;

      if (dz > halfBox) pos[idx + 2] -= this.snowBoxSize;
      else if (dz < -halfBox) pos[idx + 2] += this.snowBoxSize;

      if (pos[idx + 1] < playerPos.y - 6) {
        pos[idx + 1] = playerPos.y + this.snowHeight - 4;
      }

      // 阻止雪花穿入暖炉木屋室内
      if (isInsideCabin(pos[idx], pos[idx + 2]) && pos[idx + 1] < 11) {
        pos[idx + 1] = playerPos.y + this.snowHeight - 2;
      }
    }
    this.snowPoints.geometry.attributes.position.needsUpdate = true;

    // 更新烟花火箭与绽放粒子
    for (let i = this.fwRockets.length - 1; i >= 0; i--) {
      const r = this.fwRockets[i];
      r.x += r.vx * dt;
      r.y += r.vy * dt;
      r.z += r.vz * dt;
      r.vy -= 5.2 * dt;
      r.fuse -= dt;

      // 火箭上升拖尾火星
      if (this.fwParticles.length < this.fwMaxParticles) {
        this.fwParticles.push({
          meshIndex: 0,
          x: r.x,
          y: r.y,
          z: r.z,
          vx: (Math.random() - 0.5) * 1.5,
          vy: -2,
          vz: (Math.random() - 0.5) * 1.5,
          age: 0,
          maxAge: 0.35,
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
        const flicker = 0.75 + 0.25 * Math.sin(elapsed * 22 + i);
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

    // 更新圣诞老人雪橇飞行演出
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

        // 驯鹿起伏奔跑动作
        for (let i = 0; i < 4; i++) {
          const deer = this.santaGroup.getObjectByName(`deer_${i}`);
          if (deer) {
            deer.position.y = Math.sin(elapsed * 7 + i * 1.1) * 0.45;
          }
        }

        // 记录金尘尾迹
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
