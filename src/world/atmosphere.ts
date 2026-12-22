import * as THREE from 'three';
import type { QualityMode, WeatherMode } from '../types';
import { createGlowTexture } from './textures';
import { isInsideCabin } from './terrain';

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

        void main() {
          vec3 d = normalize(vDir + vec3(0.0, 1e-6, 0.0));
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

          // 柔和清冷高空月辉（严格正底数 pow 防 NaN，不爆亮成白斑）
          vec3 moonDir = normalize(vec3(-0.42, 0.42, -0.80));
          float mDot = clamp(dot(d, moonDir), 1e-4, 1.0);
          float moonDisc = smoothstep(0.9990, 0.9994, mDot);
          float moonHalo = pow(mDot, 28.0) * 0.14 + pow(mDot, 240.0) * 0.28;
          col += vec3(0.68, 0.82, 0.98) * moonHalo + vec3(0.94, 0.97, 1.0) * moonDisc * 0.95;

          gl_FragColor = vec4(clamp(col, 0.0, 4.0), 1.0);
        }
      `,
    });
    const skyMesh = new THREE.Mesh(new THREE.SphereGeometry(340, 32, 20), this.skyMat);
    skyMesh.userData.skipGTAO = true;
    this.group.add(skyMesh);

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
          // Clamp vUv to [0, 1] so 4x MSAA edge extrapolation can never push (1.0 - uv.y) negative into pow() -> NaN
          vec2 uv = clamp(vUv, 0.0, 1.0);
          float curtain =
            0.5 + 0.5 * sin(uv.x * 22.0 + uTime * 0.35 + sin(uv.x * 8.0 - uTime * 0.15) * 2.2);
          float streaks =
            0.55 + 0.45 * sin(uv.x * 54.0 - uTime * 0.55 + uv.y * 2.2);

          float vertFade =
            smoothstep(0.0, 0.24, uv.y) *
            pow(max(1e-4, 1.0 - uv.y), 1.75) *
            smoothstep(1.0, 0.92, uv.y);
          float edgeFade = smoothstep(0.0, 0.18, uv.x) * smoothstep(1.0, 0.82, uv.x);

          vec3 emerald = vec3(0.12, 0.68, 0.52);
          vec3 teal    = vec3(0.14, 0.52, 0.68);
          vec3 violet  = vec3(0.38, 0.22, 0.58);

          vec3 col = mix(emerald, teal, smoothstep(0.2, 0.6, uv.y));
          col = mix(col, violet, smoothstep(0.58, 0.94, uv.y));

          float alpha = clamp(curtain * streaks * vertFade * edgeFade * uIntensity, 0.0, 1.0);
          gl_FragColor = vec4(clamp(col, 0.0, 2.0), alpha);
        }
      `,
    });

    const auroraRibbon1 = this.createAuroraRibbon(320, 58, 48);
    auroraRibbon1.position.set(-10, 54, -172);
    auroraRibbon1.rotation.y = 0.16;
    auroraRibbon1.userData.skipGTAO = true;
    this.group.add(auroraRibbon1);

    const auroraRibbon2 = this.createAuroraRibbon(260, 48, 40);
    auroraRibbon2.position.set(44, 62, -148);
    auroraRibbon2.rotation.y = -0.34;
    auroraRibbon2.userData.skipGTAO = true;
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

    // Single-draw-call instanced motion-streaked, near-faded, headlight-illuminated snowfall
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

        varying vec2 vUv;
        varying vec3 vColor;
        varying float vAlpha;

        void main() {
          vUv = uv;

          vec3 worldCenter = (modelMatrix * vec4(aInstancePos, 1.0)).xyz;
          vec4 mvCenter = viewMatrix * vec4(worldCenter, 1.0);
          float viewDist = -mvCenter.z;

          // Collapse flakes behind/too close to camera or beyond box fadeout
          if (viewDist < 1.15 || viewDist > 47.0) {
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

          // Crisp crystal size with gentle far-distance readability floor
          float baseR = aFlakeMeta.x * uSizeScale * (1.0 + clamp(viewDist, 0.0, 42.0) * 0.018);
          float windElong = min(speed2d * 0.0055, baseR * 0.55);
          float driveElong = min(speed2d * (0.018 + 0.022 * driveBlend), 0.56);
          float halfLen = baseR + mix(windElong, driveElong, driveBlend);
          float streakFactor = clamp((halfLen - baseR) / max(baseR * 6.0, 0.01), 0.0, 1.0);
          float halfWidth = baseR * mix(1.0, 0.68, streakFactor);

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

          // Smooth near-camera fadeout (zero giant blurry dots on camera lens!)
          float nearFade = smoothstep(1.3, 3.6, viewDist);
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
          if (r2 >= 1.0) discard;

          float core = exp(-r2 * 5.2);
          float halo = smoothstep(1.0, 0.12, sqrt(max(0.0, r2))) * 0.36;
          float shape = clamp(core * 0.88 + halo, 0.0, 1.0);
          float alpha = clamp(shape * vAlpha, 0.0, 1.0);
          if (alpha < 0.008) discard;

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

  update(
    dt: number,
    elapsed: number,
    playerPos: THREE.Vector3,
    scene: THREE.Scene,
    motionCtx?: SnowMotionContext,
  ): void {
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
        p.y += Math.sin(this.santaProgress * Math.PI) * 14 + Math.sin(elapsed * 2.2) * 1.1;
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
