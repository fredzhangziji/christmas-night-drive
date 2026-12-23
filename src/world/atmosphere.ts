import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { QualityMode, WeatherMode } from '../types';
import { createGlowTexture } from './textures';
import { isInsideCabin } from './terrain';
import { getShaderMobileUniform } from './shaders';

function detectMobileDevice(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window.innerWidth < 900 || /MicroMessenger|iPhone|Android/i.test(navigator.userAgent))
  );
}

/**
 * 将任意几何体转换为带顶点色的非索引 BufferGeometry（供圣诞雪橇与飞翔驯鹿合批，零属性冲突、零 NaN）
 */
function toColoredAtmGeo(
  raw: THREE.BufferGeometry,
  hexColor: number,
  shadeFn?: (x: number, y: number, z: number, col: THREE.Color) => void,
): THREE.BufferGeometry {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  raw.dispose();
  if (g.attributes.uv) g.deleteAttribute('uv');
  if (g.attributes.uv2) g.deleteAttribute('uv2');
  if (!g.attributes.normal) g.computeVertexNormals();

  const pos = g.attributes.position;
  const nor = g.attributes.normal;
  const colors = new Float32Array(pos.count * 3);
  const base = new THREE.Color(hexColor);
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    let z = pos.getZ(i);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      x = 0;
      y = 0;
      z = 0;
      pos.setXYZ(i, 0, 0, 0);
    }
    if (!Number.isFinite(nor.getX(i)) || !Number.isFinite(nor.getY(i)) || !Number.isFinite(nor.getZ(i))) {
      nor.setXYZ(i, 0, 1, 0);
    }
    tmp.copy(base);
    if (shadeFn) shadeFn(x, y, z, tmp);
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return g;
}

function normalizeGoldAtmGeo(raw: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  raw.dispose();
  for (const key of Object.keys(g.attributes)) {
    if (key !== 'position' && key !== 'normal') {
      g.deleteAttribute(key);
    }
  }
  if (!g.attributes.normal) g.computeVertexNormals();
  const pos = g.attributes.position;
  const nor = g.attributes.normal;
  for (let i = 0; i < pos.count; i++) {
    if (!Number.isFinite(pos.getX(i)) || !Number.isFinite(pos.getY(i)) || !Number.isFinite(pos.getZ(i))) {
      pos.setXYZ(i, 0, 0, 0);
    }
    if (!Number.isFinite(nor.getX(i)) || !Number.isFinite(nor.getY(i)) || !Number.isFinite(nor.getZ(i))) {
      nor.setXYZ(i, 0, 1, 0);
    }
  }
  return g;
}

function mergeAtmGeos(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(geos, false);
  for (const g of geos) g.dispose();
  if (!merged) throw new Error('AtmosphereSystem: failed to merge BufferGeometries');
  merged.computeBoundingSphere();
  merged.computeBoundingBox();
  return merged;
}

/**
 * 沿平滑 3D 样条曲线生成可变半径管体（用于驯鹿多杈鹿角、优雅弯颈、流线鹿腿、圣诞帽与弯卷金属雪橇滑轨）
 */
function createTaperedTube(
  points: [number, number, number][],
  tubularSegs: number,
  rStart: number,
  rEnd: number,
  radialSegs = 7,
  radiusProfile?: (t: number) => number,
): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
  const avgR = Math.max(0.005, (rStart + rEnd) * 0.5);
  const tube = new THREE.TubeGeometry(curve, tubularSegs, avgR, radialSegs, false);
  const pos = tube.attributes.position;
  const center = new THREE.Vector3();
  const v = new THREE.Vector3();
  const ringSize = radialSegs + 1;

  for (let i = 0; i <= tubularSegs; i++) {
    const t = i / tubularSegs;
    curve.getPointAt(t, center);
    const targetR = radiusProfile ? radiusProfile(t) : THREE.MathUtils.lerp(rStart, rEnd, t);
    const scale = targetR / avgR;
    for (let j = 0; j < ringSize; j++) {
      const idx = i * ringSize + j;
      if (idx >= pos.count) continue;
      v.fromBufferAttribute(pos, idx).sub(center).multiplyScalar(scale).add(center);
      pos.setXYZ(idx, v.x, v.y, v.z);
    }
  }
  pos.needsUpdate = true;
  tube.computeVertexNormals();
  return tube;
}

