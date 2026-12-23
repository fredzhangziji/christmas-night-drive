import * as THREE from 'three';
import type { QualityMode, WeatherMode } from '../types';
import { createGlowTexture } from './textures';
import { isInsideCabin } from './terrain';
import { getShaderMobileUniform } from './shaders';

export interface SnowMotionContext {
  carVelocity?: THREE.Vector3;
  headlightOrigin?: THREE.Vector3;
  headlightDir?: THREE.Vector3;
  headlightPower?: number;
}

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

  private snowMesh!: THREE.Mesh;
  private snowGeometry!: THREE.InstancedBufferGeometry;
  private snowMaterial!: THREE.ShaderMaterial;
  private snowPositions!: Float32Array;
  private snowPosAttr!: THREE.InstancedBufferAttribute;
  private snowSpeeds!: Float32Array;
  private snowPhases!: Float32Array;
  private readonly maxSnowCount = 2600;
  private qualitySnowCap = 2600;
  private snowBoxSize = 92;
  private snowHeight = 42;
  private tmpSantaPos = new THREE.Vector3();
  private tmpSantaDir = new THREE.Vector3();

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
  private santaPathStart = new THREE.Vector3(-125, 34, -32);
  private santaPathEnd = new THREE.Vector3(125, 38, 18);
  private onSantaPass?: () => void;

  // 午夜星空祝福丝带（00:00 零点或预览时在北面高空优雅淡入）
  private skyBlessingCanvas!: HTMLCanvasElement;
  private skyBlessingCtx!: CanvasRenderingContext2D;
  private skyBlessingTex!: THREE.CanvasTexture;
  private skyBlessingMat!: THREE.ShaderMaterial;
  private skyBlessingMesh!: THREE.Mesh;
  private skyBlessingAlpha = 0;
  private skyBlessingTargetAlpha = 0;

  // 冬季高空轻盈流星（单一复用锥形叠加面片，1 次 Draw Call，零逐帧对象分配）
  private shootingStarMesh!: THREE.Mesh;
  private shootingStarMat!: THREE.ShaderMaterial;
  private shootingStarActive = false;
  private shootingStarProgress = 0;
  private shootingStarDuration = 1.15;
  private shootingStarCooldown = 4.2;
  private shootingStarTrailFrac = 0.34;
  private shootingStarStart = new THREE.Vector3();
  private shootingStarEnd = new THREE.Vector3();
  private shootingStarHead = new THREE.Vector3();
  private shootingStarTail = new THREE.Vector3();

  weather: WeatherMode = 'light_snow';
  private targetFogDensity = 0.0068;
  private targetAuroraAlpha = 0.46;
  private snowIntensity = 0.65;
  private finaleBoost = 0;

  constructor(
    scene: THREE.Scene,
    quality: QualityMode,
    callbacks?: { onFireworkBurst?: (dist: number) => void; onSantaPass?: () => void },
  ) {
    this.onFireworkBurst = callbacks?.onFireworkBurst;
    this.onSantaPass = callbacks?.onSantaPass;
    this.qualitySnowCap = quality === 'smooth' ? 1300 : this.maxSnowCount;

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

        float vnoise3(vec3 p) {
          vec3 i = floor(p);
          vec3 f = fract(p);
          vec3 u = f * f * (3.0 - 2.0 * f);
          float n000 = hash3(i + vec3(0.0, 0.0, 0.0));
          float n100 = hash3(i + vec3(1.0, 0.0, 0.0));
          float n010 = hash3(i + vec3(0.0, 1.0, 0.0));
          float n110 = hash3(i + vec3(1.0, 1.0, 0.0));
          float n001 = hash3(i + vec3(0.0, 0.0, 1.0));
          float n101 = hash3(i + vec3(1.0, 0.0, 1.0));
          float n011 = hash3(i + vec3(0.0, 1.0, 1.0));
          float n111 = hash3(i + vec3(1.0, 1.0, 1.0));
          return mix(
            mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y),
            mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y),
            u.z
          );
        }

        void main() {
          vec3 d = normalize(vDir + vec3(0.0, 1e-6, 0.0));
          float h = clamp(d.y, 0.0, 1.0);

          // 深邃清冽的北欧午夜蓝夜空渐变
          vec3 horizon = vec3(0.038, 0.072, 0.132);
          vec3 midSky  = vec3(0.015, 0.032, 0.072);
          vec3 zenith  = vec3(0.006, 0.012, 0.034);
          vec3 col = mix(horizon, midSky, smoothstep(0.0, 0.25, h));
          col = mix(col, zenith, smoothstep(0.22, 0.82, h));

          // 细腻物理斜拱银河星尘带（斜跨高空北偏东，与西北侧明月清朗相映，严格有界零 NaN）
          vec3 galNormal = normalize(vec3(0.58, 0.52, 0.63));
          float galLat = dot(d, galNormal);
          float galBand = exp(-galLat * galLat * 22.0) * smoothstep(0.06, 0.30, h);
          if (galBand > 0.005) {
            float mw1 = vnoise3(d * 6.5 + vec3(2.1, -1.4, 3.7));
            float mw2 = vnoise3(d * 14.0 + vec3(-4.2, 5.1, 1.8));
            float mw3 = vnoise3(d * 29.0 + vec3(7.3, -2.6, -5.4));
            float mwCloud = mw1 * 0.52 + mw2 * 0.32 + mw3 * 0.16;
            float dustRift = exp(-galLat * galLat * 145.0) * smoothstep(0.38, 0.72, mw2);
            float mwDensity = clamp(galBand * smoothstep(0.30, 0.78, mwCloud) * (1.0 - dustRift * 0.58), 0.0, 1.0);
            vec3 mwEdgeCol = vec3(0.09, 0.15, 0.28);
            vec3 mwCoreCol = vec3(0.24, 0.28, 0.38);
            vec3 mwCol = mix(mwEdgeCol, mwCoreCol, smoothstep(0.25, 0.75, mwCloud));
            col += mwCol * mwDensity * 0.42;

            // 沿银河平面的细密微星簇
            if (galBand > 0.08) {
              vec3 gCell = floor(d * 640.0);
              float gn = hash3(gCell);
              if (gn > 0.986) {
                float gTwinkle = 0.75 + 0.25 * sin(uTime * (2.2 + gn * 3.5) + gn * 190.0);
                float gStar = smoothstep(0.986, 1.0, gn) * gTwinkle * galBand * smoothstep(0.06, 0.25, h);
                vec3 starTint = mix(vec3(0.76, 0.86, 1.0), vec3(1.0, 0.93, 0.82), fract(gn * 73.1));
                col += starTint * gStar * 0.62;
              }
            }
          }

          // 极细锐利星辰（小颗粒高密度网格，绝不发糊成方块）
          vec3 cell = floor(d * 420.0);
          float n = hash3(cell);
          if (n > 0.9945 && h > 0.05) {
            float twinkle = 0.72 + 0.28 * sin(uTime * (1.8 + n * 4.0) + n * 120.0);
            float star = smoothstep(0.9945, 1.0, n) * twinkle * smoothstep(0.05, 0.24, h);
            col += vec3(0.78, 0.88, 1.0) * star * 0.95;
          }

          // 锐利写实满月（自然视直径 + 细腻月海/环形山纹理 + 克制清冷大气月晕，彻底告别过曝白团）
          vec3 moonDir = normalize(vec3(-0.42, 0.42, -0.80));
          float mDot = clamp(dot(d, moonDir), 1e-4, 1.0);
          float moonDisc = smoothstep(0.99962, 0.99976, mDot);
          float moonHalo = pow(max(1e-4, mDot), 48.0) * 0.11 + pow(max(1e-4, mDot), 380.0) * 0.22;
          col += vec3(0.64, 0.80, 0.98) * moonHalo;

          if (moonDisc > 0.001) {
            vec3 moonRight = normalize(cross(vec3(0.0, 1.0, 0.0), moonDir));
            vec3 moonUp = cross(moonDir, moonRight);
            vec2 mUv = vec2(dot(d - moonDir, moonRight), dot(d - moonDir, moonUp)) / 0.0265;
            float mRad2 = clamp(dot(mUv, mUv), 0.0, 1.0);
            float limb = 0.84 + 0.16 * sqrt(max(0.0, 1.0 - mRad2 * 0.85));

            float maria =
              vnoise3(vec3(mUv * 2.4 + vec2(1.3, -0.7), 2.1)) * 0.62 +
              vnoise3(vec3(mUv * 5.2 + vec2(-0.8, 1.9), 4.7)) * 0.38;
            float craters = vnoise3(vec3(mUv * 12.5 + vec2(0.4, -1.1), 8.3));
            float mariaShade = mix(0.67, 1.02, smoothstep(0.32, 0.72, maria));
            float craterShade = 0.93 + 0.09 * craters;

            vec3 moonSurface = vec3(0.96, 0.98, 1.03) * mariaShade * craterShade * limb;
            col = mix(col, moonSurface, moonDisc);
          }

          gl_FragColor = vec4(clamp(col, 0.0, 2.5), 1.0);
        }
      `,
    });
    const skyMesh = new THREE.Mesh(new THREE.SphereGeometry(340, 32, 20), this.skyMat);
    skyMesh.userData.skipGTAO = true;
    this.group.add(skyMesh);

    // 优雅丰润的北欧极光幕帘（翡翠绿底缘 -> 极地青蓝 -> 轻盈紫罗兰高幕，独立世界相位流转，绝不刺眼）
    this.auroraMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
      uniforms: {
        uTime: { value: 0 },
        uIntensity: { value: 0.46 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying float vPhaseOff;
        uniform float uTime;
        void main() {
          vUv = uv;
          vec3 p = position;
          vec4 worldOrigin = modelMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          float phaseOff = worldOrigin.x * 0.045 + worldOrigin.z * 0.025;
          vPhaseOff = phaseOff;
          float wave = sin(uv.x * 9.0 + uTime * 0.22 + phaseOff) * 10.5
                     + cos(uv.x * 4.5 - uTime * 0.15 - phaseOff * 0.6) * 6.5;
          p.z += wave * uv.y;
          p.y += sin(uv.x * 6.5 + uTime * 0.18 + phaseOff) * 3.4;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        varying float vPhaseOff;
        uniform float uTime;
        uniform float uIntensity;

        void main() {
          // Clamp vUv to [0, 1] so 4x MSAA edge extrapolation can never push (1.0 - uv.y) negative into pow() -> NaN
          vec2 uv = clamp(vUv, 0.0, 1.0);
          float foldWarp =
            sin(uv.x * 5.6 - uTime * 0.15 + vPhaseOff) * 2.1 +
            cos(uv.x * 11.2 + uTime * 0.21 - vPhaseOff * 0.7) * 0.85;
          float curtain =
            0.46 + 0.54 * sin(uv.x * 18.0 + uTime * 0.30 + foldWarp);
          float raysA =
            0.56 + 0.44 * sin(uv.x * 44.0 - uTime * 0.48 + uv.y * 2.4 + foldWarp * 0.55);
          float raysB =
            0.66 + 0.34 * sin(uv.x * 82.0 + uTime * 0.62 - uv.y * 3.6 + vPhaseOff * 2.1);
          float upwardPulse = 0.90 + 0.10 * sin(uv.y * 8.5 - uTime * 1.1 + uv.x * 6.0);

          float vertFade =
            smoothstep(0.0, 0.20, uv.y) *
            pow(max(1e-4, 1.0 - uv.y), 1.55) *
            smoothstep(1.0, 0.88, uv.y);
          float dyRim = (uv.y - 0.17) / 0.13;
          float lowerRim = exp(-dyRim * dyRim);
          float edgeFade = smoothstep(0.0, 0.16, uv.x) * smoothstep(1.0, 0.84, uv.x);

          vec3 emerald = vec3(0.14, 0.78, 0.54);
          vec3 teal    = vec3(0.13, 0.58, 0.74);
          vec3 violet  = vec3(0.44, 0.24, 0.66);
          vec3 roseTip = vec3(0.54, 0.24, 0.54);

          vec3 col = mix(emerald, teal, smoothstep(0.18, 0.54, uv.y));
          col = mix(col, violet, smoothstep(0.50, 0.84, uv.y));
          col = mix(col, roseTip, smoothstep(0.76, 0.96, uv.y) * 0.42);
          col *= (0.88 + lowerRim * 0.34) * upwardPulse;

          float density = curtain * raysA * raysB * (vertFade + lowerRim * 0.18 * smoothstep(0.0, 0.12, uv.y));
          float alpha = clamp(density * edgeFade * uIntensity, 0.0, 0.92);
          gl_FragColor = vec4(clamp(col, 0.0, 1.85), alpha);
        }
      `,
    });

    const auroraRibbon1 = this.createAuroraRibbon(260, 54, 52);
    auroraRibbon1.position.set(-10, 46, -118);
    auroraRibbon1.rotation.y = 0.16;
    auroraRibbon1.userData.skipGTAO = true;
    this.group.add(auroraRibbon1);

    const auroraRibbon2 = this.createAuroraRibbon(220, 46, 44);
    auroraRibbon2.position.set(30, 52, -104);
    auroraRibbon2.rotation.y = -0.34;
    auroraRibbon2.userData.skipGTAO = true;
    this.group.add(auroraRibbon2);

    this.buildShootingStar();
    this.buildSkyBlessingBanner();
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
    this.applyPointSizeCeiling(fwMat, 24.0, 42.0);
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

  private buildShootingStar(): void {
    const geo = new THREE.PlaneGeometry(1, 1, 1, 1);
    this.shootingStarMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      fog: false,
      uniforms: {
        uHeadPos: { value: this.shootingStarHead },
        uTailPos: { value: this.shootingStarTail },
        uWidth: { value: 0.58 },
        uAlpha: { value: 0.0 },
        uTint: { value: new THREE.Color('#ebf6ff') },
      },
      vertexShader: /* glsl */ `
        uniform vec3 uHeadPos;
        uniform vec3 uTailPos;
        uniform float uWidth;
        varying vec2 vUv;

        void main() {
          vUv = uv;
          vec3 spinePos = mix(uTailPos, uHeadPos, uv.x);
          vec3 travel = uHeadPos - uTailPos;
          float travelLen = length(travel);
          vec3 dir = travelLen > 1e-4 ? (travel / travelLen) : vec3(1.0, 0.0, 0.0);
          vec3 toCam = cameraPosition - spinePos;
          vec3 viewDir = length(toCam) > 1e-4 ? normalize(toCam) : vec3(0.0, 0.0, 1.0);
          vec3 side = cross(dir, viewDir);
          float sideLen = length(side);
          side = sideLen > 1e-4 ? (side / sideLen) : vec3(0.0, 1.0, 0.0);

          float taper = mix(0.20, 1.0, smoothstep(0.0, 0.85, uv.x));
          vec3 worldPos = spinePos + side * ((uv.y - 0.5) * 2.0 * uWidth * taper);
          gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uAlpha;
        uniform vec3 uTint;
        varying vec2 vUv;

        void main() {
          vec2 uv = clamp(vUv, 0.0, 1.0);
          float crossDist = abs(uv.y * 2.0 - 1.0);
          float coreCross = exp(-crossDist * crossDist * 9.5);
          float softCross = pow(max(1e-4, 1.0 - crossDist), 2.2) * 0.42;

          float tailGrad = pow(max(1e-4, uv.x), 2.5) * smoothstep(0.0, 0.14, uv.x);
          float tipFade = smoothstep(1.0, 0.96, uv.x);
          float headDx = (uv.x - 0.95) * 14.0;
          float headDy = (uv.y - 0.5) * 3.2;
          float headGlow = exp(-(headDx * headDx + headDy * headDy)) * 1.15;

          float body = (coreCross * 0.95 + softCross) * tailGrad * tipFade;
          float alpha = clamp((body + headGlow * 0.65) * uAlpha, 0.0, 1.0);
          if (alpha < 0.004) discard;

          vec3 tailCol = uTint * vec3(0.76, 0.89, 1.08);
          vec3 headCol = vec3(1.18, 1.16, 1.08);
          float headMix = clamp(pow(max(1e-4, uv.x), 3.0) + headGlow * 0.5, 0.0, 1.0);
          vec3 col = mix(tailCol, headCol, headMix);
          gl_FragColor = vec4(clamp(col, 0.0, 2.0), alpha);
        }
      `,
    });

    this.shootingStarMesh = new THREE.Mesh(geo, this.shootingStarMat);
    this.shootingStarMesh.frustumCulled = false;
    this.shootingStarMesh.renderOrder = 2;
    this.shootingStarMesh.userData.skipGTAO = true;
    this.shootingStarMesh.visible = false;
    this.group.add(this.shootingStarMesh);
  }

  private spawnShootingStar(playerPos: THREE.Vector3): void {
    // 偏向北侧冰湖/极光/雪山高空（玩家无论在广场、栈桥、山顶或环湖驾车都极易偶遇）
    const anchorX = playerPos.x * 0.25 + (Math.random() - 0.5) * 190;
    const anchorZ = -105 - Math.random() * 88;
    const startY = 88 + Math.random() * 44;

    const dirSign = Math.random() < 0.5 ? 1 : -1;
    const spanX = dirSign * (54 + Math.random() * 34);
    const dropY = 24 + Math.random() * 18;
    const spanZ = (Math.random() - 0.5) * 34;

    this.shootingStarStart.set(anchorX - spanX * 0.35, startY, anchorZ - spanZ * 0.35);
    this.shootingStarEnd.set(anchorX + spanX * 0.65, startY - dropY, anchorZ + spanZ * 0.65);
    this.shootingStarHead.copy(this.shootingStarStart);
    this.shootingStarTail.copy(this.shootingStarStart);

    this.shootingStarActive = true;
    this.shootingStarProgress = 0;
    this.shootingStarDuration = 0.95 + Math.random() * 0.55;
    this.shootingStarTrailFrac = 0.30 + Math.random() * 0.14;
    this.shootingStarMat.uniforms.uWidth.value = 0.48 + Math.random() * 0.24;
    const tintRoll = Math.random();
    const tint = this.shootingStarMat.uniforms.uTint.value as THREE.Color;
    if (tintRoll < 0.55) {
      tint.set('#e8f5ff');
    } else if (tintRoll < 0.82) {
      tint.set('#fff3db');
    } else {
      tint.set('#d8f8f0');
    }
    this.shootingStarMat.uniforms.uAlpha.value = 0;
    this.shootingStarMesh.visible = true;
  }

  private updateShootingStar(dt: number, playerPos: THREE.Vector3): void {
    if (!this.shootingStarActive) {
      this.shootingStarCooldown -= dt;
      if (this.shootingStarCooldown <= 0) {
        this.spawnShootingStar(playerPos);
        this.shootingStarCooldown = 7 + Math.random() * 7;
      }
      return;
    }

    this.shootingStarProgress += dt / this.shootingStarDuration;
    if (this.shootingStarProgress >= 1) {
      this.shootingStarActive = false;
      this.shootingStarMat.uniforms.uAlpha.value = 0;
      this.shootingStarMesh.visible = false;
      return;
    }

    const p = this.shootingStarProgress;
    const headT = Math.min(1, p / 0.85);
    const trailScale = this.shootingStarTrailFrac * 0.85;
    const tailRaw = (p - trailScale) / Math.max(0.05, 1 - trailScale);
    const tailT = Math.max(0, Math.min(headT - 0.015, tailRaw));

    this.shootingStarHead.lerpVectors(this.shootingStarStart, this.shootingStarEnd, headT);
    this.shootingStarTail.lerpVectors(this.shootingStarStart, this.shootingStarEnd, Math.max(0, tailT));

    const envIn = THREE.MathUtils.smoothstep(p, 0.0, 0.16);
    const envOut = 1 - THREE.MathUtils.smoothstep(p, 0.62, 1.0);
    const weatherMul = this.weather === 'heavy_snow' ? 0.52 : this.weather === 'aurora_clear' ? 1.0 : 0.88;
    this.shootingStarMat.uniforms.uAlpha.value = envIn * envOut * weatherMul;
  }

  private createAuroraRibbon(width: number, height: number, segs: number): THREE.Mesh {
    const geo = new THREE.PlaneGeometry(width, height, segs, 6);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const t = x / (width * 0.5);
      pos.setZ(i, Math.sin(t * Math.PI * 0.85) * 20 + t * t * 14);
    }
    geo.computeVertexNormals();
    return new THREE.Mesh(geo, this.auroraMat);
  }

  private buildSkyBlessingBanner(): void {
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 256;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to create sky blessing canvas context');

    this.skyBlessingCanvas = canvas;
    this.skyBlessingCtx = ctx;
    this.skyBlessingTex = new THREE.CanvasTexture(canvas);
    this.skyBlessingTex.colorSpace = THREE.SRGBColorSpace;
    this.skyBlessingTex.anisotropy = 4;

    const width = 96;
    const height = 24;
    const geo = new THREE.PlaneGeometry(width, height, 40, 6);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const t = x / (width * 0.5);
      // 柔和向村庄方向（+Z）弧形环抱并略微拱起
      pos.setZ(i, t * t * 10.5);
      pos.setY(i, y - t * t * 1.7);
    }
    geo.computeVertexNormals();

    this.skyBlessingMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      fog: false,
      uniforms: {
        uMap: { value: this.skyBlessingTex },
        uAlpha: { value: 0.0 },
        uTime: { value: 0.0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        uniform float uTime;
        void main() {
          vUv = uv;
          vec3 p = position;
          p.y += sin(uv.x * 6.28318 + uTime * 0.45) * 0.6;
          p.z += cos(uv.x * 4.71238 - uTime * 0.32) * 0.45;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform sampler2D uMap;
        uniform float uAlpha;
        uniform float uTime;

        void main() {
          vec2 uv = clamp(vUv, 0.0, 1.0);
          vec4 tex = texture2D(uMap, uv);
          float edgeX = smoothstep(0.0, 0.09, uv.x) * smoothstep(1.0, 0.91, uv.x);
          float edgeY = smoothstep(0.0, 0.14, uv.y) * smoothstep(1.0, 0.86, uv.y);
          float shimmer = 0.93 + 0.07 * sin(uv.x * 16.0 - uTime * 1.15 + uv.y * 4.0);

          float alpha = clamp(tex.a * edgeX * edgeY * uAlpha, 0.0, 1.0);
          if (alpha < 0.004) discard;

          vec3 linCol = pow(max(tex.rgb, vec3(1e-4)), vec3(1.8)) * 1.32;
          vec3 col = clamp(linCol * shimmer, 0.0, 1.55);
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });

    this.skyBlessingMesh = new THREE.Mesh(geo, this.skyBlessingMat);
    this.skyBlessingMesh.position.set(0, 42, -92);
    this.skyBlessingMesh.renderOrder = 3;
    this.skyBlessingMesh.frustumCulled = false;
    this.skyBlessingMesh.userData.skipGTAO = true;
    this.skyBlessingMesh.visible = false;
    this.group.add(this.skyBlessingMesh);
  }

  /**
   * 00:00 零点（或预览）点亮北方高空星尘极光祝福丝带
   */
  showSkyBlessing(title: string, msg: string): void {
    const ctx = this.skyBlessingCtx;
    const w = this.skyBlessingCanvas.width;
    const h = this.skyBlessingCanvas.height;
    ctx.clearRect(0, 0, w, h);

    const safeTitle = (title || '圣诞零点快乐').trim();
    const safeMsg = (msg || '').trim();

    // 1) 极光星尘半透明晕带底衬（四周自然羽化为零，绝无硬矩形边框）
    const auraGrad = ctx.createRadialGradient(w * 0.5, h * 0.5, 22, w * 0.5, h * 0.5, w * 0.47);
    auraGrad.addColorStop(0, 'rgba(34, 92, 108, 0.38)');
    auraGrad.addColorStop(0.38, 'rgba(24, 58, 92, 0.24)');
    auraGrad.addColorStop(0.72, 'rgba(138, 104, 52, 0.10)');
    auraGrad.addColorStop(1, 'rgba(8, 18, 36, 0)');
    ctx.fillStyle = auraGrad;
    ctx.fillRect(0, 0, w, h);

    // 柔和金暖星光中心晕
    const coreGlow = ctx.createRadialGradient(w * 0.5, h * 0.48, 8, w * 0.5, h * 0.48, w * 0.32);
    coreGlow.addColorStop(0, 'rgba(255, 226, 162, 0.24)');
    coreGlow.addColorStop(0.55, 'rgba(116, 224, 198, 0.08)');
    coreGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = coreGlow;
    ctx.fillRect(0, 0, w, h);

    // 2) 细微弧形星尘流丝与星芒点缀
    ctx.save();
    const lineGrad = ctx.createLinearGradient(w * 0.12, 0, w * 0.88, 0);
    lineGrad.addColorStop(0, 'rgba(255, 224, 150, 0)');
    lineGrad.addColorStop(0.25, 'rgba(255, 224, 150, 0.42)');
    lineGrad.addColorStop(0.5, 'rgba(255, 245, 214, 0.68)');
    lineGrad.addColorStop(0.75, 'rgba(140, 232, 212, 0.42)');
    lineGrad.addColorStop(1, 'rgba(140, 232, 212, 0)');
    ctx.strokeStyle = lineGrad;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(w * 0.14, h * 0.18);
    ctx.quadraticCurveTo(w * 0.5, h * 0.09, w * 0.86, h * 0.18);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(w * 0.18, h * 0.84);
    ctx.quadraticCurveTo(w * 0.5, h * 0.92, w * 0.82, h * 0.84);
    ctx.stroke();

    // 确定性星尘亮点
    let seed = 20261225;
    const rand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < 64; i++) {
      const sx = w * (0.09 + rand() * 0.82);
      const sy = h * (0.12 + rand() * 0.76);
      const distCenter = Math.hypot((sx - w * 0.5) / (w * 0.44), (sy - h * 0.5) / (h * 0.44));
      if (distCenter > 1.0) continue;
      const sr = 0.9 + rand() * 2.1;
      const alpha = (1 - distCenter * 0.75) * (0.35 + rand() * 0.55);
      ctx.fillStyle = i % 3 === 0 ? `rgba(170, 245, 230, ${alpha})` : `rgba(255, 236, 186, ${alpha})`;
      ctx.beginPath();
      ctx.arc(sx, sy, sr, 0, Math.PI * 2);
      ctx.fill();
      if (sr > 2.3) {
        ctx.strokeStyle = `rgba(255, 244, 214, ${alpha * 0.7})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(sx - sr * 2.6, sy);
        ctx.lineTo(sx + sr * 2.6, sy);
        ctx.moveTo(sx, sy - sr * 2.6);
        ctx.lineTo(sx, sy + sr * 2.6);
        ctx.stroke();
      }
    }
    ctx.restore();

    // 3) 典雅金象牙主标题与温暖祝福副文（自动适配字号防裁剪）
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const maxTextWidth = w * 0.84;
    let titleSize = safeMsg ? 56 : 68;
    const titleFamily = '"Songti SC", "STSong", "Noto Serif SC", Georgia, "Times New Roman", serif';
    ctx.font = `700 ${titleSize}px ${titleFamily}`;
    while (titleSize > 28 && ctx.measureText(safeTitle).width > maxTextWidth) {
      titleSize -= 2;
      ctx.font = `700 ${titleSize}px ${titleFamily}`;
    }

    const titleY = safeMsg ? h * 0.40 : h * 0.50;
    const titleGrad = ctx.createLinearGradient(0, titleY - titleSize * 0.6, 0, titleY + titleSize * 0.6);
    titleGrad.addColorStop(0, '#fffdf5');
    titleGrad.addColorStop(0.55, '#ffe5a8');
    titleGrad.addColorStop(1, '#f0be6a');

    ctx.shadowColor = 'rgba(255, 205, 118, 0.78)';
    ctx.shadowBlur = 18;
    ctx.fillStyle = titleGrad;
    ctx.fillText(safeTitle, w * 0.5, titleY);

    if (safeMsg) {
      let msgSize = 30;
      const msgFamily = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif';
      ctx.font = `500 ${msgSize}px ${msgFamily}`;
      while (msgSize > 18 && ctx.measureText(safeMsg).width > maxTextWidth) {
        msgSize -= 1.5;
        ctx.font = `500 ${msgSize}px ${msgFamily}`;
      }
      ctx.shadowColor = 'rgba(130, 210, 235, 0.55)';
      ctx.shadowBlur = 12;
      ctx.fillStyle = '#f6efe0';
      ctx.fillText(safeMsg, w * 0.5, h * 0.68);
    }
    ctx.restore();

    this.skyBlessingTex.needsUpdate = true;
    this.skyBlessingMesh.visible = true;
    this.skyBlessingTargetAlpha = 0.92;
  }

  private buildSnowParticles(): void {
    const count = this.maxSnowCount;
    this.snowPositions = new Float32Array(count * 3);
    this.snowSpeeds = new Float32Array(count);
    this.snowPhases = new Float32Array(count);
    const flakeMeta = new Float32Array(count * 4);

    for (let i = 0; i < count; i++) {
      this.snowPositions[i * 3] = (Math.random() - 0.5) * this.snowBoxSize;
      this.snowPositions[i * 3 + 1] = Math.random() * this.snowHeight;
      this.snowPositions[i * 3 + 2] = (Math.random() - 0.5) * this.snowBoxSize;

      const fallSpeed = 1.85 + Math.random() * 2.45;
      const phase = Math.random() * Math.PI * 2;
      const baseRadius = 0.022 + Math.random() * 0.023; // ~0.044..0.090m crisp delicate crystals
      const seed = Math.random();

      this.snowSpeeds[i] = fallSpeed;
      this.snowPhases[i] = phase;

      flakeMeta[i * 4] = baseRadius;
      flakeMeta[i * 4 + 1] = phase;
      flakeMeta[i * 4 + 2] = fallSpeed;
      flakeMeta[i * 4 + 3] = seed;
    }

    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute(
      'position',
      new THREE.BufferAttribute(
        new Float32Array([
          -0.5, -0.5, 0,
           0.5, -0.5, 0,
          -0.5,  0.5, 0,
           0.5,  0.5, 0,
        ]),
        3,
      ),
    );
    geo.setAttribute(
      'uv',
      new THREE.BufferAttribute(
        new Float32Array([
          0, 0,
          1, 0,
          0, 1,
          1, 1,
        ]),
        2,
      ),
    );
    geo.setIndex([0, 1, 2, 2, 1, 3]);

    this.snowPosAttr = new THREE.InstancedBufferAttribute(this.snowPositions, 3);
    this.snowPosAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aInstancePos', this.snowPosAttr);
    geo.setAttribute('aFlakeMeta', new THREE.InstancedBufferAttribute(flakeMeta, 4));
    geo.instanceCount = this.qualitySnowCap;

    // Single-draw-call instanced motion-streaked, near-faded, screen-size-clamped, headlight-illuminated snowfall
    this.snowMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      fog: false,
      uniforms: {
        uTime: { value: 0 },
        uWindVel: { value: new THREE.Vector3(1.2, 0, 0.6) },
        uFallMul: { value: 1.0 },
        uCarVelocity: { value: new THREE.Vector3(0, 0, 0) },
        uHeadlightOrigin: { value: new THREE.Vector3(0, -999, 0) },
        uHeadlightDir: { value: new THREE.Vector3(0, 0, -1) },
        uHeadlightPower: { value: 0.0 },
        uOpacity: { value: 0.86 },
        uSizeScale: { value: 1.0 },
        uFogDensity: { value: 0.0065 },
        uMobileMode: getShaderMobileUniform(),
      },
      vertexShader: /* glsl */ `
        attribute vec3 aInstancePos;
        attribute vec4 aFlakeMeta; // x=baseRadius, y=phase, z=fallSpeed, w=seed

        uniform float uTime;
        uniform vec3 uWindVel;
        uniform float uFallMul;
        uniform vec3 uCarVelocity;
        uniform vec3 uHeadlightOrigin;
        uniform vec3 uHeadlightDir;
        uniform float uHeadlightPower;
        uniform float uOpacity;
        uniform float uSizeScale;
        uniform float uFogDensity;
        uniform float uMobileMode;

        varying vec2 vUv;
        varying vec3 vColor;
        varying float vAlpha;

        void main() {
          vUv = uv;

          vec3 worldCenter = (modelMatrix * vec4(aInstancePos, 1.0)).xyz;
          vec4 mvCenter = viewMatrix * vec4(worldCenter, 1.0);
          float viewDist = -mvCenter.z;
          float camDist = length(mvCenter.xyz);

          // Collapse flakes behind/too close to camera (<0.8m) or beyond box fadeout
          if (viewDist < 0.8 || camDist < 0.8 || viewDist > 47.0) {
            vColor = vec3(0.0);
            vAlpha = 0.0;
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          float flutterX = sin(uTime * 1.1 + aFlakeMeta.y) * 0.6;
          float flutterZ = cos(uTime * 0.9 + aFlakeMeta.y) * 0.5;
          vec3 flakeVelWorld = vec3(
            uWindVel.x + flutterX,
            -aFlakeMeta.z * uFallMul,
            uWindVel.z + flutterZ
          );

          // Relative velocity projected onto camera image plane (including perspective radial rush!)
          vec3 relVelWorld = flakeVelWorld - uCarVelocity;
          vec3 relVelView = (viewMatrix * vec4(relVelWorld, 0.0)).xyz;
          vec2 vPlane = relVelView.xy + (relVelView.z / max(viewDist, 2.0)) * mvCenter.xy;

          float speed2d = length(vPlane);
          vec2 streakDir = speed2d > 0.001 ? (vPlane / speed2d) : vec2(0.0, -1.0);
          vec2 perpDir = vec2(-streakDir.y, streakDir.x);

          float carSpeed = length(uCarVelocity);
          float driveBlend = smoothstep(1.2, 14.0, carSpeed);

          // Crisp crystal size with gentle far-distance readability floor + strict near-lens screen-space ceiling
          float baseR = aFlakeMeta.x * uSizeScale * (1.0 + clamp(viewDist, 0.0, 42.0) * 0.018);
          float windElong = min(speed2d * 0.0055, baseR * 0.55);
          float driveElong = min(speed2d * (0.018 + 0.022 * driveBlend), 0.56);
          float halfLen = baseR + mix(windElong, driveElong, driveBlend);
          float streakFactor = clamp((halfLen - baseR) / max(baseR * 6.0, 0.01), 0.0, 1.0);
          float halfWidth = baseR * mix(1.0, 0.68, streakFactor);

          // 屏幕空间角尺寸上限（移动端 ~16px / 桌面端 ~26px），杜绝近镜头雪花膨胀成大面积半透方块过绘制
          float projScale = max(0.5, projectionMatrix[1][1]);
          float maxNdcHalfW = mix(0.036, 0.019, uMobileMode);
          float maxWorldHalfW = (viewDist * maxNdcHalfW) / projScale;
          float maxWorldHalfL = mix(maxWorldHalfW * 1.55, (viewDist * mix(0.14, 0.075, uMobileMode)) / projScale, driveBlend);
          halfWidth = min(halfWidth, maxWorldHalfW);
          halfLen = min(halfLen, maxWorldHalfL);

          vec2 local = position.xy * 2.0;
          vec3 viewOffset = vec3(perpDir * (local.x * halfWidth) + streakDir * (local.y * halfLen), 0.0);
          gl_Position = projectionMatrix * vec4(mvCenter.xyz + viewOffset, 1.0);

          // Headlight cone illumination (warm golden scatter #ffe3b0 vs moonlit blue #c8dcf4)
          vec3 toFlake = worldCenter - uHeadlightOrigin;
          float hlDist = length(toFlake);
          vec3 toFlakeDir = toFlake / max(hlDist, 0.001);
          float hlDirLen = length(uHeadlightDir);
          vec3 hlDir = hlDirLen > 0.001 ? (uHeadlightDir / hlDirLen) : vec3(0.0, 0.0, -1.0);
          float coneAlign = dot(toFlakeDir, hlDir);
          float coneMask = smoothstep(0.76, 0.93, coneAlign);
          float distMask = (1.0 - smoothstep(26.0, 42.5, hlDist)) * smoothstep(0.5, 2.2, hlDist);
          float nearBoost = 1.0 / (1.0 + hlDist * hlDist * 0.0055);
          float hlFactor = clamp(coneMask * distMask * uHeadlightPower * (0.68 + 0.92 * nearBoost), 0.0, 1.4);

          vec3 coolSnow = vec3(0.784, 0.863, 0.957); // #c8dcf4
          vec3 warmBeam = vec3(1.0, 0.890, 0.690);   // #ffe3b0
          float twinkle = 0.84 + 0.16 * sin(uTime * (2.2 + aFlakeMeta.w * 2.8) + aFlakeMeta.y * 3.0);
          vec3 col = mix(coolSnow, warmBeam, clamp(hlFactor * 1.1, 0.0, 1.0));
          col *= twinkle * (0.92 + hlFactor * 0.65);
          vColor = clamp(col, 0.0, 1.75);

          // Smooth near-camera fadeout (<1.4m smoothly fades out to zero, preventing lens-plane overdraw spikes)
          float nearFade = smoothstep(0.8, 1.5, camDist) * smoothstep(0.8, 2.6, viewDist);
          float farFade = 1.0 - smoothstep(30.0, 44.5, viewDist);
          float streakAlpha = mix(1.0, 0.82, streakFactor);
          float beamVis = mix(0.72, 1.0, clamp(hlFactor, 0.0, 1.0));
          float fogAtten = exp(-uFogDensity * uFogDensity * viewDist * viewDist * 0.65);

          vAlpha = uOpacity * nearFade * farFade * streakAlpha * beamVis * fogAtten * (0.72 + 0.28 * aFlakeMeta.w);
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        varying vec3 vColor;
        varying float vAlpha;

        void main() {
          vec2 uv = clamp(vUv, 0.0, 1.0);
          vec2 p = uv * 2.0 - 1.0;
          float r2 = dot(p, p);
          float circleMask = 1.0 - smoothstep(0.84, 1.0, r2);

          float core = exp(-r2 * 5.2);
          float halo = smoothstep(1.0, 0.12, sqrt(clamp(r2, 0.0, 1.0))) * 0.36;
          float shape = clamp(core * 0.88 + halo, 0.0, 1.0);
          float alpha = clamp(shape * circleMask * vAlpha, 0.0, 1.0);

          // depthWrite=false 下 alpha=0 零影响混合，无需 discard 阻塞移动端 TBDR
          gl_FragColor = vec4(clamp(vColor, 0.0, 1.75), alpha);
        }
      `,
    });

    this.snowGeometry = geo;
    this.snowMesh = new THREE.Mesh(geo, this.snowMaterial);
    this.snowMesh.frustumCulled = false;
    this.snowMesh.renderOrder = 4;
    this.snowMesh.userData.skipGTAO = true;
    this.group.add(this.snowMesh);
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
    this.applyPointSizeCeiling(trailMat, 22.0, 40.0);
    const trailPoints = new THREE.Points(this.santaTrailGeo, trailMat);
    trailPoints.frustumCulled = false;
    this.group.add(trailPoints);

    this.santaGroup.visible = false;
    this.group.add(this.santaGroup);
  }

  private applyPointSizeCeiling(mat: THREE.PointsMaterial, maxMobilePx: number, maxDesktopPx: number): void {
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uMobileMode = getShaderMobileUniform();
      shader.uniforms.uMaxMobilePx = { value: maxMobilePx };
      shader.uniforms.uMaxDesktopPx = { value: maxDesktopPx };
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform float uMobileMode;
          uniform float uMaxMobilePx;
          uniform float uMaxDesktopPx;`,
        )
        .replace(
          '#include <logdepthbuf_vertex>',
          `float pAtmMaxPx = mix(uMaxDesktopPx, uMaxMobilePx, uMobileMode);
          gl_PointSize = clamp(gl_PointSize, 1.0, pAtmMaxPx);
          #include <logdepthbuf_vertex>`,
        );
    };
    mat.customProgramCacheKey = () => `atm-points-cap-v1-${maxMobilePx}-${maxDesktopPx}`;
  }

  setWeather(mode: WeatherMode): void {
    this.weather = mode;
    if (mode === 'light_snow') {
      this.targetFogDensity = 0.0065;
      this.targetAuroraAlpha = 0.46;
      this.snowIntensity = 0.62;
    } else if (mode === 'heavy_snow') {
      this.targetFogDensity = 0.0108;
      this.targetAuroraAlpha = 0.16;
      this.snowIntensity = 1.0;
    } else {
      this.targetFogDensity = 0.004;
      this.targetAuroraAlpha = 0.86;
      this.snowIntensity = 0.22;
    }
  }

  setQuality(quality: QualityMode): void {
    this.qualitySnowCap = quality === 'smooth' ? 1300 : this.maxSnowCount;
    if (this.snowMaterial) {
      this.snowMaterial.uniforms.uSizeScale.value = quality === 'smooth' ? 1.08 : 1.0;
    }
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
    const zLine = -32 + Math.random() * 68;
    const yStart = 34 + Math.random() * 4;
    const yEnd = 34 + Math.random() * 4;
    this.santaPathStart.set(leftToRight ? -125 : 125, yStart, zLine - 16);
    this.santaPathEnd.set(leftToRight ? 125 : -125, yEnd, zLine + 16);
    this.santaTrailPositions.fill(0);
    this.santaTrailGeo.attributes.position.needsUpdate = true;
    this.onSantaPass?.();
  }

  launchFirework(originX: number, originZ: number, headingRad: number): void {
    const dist = 28 + Math.random() * 30;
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

  update(
    dt: number,
    elapsed: number,
    playerPos: THREE.Vector3,
    scene: THREE.Scene,
    motionCtx?: SnowMotionContext,
  ): void {
    this.skyMat.uniforms.uTime.value = elapsed;
    this.auroraMat.uniforms.uTime.value = elapsed;

    if (this.skyBlessingMesh && (this.skyBlessingTargetAlpha > 0 || this.skyBlessingAlpha > 0.001)) {
      this.skyBlessingAlpha = THREE.MathUtils.lerp(
        this.skyBlessingAlpha,
        this.skyBlessingTargetAlpha,
        Math.min(1, dt * 1.15),
      );
      this.skyBlessingMat.uniforms.uAlpha.value = this.skyBlessingAlpha;
      this.skyBlessingMat.uniforms.uTime.value = elapsed;
      if (this.skyBlessingTargetAlpha === 0 && this.skyBlessingAlpha < 0.004) {
        this.skyBlessingAlpha = 0;
        this.skyBlessingMesh.visible = false;
      }
    }

    if (this.finaleBoost > 0) {
      this.finaleBoost = Math.max(0, this.finaleBoost - dt);
    }
    const desiredAurora = Math.min(0.90, this.targetAuroraAlpha + (this.finaleBoost > 0 ? 0.35 : 0));
    this.auroraMat.uniforms.uIntensity.value = THREE.MathUtils.lerp(
      this.auroraMat.uniforms.uIntensity.value,
      desiredAurora,
      dt * 1.4,
    );

    this.updateShootingStar(dt, playerPos);

    let currentFogDensity = this.targetFogDensity;
    if (scene.fog instanceof THREE.FogExp2) {
      scene.fog.density = THREE.MathUtils.lerp(scene.fog.density, this.targetFogDensity, dt * 1.4);
      currentFogDensity = scene.fog.density;
    }

    const activeSnowCount = Math.min(
      this.maxSnowCount,
      Math.max(0, Math.floor(this.qualitySnowCap * this.snowIntensity)),
    );
    const windX = this.weather === 'heavy_snow' ? 3.8 : this.weather === 'light_snow' ? 1.2 : 0.4;
    const windZ = this.weather === 'heavy_snow' ? 1.9 : 0.6;
    const fallMul = this.weather === 'heavy_snow' ? 1.45 : 1.0;
    const boxSize = this.snowBoxSize;
    const halfBox = boxSize * 0.5;
    const heightSpan = this.snowHeight;
    const minY = playerPos.y - 4.0;
    const pos = this.snowPositions;

    // Update GPU snow uniforms for velocity motion streaks & headlight cone illumination
    const uniforms = this.snowMaterial.uniforms;
    uniforms.uTime.value = elapsed;
    (uniforms.uWindVel.value as THREE.Vector3).set(windX, 0, windZ);
    uniforms.uFallMul.value = fallMul;
    uniforms.uFogDensity.value = currentFogDensity;
    uniforms.uOpacity.value = this.weather === 'heavy_snow' ? 0.92 : this.weather === 'light_snow' ? 0.84 : 0.74;

    if (motionCtx?.carVelocity) {
      (uniforms.uCarVelocity.value as THREE.Vector3).copy(motionCtx.carVelocity);
    } else {
      (uniforms.uCarVelocity.value as THREE.Vector3).set(0, 0, 0);
    }

    if (motionCtx?.headlightOrigin && motionCtx?.headlightDir && (motionCtx.headlightPower ?? 0) > 0) {
      (uniforms.uHeadlightOrigin.value as THREE.Vector3).copy(motionCtx.headlightOrigin);
      (uniforms.uHeadlightDir.value as THREE.Vector3).copy(motionCtx.headlightDir);
      uniforms.uHeadlightPower.value = motionCtx.headlightPower ?? 0;
    } else {
      uniforms.uHeadlightPower.value = 0;
    }

    for (let i = 0; i < activeSnowCount; i++) {
      const idx = i * 3;
      let fx = pos[idx];
      let fy = pos[idx + 1];
      let fz = pos[idx + 2];

      const phase = this.snowPhases[i];
      fx += (windX + Math.sin(elapsed * 1.1 + phase) * 0.6) * dt;
      fy -= this.snowSpeeds[i] * fallMul * dt;
      fz += (windZ + Math.cos(elapsed * 0.9 + phase) * 0.5) * dt;

      // Modulo wrap around player so fast driving and instant landmark teleports keep snow uniform
      let dx = fx - playerPos.x;
      if (dx > halfBox || dx < -halfBox) {
        dx = ((((dx + halfBox) % boxSize) + boxSize) % boxSize) - halfBox;
        fx = playerPos.x + dx;
      }

      let dz = fz - playerPos.z;
      if (dz > halfBox || dz < -halfBox) {
        dz = ((((dz + halfBox) % boxSize) + boxSize) % boxSize) - halfBox;
        fz = playerPos.z + dz;
      }

      const dy = fy - minY;
      if (dy < 0 || dy > heightSpan) {
        fy = minY + ((((dy % heightSpan) + heightSpan) % heightSpan));
      }

      if (isInsideCabin(fx, fz) && fy < 12) {
        fy = minY + heightSpan - 1.5;
      }

      pos[idx] = fx;
      pos[idx + 1] = fy;
      pos[idx + 2] = fz;
    }

    this.snowGeometry.instanceCount = activeSnowCount;
    this.snowPosAttr.needsUpdate = true;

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
        const p = this.tmpSantaPos.lerpVectors(
          this.santaPathStart,
          this.santaPathEnd,
          this.santaProgress,
        );
        p.y += Math.sin(this.santaProgress * Math.PI) * 10 + Math.sin(elapsed * 2.2) * 0.9;
        this.santaGroup.position.copy(p);

        const dir = this.tmpSantaDir.subVectors(this.santaPathEnd, this.santaPathStart);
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