interface FlyingReindeerRig {
  baseX: number;
  baseY: number;
  baseZ: number;
  scale: number;
  phase: number;
  isRudolph: boolean;
}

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
  private isMobile = detectMobileDevice();
  private readonly maxSnowCount = 2600;
  private qualitySnowCap = 2400;
  private auroraQualityMul = 1.0;
  private snowBoxSize = 92;
  private snowHeight = 42;
  private tmpSantaPos = new THREE.Vector3();
  private tmpSantaTan = new THREE.Vector3();
  private tmpSantaTanPrev = new THREE.Vector3();
  private tmpSantaTanNext = new THREE.Vector3();
  private tmpSantaTrailPt = new THREE.Vector3();
  private tmpDeerObj = new THREE.Object3D();
  private tmpLegObj = new THREE.Object3D();
  private tmpDeerMat = new THREE.Matrix4();
  private tmpLegMat = new THREE.Matrix4();
  private tmpFinalMat = new THREE.Matrix4();
  private tmpRudolphNose = new THREE.Vector3();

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
  private santaDuration = 28;
  private santaCooldown = 48;
  private santaPassCount = 0;
  private santaCurve!: THREE.CatmullRomCurve3;
  private santaTrailPositions: Float32Array;
  private santaTrailGeo: THREE.BufferGeometry;
  private santaTrailPoints!: THREE.Points;
  private santaTrailIndex = 0;
  private flyingReindeerRigs: FlyingReindeerRig[] = [];
  private reindeerBodyInst!: THREE.InstancedMesh;
  private reindeerFrontLegInst!: THREE.InstancedMesh;
  private reindeerHindLegInst!: THREE.InstancedMesh;
  private sleighGlowBulbsInst!: THREE.InstancedMesh;
  private sleighGlowHalosInst!: THREE.InstancedMesh;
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
    this.isMobile = detectMobileDevice();
    this.qualitySnowCap = this.computeSnowCap(quality);
    this.auroraQualityMul = quality === 'cinematic' ? 1.14 : 1.0;

    // 超锐度深邃圣诞午夜星空穹顶（保留真实 HDRI 做物理环境光反射，背景用零像素模糊的清冽星空）
    this.skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        uTime: { value: 0 },
        uStarSparkle: { value: quality === 'cinematic' ? 1.18 : 1.0 },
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
        uniform float uStarSparkle;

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
                col += starTint * gStar * (0.62 * uStarSparkle);
              }
            }
          }

          // 极细锐利星辰（小颗粒高密度网格，绝不发糊成方块）
          vec3 cell = floor(d * 420.0);
          float n = hash3(cell);
          if (n > 0.9945 && h > 0.05) {
            float twinkle = 0.72 + 0.28 * sin(uTime * (1.8 + n * 4.0) + n * 120.0);
            float star = smoothstep(0.9945, 1.0, n) * twinkle * smoothstep(0.05, 0.24, h);
            col += vec3(0.78, 0.88, 1.0) * star * (0.95 * uStarSparkle);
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
    fwPoints.userData.skipGTAO = true;
    this.group.add(fwPoints);

    const trailCount = 96;
    this.santaTrailPositions = new Float32Array(trailCount * 3);
    this.santaTrailPositions.fill(-999);
    this.santaTrailGeo = new THREE.BufferGeometry();
    this.santaTrailGeo.setAttribute('position', new THREE.BufferAttribute(this.santaTrailPositions, 3));
    this.santaCurve = this.buildSantaFlightCurve(true);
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

  private computeSnowCap(quality: QualityMode): number {
    this.isMobile = detectMobileDevice();
    if (this.isMobile) {
      // 移动端电影级至多 1.15× 流畅雪量（绝不 2× 暴涨），守住 50+ FPS！
      return quality === 'cinematic' ? 1380 : 1200;
    }
    return quality === 'cinematic' ? 2400 : 1350;
  }

  /**
   * 构造掠过圣诞广场 (0, 38) 与冰湖南岸 (0, -12..26) 上空 ~22–32m 的优雅弧形飞行航线
   */
  private buildSantaFlightCurve(leftToRight: boolean): THREE.CatmullRomCurve3 {
    const dir = leftToRight ? 1 : -1;
    const zJitter = (Math.random() - 0.5) * 10;
    const yBase = 25.5 + Math.random() * 2.5;
    // 从一侧雪山上空俯冲入村 -> 优雅弧形掠过冰湖南岸与圣诞广场正上方（距地 ~22–28m，剪影与细节极清晰！）-> 缓步拉升离场
    return new THREE.CatmullRomCurve3(
      [
        new THREE.Vector3(-108 * dir, yBase + 8.5, 4 + zJitter),
        new THREE.Vector3(-56 * dir, yBase + 2.5, 24 + zJitter * 0.7),
        new THREE.Vector3(-12 * dir, yBase - 1.2, 27 + zJitter * 0.4),
        new THREE.Vector3(24 * dir, yBase - 0.4, 15 + zJitter * 0.4),
        new THREE.Vector3(64 * dir, yBase + 3.2, -2 + zJitter * 0.7),
        new THREE.Vector3(112 * dir, yBase + 9.2, -16 + zJitter),
      ],
      false,
      'catmullrom',
      0.5,
    );
  }

  private buildFlyingReindeerBodyGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const coatHex = 0x8a5b39;
    const bellyHex = 0xeadfce;
    const collarRed = 0xb81822;
    const goldBell = 0xf2c65e;
    const antlerHex = 0xe2d6c0;

    // 1) 有机雕塑感流线躯干（LatheGeometry 绕 Y 轴旋转后转至 +X 朝前，收腰挺胸、丰满后臀）
    const profile: THREE.Vector2[] = [
      new THREE.Vector2(0.008, -0.78),
      new THREE.Vector2(0.14, -0.70),
      new THREE.Vector2(0.25, -0.54),
      new THREE.Vector2(0.275, -0.38),
      new THREE.Vector2(0.245, -0.14),
      new THREE.Vector2(0.238, 0.08),
      new THREE.Vector2(0.285, 0.34),
      new THREE.Vector2(0.295, 0.50),
      new THREE.Vector2(0.22, 0.65),
      new THREE.Vector2(0.09, 0.74),
      new THREE.Vector2(0.008, 0.77),
    ];
    const torso = new THREE.LatheGeometry(profile, 14);
    torso.rotateZ(-Math.PI / 2); // 本地 +Y -> +X（胸前朝 +X）
    const tPos = torso.attributes.position;
    for (let i = 0; i < tPos.count; i++) {
      const x = tPos.getX(i);
      let y = tPos.getY(i);
      let z = tPos.getZ(i) * 0.75; // 两侧收窄成矫健驯鹿体态
      // 腹部轻收腰、胸廓饱满下沉、肩隆微抬
      const waistT = Math.exp(-Math.pow((x + 0.08) / 0.32, 2));
      const chestT = Math.exp(-Math.pow((x - 0.42) / 0.28, 2));
      const croupT = Math.exp(-Math.pow((x + 0.44) / 0.26, 2));
      if (y < 0) {
        y += waistT * 0.075;
        y -= chestT * 0.055;
      } else {
        y += chestT * 0.045 + croupT * 0.03;
      }
      z *= 1.0 + chestT * 0.08 + croupT * 0.05;
      tPos.setXYZ(i, x, y, z);
    }
    tPos.needsUpdate = true;
    torso.computeVertexNormals();
    parts.push(
      toColoredAtmGeo(torso, coatHex, (x, y, _z, col) => {
        const bellyT = THREE.MathUtils.smoothstep(-0.04 - y, 0.0, 0.22);
        const rumpT = THREE.MathUtils.smoothstep(-0.56 - x, 0.0, 0.18);
        const spineWarm = THREE.MathUtils.smoothstep(y, 0.10, 0.28);
        col.lerp(new THREE.Color(0x6e4429), spineWarm * 0.32);
        col.lerp(new THREE.Color(bellyHex), Math.max(bellyT * 0.85, rumpT * 0.72));
      }),
    );

    // 2) 翘起蓬松白色小尾簇
    const tail = new THREE.ConeGeometry(0.075, 0.24, 8);
    tail.rotateZ(Math.PI * 0.36);
    tail.translate(-0.80, 0.16, 0);
    parts.push(toColoredAtmGeo(tail, 0xf2ece0));

    // 3) 优雅昂起的流线脖颈 + 颈前浅奶白冬毛围领
    const neck = createTaperedTube(
      [
        [0.44, 0.08, 0],
        [0.66, 0.30, 0],
        [0.86, 0.54, 0],
        [0.98, 0.66, 0],
      ],
      10,
      0.165,
      0.102,
      9,
    );
    parts.push(
      toColoredAtmGeo(neck, coatHex, (x, y, _z, col) => {
        const throatT = THREE.MathUtils.smoothstep(x - y * 0.65, 0.40, 0.60);
        col.lerp(new THREE.Color(bellyHex), throatT * 0.86);
      }),
    );
    const ruff = new THREE.SphereGeometry(0.155, 10, 8);
    ruff.scale(0.88, 1.48, 0.78);
    ruff.rotateZ(-0.52);
    ruff.translate(0.72, 0.28, 0);
    parts.push(toColoredAtmGeo(ruff, bellyHex));

    // 4) 红金绒面胸前挽具项圈（顺沿肩隆至前胸自然斜倾）+ 腹带 + 金色小铃铛
    const harnessCollar = new THREE.TorusGeometry(0.245, 0.044, 7, 16);
    harnessCollar.scale(0.95, 1.12, 0.82);
    harnessCollar.rotateY(Math.PI / 2);
    harnessCollar.rotateZ(0.46);
    harnessCollar.translate(0.50, 0.06, 0);
    parts.push(toColoredAtmGeo(harnessCollar, collarRed));

    const girth = new THREE.TorusGeometry(0.252, 0.028, 6, 16);
    girth.scale(1.0, 1.06, 0.79);
    girth.rotateY(Math.PI / 2);
    girth.translate(0.18, 0.01, 0);
    parts.push(toColoredAtmGeo(girth, collarRed));

    const goldTrim = new THREE.TorusGeometry(0.258, 0.015, 6, 16);
    goldTrim.scale(1.0, 1.06, 0.80);
    goldTrim.rotateY(Math.PI / 2);
    goldTrim.translate(0.18, 0.01, 0);
    parts.push(toColoredAtmGeo(goldTrim, goldBell));

    for (let b = -2; b <= 2; b++) {
      const ang = b * 0.44;
      const bell = new THREE.SphereGeometry(0.036, 7, 6);
      // 沿前倾胸带下缘均布 5 颗闪耀黄铜铃铛
      bell.translate(
        0.54 + Math.cos(ang) * 0.14,
        -0.06 + (1 - Math.cos(ang)) * 0.16,
        Math.sin(ang) * 0.21,
      );
      parts.push(toColoredAtmGeo(bell, goldBell));
    }

    // 5) 轮廓分明的鹿首、纤细吻部、黑鼻头、双眸与向后轻掠的尖耳
    const skull = new THREE.SphereGeometry(0.125, 10, 8);
    skull.scale(1.26, 0.94, 0.88);
    skull.translate(1.03, 0.67, 0);
    parts.push(toColoredAtmGeo(skull, coatHex));

    const snout = createTaperedTube(
      [
        [1.06, 0.66, 0],
        [1.22, 0.61, 0],
        [1.36, 0.55, 0],
      ],
      6,
      0.095,
      0.048,
      8,
    );
    parts.push(
      toColoredAtmGeo(snout, 0x9c7658, (x, _y, _z, col) => {
        const tipT = THREE.MathUtils.smoothstep(x, 1.18, 1.36);
        col.lerp(new THREE.Color(0xd6c8b6), tipT * 0.72);
      }),
    );

    const nose = new THREE.SphereGeometry(0.046, 8, 6);
    nose.translate(1.38, 0.54, 0);
    parts.push(toColoredAtmGeo(nose, 0x241c18));

    for (const s of [-1, 1]) {
      const eye = new THREE.SphereGeometry(0.024, 6, 6);
      eye.translate(1.10, 0.70, s * 0.088);
      parts.push(toColoredAtmGeo(eye, 0x121116));

      const ear = new THREE.ConeGeometry(0.048, 0.19, 7);
      ear.scale(0.65, 1.0, 0.55);
      ear.rotateZ(0.82);
      ear.rotateX(s * 0.58);
      ear.translate(0.95, 0.80, s * 0.115);
      parts.push(toColoredAtmGeo(ear, 0x7c5134));
    }

    // 6) 精致舒展的多杈北欧驯鹿角（左右对称 C 弧主干 + 眉叉 + 中叉 + 冠叉）
    for (const s of [-1, 1]) {
      parts.push(
        toColoredAtmGeo(
          createTaperedTube(
            [
              [0.98, 0.75, s * 0.055],
              [0.86, 0.98, s * 0.17],
              [0.88, 1.24, s * 0.31],
              [1.06, 1.44, s * 0.29],
              [1.24, 1.54, s * 0.19],
            ],
            12,
            0.025,
            0.008,
            6,
          ),
          antlerHex,
        ),
      );
      // 前探眉叉
      parts.push(
        toColoredAtmGeo(
          createTaperedTube(
            [
              [0.94, 0.85, s * 0.09],
              [1.10, 0.93, s * 0.11],
              [1.24, 0.97, s * 0.075],
            ],
            6,
            0.017,
            0.007,
            5,
          ),
          antlerHex,
        ),
      );
      // 中段副叉
      parts.push(
        toColoredAtmGeo(
          createTaperedTube(
            [
              [0.87, 1.11, s * 0.24],
              [1.05, 1.20, s * 0.27],
              [1.19, 1.28, s * 0.21],
            ],
            6,
            0.015,
            0.006,
            5,
          ),
          antlerHex,
        ),
      );
      // 冠部双叉
      parts.push(
        toColoredAtmGeo(
          createTaperedTube(
            [
              [0.94, 1.32, s * 0.31],
              [0.96, 1.56, s * 0.37],
            ],
            5,
            0.013,
            0.006,
            5,
          ),
          antlerHex,
        ),
      );
      parts.push(
        toColoredAtmGeo(
          createTaperedTube(
            [
              [1.08, 1.44, s * 0.28],
              [1.18, 1.63, s * 0.31],
            ],
            5,
            0.012,
            0.005,
            5,
          ),
          antlerHex,
        ),
      );
    }

    return mergeAtmGeos(parts);
  }

  /**
   * 关节枢轴位于肩部 (0, 0, 0) 的飞翔驯鹿前腿（肌肉肩臂 + 优雅弯曲前膝 + 纤细胫骨 + 深色偶蹄）
   */
  private buildFlyingReindeerFrontLegGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const legGeo = createTaperedTube(
      [
        [0.0, 0.02, 0],
        [-0.03, -0.18, 0],
        [0.08, -0.39, 0],
        [-0.06, -0.68, 0],
        [-0.13, -0.77, 0],
      ],
      10,
      0.082,
      0.032,
      7,
      (t) => {
        if (t < 0.45) return THREE.MathUtils.lerp(0.084, 0.044, t / 0.45);
        return THREE.MathUtils.lerp(0.044, 0.030, (t - 0.45) / 0.55);
      },
    );
    parts.push(
      toColoredAtmGeo(legGeo, 0x7b5032, (_x, y, _z, col) => {
        const lowerT = THREE.MathUtils.smoothstep(-y, 0.34, 0.72);
        col.lerp(new THREE.Color(0x553927), lowerT * 0.75);
      }),
    );

    const hoof = new THREE.CylinderGeometry(0.034, 0.044, 0.095, 7);
    hoof.rotateZ(-0.28);
    hoof.translate(-0.15, -0.81, 0);
    parts.push(toColoredAtmGeo(hoof, 0x201916));

    return mergeAtmGeos(parts);
  }

  /**
   * 关节枢轴位于髋部 (0, 0, 0) 的飞翔驯鹿后腿（丰满大腿 + 折角飞节 + 修长小腿 + 深色偶蹄）
   */
  private buildFlyingReindeerHindLegGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const legGeo = createTaperedTube(
      [
        [0.0, 0.02, 0],
        [0.10, -0.22, 0],
        [-0.14, -0.47, 0],
        [-0.09, -0.78, 0],
        [-0.12, -0.86, 0],
      ],
      10,
      0.096,
      0.032,
      7,
      (t) => {
        if (t < 0.42) return THREE.MathUtils.lerp(0.098, 0.046, t / 0.42);
        return THREE.MathUtils.lerp(0.046, 0.030, (t - 0.42) / 0.58);
      },
    );
    parts.push(
      toColoredAtmGeo(legGeo, 0x7c5133, (_x, y, _z, col) => {
        const lowerT = THREE.MathUtils.smoothstep(-y, 0.40, 0.80);
        col.lerp(new THREE.Color(0x543826), lowerT * 0.78);
      }),
    );

    const hoof = new THREE.CylinderGeometry(0.034, 0.044, 0.095, 7);
    hoof.rotateZ(-0.18);
    hoof.translate(-0.13, -0.90, 0);
    parts.push(toColoredAtmGeo(hoof, 0x201916));

    return mergeAtmGeos(parts);
  }

  /**
   * 为雪橇与飞翔驯鹿材质注入微弱星夜自发光底色，确保高空 24–30m 与近景皆色彩饱满可读且不失立体 PBR 明暗
   */
  private applyNightSilhouetteLift(mat: THREE.MeshStandardMaterial, lift: number, key: string): void {
    mat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        #if defined( USE_COLOR )
          totalEmissiveRadiance += vColor.rgb * ${lift.toFixed(3)};
        #endif`,
      );
    };
    mat.customProgramCacheKey = () => key;
  }

  private buildSantaSleigh(): void {
    this.santaGroup.rotation.order = 'YZX';

    const sleighMatteGeos: THREE.BufferGeometry[] = [];
    const sleighGoldGeos: THREE.BufferGeometry[] = [];

    const velvetRed = 0xb81822;
    const furCream = 0xf6efe2;
    const seatBurgundy = 0x6b0f18;

    // ==================== 1) 传世北欧 S 形曲面深红丝绒雪橇车身 ====================
    const sideShape = new THREE.Shape();
    sideShape.moveTo(-1.92, -0.34);
    sideShape.bezierCurveTo(-0.62, -0.46, 0.72, -0.44, 1.54, -0.18);
    sideShape.bezierCurveTo(2.08, 0.04, 2.34, 0.56, 2.15, 0.96);
    sideShape.bezierCurveTo(2.03, 1.14, 1.76, 1.10, 1.66, 0.90);
    sideShape.bezierCurveTo(1.50, 0.62, 1.14, 0.44, 0.58, 0.44);
    sideShape.bezierCurveTo(-0.08, 0.44, -0.40, 0.88, -1.06, 1.14);
    sideShape.bezierCurveTo(-1.58, 1.32, -2.08, 1.24, -2.18, 0.92);
    sideShape.bezierCurveTo(-2.26, 0.48, -2.18, -0.12, -1.92, -0.34);

    const panelExtrudeOpts: THREE.ExtrudeGeometryOptions = {
      depth: 0.09,
      bevelEnabled: true,
      bevelThickness: 0.032,
      bevelSize: 0.028,
      bevelSegments: 3,
      curveSegments: 22,
    };

    const shadeVelvet = (_x: number, y: number, _z: number, col: THREE.Color) => {
      const upperT = THREE.MathUtils.clamp((y + 0.42) / 1.55, 0, 1);
      col.lerp(new THREE.Color(0x6e0b14), (1 - upperT) * 0.48);
      col.lerp(new THREE.Color(0xd21f2e), THREE.MathUtils.smoothstep(upperT, 0.55, 1.0) * 0.25);
    };

    for (const zOff of [-0.83, 0.74]) {
      const panel = new THREE.ExtrudeGeometry(sideShape, panelExtrudeOpts);
      panel.translate(0, 0, zOff);
      sleighMatteGeos.push(toColoredAtmGeo(panel, velvetRed, shadeVelvet));
    }

    // 曲面船首挡风前板（顺沿 S 形船首无缝衔接左右侧板）
    const prowShape = new THREE.Shape();
    prowShape.moveTo(1.24, -0.34);
    prowShape.bezierCurveTo(1.78, -0.14, 2.18, 0.34, 2.10, 0.92);
    prowShape.lineTo(1.94, 0.92);
    prowShape.bezierCurveTo(2.00, 0.38, 1.66, -0.04, 1.18, -0.22);
    prowShape.closePath();
    const prowCowl = new THREE.ExtrudeGeometry(prowShape, {
      depth: 1.54,
      bevelEnabled: true,
      bevelThickness: 0.02,
      bevelSize: 0.02,
      bevelSegments: 2,
      curveSegments: 16,
    });
    prowCowl.translate(0, 0, -0.77);
    sleighMatteGeos.push(toColoredAtmGeo(prowCowl, velvetRed, shadeVelvet));

    // 曲面弧形后尾板与货舱尾甲板
    const tailShape = new THREE.Shape();
    tailShape.moveTo(-1.92, -0.34);
    tailShape.bezierCurveTo(-2.18, -0.06, -2.24, 0.50, -2.14, 0.96);
    tailShape.bezierCurveTo(-2.06, 1.18, -1.86, 1.24, -1.66, 1.20);
    tailShape.lineTo(-1.68, 1.06);
    tailShape.bezierCurveTo(-1.86, 1.08, -1.96, 1.02, -2.01, 0.86);
    tailShape.bezierCurveTo(-2.08, 0.46, -2.04, -0.02, -1.80, -0.22);
    tailShape.closePath();
    const tailDeck = new THREE.ExtrudeGeometry(tailShape, {
      depth: 1.54,
      bevelEnabled: true,
      bevelThickness: 0.02,
      bevelSize: 0.02,
      bevelSegments: 2,
      curveSegments: 16,
    });
    tailDeck.translate(0, 0, -0.77);
    sleighMatteGeos.push(toColoredAtmGeo(tailDeck, velvetRed, shadeVelvet));

    // 雪橇实木底板与舒适绒垫座椅 + 靠背软枕
    const floorPan = new THREE.BoxGeometry(3.26, 0.14, 1.52);
    floorPan.translate(-0.26, -0.34, 0);
    sleighMatteGeos.push(toColoredAtmGeo(floorPan, 0x4b1b14));

    const seatBase = new THREE.BoxGeometry(0.88, 0.34, 1.48);
    seatBase.translate(0.24, -0.10, 0);
    sleighMatteGeos.push(toColoredAtmGeo(seatBase, seatBurgundy));

    const seatCushion = new THREE.CylinderGeometry(0.14, 0.14, 1.46, 10);
    seatCushion.rotateX(Math.PI / 2);
    seatCushion.scale(3.2, 0.72, 1.0);
    seatCushion.translate(0.24, 0.10, 0);
    sleighMatteGeos.push(toColoredAtmGeo(seatCushion, 0x8f1520));

    const backrest = new THREE.CylinderGeometry(0.13, 0.15, 1.44, 10);
    backrest.rotateX(Math.PI / 2);
    backrest.scale(1.2, 2.7, 1.0);
    backrest.rotateZ(0.18);
    backrest.translate(-0.24, 0.52, 0);
    sleighMatteGeos.push(toColoredAtmGeo(backrest, 0x8a141f));

    // ==================== 2) 璀璨镀金顶边扶手、花纹压条、卷首冰刀滑轨与锻铁支架 ====================
    for (const s of [-1, 1]) {
      const zRail = s * 0.785;
      // 顺沿侧板顶缘的 S 形镀金扶手栏杆
      sleighGoldGeos.push(
        normalizeGoldAtmGeo(
          createTaperedTube(
            [
              [-2.14, 0.94, zRail],
              [-1.72, 1.24, zRail],
              [-1.06, 1.15, zRail],
              [-0.36, 0.74, zRail],
              [0.34, 0.45, zRail],
              [1.06, 0.46, zRail],
              [1.62, 0.80, zRail],
              [2.12, 1.00, zRail],
              [1.82, 1.08, zRail],
              [1.66, 0.90, zRail],
            ],
            30,
            0.044,
            0.036,
            7,
          ),
        ),
      );

      // 侧板外侧金色流线浮雕饰条 + 装饰星徽
      sleighGoldGeos.push(
        normalizeGoldAtmGeo(
          createTaperedTube(
            [
              [-1.85, 0.12, s * 0.86],
              [-0.85, 0.28, s * 0.86],
              [0.35, 0.02, s * 0.86],
              [1.45, 0.22, s * 0.86],
              [1.92, 0.66, s * 0.86],
            ],
            18,
            0.022,
            0.018,
            6,
          ),
        ),
      );
      const emblem = new THREE.OctahedronGeometry(0.13, 0);
      emblem.scale(1.15, 1.15, 0.24);
      emblem.translate(-0.85, 0.62, s * 0.87);
      sleighGoldGeos.push(normalizeGoldAtmGeo(emblem));

      // 一对优雅北欧大螺旋卷首镀金雪橇滑轨
      const zRun = s * 0.88;
      sleighGoldGeos.push(
        normalizeGoldAtmGeo(
          createTaperedTube(
            [
              [-2.38, -0.72, zRun],
              [-2.06, -1.00, zRun],
              [-1.15, -1.05, zRun],
              [0.18, -1.05, zRun],
              [1.38, -1.00, zRun],
              [2.16, -0.66, zRun],
              [2.66, -0.02, zRun],
              [2.72, 0.48, zRun],
              [2.44, 0.76, zRun],
              [2.10, 0.66, zRun],
              [2.00, 0.40, zRun],
              [2.20, 0.26, zRun],
              [2.34, 0.36, zRun],
            ],
            36,
            0.056,
            0.032,
            7,
            (t) => (t < 0.72 ? 0.056 : THREE.MathUtils.lerp(0.056, 0.028, (t - 0.72) / 0.28)),
          ),
        ),
      );

      // 4 组连接滑轨与雪橇车体的锻铁弧形立柱与卷草撑架
      const strutXs = [-1.52, -0.26, 0.98];
      for (const sx of strutXs) {
        sleighGoldGeos.push(
          normalizeGoldAtmGeo(
            createTaperedTube(
              [
                [sx, -1.02, zRun],
                [sx + 0.08, -0.68, s * 0.82],
                [sx - 0.04, -0.34, s * 0.76],
              ],
              8,
              0.036,
              0.032,
              6,
            ),
          ),
        );
      }
      // 前船首斜撑 + 底部花纹卷撑
      sleighGoldGeos.push(
        normalizeGoldAtmGeo(
          createTaperedTube(
            [
              [1.92, -0.78, zRun],
              [1.82, -0.40, s * 0.80],
              [1.68, -0.06, s * 0.76],
            ],
            8,
            0.036,
            0.030,
            6,
          ),
        ),
      );
      sleighGoldGeos.push(
        normalizeGoldAtmGeo(
          createTaperedTube(
            [
              [-1.46, -0.76, zRun],
              [-0.88, -0.50, s * 0.84],
              [-0.30, -0.76, zRun],
            ],
            10,
            0.022,
            0.022,
            5,
          ),
        ),
      );
      sleighGoldGeos.push(
        normalizeGoldAtmGeo(
          createTaperedTube(
            [
              [-0.22, -0.76, zRun],
              [0.38, -0.50, s * 0.84],
              [0.94, -0.76, zRun],
            ],
            10,
            0.022,
            0.022,
            5,
          ),
        ),
      );
    }

    // 连接左右滑轨与前/后顶缘的镀金横梁
    for (const cx of [-1.52, -0.26, 0.98]) {
      const crossbar = new THREE.CylinderGeometry(0.032, 0.032, 1.76, 7);
      crossbar.rotateX(Math.PI / 2);
      crossbar.translate(cx, -0.84, 0);
      sleighGoldGeos.push(normalizeGoldAtmGeo(crossbar));
    }
    const prowBar = new THREE.CylinderGeometry(0.038, 0.038, 1.62, 8);
    prowBar.rotateX(Math.PI / 2);
    prowBar.translate(2.08, 0.96, 0);
    sleighGoldGeos.push(normalizeGoldAtmGeo(prowBar));

    const tailBar = new THREE.CylinderGeometry(0.036, 0.036, 1.60, 8);
    tailBar.rotateX(Math.PI / 2);
    tailBar.translate(-1.82, 1.22, 0);
    sleighGoldGeos.push(normalizeGoldAtmGeo(tailBar));

    // ==================== 3) 后舱满载节庆礼物：鼓囊粗麻礼物袋 + 4 个丝带礼盒 + 拐杖糖 ====================
    const sackProfile: THREE.Vector2[] = [
      new THREE.Vector2(0.01, 0.0),
      new THREE.Vector2(0.46, 0.04),
      new THREE.Vector2(0.64, 0.24),
      new THREE.Vector2(0.66, 0.50),
      new THREE.Vector2(0.52, 0.74),
      new THREE.Vector2(0.24, 0.90),
      new THREE.Vector2(0.36, 1.12),
      new THREE.Vector2(0.28, 1.14),
      new THREE.Vector2(0.14, 0.96),
      new THREE.Vector2(0.01, 0.94),
    ];
    const sackGeo = new THREE.LatheGeometry(sackProfile, 18);
    const sPos = sackGeo.attributes.position;
    for (let i = 0; i < sPos.count; i++) {
      const x = sPos.getX(i);
      const y = sPos.getY(i);
      const z = sPos.getZ(i);
      const ang = Math.atan2(z, x);
      const pleat = 1.0 + 0.06 * Math.sin(ang * 7 + y * 3.8) + 0.04 * Math.cos(ang * 5 - y * 2.5);
      sPos.setXYZ(i, x * pleat * 1.04, y, z * pleat * 1.08);
    }
    sPos.needsUpdate = true;
    sackGeo.computeVertexNormals();
    sackGeo.rotateZ(0.14);
    sackGeo.translate(-1.20, -0.22, -0.02);
    sleighMatteGeos.push(
      toColoredAtmGeo(sackGeo, 0xc39664, (_x, y, _z, col) => {
        const foldT = THREE.MathUtils.clamp((y + 0.2) / 1.15, 0, 1);
        col.lerp(new THREE.Color(0x88603a), (1 - foldT) * 0.45);
      }),
    );

    const sackTie = new THREE.TorusGeometry(0.26, 0.036, 7, 14);
    sackTie.rotateX(Math.PI / 2);
    sackTie.rotateZ(0.14);
    sackTie.translate(-1.33, 0.67, -0.02);
    sleighMatteGeos.push(toColoredAtmGeo(sackTie, 0xc81e2c));

    // 从礼物袋探出的一根红白拐杖糖
    const caneGeo = createTaperedTube(
      [
        [-1.34, 0.68, 0.06],
        [-1.44, 1.06, 0.14],
        [-1.42, 1.24, 0.18],
        [-1.31, 1.28, 0.20],
        [-1.24, 1.18, 0.20],
      ],
      12,
      0.036,
      0.036,
      7,
    );
    sleighMatteGeos.push(
      toColoredAtmGeo(caneGeo, 0xf7f1e6, (x, y, _z, col) => {
        if (Math.sin((y * 26 + x * 10)) > 0.0) col.setHex(0xc81f2b);
      }),
    );

    // 4 个缤纷丝带圣诞礼盒探出车尾货舱
    const addWrappedGift = (
      cx: number,
      cy: number,
      cz: number,
      sx: number,
      sy: number,
      sz: number,
      rx: number,
      ry: number,
      rz: number,
      boxHex: number,
      ribbonHex: number,
    ) => {
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(cx, cy, cz),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'YXZ')),
        new THREE.Vector3(1, 1, 1),
      );
      const body = new THREE.BoxGeometry(sx, sy, sz);
      body.applyMatrix4(m);
      sleighMatteGeos.push(toColoredAtmGeo(body, boxHex));

      const ribA = new THREE.BoxGeometry(sx + 0.024, sy + 0.026, sz * 0.22);
      ribA.applyMatrix4(m);
      sleighMatteGeos.push(toColoredAtmGeo(ribA, ribbonHex));

      const ribB = new THREE.BoxGeometry(sx * 0.22, sy + 0.026, sz + 0.024);
      ribB.applyMatrix4(m);
      sleighMatteGeos.push(toColoredAtmGeo(ribB, ribbonHex));

      for (const s of [-1, 1]) {
        const bow = new THREE.TorusGeometry(Math.min(sx, sz) * 0.2, 0.022, 6, 10);
        bow.rotateY(s * 0.55);
        bow.translate(s * 0.05, sy * 0.5 + 0.05, 0);
        bow.applyMatrix4(m);
        sleighMatteGeos.push(toColoredAtmGeo(bow, ribbonHex));
      }
    };

    addWrappedGift(-1.52, 0.90, 0.44, 0.44, 0.40, 0.42, 0.14, 0.35, 0.16, 0x1b7447, 0xf4c96b); // 祖母绿配金丝带
    addWrappedGift(-0.80, 0.86, -0.45, 0.40, 0.38, 0.40, -0.12, -0.42, -0.10, 0x24539e, 0xf2f6fc); // 宝石蓝配雪银丝带
    addWrappedGift(-1.66, 0.80, -0.36, 0.42, 0.36, 0.38, -0.16, 0.28, 0.22, 0xc82030, 0xf4c96b); // 圣诞红配金丝带
    addWrappedGift(-0.76, 0.82, 0.45, 0.38, 0.34, 0.38, 0.12, -0.25, -0.12, 0xe4b64c, 0xbe1b28); // 香槟金配红丝带

    // ==================== 4) 雕塑圣诞老人坐镇驾驭 ====================
    // 坐姿毛皮大衣下摆与暖冬靴
    const coatLap = new THREE.SphereGeometry(0.42, 12, 10);
    coatLap.scale(1.18, 0.62, 1.04);
    coatLap.translate(0.46, 0.26, 0);
    sleighMatteGeos.push(toColoredAtmGeo(coatLap, velvetRed));

    const furHem = new THREE.TorusGeometry(0.42, 0.068, 7, 16);
    furHem.rotateX(Math.PI / 2);
    furHem.scale(1.12, 1.02, 0.92);
    furHem.translate(0.44, 0.14, 0);
    sleighMatteGeos.push(toColoredAtmGeo(furHem, furCream));

    for (const s of [-1, 1]) {
      const boot = new THREE.CapsuleGeometry(0.095, 0.16, 6, 8);
      boot.rotateZ(Math.PI / 2 - 0.25);
      boot.translate(0.96, -0.14, s * 0.22);
      sleighMatteGeos.push(toColoredAtmGeo(boot, 0x1b1a20));
    }

    // 圆润红丝绒圣诞袍躯干 + 奶油白毛领/前襟毛边
    const santaBelly = new THREE.SphereGeometry(0.42, 14, 12);
    santaBelly.scale(0.98, 1.14, 1.04);
    santaBelly.translate(0.24, 0.64, 0);
    sleighMatteGeos.push(toColoredAtmGeo(santaBelly, velvetRed));

    const santaShoulders = new THREE.SphereGeometry(0.36, 12, 10);
    santaShoulders.scale(0.86, 0.82, 1.16);
    santaShoulders.translate(0.22, 0.98, 0);
    sleighMatteGeos.push(toColoredAtmGeo(santaShoulders, velvetRed));

    const furPlacket = new THREE.CapsuleGeometry(0.065, 0.52, 6, 8);
    furPlacket.rotateZ(-0.14);
    furPlacket.translate(0.62, 0.68, 0);
    sleighMatteGeos.push(toColoredAtmGeo(furPlacket, furCream));

    const furCollar = new THREE.TorusGeometry(0.25, 0.088, 8, 16);
    furCollar.rotateX(Math.PI / 2);
    furCollar.scale(1.02, 1.12, 0.92);
    furCollar.translate(0.25, 1.15, 0);
    sleighMatteGeos.push(toColoredAtmGeo(furCollar, furCream));

    // 黑皮腰带 + 闪耀金属金腰带扣
    const belt = new THREE.TorusGeometry(0.415, 0.056, 7, 18);
    belt.rotateX(Math.PI / 2);
    belt.scale(0.98, 1.04, 1.0);
    belt.translate(0.25, 0.58, 0);
    sleighMatteGeos.push(toColoredAtmGeo(belt, 0x18181d));

    const buckleOuter = new THREE.BoxGeometry(0.045, 0.16, 0.18);
    buckleOuter.translate(0.67, 0.58, 0);
    sleighGoldGeos.push(normalizeGoldAtmGeo(buckleOuter));

    // 红润笑脸、红鼻头、亮眸、蓬松大白胡须与八字胡
    const santaHead = new THREE.SphereGeometry(0.22, 12, 10);
    santaHead.translate(0.28, 1.38, 0);
    sleighMatteGeos.push(toColoredAtmGeo(santaHead, 0xf2bfa0));

    const santaNose = new THREE.SphereGeometry(0.052, 8, 6);
    santaNose.translate(0.49, 1.37, 0);
    sleighMatteGeos.push(toColoredAtmGeo(santaNose, 0xe06860));

    for (const s of [-1, 1]) {
      const cheek = new THREE.SphereGeometry(0.055, 7, 6);
      cheek.translate(0.44, 1.34, s * 0.11);
      sleighMatteGeos.push(toColoredAtmGeo(cheek, 0xe8897e));

      const sEye = new THREE.SphereGeometry(0.024, 6, 6);
      sEye.translate(0.455, 1.43, s * 0.082);
      sleighMatteGeos.push(toColoredAtmGeo(sEye, 0x16141a));

      const brow = new THREE.CapsuleGeometry(0.022, 0.06, 4, 6);
      brow.rotateX(Math.PI / 2);
      brow.translate(0.46, 1.49, s * 0.085);
      sleighMatteGeos.push(toColoredAtmGeo(brow, furCream));

      const stache = new THREE.SphereGeometry(0.062, 8, 6);
      stache.scale(0.75, 0.65, 1.55);
      stache.rotateX(s * 0.25);
      stache.translate(0.48, 1.30, s * 0.075);
      sleighMatteGeos.push(toColoredAtmGeo(stache, 0xfbf7f0));
    }

    // 多层丰满白胡须
    const beardParts: [number, number, number, number, number, number][] = [
      [0.44, 1.18, 0, 0.16, 0.24, 0.22],
      [0.48, 1.02, 0, 0.14, 0.22, 0.18],
      [0.41, 1.24, -0.13, 0.11, 0.15, 0.11],
      [0.41, 1.24, 0.13, 0.11, 0.15, 0.11],
      [0.50, 0.88, 0, 0.10, 0.14, 0.11],
    ];
    for (const [bx, by, bz, sx, sy, sz] of beardParts) {
      const puff = new THREE.SphereGeometry(1, 9, 8);
      puff.scale(sx, sy, sz);
      puff.translate(bx, by, bz);
      sleighMatteGeos.push(toColoredAtmGeo(puff, 0xfaf5ec));
    }

    // 随风后垂的弧形红圣诞帽 + 厚白毛帽檐 + 蓬松白绒球
    const hatBand = new THREE.TorusGeometry(0.215, 0.066, 8, 16);
    hatBand.rotateX(Math.PI / 2);
    hatBand.rotateZ(0.18);
    hatBand.translate(0.27, 1.53, 0);
    sleighMatteGeos.push(toColoredAtmGeo(hatBand, furCream));

    const hatTail = createTaperedTube(
      [
        [0.26, 1.54, 0],
        [0.18, 1.78, 0.01],
        [-0.08, 1.88, 0.04],
        [-0.32, 1.70, 0.07],
        [-0.40, 1.54, 0.09],
      ],
      14,
      0.21,
      0.032,
      10,
    );
    sleighMatteGeos.push(toColoredAtmGeo(hatTail, velvetRed));

    const pomPom = new THREE.SphereGeometry(0.088, 9, 8);
    pomPom.translate(-0.42, 1.50, 0.095);
    sleighMatteGeos.push(toColoredAtmGeo(pomPom, 0xfcf8f2));

    // 双臂红袍衣袖、白毛袖口与紧握缰绳的暖绿手套
    for (const s of [-1, 1]) {
      const sleeve = createTaperedTube(
        [
          [0.24, 1.02, s * 0.34],
          [0.60, 0.84, s * 0.42],
          [0.98, 0.90, s * 0.35],
        ],
        10,
        0.135,
        0.095,
        8,
      );
      sleighMatteGeos.push(toColoredAtmGeo(sleeve, velvetRed));

      const cuff = new THREE.TorusGeometry(0.098, 0.046, 7, 12);
      cuff.rotateY(Math.PI / 2);
      cuff.translate(0.98, 0.90, s * 0.35);
      sleighMatteGeos.push(toColoredAtmGeo(cuff, furCream));

      const glove = new THREE.SphereGeometry(0.092, 9, 8);
      glove.scale(1.18, 0.92, 0.92);
      glove.translate(1.06, 0.92, s * 0.34);
      sleighMatteGeos.push(toColoredAtmGeo(glove, 0x1e4a2f));
    }

    // ==================== 5) 船首悬挂复古镀金暖光提灯 ====================
    sleighGoldGeos.push(
      normalizeGoldAtmGeo(
        createTaperedTube(
          [
            [2.08, 0.94, 0],
            [2.24, 1.24, 0],
            [2.46, 1.28, 0],
            [2.50, 1.08, 0],
          ],
          12,
          0.026,
          0.018,
          6,
        ),
      ),
    );
    const lanternCap = new THREE.ConeGeometry(0.16, 0.14, 8);
    lanternCap.translate(2.50, 1.04, 0);
    sleighGoldGeos.push(normalizeGoldAtmGeo(lanternCap));

    const lanternBase = new THREE.CylinderGeometry(0.13, 0.11, 0.06, 8);
    lanternBase.translate(2.50, 0.72, 0);
    sleighGoldGeos.push(normalizeGoldAtmGeo(lanternBase));

    for (let k = 0; k < 4; k++) {
      const ang = (k * Math.PI) / 2 + Math.PI / 4;
      const mullion = new THREE.CylinderGeometry(0.012, 0.012, 0.28, 5);
      mullion.translate(2.50 + Math.cos(ang) * 0.11, 0.88, Math.sin(ang) * 0.11);
      sleighGoldGeos.push(normalizeGoldAtmGeo(mullion));
    }

    // ==================== 6) 2×3 飞翔驯鹿编队配置 + 垂顺闪耀金色缰绳与挽索 ====================
    this.flyingReindeerRigs = [
      // 后排（Wheelers）
      { baseX: 5.50, baseY: 0.14, baseZ: -0.96, scale: 1.04, phase: 0.0, isRudolph: false },
      { baseX: 5.50, baseY: 0.14, baseZ: 0.96, scale: 1.04, phase: 0.35, isRudolph: false },
      // 中排（Swing）
      { baseX: 8.85, baseY: 0.36, baseZ: -0.96, scale: 1.06, phase: 1.65, isRudolph: false },
      { baseX: 8.85, baseY: 0.36, baseZ: 0.96, scale: 1.06, phase: 2.0, isRudolph: false },
      // 领航前排（Leaders，右前排为发光红鼻鲁道夫！）
      { baseX: 12.15, baseY: 0.56, baseZ: -0.96, scale: 1.10, phase: 3.25, isRudolph: false },
      { baseX: 12.35, baseY: 0.58, baseZ: 0.96, scale: 1.12, phase: 3.6, isRudolph: true },
    ];

    for (const s of [-1, 1]) {
      const zLane = s * 0.96;
      const leadX = s > 0 ? 12.35 : 12.15;
      const leadY = s > 0 ? 0.58 : 0.56;
      // 主金色缰绳：从圣诞老人手套 -> 船首导环 -> 柔和悬链线垂弧贯通 3 排驯鹿项圈
      sleighGoldGeos.push(
        normalizeGoldAtmGeo(
          createTaperedTube(
            [
              [1.06, 0.92, s * 0.34],
              [2.12, 0.84, s * 0.62],
              [3.80, 0.36, s * 0.86],
              [5.50 + 0.54, 0.14 + 0.24, zLane],
              [7.20, 0.14, zLane],
              [8.85 + 0.54, 0.36 + 0.24, zLane],
              [10.50, 0.34, zLane],
              [leadX + 0.54, leadY + 0.24, zLane],
            ],
            34,
            0.022,
            0.017,
            5,
          ),
        ),
      );

      // 下挽拉索：从雪橇金色卷首滑轨连至三排驯鹿胸挽具
      sleighGoldGeos.push(
        normalizeGoldAtmGeo(
          createTaperedTube(
            [
              [2.26, 0.12, s * 0.82],
              [3.85, -0.02, s * 0.92],
              [5.50 + 0.45, 0.14 - 0.04, zLane],
              [7.20, 0.06, zLane],
              [8.85 + 0.45, 0.36 - 0.04, zLane],
              [10.50, 0.26, zLane],
              [leadX + 0.45, leadY - 0.04, zLane],
            ],
            26,
            0.018,
            0.015,
            5,
          ),
        ),
      );
    }

    // 3 根轻巧金色横轭连接左右成对驯鹿
    for (let pair = 0; pair < 3; pair++) {
      const a = this.flyingReindeerRigs[pair * 2];
      const b = this.flyingReindeerRigs[pair * 2 + 1];
      sleighGoldGeos.push(
        normalizeGoldAtmGeo(
          createTaperedTube(
            [
              [a.baseX + 0.50, a.baseY + 0.12, a.baseZ],
              [(a.baseX + b.baseX) * 0.5 + 0.52, (a.baseY + b.baseY) * 0.5 + 0.02, 0],
              [b.baseX + 0.50, b.baseY + 0.12, b.baseZ],
            ],
            8,
            0.014,
            0.014,
            5,
          ),
        ),
      );
    }

    // ==================== 组装严格 <= 8 Draw Calls 的圣诞雪橇与 6 只动态驯鹿编队 ====================
    // DC 1: 雪橇丝绒车身 + 圣诞老人 + 毛皮 + 礼物袋 + 4 个圣诞礼盒
    const sleighMatteMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.62,
      metalness: 0.08,
      envMapIntensity: 0.85,
    });
    this.applyNightSilhouetteLift(sleighMatteMat, 0.30, 'santa-sleigh-matte-v1');
    const sleighMatteMesh = new THREE.Mesh(mergeAtmGeos(sleighMatteGeos), sleighMatteMat);
    sleighMatteMesh.castShadow = false;
    sleighMatteMesh.receiveShadow = false;
    this.santaGroup.add(sleighMatteMesh);

    // DC 2: 镀金顶栏、卷首滑轨、锻铁撑架、提灯铜架、腰带扣、闪耀金色缰绳
    const sleighGoldMat = new THREE.MeshStandardMaterial({
      color: 0xf4c96b,
      metalness: 0.78,
      roughness: 0.25,
      emissive: new THREE.Color(0x6b4a14),
      emissiveIntensity: 0.48,
      envMapIntensity: 1.45,
    });
    const sleighGoldMesh = new THREE.Mesh(mergeAtmGeos(sleighGoldGeos), sleighGoldMat);
    sleighGoldMesh.castShadow = false;
    sleighGoldMesh.receiveShadow = false;
    this.santaGroup.add(sleighGoldMesh);

    // DC 3-5: 6 只飞翔驯鹿（身体/头/角/挽具 + 12 条铰接前腿 + 12 条铰接后腿，复用共享几何体！）
    const reindeerMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.72,
      metalness: 0.06,
      envMapIntensity: 0.75,
    });
    this.applyNightSilhouetteLift(reindeerMat, 0.28, 'santa-reindeer-v1');

    const deerBodyGeo = this.buildFlyingReindeerBodyGeometry();
    const deerFrontLegGeo = this.buildFlyingReindeerFrontLegGeometry();
    const deerHindLegGeo = this.buildFlyingReindeerHindLegGeometry();

    this.reindeerBodyInst = new THREE.InstancedMesh(deerBodyGeo, reindeerMat, this.flyingReindeerRigs.length);
    this.reindeerFrontLegInst = new THREE.InstancedMesh(deerFrontLegGeo, reindeerMat, this.flyingReindeerRigs.length * 2);
    this.reindeerHindLegInst = new THREE.InstancedMesh(deerHindLegGeo, reindeerMat, this.flyingReindeerRigs.length * 2);
    this.reindeerBodyInst.frustumCulled = false;
    this.reindeerFrontLegInst.frustumCulled = false;
    this.reindeerHindLegInst.frustumCulled = false;
    this.santaGroup.add(this.reindeerBodyInst, this.reindeerFrontLegInst, this.reindeerHindLegInst);

    // DC 6: 船首暖光提灯玻璃芯 + 鲁道夫红宝石发光鼻头（2 实例合并为 1 次 Draw Call）
    const bulbGeo = new THREE.SphereGeometry(1, 10, 8);
    const bulbMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    this.sleighGlowBulbsInst = new THREE.InstancedMesh(bulbGeo, bulbMat, 2);
    this.sleighGlowBulbsInst.setColorAt(0, new THREE.Color(1.65, 1.32, 0.72)); // 提灯暖琥珀光芯
    this.sleighGlowBulbsInst.setColorAt(1, new THREE.Color(1.95, 0.24, 0.24)); // 鲁道夫红宝石发光鼻
    if (this.sleighGlowBulbsInst.instanceColor) this.sleighGlowBulbsInst.instanceColor.needsUpdate = true;
    this.sleighGlowBulbsInst.frustumCulled = false;
    this.sleighGlowBulbsInst.userData.skipGTAO = true;
    const lanternBulbMat = new THREE.Matrix4().compose(
      new THREE.Vector3(2.50, 0.88, 0),
      new THREE.Quaternion(),
      new THREE.Vector3(0.088, 0.125, 0.088),
    );
    this.sleighGlowBulbsInst.setMatrixAt(0, lanternBulbMat);
    this.santaGroup.add(this.sleighGlowBulbsInst);

    // DC 7: 柔和限幅相机朝向辉光光晕（雪橇星辉柔晕 + 船首提灯暖晕 + 鲁道夫红鼻柔晕，0 额外 PointLight，skipGTAO = true）
    const haloQuad = new THREE.PlaneGeometry(1, 1);
    const haloColors = new Float32Array([
      1.0, 0.86, 0.56, // 0: 雪橇暖金星辉柔晕
      1.0, 0.82, 0.48, // 1: 船首提灯琥珀光晕
      1.0, 0.26, 0.24, // 2: 鲁道夫红宝石鼻尖光晕
    ]);
    const haloParams = new Float32Array([
      5.4, 0.28, // 0: 雪橇轻柔光晕
      1.85, 0.56, // 1: 提灯暖晕
      1.35, 0.68, // 2: 鲁道夫红鼻柔晕（严格限幅，近景绝不遮挡鹿脸）
    ]);
    haloQuad.setAttribute('aHaloColor', new THREE.InstancedBufferAttribute(haloColors, 3));
    haloQuad.setAttribute('aHaloParams', new THREE.InstancedBufferAttribute(haloParams, 2));

    const haloMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      fog: false,
      vertexShader: /* glsl */ `
        attribute vec3 aHaloColor;
        attribute vec2 aHaloParams; // x=worldSize, y=opacity
        varying vec2 vUv;
        varying vec3 vColor;
        varying float vOpacity;
        void main() {
          vUv = uv;
          vColor = aHaloColor;
          vec4 mvCenter = viewMatrix * modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          float camDist = length(mvCenter.xyz);
          if (-mvCenter.z < 0.4 || camDist < 0.6) {
            vOpacity = 0.0;
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
          // 严格限制最大角尺寸，保证近距离特写画面依然清透细腻
          float effSize = min(aHaloParams.x, camDist * 0.28);
          vOpacity = aHaloParams.y * smoothstep(0.6, 1.8, camDist);
          mvCenter.xy += position.xy * effSize;
          gl_Position = projectionMatrix * mvCenter;
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        varying vec3 vColor;
        varying float vOpacity;
        void main() {
          vec2 uv = clamp(vUv, 0.0, 1.0);
          vec2 d = uv * 2.0 - 1.0;
          float r2 = dot(d, d);
          float circle = 1.0 - smoothstep(0.82, 1.0, r2);
          float core = exp(-r2 * 8.5);
          float glow = pow(max(1e-4, 1.0 - sqrt(clamp(r2, 0.0, 1.0))), 2.2) * 0.58;
          float a = clamp((core + glow) * circle * vOpacity, 0.0, 0.92);
          vec3 col = mix(vColor, vec3(1.0, 0.96, 0.88), core * 0.45);
          gl_FragColor = vec4(clamp(col, 0.0, 1.8), a);
        }
      `,
    });

    this.sleighGlowHalosInst = new THREE.InstancedMesh(haloQuad, haloMat, 3);
    this.sleighGlowHalosInst.frustumCulled = false;
    this.sleighGlowHalosInst.userData.skipGTAO = true;
    this.sleighGlowHalosInst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0.2, 0.45, 0));
    this.sleighGlowHalosInst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(2.50, 0.88, 0));
    this.sleighGlowHalosInst.setMatrixAt(2, new THREE.Matrix4().makeTranslation(13.8, 1.15, 0.96));
    this.santaGroup.add(this.sleighGlowHalosInst);

    // 初始化所有驯鹿姿态矩阵
    this.updateFlyingReindeerPose(0);

    // DC 8: 滑轨尾迹闪耀金星尘粒（不飞行时隐藏零消耗，skipGTAO = true）
    const glowTex = createGlowTexture('#ffe6ad', '#ff9d3b');
    const trailMat = new THREE.PointsMaterial({
      size: 1.25,
      map: glowTex,
      transparent: true,
      opacity: 0.68,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.applyPointSizeCeiling(trailMat, 18.0, 34.0);
    this.santaTrailPoints = new THREE.Points(this.santaTrailGeo, trailMat);
    this.santaTrailPoints.frustumCulled = false;
    this.santaTrailPoints.userData.skipGTAO = true;
    this.santaTrailPoints.visible = false;
    this.group.add(this.santaTrailPoints);

    this.santaGroup.visible = false;
    this.group.add(this.santaGroup);
  }

  /**
   * 驱动 6 只飞翔驯鹿（3 排编队相位波浪传递 + 前后双腿有节奏空中奔腾跨步 + 鲁道夫红鼻同步追踪，零逐帧对象分配）
   */
  private updateFlyingReindeerPose(elapsed: number): void {
    const strideFreq = 6.2;
    for (let i = 0; i < this.flyingReindeerRigs.length; i++) {
      const rig = this.flyingReindeerRigs[i];
      const phase = elapsed * strideFreq - rig.phase;
      const gallopSin = Math.sin(phase);
      const gallopCos = Math.cos(phase);

      const heaveY = gallopSin * 0.22;
      const pitchZ = gallopCos * 0.11;
      const bankX = Math.sin(elapsed * 2.1 + rig.phase) * 0.04;

      this.tmpDeerObj.position.set(rig.baseX, rig.baseY + heaveY, rig.baseZ);
      this.tmpDeerObj.rotation.set(bankX, 0, pitchZ, 'YZX');
      this.tmpDeerObj.scale.setScalar(rig.scale);
      this.tmpDeerObj.updateMatrix();
      this.tmpDeerMat.copy(this.tmpDeerObj.matrix);
      this.reindeerBodyInst.setMatrixAt(i, this.tmpDeerMat);

      // 前肢一对（左右微错相呈自然飞跃奔马感）
      for (let sideIdx = 0; sideIdx < 2; sideIdx++) {
        const s = sideIdx === 0 ? -1 : 1;
        const legPhase = phase + sideIdx * 0.42;
        const frontSwing = Math.sin(legPhase) * 0.72 + 0.14;
        this.tmpLegObj.position.set(0.42, -0.10, s * 0.17);
        this.tmpLegObj.rotation.set(0, 0, frontSwing, 'YZX');
        this.tmpLegObj.scale.set(1, 1, 1);
        this.tmpLegObj.updateMatrix();
        this.tmpLegMat.copy(this.tmpLegObj.matrix);
        this.tmpFinalMat.multiplyMatrices(this.tmpDeerMat, this.tmpLegMat);
        this.reindeerFrontLegInst.setMatrixAt(i * 2 + sideIdx, this.tmpFinalMat);

        // 后肢一对（与前肢呈约半拍错相后蹬推进）
        const hindPhase = phase + Math.PI * 0.88 + sideIdx * 0.42;
        const hindSwing = Math.sin(hindPhase) * 0.68 - 0.16;
        this.tmpLegObj.position.set(-0.46, -0.06, s * 0.18);
        this.tmpLegObj.rotation.set(0, 0, hindSwing, 'YZX');
        this.tmpLegObj.updateMatrix();
        this.tmpLegMat.copy(this.tmpLegObj.matrix);
        this.tmpFinalMat.multiplyMatrices(this.tmpDeerMat, this.tmpLegMat);
        this.reindeerHindLegInst.setMatrixAt(i * 2 + sideIdx, this.tmpFinalMat);
      }

      if (rig.isRudolph) {
        this.tmpRudolphNose.set(1.40, 0.54, 0).applyMatrix4(this.tmpDeerMat);
        this.tmpLegObj.position.copy(this.tmpRudolphNose);
        this.tmpLegObj.rotation.set(0, 0, 0);
        this.tmpLegObj.scale.setScalar(0.064);
        this.tmpLegObj.updateMatrix();
        this.sleighGlowBulbsInst.setMatrixAt(1, this.tmpLegObj.matrix);

        this.tmpLegObj.scale.set(1, 1, 1);
        this.tmpLegObj.updateMatrix();
        this.sleighGlowHalosInst.setMatrixAt(2, this.tmpLegObj.matrix);
      }
    }

    this.reindeerBodyInst.instanceMatrix.needsUpdate = true;
    this.reindeerFrontLegInst.instanceMatrix.needsUpdate = true;
    this.reindeerHindLegInst.instanceMatrix.needsUpdate = true;
    this.sleighGlowBulbsInst.instanceMatrix.needsUpdate = true;
    this.sleighGlowHalosInst.instanceMatrix.needsUpdate = true;
  }

  getSantaWorldPosition(target: THREE.Vector3): boolean {
    if (!this.santaActive) return false;
    target.copy(this.santaGroup.position);
    return true;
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
    this.qualitySnowCap = this.computeSnowCap(quality);
    this.auroraQualityMul = quality === 'cinematic' ? 1.14 : 1.0;
    if (this.skyMat?.uniforms?.uStarSparkle) {
      this.skyMat.uniforms.uStarSparkle.value = quality === 'cinematic' ? 1.18 : 1.0;
    }
    if (this.snowMaterial) {
      this.snowMaterial.uniforms.uSizeScale.value = quality === 'smooth' ? 1.06 : 1.0;
    }
  }

  triggerFinaleBoost(): void {
    this.finaleBoost = 22;
    this.summonSantaSleigh();
  }

  summonSantaSleigh(): void {
    this.santaActive = true;
    // 略微跳过遥远入场边缘，点击「召唤雪橇」2 秒内即可在广场与冰湖上空清晰仰望驯鹿雪橇！
    this.santaProgress = 0.08;
    this.santaDuration = 28;
    this.santaCooldown = 62 + Math.random() * 26;
    const leftToRight = this.santaPassCount % 2 === 0;
    this.santaPassCount++;
    this.santaCurve = this.buildSantaFlightCurve(leftToRight);
    this.santaGroup.visible = true;
    this.santaTrailPoints.visible = true;
    this.santaTrailPositions.fill(-999);
    this.santaTrailIndex = 0;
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
    const desiredAurora = Math.min(0.95, this.targetAuroraAlpha * this.auroraQualityMul + (this.finaleBoost > 0 ? 0.35 : 0));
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
      this.santaProgress += dt / this.santaDuration;
      if (this.santaProgress >= 1) {
        this.santaActive = false;
        this.santaGroup.visible = false;
        this.santaTrailPoints.visible = false;
      } else {
        const u = this.santaProgress;
        this.santaCurve.getPointAt(u, this.tmpSantaPos);
        this.tmpSantaPos.y += Math.sin(elapsed * 2.0) * 0.55;
        this.santaGroup.position.copy(this.tmpSantaPos);

        this.santaCurve.getTangentAt(u, this.tmpSantaTan);
        const uPrev = Math.max(0.001, u - 0.025);
        const uNext = Math.min(0.999, u + 0.025);
        this.santaCurve.getTangentAt(uPrev, this.tmpSantaTanPrev);
        this.santaCurve.getTangentAt(uNext, this.tmpSantaTanNext);

        // 沿 3D 弧形航线精确朝向 + 俯仰 + 弯道自然倾侧压弯
        const yaw = Math.atan2(-this.tmpSantaTan.z, this.tmpSantaTan.x);
        const horizLen = Math.max(1e-4, Math.hypot(this.tmpSantaTan.x, this.tmpSantaTan.z));
        const pitch = Math.atan2(this.tmpSantaTan.y, horizLen);
        const crossY =
          this.tmpSantaTanPrev.x * this.tmpSantaTanNext.z -
          this.tmpSantaTanPrev.z * this.tmpSantaTanNext.x;
        const bank = THREE.MathUtils.clamp(crossY * 2.1, -0.26, 0.26);

        this.santaGroup.rotation.set(bank, yaw, pitch, 'YZX');
        this.updateFlyingReindeerPose(elapsed);

        // 双金滑轨后梢持续洒落星光魔尘尾迹
        const trailCount = this.santaTrailPositions.length / 3;
        for (let rSide = 0; rSide < 2; rSide++) {
          const zRun = rSide === 0 ? -0.88 : 0.88;
          this.tmpSantaTrailPt
            .set(-2.35, -0.82, zRun)
            .applyEuler(this.santaGroup.rotation)
            .add(this.tmpSantaPos);
          const tIdx = (this.santaTrailIndex % trailCount) * 3;
          this.santaTrailPositions[tIdx] = this.tmpSantaTrailPt.x + (Math.random() - 0.5) * 0.45;
          this.santaTrailPositions[tIdx + 1] = this.tmpSantaTrailPt.y + (Math.random() - 0.5) * 0.38;
          this.santaTrailPositions[tIdx + 2] = this.tmpSantaTrailPt.z + (Math.random() - 0.5) * 0.45;
          this.santaTrailIndex++;
        }
        this.santaTrailGeo.attributes.position.needsUpdate = true;
      }
    }
  }
}
