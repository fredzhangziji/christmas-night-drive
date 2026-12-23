import * as THREE from 'three';

let shaderMobileMode = typeof window !== 'undefined' && window.innerWidth < 900;
const shaderMobileUniform = { value: shaderMobileMode ? 1.0 : 0.0 };

/**
 * 切换移动端/桌面端片元着色器细节与法线扰动提前退出阈值（零重编译热更新）
 */
export function setShaderMobileMode(mobile: boolean): void {
  shaderMobileMode = mobile;
  shaderMobileUniform.value = mobile ? 1.0 : 0.0;
}

/**
 * 共享移动端标志 Uniform（供天气/粒子 Shader 零分配实时同步移动端模式）
 */
export function getShaderMobileUniform(): { value: number } {
  return shaderMobileUniform;
}

/**
 * 共享无正弦精度漂移的高速 2D/3D Hash、Value Noise 与旋转 FBM GLSL 工具库（WebGL2 / 移动端安全）
 * 所有函数统一使用 `p_` 前缀，杜绝与 Three.js r174 内置 `#include <common>` 符号冲突。
 */
const GLSL_NOISE_CORE = /* glsl */ `
float p_hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 p_hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

float p_hash31(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}

float p_vnoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = p_hash21(i);
  float b = p_hash21(i + vec2(1.0, 0.0));
  float c = p_hash21(i + vec2(0.0, 1.0));
  float d = p_hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float p_vnoise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float n000 = p_hash31(i + vec3(0.0, 0.0, 0.0));
  float n100 = p_hash31(i + vec3(1.0, 0.0, 0.0));
  float n010 = p_hash31(i + vec3(0.0, 1.0, 0.0));
  float n110 = p_hash31(i + vec3(1.0, 1.0, 0.0));
  float n001 = p_hash31(i + vec3(0.0, 0.0, 1.0));
  float n101 = p_hash31(i + vec3(1.0, 0.0, 1.0));
  float n011 = p_hash31(i + vec3(0.0, 1.0, 1.0));
  float n111 = p_hash31(i + vec3(1.0, 1.0, 1.0));
  float nx00 = mix(n000, n100, u.x);
  float nx10 = mix(n010, n110, u.x);
  float nx01 = mix(n001, n101, u.x);
  float nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
}

float p_fbm2(vec2 p) {
  float sum = 0.0;
  float amp = 0.52;
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    sum += amp * p_vnoise2(p);
    p = rot * p * 2.04 + vec2(17.1, 31.7);
    amp *= 0.48;
  }
  return sum;
}

// C2 连续无方格 2D Simplex 噪声 + 解析梯度（vec3(value, d/dx, d/dy)，彻底消除方格晶格接缝与有限差分截断块感）
vec2 p_simplexGrad2(vec2 id) {
  float ang = p_hash21(id) * 6.2831853;
  return vec2(cos(ang), sin(ang));
}

vec3 p_snoise2d(vec2 p) {
  const float K1 = 0.366025404; // (sqrt(3) - 1) / 2
  const float K2 = 0.211324865; // (3 - sqrt(3)) / 6
  vec2 i = floor(p + (p.x + p.y) * K1);
  vec2 a = p - i + (i.x + i.y) * K2;
  float m = step(a.y, a.x);
  vec2 o = vec2(m, 1.0 - m);
  vec2 b = a - o + K2;
  vec2 c = a - 1.0 + 2.0 * K2;

  vec3 h = max(0.5 - vec3(dot(a, a), dot(b, b), dot(c, c)), 0.0);
  vec3 h2 = h * h;
  vec3 h3 = h2 * h;
  vec3 h4 = h2 * h2;

  vec2 ga = p_simplexGrad2(i);
  vec2 gb = p_simplexGrad2(i + o);
  vec2 gc = p_simplexGrad2(i + 1.0);

  float va = dot(ga, a);
  float vb = dot(gb, b);
  float vc = dot(gc, c);

  float val = dot(h4, vec3(va, vb, vc));
  vec2 grad =
    (h4.x * ga - 8.0 * h3.x * va * a) +
    (h4.y * gb - 8.0 * h3.y * vb * b) +
    (h4.z * gc - 8.0 * h3.z * vc * c);
  return vec3(val, grad) * 70.0;
}
`;

/**
 * 1. 世界空间多尺度程序化雪地材质（零平铺重复 / 物理洁净冬雪反照率 ~0.82 / 风蚀雪波法线 / 冰晶微闪 / 低谷蓝雾）
 */
export function createProceduralSnowMaterial(
  timeUniform: { value: number },
): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.85,
    metalness: 0.02,
    envMapIntensity: 0.68,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = timeUniform;
    shader.uniforms.uMobileMode = shaderMobileUniform;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vSnowWorldPos;
        varying vec3 vSnowWorldNormal;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 pSnowWp = vec4(transformed, 1.0);
        vec3 pSnowWn = objectNormal;
        #ifdef USE_INSTANCING
          pSnowWp = instanceMatrix * pSnowWp;
          pSnowWn = mat3(instanceMatrix) * pSnowWn;
        #endif
        pSnowWp = modelMatrix * pSnowWp;
        pSnowWn = mat3(modelMatrix) * pSnowWn;
        vSnowWorldPos = pSnowWp.xyz;
        vSnowWorldNormal = length(pSnowWn) > 1e-5 ? normalize(pSnowWn) : vec3(0.0, 1.0, 0.0);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uTime;
        uniform float uMobileMode;
        varying vec3 vSnowWorldPos;
        varying vec3 vSnowWorldNormal;
        ${GLSL_NOISE_CORE}

        // 风蚀雪丘（Sastrugi）与柔粉雪解析高度/梯度场（返回 vec3(height, dHdx, dHdz)，全三角 Simplex 无方格、无硬截断）
        vec3 p_snowField(vec2 xz, float detailFade) {
          mat2 rotA = mat2(0.8, -0.6, 0.6, 0.8);
          mat2 rotB = mat2(0.5403, -0.8415, 0.8415, 0.5403);
          vec2 p0 = rotA * xz;

          vec2 dScale = vec2(0.052, 0.074);
          vec3 dN = p_snoise2d(p0 * dScale + vec2(3.7, -5.2));
          float drift = clamp(0.5 + dN.x * 0.65, 0.0, 1.0) * 0.56;
          vec2 grad = ((dN.yz * dScale) * rotA) * 0.36;

          vec2 rScale = vec2(0.18, 0.34);
          vec2 rIn = rotB * (p0 * rScale + vec2(dN.x * 0.72, -dN.x * 0.38)) + vec2(11.4, -7.8);
          vec3 rN = p_snoise2d(rIn);
          float rNorm = clamp(rN.x * 1.15, -1.0, 1.0);
          float rRoot = sqrt(rNorm * rNorm + 0.09);
          float k = 1.0 - rRoot;
          float sastrugi = k * k * 0.34;
          float dk = (-2.0 * k * rNorm / rRoot) * 0.39;
          vec2 rGrad = (((rN.yz * rotB) * rScale) * rotA) * dk;
          grad += rGrad;

          float fineVal = 0.075;
          if (detailFade > 0.005) {
            vec2 p1 = rotB * xz;
            vec3 fN = p_snoise2d(p1 * 0.68 + vec2(-13.7, 9.2));
            fineVal = mix(0.075, clamp(0.5 + fN.x * 0.65, 0.0, 1.0) * 0.14, detailFade);
            grad += ((fN.yz * rotB) * 0.68) * (0.048 * detailFade);
          }

          return vec3(drift + sastrugi + fineVal, grad);
        }

        // 近距细腻粉雪微晶解析梯度（桌面双层无理角旋转 2D Simplex；移动端单层 C2 解析 Simplex，零方格且近距减负 ~35%）
        vec2 p_snowMicroGrad(vec2 xz) {
          mat2 rotA = mat2(0.8, -0.6, 0.6, 0.8);
          vec2 g1 = p_snoise2d(rotA * xz * 6.2 + vec2(3.7, -8.2)).yz * rotA;
          vec2 g;
          if (uMobileMode > 0.5) {
            g = g1 * 0.32;
          } else {
            mat2 rotB = mat2(0.5403, -0.8415, 0.8415, 0.5403);
            vec2 g2 = p_snoise2d(rotB * xz * 13.8 + vec2(-11.4, 5.9)).yz * rotB;
            g = (g1 * 0.58 + g2 * 0.42) * 0.36;
          }
          return g / (1.0 + length(g) * 0.75);
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec2 pSnowXZ = vSnowWorldPos.xz;
        vec3 pSnowW = length(vSnowWorldNormal) > 1e-5 ? normalize(vSnowWorldNormal) : vec3(0.0, 1.0, 0.0);
        vec3 pSnowToCam = cameraPosition - vSnowWorldPos;
        float pSnowCamDist = length(pSnowToCam);
        vec3 pSnowViewDir = pSnowCamDist > 1e-4 ? (pSnowToCam / pSnowCamDist) : vec3(0.0, 1.0, 0.0);

        // 移动端/桌面端自适应高频细节与法线扰动截断距离（零接缝平滑过渡）
        float pSnowDetailMax = mix(32.0, 18.0, uMobileMode);
        float pSnowDetailFade = 1.0 - smoothstep(pSnowDetailMax * 0.55, pSnowDetailMax, pSnowCamDist);

        // 陡立/垂直屋檐雪唇门控（pSnowW.y < 0.35 时完全平滑，彻底杜绝 2D XZ 噪声在立面拉出竖条纹！）
        float pSnowUpGate = smoothstep(0.35, 0.80, pSnowW.y);
        // 100% C2 连续 2D Simplex 宏观雪丘起伏（零方格晶格，且比 3-octave value FBM 更快！）
        float pSnowMacro = clamp(0.5 + p_snoise2d(pSnowXZ * 0.032 + vec2(-6.1, 4.3)).x * 0.55, 0.0, 1.0);
        vec3 pSnowField = p_snowField(pSnowXZ, pSnowDetailFade);
        float pSnowH0 = pSnowField.x;
        float pSnow3DSoft = 0.5;
        if (pSnowUpGate < 0.99 && pSnowCamDist < pSnowDetailMax) {
          pSnow3DSoft = mix(0.5, p_vnoise3(vSnowWorldPos * 2.4), pSnowDetailFade);
        }
        float pSnowMixVal = mix(0.64 + (pSnow3DSoft - 0.5) * 0.12, clamp(pSnowH0 * 0.78 + pSnowMacro * 0.26, 0.0, 1.0), pSnowUpGate);

        // 中性纯净冬雪反照率（均值 ~vec3(0.81, 0.85, 0.90)，月光下洁净清白，车灯与篝火下呈纯净暖白/琥珀金，杜绝偏粉偏紫与脏灰！）
        vec3 pSnowValley = vec3(0.77, 0.82, 0.89);
        vec3 pSnowCrest  = vec3(0.87, 0.90, 0.94);
        vec3 pSnowAlbedo = mix(pSnowValley, pSnowCrest, clamp(pSnowMixVal, 0.0, 1.0));
        // 柔滑坡度明暗微变，消除多边形明暗交界硬带，保证雪丘与屋檐雪唇过渡丝滑饱满
        float pSlopeBright = smoothstep(0.18, 0.92, pSnowW.y);
        pSnowAlbedo *= mix(0.96, 1.02, pSlopeBright);
        diffuseColor.rgb *= pSnowAlbedo;`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        // 风压硬雪脊略微紧实（0.78），松软雪谷与屋檐雪唇更哑光（0.92）
        roughnessFactor = clamp(mix(0.92, 0.78, clamp(pSnowH0 * pSnowUpGate, 0.0, 1.0)), 0.70, 0.96);`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        // 解析 2D Simplex 风蚀雪波法线扰动（移动端 12m / 桌面端 24m 平滑归零，零有限差分且平滑有理压缩无硬截断！）
        float pSnowNormalMax = mix(24.0, 12.0, uMobileMode);
        if (pSnowCamDist < pSnowNormalMax && pSnowUpGate > 0.01) {
          float pSnowBumpFade = (1.0 - smoothstep(pSnowNormalMax * 0.45, pSnowNormalMax, pSnowCamDist)) * pSnowUpGate;
          if (pSnowBumpFade > 0.005) {
            vec3 pWorldGrad = vec3(pSnowField.y, 0.0, pSnowField.z);
            pWorldGrad -= pSnowW * dot(pWorldGrad, pSnowW);
            float pGradLen = length(pWorldGrad);
            pWorldGrad /= (1.0 + pGradLen * 1.25);
            vec3 pViewBump = (viewMatrix * vec4(pWorldGrad, 0.0)).xyz;
            float pMacroBumpAmp = mix(0.22, 0.16, uMobileMode);
            normal = normalize(normal - pViewBump * (pMacroBumpAmp * pSnowBumpFade));
          }
          // 近距丝绒感高频粉雪晶粒微法线（2D Simplex 解析梯度 + 平滑有理压缩，移动端 10m / 桌面端 20m 提前退出）
          float pMicroMax = mix(20.0, 10.0, uMobileMode);
          if (pSnowCamDist < pMicroMax) {
            float pMicroFade = (1.0 - smoothstep(pMicroMax * 0.32, pMicroMax, pSnowCamDist)) * pSnowUpGate;
            if (pMicroFade > 0.005) {
              vec2 pMG2 = p_snowMicroGrad(pSnowXZ);
              vec3 pMGrad = vec3(pMG2.x, 0.0, pMG2.y);
              pMGrad -= pSnowW * dot(pMGrad, pSnowW);
              vec3 pMViewBump = (viewMatrix * vec4(pMGrad, 0.0)).xyz;
              float pMicroStrength = mix(0.030, 0.018, uMobileMode);
              normal = normalize(normal - pMViewBump * (pMicroStrength * pMicroFade));
            }
          }
        }`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        // 1) 物理多散射雪面次表面散射（阴影洼地/背坡柔和天蓝补光 #9bbbe2 杜绝死灰 + 炉火/路灯下温润暖金柔散射 + 掠射天光丝绒包边消除硬明暗带）
        float pDirectLuma = dot(reflectedLight.directDiffuse, vec3(0.299, 0.587, 0.114));
        float pShadowFill = 1.0 - smoothstep(0.02, 0.38, pDirectLuma);
        float pHollowMask = clamp((1.0 - clamp(pSnowH0, 0.0, 1.0)) * 0.52 + (1.0 - clamp(pSnowW.y, 0.0, 1.0)) * 0.48, 0.0, 1.0);
        vec3 pAzureSubsurface = vec3(0.608, 0.733, 0.886); // #9bbbe2
        reflectedLight.indirectDiffuse += pAzureSubsurface * diffuseColor.rgb * (0.042 + 0.044 * pHollowMask) * pShadowFill;

        // 篝火/街灯暖色直射光下的丝绒感次表面暖金回弹
        vec3 pWarmDir = max(reflectedLight.directDiffuse - vec3(0.015), vec3(0.0));
        float pWarmBias = clamp((pWarmDir.r - pWarmDir.b) * 1.45, 0.0, 1.0);
        reflectedLight.indirectDiffuse += vec3(1.0, 0.80, 0.52) * diffuseColor.rgb * (pWarmBias * 0.068);

        // 柔和掠射天光包边，令风蚀雪丘轮廓丝滑过渡，绝无硬多边形明暗阶梯
        float pSnowNdotV = clamp(dot(pSnowW, pSnowViewDir), 0.0, 1.0);
        float pSnowRim = pow(max(1e-4, 1.0 - pSnowNdotV), 3.1) * smoothstep(0.15, 0.85, pSnowW.y);
        reflectedLight.indirectDiffuse += vec3(0.66, 0.79, 0.94) * diffuseColor.rgb * (pSnowRim * 0.052);

        // 2) 视角相关极细钻石冰晶微闪（移动端 18m / 桌面端 32m 平滑归零并提前退出；受光区随月光/暖灯自然偏色）
        if (pSnowCamDist > 1.0 && pSnowCamDist < pSnowDetailMax && pSnowW.y > 0.48) {
          float pGlintRange = smoothstep(1.0, 3.4, pSnowCamDist) * (1.0 - smoothstep(pSnowDetailMax * 0.55, pSnowDetailMax, pSnowCamDist));
          float pGlintUp = smoothstep(0.48, 0.90, pSnowW.y);
          if (pGlintRange * pGlintUp > 0.005) {
            vec2 pRotXZ = mat2(0.8, -0.6, 0.6, 0.8) * vSnowWorldPos.xz;
            vec3 pCellCoord = vec3(pRotXZ.x, vSnowWorldPos.y, pRotXZ.y) * 31.0 + pSnowViewDir * 0.42;
            vec3 pCellId = floor(pCellCoord);
            vec3 pCellLocal = fract(pCellCoord) - 0.5;
            float pSeed = p_hash31(pCellId);
            // 仅稀疏冰晶单元产生极细钻石微闪，并用圆径向掩码杜绝任何方形边界
            if (pSeed > 0.920) {
              vec2 pJitter = (p_hash22(pCellId.xz + pCellId.y * 19.3) - 0.5) * 0.50;
              float pSubDot = 1.0 - smoothstep(0.05, 0.22, length(pCellLocal.xz - pJitter));
              vec3 pFacetN = normalize(vec3(
                p_hash31(pCellId + 11.7) - 0.5,
                0.76 + p_hash31(pCellId + 23.1) * 0.48,
                p_hash31(pCellId + 41.3) - 0.5
              ));
              vec3 pHalfMoon = normalize(pSnowViewDir + normalize(vec3(-0.42, 0.56, -0.71)));
              vec3 pHalfHead = normalize(pSnowViewDir + vec3(0.0, 0.30, 0.0));
              float pSpecM = pow(max(1e-4, dot(pFacetN, pHalfMoon)), 40.0);
              float pSpecH = pow(max(1e-4, dot(pFacetN, pHalfHead)), 48.0);
              float pTwinkle = 0.70 + 0.30 * sin(uTime * 1.6 + pSeed * 180.0);
              float pGlanceBoost = mix(0.88, 1.32, pow(max(1e-4, 1.0 - pSnowNdotV), 1.6));
              float pSparkle = max(pSpecM, pSpecH * 1.18) * pSubDot * pTwinkle * pGlanceBoost * pGlintRange * pGlintUp;
              // 仅在受光区域呈现钻石冰晶微闪，避免阴影深处无端发亮
              float pLitGate = clamp(length(reflectedLight.directDiffuse + reflectedLight.indirectDiffuse) * 1.65, 0.0, 1.0);
              vec3 pGlintTint = mix(vec3(0.86, 0.94, 1.0), vec3(1.0, 0.92, 0.76), pWarmBias * 0.85);
              reflectedLight.directSpecular += pGlintTint * (pSparkle * pLitGate * 1.12);
            }
          }
        }`,
      )
      .replace(
        '#include <dithering_fragment>',
        `float pMistH = 1.0 - smoothstep(-0.2, 4.0, vSnowWorldPos.y);
        float pMistDist = smoothstep(26.0, 125.0, pSnowCamDist);
        vec3 pMistCol = vec3(0.026, 0.050, 0.092);
        gl_FragColor.rgb = mix(gl_FragColor.rgb, pMistCol, pMistH * pMistDist * 0.34);
        #include <dithering_fragment>`,
      );
  };

  mat.customProgramCacheKey = () => 'procedural-snow-v9';
  return mat;
}

/**
 * 2. 世界空间 + UV 程序化湿滑积雪冬夜沥青公路材质：
 * - 双条压实车辙（u ~ 0.28 / 0.72）与低粗糙度融水湿滑反光斑块（roughness ~0.16），拉伸车灯与路灯高光
 * - 路肩自然厚雪堆积 + 路中薄雪脊 + 横向边缘 Alpha 平滑羽化无缝融入雪坡
 */
export function createProceduralAsphaltMaterial(
  timeUniform: { value: number },
): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.78,
    metalness: 0.03,
    envMapIntensity: 0.60,
    transparent: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = timeUniform;
    shader.uniforms.uMobileMode = shaderMobileUniform;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec2 vRoadUv;
        varying vec3 vRoadWorldPos;
        varying vec3 vRoadWorldNormal;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vRoadUv = uv;
        vec4 pRoadWp = vec4(transformed, 1.0);
        vec3 pRoadWn = objectNormal;
        #ifdef USE_INSTANCING
          pRoadWp = instanceMatrix * pRoadWp;
          pRoadWn = mat3(instanceMatrix) * pRoadWn;
        #endif
        pRoadWp = modelMatrix * pRoadWp;
        pRoadWn = mat3(modelMatrix) * pRoadWn;
        vRoadWorldPos = pRoadWp.xyz;
        vRoadWorldNormal = length(pRoadWn) > 1e-5 ? normalize(pRoadWn) : vec3(0.0, 1.0, 0.0);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uTime;
        uniform float uMobileMode;
        varying vec2 vRoadUv;
        varying vec3 vRoadWorldPos;
        varying vec3 vRoadWorldNormal;
        ${GLSL_NOISE_CORE}

        // C2 连续无方格 2D Simplex 沥青颗粒高度与解析梯度（彻底消除湿滑高光中的方格棋盘闪烁与有限差分块感）
        vec3 p_asphaltGrainField(vec2 xz) {
          mat2 rotA = mat2(0.8, -0.6, 0.6, 0.8);
          vec3 n1 = p_snoise2d(rotA * xz * 5.4 + vec2(2.7, -6.1));
          vec2 g1 = (n1.yz * 5.4) * rotA;
          if (uMobileMode > 0.5) {
            float v = clamp(0.5 + n1.x * 0.52, 0.0, 1.0);
            return vec3(v, g1 * 0.045);
          }
          mat2 rotB = mat2(0.5403, -0.8415, 0.8415, 0.5403);
          vec3 n2 = p_snoise2d(rotB * xz * 13.6 + vec2(-9.3, 4.8));
          vec2 g2 = (n2.yz * 13.6) * rotB;
          float v = clamp(0.5 + (n1.x * 0.62 + n2.x * 0.38) * 0.54, 0.0, 1.0);
          return vec3(v, (g1 * 0.62 + g2 * 0.38) * 0.038);
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec2 pRoadXZ = vRoadWorldPos.xz;
        vec3 pRoadW = length(vRoadWorldNormal) > 1e-5 ? normalize(vRoadWorldNormal) : vec3(0.0, 1.0, 0.0);
        float pRoadCamDist = length(cameraPosition - vRoadWorldPos);
        float pRoadU = clamp(vRoadUv.x, 0.0, 1.0);
        float pCenterDist = abs(pRoadU - 0.5) * 2.0;

        float pRoadDetailMax = mix(30.0, 16.0, uMobileMode);
        float pRoadDetailFade = 1.0 - smoothstep(pRoadDetailMax * 0.52, pRoadDetailMax, pRoadCamDist);

        // 100% C2 连续 2D Simplex 宏观/中频雪缘与潮湿分布，绝无方格晶格
        float pMacroN = clamp(0.5 + p_snoise2d(pRoadXZ * 0.11 + vec2(1.9, -3.4)).x * 0.58, 0.0, 1.0);
        float pMedN   = clamp(0.5 + p_snoise2d(pRoadXZ * 0.32 + vec2(4.3, -2.9)).x * 0.58, 0.0, 1.0);
        vec3 pGrainField = vec3(0.5, 0.0, 0.0);
        if (pRoadDetailFade > 0.005) {
          pGrainField = p_asphaltGrainField(pRoadXZ);
        }
        float pGrain = mix(0.5, pGrainField.x, pRoadDetailFade);

        // 双条压实轮胎辙道（u ~ 0.28 与 0.72）
        float pRutJitter = (pMacroN - 0.5) * 0.024;
        float pRutDL = (pRoadU - (0.28 + pRutJitter)) / 0.115;
        float pRutDR = (pRoadU - (0.72 + pRutJitter)) / 0.115;
        float pRutL = exp(-pRutDL * pRutDL);
        float pRutR = exp(-pRutDR * pRutDR);
        float pTireTrack = clamp(pRutL + pRutR, 0.0, 1.0);

        // 柔顺自然路肩积雪过渡 + 淡雅路中薄霜带（杜绝突兀孤立白斑）
        float pEdgeWobble = (pMedN - 0.5) * 0.16 + (pMacroN - 0.5) * 0.11;
        float pShoulderSnow = smoothstep(0.46, 0.92, pCenterDist + pEdgeWobble);
        float pMidD = (pRoadU - 0.5) / 0.11;
        float pCenterRidge = exp(-pMidD * pMidD) * smoothstep(0.30, 0.84, pMedN * 0.65 + pMacroN * 0.35) * 0.44;
        float pWindSnow = smoothstep(0.54, 0.92, pMacroN * 0.68 + pMedN * 0.32) * 0.22;
        float pRoadSnowMask = clamp(max(pShoulderSnow, (pCenterRidge + pWindSnow) * (1.0 - pTireTrack * 0.90)), 0.0, 1.0);

        // 车辙内克制的冬夜潮湿微暗路面（杜绝青绿色极光过曝镜面水洼）
        float pWetNoise = clamp(0.5 + p_snoise2d(pRoadXZ * 0.14 + vec2(9.4, -5.2)).x * 0.58, 0.0, 1.0);
        float pWetPuddle = smoothstep(0.42, 0.72, pWetNoise + pTireTrack * 0.24) * (1.0 - smoothstep(0.10, 0.48, pRoadSnowMask));

        // 写实北欧冬夜深炭沥青 -> 潮湿深灰沥青 -> 洁净冬雪路肩
        vec3 pDryAsphalt = mix(vec3(0.064, 0.070, 0.080), vec3(0.110, 0.116, 0.128), pGrain);
        pDryAsphalt *= mix(1.0, 0.78, pTireTrack * 0.60);
        vec3 pWetAsphalt = vec3(0.036, 0.041, 0.048) + vec3(0.015, 0.017, 0.020) * pGrain;
        vec3 pRoadSurface = mix(pDryAsphalt, pWetAsphalt, pWetPuddle);
        vec3 pSnowShoulderCol = mix(vec3(0.77, 0.82, 0.89), vec3(0.87, 0.90, 0.94), pMedN);

        diffuseColor.rgb *= mix(pRoadSurface, pSnowShoulderCol, pRoadSnowMask);`,
      )
      .replace(
        '#include <alphamap_fragment>',
        `#include <alphamap_fragment>
        // 横向边界自然羽化融入两侧雪坡（叠加柔和雪缘起伏打破机械直线）
        float pEdgeNoiseA = (pMedN - 0.5) * 0.068;
        float pEdgeFade = smoothstep(0.0, 0.21, pRoadU + pEdgeNoiseA) * smoothstep(1.0, 0.79, pRoadU + pEdgeNoiseA);
        diffuseColor.a *= pEdgeFade;
        if (diffuseColor.a < 0.015) discard;`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        // 潮湿冬夜路面克制粗糙度 (~0.38-0.42) 呈现温润暗光而非青绿镜面，干沥青 ~0.78，积雪 ~0.89
        float pBaseRough = mix(0.78, 0.38, pWetPuddle);
        roughnessFactor = mix(pBaseRough, 0.89, pRoadSnowMask);`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        // 保持自然非金属沥青与积雪质感，避免环境贴图青色反射过强
        metalnessFactor = mix(mix(0.03, 0.055, pWetPuddle), 0.02, pRoadSnowMask);`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        // 解析 2D Simplex 沥青颗粒细法线（零方格棋盘闪烁、零有限差分，移动端 11m / 桌面端 22m 平滑归零）
        float pRoadNormalMax = mix(22.0, 11.0, uMobileMode);
        if (pRoadCamDist < pRoadNormalMax) {
          float pRoadBumpFade = (1.0 - smoothstep(pRoadNormalMax * 0.45, pRoadNormalMax, pRoadCamDist)) * (1.0 - pWetPuddle * 0.62);
          if (pRoadBumpFade > 0.005) {
            vec3 pRGrad = vec3(pGrainField.y, 0.0, pGrainField.z);
            pRGrad -= pRoadW * dot(pRGrad, pRoadW);
            float pRLen = length(pRGrad);
            pRGrad /= (1.0 + pRLen * 1.4);
            vec3 pRViewBump = (viewMatrix * vec4(pRGrad, 0.0)).xyz;
            normal = normalize(normal - pRViewBump * (0.11 * pRoadBumpFade * (1.0 - pRoadSnowMask * 0.65)));
          }
        }`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        // 路肩积雪同步享受柔和冷蓝次表面阴影补光，与地形雪无缝融合
        if (pRoadSnowMask > 0.02) {
          float pRdLuma = dot(reflectedLight.directDiffuse, vec3(0.299, 0.587, 0.114));
          float pRdShadow = 1.0 - smoothstep(0.02, 0.36, pRdLuma);
          reflectedLight.indirectDiffuse += vec3(0.608, 0.733, 0.886) * diffuseColor.rgb * (0.045 * pRoadSnowMask * pRdShadow);
        }`,
      );
  };

  mat.customProgramCacheKey = () => 'procedural-asphalt-v5';
  return mat;
}

/**
 * 3. 世界空间三平面北欧板岩石砌材质（替代 castle_wall_slates）：
 * 适用于水平圣诞广场石板、木屋垂直基座石墙及壁炉烟囱，零 UV 拉伸、自带灰缝凹凸与顶面积霜
 */
export function createProceduralStoneMaterial(colorHex = 0x9aa4b2): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: colorHex,
    roughness: 0.86,
    metalness: 0.04,
    envMapIntensity: 0.62,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uMobileMode = shaderMobileUniform;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vStoneWorldPos;
        varying vec3 vStoneWorldNormal;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 pStoneWp = vec4(transformed, 1.0);
        vec3 pStoneWn = objectNormal;
        #ifdef USE_INSTANCING
          pStoneWp = instanceMatrix * pStoneWp;
          pStoneWn = mat3(instanceMatrix) * pStoneWn;
        #endif
        pStoneWp = modelMatrix * pStoneWp;
        pStoneWn = mat3(modelMatrix) * pStoneWn;
        vStoneWorldPos = pStoneWp.xyz;
        vStoneWorldNormal = length(pStoneWn) > 1e-5 ? normalize(pStoneWn) : vec3(0.0, 1.0, 0.0);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uMobileMode;
        varying vec3 vStoneWorldPos;
        varying vec3 vStoneWorldNormal;
        ${GLSL_NOISE_CORE}

        // 返回 vec3(石块高度/灰缝遮罩, 单石明度随机值, 岩石细纹)
        vec3 p_stonePattern(vec2 uv, float detailFade) {
          // 轻微手工凿石边界扰动
          vec2 warp = vec2(p_vnoise2(uv * 2.4), p_vnoise2(uv * 2.4 + vec2(13.2, 7.8))) - 0.5;
          vec2 p = uv + warp * 0.085;
          float row = floor(p.y * 2.8);
          float rowOffset = p_hash21(vec2(row, 19.3)) * 1.7 + mod(row, 2.0) * 0.5;
          float colScale = mix(1.15, 1.65, p_hash21(vec2(row, 7.1)));
          vec2 cellUv = vec2(p.x * colScale + rowOffset, p.y * 2.8);
          vec2 cellId = floor(cellUv);
          vec2 f = fract(cellUv);

          // 倒角石块轮廓与灰缝宽度
          float borderX = min(f.x, 1.0 - f.x);
          float borderY = min(f.y, 1.0 - f.y);
          float mortarX = smoothstep(0.025, 0.095, borderX);
          float mortarY = smoothstep(0.045, 0.14, borderY);
          float stoneMask = mortarX * mortarY;

          float blockRnd = p_hash21(cellId + vec2(row * 3.7, 5.1));
          float grain = 0.5;
          if (detailFade > 0.005) {
            grain = mix(0.5, p_fbm2(uv * 5.2 + cellId * 1.37), detailFade);
          }
          float height = stoneMask * (0.62 + 0.22 * blockRnd + 0.16 * grain);
          return vec3(height, blockRnd, grain);
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec3 pSW = length(vStoneWorldNormal) > 1e-5 ? normalize(vStoneWorldNormal) : vec3(0.0, 1.0, 0.0);
        vec3 pSAbs = abs(pSW);
        float pStoneCamDist = length(cameraPosition - vStoneWorldPos);
        float pStoneDetailMax = mix(32.0, 18.0, uMobileMode);
        float pStoneDetailFade = 1.0 - smoothstep(pStoneDetailMax * 0.55, pStoneDetailMax, pStoneCamDist);

        // 自动适配水平广场石板与垂直墙面/烟囱三平面坐标
        vec2 pStoneUv = pSAbs.y > 0.62
          ? vStoneWorldPos.xz * 0.58
          : (pSAbs.x > pSAbs.z ? vec2(vStoneWorldPos.z, vStoneWorldPos.y) : vec2(vStoneWorldPos.x, vStoneWorldPos.y)) * 0.92;

        vec3 pStoneInfo = p_stonePattern(pStoneUv, pStoneDetailFade);
        float pStoneH = pStoneInfo.x;
        float pBlockVal = pStoneInfo.y;
        float pStoneGrain = pStoneInfo.z;
        float pMortarMask = 1.0 - smoothstep(0.12, 0.45, pStoneH);

        // 北欧冷灰板岩色板（与既有 colorHex 乘算保持协调）
        vec3 pSlateDark  = vec3(0.24, 0.27, 0.32);
        vec3 pSlateLight = vec3(0.49, 0.53, 0.59);
        vec3 pSlateWarm  = vec3(0.36, 0.35, 0.34);
        vec3 pStoneCol = mix(pSlateDark, pSlateLight, pBlockVal);
        pStoneCol = mix(pStoneCol, pSlateWarm, smoothstep(0.55, 0.9, pStoneGrain) * 0.25);
        pStoneCol *= (0.82 + 0.32 * pStoneGrain);

        // 灰缝加深并留存细微寒霜
        vec3 pMortarCol = vec3(0.14, 0.16, 0.20);
        pStoneCol = mix(pStoneCol, pMortarCol, pMortarMask * 0.78);

        // 朝上表面与灰缝微霜覆雪
        float pFrostNoise = p_fbm2(vStoneWorldPos.xz * 0.85 + vStoneWorldPos.y * 0.35);
        float pTopFrost = smoothstep(0.52, 0.88, pSW.y + (pFrostNoise - 0.5) * 0.26) * 0.52;
        float pSeamFrost = pMortarMask * smoothstep(0.35, 0.75, pFrostNoise) * smoothstep(-0.1, 0.55, pSW.y) * 0.28;
        float pStoneFrostMask = clamp(pTopFrost + pSeamFrost, 0.0, 0.82);

        diffuseColor.rgb = mix(diffuseColor.rgb * pStoneCol, vec3(0.75, 0.83, 0.92), pStoneFrostMask);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = clamp(mix(0.84, 0.95, max(pMortarMask, pStoneFrostMask)) - (pBlockVal - 0.5) * 0.08, 0.72, 0.96);`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        // 移动端 11m / 桌面端 24m 平滑归零并提前退出
        float pStoneNormalMax = mix(24.0, 11.0, uMobileMode);
        if (pStoneCamDist < pStoneNormalMax) {
          float pStoneBumpFade = 1.0 - smoothstep(pStoneNormalMax * 0.45, pStoneNormalMax, pStoneCamDist);
          if (pStoneBumpFade > 0.005) {
            float pSEps = 0.025;
            float pSHu = p_stonePattern(pStoneUv + vec2(pSEps, 0.0), pStoneDetailFade).x;
            float pSHv = p_stonePattern(pStoneUv + vec2(0.0, pSEps), pStoneDetailFade).x;
            float pDu = (pSHu - pStoneH) / pSEps;
            float pDv = (pSHv - pStoneH) / pSEps;
            vec3 pSGrad = pSAbs.y > 0.62
              ? vec3(pDu, 0.0, pDv)
              : (pSAbs.x > pSAbs.z ? vec3(0.0, pDv, pDu) : vec3(pDu, pDv, 0.0));
            pSGrad -= pSW * dot(pSGrad, pSW);
            float pSLen = length(pSGrad);
            if (pSLen > 0.75) pSGrad *= 0.75 / pSLen;
            vec3 pSViewBump = (viewMatrix * vec4(pSGrad, 0.0)).xyz;
            normal = normalize(normal - pSViewBump * (0.26 * pStoneBumpFade));
          }
        }`,
      );
  };

  mat.customProgramCacheKey = () => 'procedural-stone-v3';
  return mat;
}

/**
 * 4. 世界空间 3D 欧洲红松纵裂树皮材质（替代 pine_bark）：
 * 全 3D 各向异性程序化树皮纹理（零圆柱 UV 接缝、完美支持 InstancedMesh 345+ 森林树干）
 */
export function createProceduralBarkMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.94,
    metalness: 0.02,
    envMapIntensity: 0.42,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uMobileMode = shaderMobileUniform;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vBarkWorldPos;
        varying vec3 vBarkWorldNormal;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 pBarkWp = vec4(transformed, 1.0);
        vec3 pBarkWn = objectNormal;
        #ifdef USE_INSTANCING
          pBarkWp = instanceMatrix * pBarkWp;
          pBarkWn = mat3(instanceMatrix) * pBarkWn;
        #endif
        pBarkWp = modelMatrix * pBarkWp;
        pBarkWn = mat3(modelMatrix) * pBarkWn;
        vBarkWorldPos = pBarkWp.xyz;
        vBarkWorldNormal = length(pBarkWn) > 1e-5 ? normalize(pBarkWn) : vec3(0.0, 1.0, 0.0);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uMobileMode;
        varying vec3 vBarkWorldPos;
        varying vec3 vBarkWorldNormal;
        ${GLSL_NOISE_CORE}

        // 纵向裂沟 + 鳞片状松皮 3D 高度场（绕圆柱零接缝，高频鳞片按距离自适应早退）
        float p_barkHeight(vec3 wp, float detailFade) {
          vec3 q = vec3(wp.x * 8.2, wp.y * 1.45, wp.z * 8.2);
          float warp = p_vnoise3(q * 0.45) * 1.15;
          float furrowRaw = p_vnoise3(q + vec3(warp, 0.0, -warp));
          float ridge = 1.0 - abs(furrowRaw * 2.0 - 1.0);
          ridge = smoothstep(0.18, 0.88, ridge);
          float plates = 0.5;
          if (detailFade > 0.005) {
            plates = mix(0.5, p_vnoise3(vec3(wp.x * 16.5, wp.y * 4.8, wp.z * 16.5)), detailFade);
          }
          return ridge * 0.72 + plates * 0.28;
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec3 pBarkW = length(vBarkWorldNormal) > 1e-5 ? normalize(vBarkWorldNormal) : vec3(0.0, 1.0, 0.0);
        float pBarkCamDist = length(cameraPosition - vBarkWorldPos);
        float pBarkDetailMax = mix(32.0, 18.0, uMobileMode);
        float pBarkDetailFade = 1.0 - smoothstep(pBarkDetailMax * 0.55, pBarkDetailMax, pBarkCamDist);
        float pBarkH = p_barkHeight(vBarkWorldPos, pBarkDetailFade);
        float pBarkVar = p_vnoise3(vBarkWorldPos * 1.4);

        // 欧洲红松深褐裂沟 -> 暖红棕树皮鳞片 -> 干燥银灰外皮
        vec3 pBarkFissure = vec3(0.042, 0.028, 0.020);
        vec3 pBarkMid     = vec3(0.158, 0.098, 0.066);
        vec3 pBarkOuter   = vec3(0.245, 0.195, 0.158);
        vec3 pBarkCol = mix(pBarkFissure, pBarkMid, smoothstep(0.18, 0.62, pBarkH));
        pBarkCol = mix(pBarkCol, pBarkOuter, smoothstep(0.68, 0.94, pBarkH) * (0.45 + 0.55 * pBarkVar));

        // 树皮裂隙与向风迎雪面细微覆霜
        float pBarkCrevice = 1.0 - smoothstep(0.22, 0.58, pBarkH);
        float pWindFace = smoothstep(-0.15, 0.65, dot(pBarkW, normalize(vec3(-0.45, 0.55, -0.70))));
        float pBarkFrost = pBarkCrevice * pWindFace * smoothstep(0.35, 0.78, pBarkVar) * 0.44;
        diffuseColor.rgb *= mix(pBarkCol, vec3(0.72, 0.80, 0.90), pBarkFrost);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = clamp(mix(0.96, 0.86, pBarkH), 0.82, 0.97);`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        // 移动端 11m / 桌面端 24m 平滑归零并提前退出（大幅削减 3D 噪声片元算力）
        float pBarkNormalMax = mix(24.0, 11.0, uMobileMode);
        if (pBarkCamDist < pBarkNormalMax) {
          float pBarkBumpFade = 1.0 - smoothstep(pBarkNormalMax * 0.45, pBarkNormalMax, pBarkCamDist);
          if (pBarkBumpFade > 0.005) {
            float pBEps = 0.025;
            float pBx = p_barkHeight(vBarkWorldPos + vec3(pBEps, 0.0, 0.0), pBarkDetailFade);
            float pBy = p_barkHeight(vBarkWorldPos + vec3(0.0, pBEps, 0.0), pBarkDetailFade);
            float pBz = p_barkHeight(vBarkWorldPos + vec3(0.0, 0.0, pBEps), pBarkDetailFade);
            vec3 pBGrad = vec3(pBx - pBarkH, pBy - pBarkH, pBz - pBarkH) / pBEps;
            pBGrad -= pBarkW * dot(pBGrad, pBarkW);
            float pBLen = length(pBGrad);
            if (pBLen > 0.75) pBGrad *= 0.75 / pBLen;
            vec3 pBViewBump = (viewMatrix * vec4(pBGrad, 0.0)).xyz;
            normal = normalize(normal - pBViewBump * (0.28 * pBarkBumpFade));
          }
        }`,
      );
  };

  mat.customProgramCacheKey = () => 'procedural-bark-v3';
  return mat;
}

/**
 * 5. 冰湖升级 Shader：
 * - 保留有机径向白霜岸线渐变（shoreFrost + shoreAlpha），且在霜岸区自动抬升不透明度遮盖水下 Reflector 边缘
 * - 新增精确 Voronoi 黑冰压力裂纹（多尺度冰缝 + 微倒角法线）
 * - 新增双层视角视差冰下冻气泡层
 * - 新增掠射角强菲涅尔通透光泽，完美衬托黑冰倒影与星空极光
 */
export function enhanceFrozenLakeMaterial(
  mat: THREE.MeshPhysicalMaterial,
  centerX: number,
  centerZ: number,
  radiusX: number,
  radiusZ: number,
  timeUniform: { value: number } = { value: 0 },
): void {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uLakeCenter = { value: new THREE.Vector2(centerX, centerZ) };
    shader.uniforms.uLakeRadius = { value: new THREE.Vector2(radiusX, radiusZ) };
    shader.uniforms.uTime = timeUniform;
    shader.uniforms.uMobileMode = shaderMobileUniform;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vLakeWorldPos;
        varying vec3 vLakeWorldNormal;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 pLakeWp = vec4(transformed, 1.0);
        vec3 pLakeWn = objectNormal;
        #ifdef USE_INSTANCING
          pLakeWp = instanceMatrix * pLakeWp;
          pLakeWn = mat3(instanceMatrix) * pLakeWn;
        #endif
        pLakeWp = modelMatrix * pLakeWp;
        pLakeWn = mat3(modelMatrix) * pLakeWn;
        vLakeWorldPos = pLakeWp.xyz;
        vLakeWorldNormal = length(pLakeWn) > 1e-5 ? normalize(pLakeWn) : vec3(0.0, 1.0, 0.0);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec2 uLakeCenter;
        uniform vec2 uLakeRadius;
        uniform float uTime;
        uniform float uMobileMode;
        varying vec3 vLakeWorldPos;
        varying vec3 vLakeWorldNormal;
        ${GLSL_NOISE_CORE}

        // Inigo Quilez 精确等宽 Voronoi 裂纹边界距离（返回 vec2(到最近边界距离, 到最近中心距离)）
        vec2 p_voronoiIce(vec2 x) {
          vec2 n = floor(x);
          vec2 f = fract(x);
          vec2 mg = vec2(0.0);
          vec2 mr = vec2(0.0);
          float md = 8.0;

          for (int j = -1; j <= 1; j++) {
            for (int i = -1; i <= 1; i++) {
              vec2 g = vec2(float(i), float(j));
              vec2 o = p_hash22(n + g);
              vec2 r = g + o - f;
              float d = dot(r, r);
              if (d < md) {
                md = d;
                mr = r;
                mg = g;
              }
            }
          }

          float edgeDist = 8.0;
          for (int j = -1; j <= 1; j++) {
            for (int i = -1; i <= 1; i++) {
              vec2 g = mg + vec2(float(i), float(j));
              vec2 o = p_hash22(n + g);
              vec2 r = g + o - f;
              vec2 diff = r - mr;
              if (dot(diff, diff) > 0.0001) {
                edgeDist = min(edgeDist, dot(0.5 * (mr + r), normalize(diff)));
              }
            }
          }
          return vec2(edgeDist, sqrt(max(1e-6, md)));
        }`,
      )
      .replace(
        '#include <alphamap_fragment>',
        `#include <alphamap_fragment>
        vec2 pLakeXZ = vLakeWorldPos.xz;
        vec3 pLakeW = normalize(vLakeWorldNormal);
        vec3 pLakeToCam = cameraPosition - vLakeWorldPos;
        float pLakeCamDist = length(pLakeToCam);
        vec3 pLakeViewDir = pLakeCamDist > 1e-4 ? (pLakeToCam / pLakeCamDist) : vec3(0.0, 1.0, 0.0);

        vec2 pLakeNorm = vec2(
          (pLakeXZ.x - uLakeCenter.x) / max(0.01, uLakeRadius.x),
          (pLakeXZ.y - uLakeCenter.y) / max(0.01, uLakeRadius.y)
        );
        float pLakeD = length(pLakeNorm);
        float pShoreWave =
          sin(pLakeXZ.x * 0.13 + pLakeXZ.y * 0.09) * 0.042 +
          cos(pLakeXZ.x * 0.27 - pLakeXZ.y * 0.22) * 0.025 +
          (p_vnoise2(pLakeXZ * 0.18) - 0.5) * 0.055;
        float pEffLakeD = pLakeD + pShoreWave;

        float pCenterFrostPatch = smoothstep(0.60, 0.94, p_fbm2(pLakeXZ * 0.12 + vec2(2.3, -4.1)));
        float pShoreFrost = smoothstep(0.84, 0.97, pEffLakeD);
        float pShoreAlpha = 1.0 - smoothstep(0.91, 1.02, pEffLakeD);
        float pLakeFrostMix = clamp(pShoreFrost * 0.92 + pCenterFrostPatch * 0.07, 0.0, 1.0);

        // 1) 有机稀疏大尺度压力冰裂纹（~3x 大晶格 + 双频强域扭曲 + 清晰可读霜银变宽裂纹 + 自然间断收尾，绝无地砖网格！）
        float pCrackFade = (1.0 - smoothstep(38.0, 118.0, pLakeCamDist)) * (1.0 - pShoreFrost * 0.86);
        float pCrackMask = 0.0;
        float pCrackGlow = 0.0;
        if (pCrackFade > 0.005) {
          vec2 pWarp1 = vec2(
            p_fbm2(pLakeXZ * 0.044 + vec2(3.1, -5.7)),
            p_fbm2(pLakeXZ * 0.044 + vec2(-8.4, 4.2))
          ) - 0.5;
          vec2 pWarp2 = vec2(
            p_vnoise2(pLakeXZ * 0.18 + pWarp1 * 1.35),
            p_vnoise2(pLakeXZ * 0.18 - pWarp1 * 1.35 + vec2(11.3, 6.9))
          ) - 0.5;
          vec2 pWarpedCell = pLakeXZ * 0.056 + pWarp1 * 1.45 + pWarp2 * 0.42;
          vec2 pV1 = p_voronoiIce(pWarpedCell);

          // 清晰可见的变宽主应力冰裂 + 柔和间断断裂遮罩（裂纹自然渐隐断开而不围成多边形地砖）
          float pWidthVar = p_fbm2(pLakeXZ * 0.14 + vec2(5.2, -3.1));
          float pMajorWidth = mix(0.008, 0.026, pWidthVar);
          float pIntermittent1 = smoothstep(0.30, 0.62, p_fbm2(pLakeXZ * 0.078 + pWarp1 * 0.65 + vec2(2.7, 9.4)));
          float pMajorCrack = (1.0 - smoothstep(0.0022, pMajorWidth, pV1.x)) * pIntermittent1;

          // 次级发丝状应力支裂纹仅在局部活跃主裂近旁自然分叉，增添有机层次
          float pBranchZone = smoothstep(0.42, 0.74, p_fbm2(pLakeXZ * 0.105 + vec2(-4.6, 7.2)))
                            * (1.0 - smoothstep(0.05, 0.34, pV1.x));
          float pFineCrack = 0.0;
          if (pBranchZone > 0.005) {
            vec2 pV2 = p_voronoiIce(pLakeXZ * 0.132 + pWarp1 * 1.2 - pWarp2 * 0.48 + vec2(9.1, 3.7));
            float pFineWidth = mix(0.004, 0.012, p_vnoise2(pLakeXZ * 0.28));
            pFineCrack = (1.0 - smoothstep(0.0012, pFineWidth, pV2.x)) * pBranchZone * 0.72;
          }

          pCrackMask = clamp((pMajorCrack + pFineCrack) * pCrackFade, 0.0, 1.0);
          // 仅沿真实显现裂纹的微弱深邃冰蓝折射边，绝不泛青白网格
          pCrackGlow = (1.0 - smoothstep(0.008, 0.052, pV1.x)) * pIntermittent1 * 0.16 * pCrackFade;
        }

        // 2) 克制双层视角视差冰下冻气泡簇（深黑午夜冰底中零星微弱银蓝气泡，绝不泛青雾）
        float pBubbleMax = mix(36.0, 20.0, uMobileMode);
        float pBubbleFade = (1.0 - smoothstep(pBubbleMax * 0.45, pBubbleMax, pLakeCamDist)) * (1.0 - pLakeFrostMix * 0.88);
        float pBubbleMask = 0.0;
        if (pBubbleFade > 0.01) {
          float pInvVy = 1.0 / max(0.30, abs(pLakeViewDir.y));
          vec2 pBuv1 = pLakeXZ - pLakeViewDir.xz * (0.16 * pInvVy);
          vec2 pBuv2 = pLakeXZ - pLakeViewDir.xz * (0.38 * pInvVy);
          float pCluster1 = smoothstep(0.56, 0.85, p_vnoise2(pBuv1 * 0.38));
          float pCluster2 = smoothstep(0.60, 0.88, p_vnoise2(pBuv2 * 0.30 + 11.3));
          float pB1 = (1.0 - smoothstep(0.035, 0.17, p_voronoiIce(pBuv1 * 2.1).y)) * pCluster1;
          float pB2 = (1.0 - smoothstep(0.045, 0.20, p_voronoiIce(pBuv2 * 1.55 + 5.7).y)) * pCluster2 * 0.58;
          pBubbleMask = clamp((pB1 + pB2) * pBubbleFade, 0.0, 1.0);
        }

        // 3) 掠射角菲涅尔通透镜面感（近黑午夜深蓝冰底 + 锐利掠射清透反光）
        float pLakeNdotV = clamp(dot(pLakeW, pLakeViewDir), 0.0, 1.0);
        float pLakeFresnel = pow(max(1e-4, 1.0 - pLakeNdotV), 3.8);

        // 冰面色调融合：近黑午夜深蓝 -> 极克制冻气泡 -> 清晰霜银有机断裂冰纹 -> 中性洁净霜雪湖岸
        float pCrackShimmer = 0.94 + 0.06 * sin(uTime * 0.55 + pLakeXZ.x * 0.45 + pLakeXZ.y * 0.38);
        vec3 pIceCol = diffuseColor.rgb;
        pIceCol = mix(pIceCol, vec3(0.024, 0.052, 0.115), pCrackGlow);
        pIceCol += vec3(0.18, 0.26, 0.40) * (pBubbleMask * 0.26);
        pIceCol = mix(pIceCol, vec3(0.76, 0.84, 0.94) * pCrackShimmer, pCrackMask * 0.88);
        pIceCol = mix(pIceCol, vec3(0.76, 0.80, 0.87), pLakeFrostMix * 0.92);
        diffuseColor.rgb = pIceCol;

        // 中心非裂纹区保留深邃午夜透明底衬托水下倒影，霜银冰裂显眼浮现于倒影之上，靠岸自然羽化入雪岸
        float pBaseLakeAlpha = mix(diffuseColor.a, 0.96, pShoreFrost * 0.94);
        pBaseLakeAlpha = clamp(pBaseLakeAlpha + pCrackMask * 0.56 + pBubbleMask * 0.10 + pCenterFrostPatch * 0.05 + pLakeFresnel * 0.08, 0.0, 0.98);
        diffuseColor.a = pBaseLakeAlpha * pShoreAlpha;
        if (diffuseColor.a < 0.015) discard;`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        // 黑冰中心极光滑（掠射角更澄澈），裂纹与霜岸显著变粗
        float pIceBaseRough = mix(0.042, 0.095, pLakeNdotV * 0.55) + pCrackMask * 0.34;
        roughnessFactor = clamp(mix(pIceBaseRough, 0.88, pLakeFrostMix), 0.035, 0.94);`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        metalnessFactor = clamp(mix(metalnessFactor + pLakeFresnel * 0.12, 0.02, pLakeFrostMix), 0.0, 0.45);`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        // 冰面细微结晶波纹与压力裂纹微倒角法线（移动端 11m / 桌面端 24m 平滑归零并提前退出）
        float pIceNormalMax = mix(24.0, 11.0, uMobileMode);
        if (pLakeCamDist < pIceNormalMax) {
          float pIceBumpFade = 1.0 - smoothstep(pIceNormalMax * 0.45, pIceNormalMax, pLakeCamDist);
          if (pIceBumpFade > 0.005) {
            float pIEps = 0.06;
            float pIH0 = p_vnoise2(pLakeXZ * 1.4);
            float pIHx = p_vnoise2((pLakeXZ + vec2(pIEps, 0.0)) * 1.4);
            float pIHz = p_vnoise2((pLakeXZ + vec2(0.0, pIEps)) * 1.4);
            vec3 pIGrad = vec3((pIHx - pIH0) / pIEps, 0.0, (pIHz - pIH0) / pIEps);
            pIGrad -= pLakeW * dot(pIGrad, pLakeW);
            float pILen = length(pIGrad);
            if (pILen > 0.5) pIGrad *= 0.5 / pILen;
            vec3 pIViewBump = (viewMatrix * vec4(pIGrad, 0.0)).xyz;
            float pIceBumpAmp = mix(0.038, 0.14, max(pCrackMask, pLakeFrostMix)) * pIceBumpFade;
            normal = normalize(normal - pIViewBump * pIceBumpAmp);
          }
        }`,
      );
  };

  mat.customProgramCacheKey = () => 'procedural-frozen-lake-v6';
}

/**
 * 6. 物理世界空间顶面积雪覆霜 Shader（用于 rock_07 与 tree_stump_01）：
 * 依据世界法线朝上分量与多频无正弦噪声，自然覆上与雪地同色准的洁净冷白积雪
 */
export function addSnowDustingToMaterial(
  mat: THREE.MeshStandardMaterial,
  strength = 0.82,
): void {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSnowDustStrength = { value: strength };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vDustWorldNormal;
        varying vec3 vDustWorldPos;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 pDustWp = vec4(transformed, 1.0);
        vec3 pDustWn = objectNormal;
        #ifdef USE_INSTANCING
          pDustWp = instanceMatrix * pDustWp;
          pDustWn = mat3(instanceMatrix) * pDustWn;
        #endif
        pDustWp = modelMatrix * pDustWp;
        pDustWn = mat3(modelMatrix) * pDustWn;
        vDustWorldPos = pDustWp.xyz;
        vDustWorldNormal = length(pDustWn) > 1e-5 ? normalize(pDustWn) : vec3(0.0, 1.0, 0.0);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uSnowDustStrength;
        varying vec3 vDustWorldNormal;
        varying vec3 vDustWorldPos;
        ${GLSL_NOISE_CORE}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        float pDustUp = clamp(normalize(vDustWorldNormal).y, 0.0, 1.0);
        float pDustNoise = p_vnoise2(vDustWorldPos.xz * 2.1 + vDustWorldPos.y * 0.9) * 0.65
                         + p_vnoise2(vDustWorldPos.xz * 6.4) * 0.35;
        float pSnowDustMask = smoothstep(0.38, 0.74, pDustUp + (pDustNoise - 0.5) * 0.28) * uSnowDustStrength;
        vec3 pDustSnowCol = mix(vec3(0.77, 0.82, 0.89), vec3(0.87, 0.90, 0.94), pDustNoise);
        diffuseColor.rgb = mix(diffuseColor.rgb, pDustSnowCol, pSnowDustMask);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = mix(roughnessFactor, 0.89, pSnowDustMask * 0.88);`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        metalnessFactor *= (1.0 - pSnowDustMask * 0.85);`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        if (pSnowDustMask > 0.02) {
          float pDustLuma = dot(reflectedLight.directDiffuse, vec3(0.299, 0.587, 0.114));
          float pDustShadow = 1.0 - smoothstep(0.02, 0.36, pDustLuma);
          reflectedLight.indirectDiffuse += vec3(0.608, 0.733, 0.886) * diffuseColor.rgb * (0.042 * pSnowDustMask * pDustShadow);
        }`,
      );
  };
  mat.customProgramCacheKey = () => `procedural-snow-dust-v4-${strength.toFixed(2)}`;
}

/**
 * 7. 冬夜轻风摇曳与枝头覆雪增强 Shader（用于 345+ InstancedMesh 冷杉林与圣诞巨树）：
 * - 顶点按高度二次悬臂加权 + 世界实例相位行波微风摆动（兼容 USE_INSTANCING 与普通 Mesh）
 * - 片元增强朝上针叶枝面的冷白积雪团层次
 */
export function enhanceWindFoliageMaterial(
  mat: THREE.MeshStandardMaterial,
  timeUniform: { value: number },
): void {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = timeUniform;
    shader.uniforms.uMobileMode = shaderMobileUniform;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uTime;
        varying vec3 vFoliageWorldPos;
        varying vec3 vFoliageWorldNormal;
        varying float vFoliageOuter;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vec3 pTreeOrigin = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        #ifdef USE_INSTANCING
          pTreeOrigin = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        #endif
        float pHNorm = clamp(max(0.0, position.y) / 9.5, 0.0, 1.25);
        float pBend = pHNorm * pHNorm;
        float pRadialDist = length(position.xz);
        float pRadial = clamp(pRadialDist * 0.32, 0.0, 1.0);
        vFoliageOuter = clamp(smoothstep(0.18, 1.25, pRadialDist) * 0.82 + pHNorm * 0.28, 0.0, 1.0);
        float pGustPhase = uTime * 1.12 + pTreeOrigin.x * 0.085 + pTreeOrigin.z * 0.068;
        float pFlutterPhase = uTime * 2.45 + position.x * 0.72 + position.z * 0.65 + pTreeOrigin.x * 0.21;
        transformed.x += (sin(pGustPhase) * 0.105 + sin(pFlutterPhase) * 0.022 * pRadial) * pBend;
        transformed.z += (cos(pGustPhase * 0.86 + 1.15) * 0.082 + cos(pFlutterPhase * 0.92) * 0.018 * pRadial) * pBend;
        transformed.y += sin(pFlutterPhase * 1.15) * 0.012 * pRadial * pHNorm;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 pFolWp = vec4(transformed, 1.0);
        vec3 pFolWn = objectNormal;
        #ifdef USE_INSTANCING
          pFolWp = instanceMatrix * pFolWp;
          pFolWn = mat3(instanceMatrix) * pFolWn;
        #endif
        pFolWp = modelMatrix * pFolWp;
        pFolWn = mat3(modelMatrix) * pFolWn;
        vFoliageWorldPos = pFolWp.xyz;
        vFoliageWorldNormal = length(pFolWn) > 1e-5 ? normalize(pFolWn) : vec3(0.0, 1.0, 0.0);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uMobileMode;
        varying vec3 vFoliageWorldPos;
        varying vec3 vFoliageWorldNormal;
        varying float vFoliageOuter;
        ${GLSL_NOISE_CORE}`,
      )
      .replace(
        '#include <alphatest_fragment>',
        `#include <alphatest_fragment>
        // 在 alphaTest 剔除透明枝叶像素后再计算团雪噪声，杜绝被丢弃像素空转 4 层噪声 ALU
        float pFolUp = clamp(normalize(vFoliageWorldNormal).y, 0.0, 1.0);
        float pClumpFine;
        float pClumpNoise;
        if (uMobileMode > 0.5) {
          pClumpFine = p_vnoise2(vFoliageWorldPos.xz * 1.15 + vFoliageWorldPos.y * 0.42);
          pClumpNoise = pClumpFine;
        } else {
          float pClumpMacro = p_fbm2(vFoliageWorldPos.xz * 0.95 + vFoliageWorldPos.y * 0.36);
          pClumpFine  = p_vnoise2(vFoliageWorldPos.xz * 2.85 - vFoliageWorldPos.y * 1.15);
          pClumpNoise = pClumpMacro * 0.65 + pClumpFine * 0.35;
        }
        float pOuterGate  = mix(0.22, 1.0, vFoliageOuter);
        float pBoughSnow  = smoothstep(0.34, 0.80, pFolUp + (pClumpNoise - 0.46) * 0.42) * pOuterGate * 0.56;
        vec3 pBoughSnowCol = mix(vec3(0.75, 0.79, 0.85), vec3(0.86, 0.89, 0.93), pClumpFine) * mix(0.45, 1.0, vFoliageOuter);
        diffuseColor.rgb = mix(diffuseColor.rgb, pBoughSnowCol, pBoughSnow);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = mix(roughnessFactor, 0.91, pBoughSnow * 0.76);`,
      );
  };

  mat.customProgramCacheKey = () => 'procedural-wind-foliage-v3';
}

/**
 * 8. 寒夜薄雾体积光束锥材质（用于欧式街灯丁达尔雾光锥）：
 * - 顶点阶段完成近/远距衰减与近距 (<2.2m) 整锥裁剪平面折叠（走进路灯下零全屏半透三角形光栅化！）
 * - 片元阶段移除 discard，AdditiveBlending 下 alpha=0 零开销混合不阻塞移动端 TBDR 管线
 */
export function createVolumetricBeamMaterial(
  colorHex: string,
  opacity = 0.14,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    fog: false,
    uniforms: {
      uColor: { value: new THREE.Color(colorHex) },
      uOpacity: { value: opacity },
    },
    vertexShader: /* glsl */ `
      uniform float uOpacity;
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewPos;
      varying float vFade;
      void main() {
        vUv = uv;
        vec4 localCenter = vec4(0.0, 0.0, 0.0, 1.0);
        #ifdef USE_INSTANCING
          localCenter = instanceMatrix * localCenter;
        #endif
        vec4 mvCenter = modelViewMatrix * localCenter;
        float centerDist = length(mvCenter.xyz);

        // 相机步入光锥近区 (<2.2m)、超远距或不可见时将顶点直接折叠至裁剪平面之外，彻底杜绝全屏半透光锥过绘制
        if (centerDist < 2.2 || centerDist > 165.0 || uOpacity <= 0.001) {
          vNormalView = vec3(0.0, 0.0, 1.0);
          vViewPos = vec3(0.0, 0.0, 1.0);
          vFade = 0.0;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }

        float nearFade = smoothstep(2.2, 5.0, centerDist);
        float farFade = 1.0 - smoothstep(68.0, 165.0, centerDist);
        float distFade = nearFade * farFade;
        if (distFade <= 0.001) {
          vNormalView = vec3(0.0, 0.0, 1.0);
          vViewPos = vec3(0.0, 0.0, 1.0);
          vFade = 0.0;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }

        vec4 localPos = vec4(position, 1.0);
        vec3 localNormal = normal;
        #ifdef USE_INSTANCING
          localPos = instanceMatrix * localPos;
          localNormal = mat3(instanceMatrix) * localNormal;
        #endif
        vec3 viewN = normalMatrix * localNormal;
        vNormalView = length(viewN) > 1e-5 ? normalize(viewN) : vec3(0.0, 0.0, 1.0);
        vec4 mvPosition = modelViewMatrix * localPos;
        vViewPos = -mvPosition.xyz;
        vFade = distFade;
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewPos;
      varying float vFade;

      void main() {
        float camDist = length(vViewPos);
        vec3 viewDir = camDist > 1e-4 ? (vViewPos / camDist) : vec3(0.0, 0.0, 1.0);
        float uvY = clamp(vUv.y, 0.0, 1.0);
        // 强菲涅尔边缘软化：锥面掠射边缘完全消隐，绝无锐利几何轮廓（严格 max(1e-4) 防止 MSAA 下 pow NaN）
        float ndotv = abs(dot(normalize(vNormalView), viewDir));
        float fresnel = pow(max(1e-4, ndotv), 1.85);

        // ConeGeometry 默认 uv.y=1 为灯头顶点，uv.y=0 为地面开口底边
        float topSoft = smoothstep(1.0, 0.84, uvY);
        float bottomSoft = smoothstep(0.0, 0.30, uvY);
        float verticalGrad = pow(max(1e-4, uvY), 1.35) * topSoft * bottomSoft;

        float alpha = clamp(fresnel * verticalGrad * vFade * uOpacity, 0.0, 0.65);

        vec3 coreTint = clamp(
          mix(uColor, uColor * vec3(1.16, 1.08, 0.94), smoothstep(0.55, 0.95, uvY)),
          vec3(0.0),
          vec3(4.0)
        );
        // AdditiveBlending (SRC_ALPHA, ONE) 下 alpha=0 零混合，无需 discard
        gl_FragColor = vec4(coreTint, alpha);
      }
    `,
  });
}

/**
 * 9. 物理色温自然木柴火焰 Shader（克制柔美，移动端 2-octave 高速流畅火焰 + 近距柔隐 + 无 discard）
 */
export function createVolumetricFlameMaterial(timeUniform: { value: number }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: timeUniform,
      uMobileMode: shaderMobileUniform,
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying float vNearFade;
      uniform float uTime;
      void main() {
        vUv = uv;
        vec3 pos = position;
        pos.x += sin(uTime * 5.2 + uv.y * 5.5) * 0.06 * uv.y;
        pos.z += cos(uTime * 4.4 + uv.y * 4.8) * 0.05 * uv.y;
        vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
        float camDist = length(mvPosition.xyz);
        vNearFade = smoothstep(0.45, 1.25, camDist);
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      varying float vNearFade;
      uniform float uTime;
      uniform float uMobileMode;

      float flameHash(vec2 p) {
        vec3 p3 = fract(vec3(p.xyx) * 0.1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.x + p3.y) * p3.z);
      }
      float flameNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(flameHash(i), flameHash(i + vec2(1.0, 0.0)), u.x),
          mix(flameHash(i + vec2(0.0, 1.0)), flameHash(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }
      float flameFbm4(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 4; i++) {
          v += a * flameNoise(p);
          p *= 2.08;
          a *= 0.5;
        }
        return v;
      }

      void main() {
        vec2 p = clamp(vUv, 0.0, 1.0);
        float dx = (p.x - 0.5) * 2.0;

        float turb;
        if (uMobileMode > 0.5) {
          // 移动端高速 2-octave 柔美火焰（片元 ALU 降低 4x，保留灵动跃动轮廓与暖金火芯渐变）
          float m1 = flameNoise(vec2(p.x * 4.2, p.y * 3.4 - uTime * 2.5));
          float m2 = flameNoise(vec2(p.x * 8.6 + 3.7, p.y * 6.8 - uTime * 4.1));
          turb = (m1 * 0.64 + m2 * 0.36) * 0.94;
        } else {
          float n1 = flameFbm4(vec2(p.x * 4.2, p.y * 3.4 - uTime * 2.4));
          float n2 = flameFbm4(vec2(p.x * 8.4 + 3.7, p.y * 6.2 - uTime * 3.8));
          turb = n1 * 0.62 + n2 * 0.38;
        }

        float width = mix(0.82, 0.06, pow(max(1e-4, p.y), 0.8));
        float radial = 1.0 - smoothstep(width * 0.2, width, abs(dx + (turb - 0.5) * 0.55 * p.y));
        float vertical = smoothstep(0.0, 0.16, p.y) * smoothstep(1.0, 0.15, p.y + (turb - 0.44) * 0.46);
        float shape = radial * vertical * (0.5 + turb * 0.85);

        vec3 tipCol  = vec3(0.85, 0.18, 0.02);
        vec3 midCol  = vec3(1.25, 0.52, 0.09);
        vec3 coreCol = vec3(1.65, 1.25, 0.65);

        vec3 col = mix(tipCol, midCol, smoothstep(0.18, 0.56, shape));
        col = mix(col, coreCol, smoothstep(0.62, 0.94, shape) * (1.0 - p.y * 0.6));

        float alpha = clamp(shape * 0.92, 0.0, 0.95) * smoothstep(0.02, 0.08, shape) * vNearFade;
        // AdditiveBlending (SRC_ALPHA, ONE) 下 alpha=0 零开销混合，无 discard 管线停顿
        gl_FragColor = vec4(clamp(col, vec3(0.0), vec3(3.0)), alpha);
      }
    `,
  });
}

/**
 * 10. 极克制物理摄影机镜头微调与拍照滤镜 Pass（在 OutputPass 完成 ACESFilmic 之后运行，严格 LDR [0, 1] 钳制）
 * - uFilterMode: 0=none, 1=warm_film, 2=nordic_cold, 3=vintage_gold
 */
export const CinematicGradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uVignette: { value: 0.24 },
    uGrain: { value: 0.011 },
    uFilterMode: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uVignette;
    uniform float uGrain;
    uniform float uFilterMode;
    varying vec2 vUv;

    float rand(vec2 co) {
      return fract(sin(dot(co.xy, vec2(12.9898, 78.233))) * 43758.5453);
    }

    void main() {
      vec2 safeUv = clamp(vUv, 0.0, 1.0);
      vec3 col = clamp(texture2D(tDiffuse, safeUv).rgb, 0.0, 1.0);
      float grainBoost = 1.0;
      float vigBoost = uVignette;

      if (uFilterMode > 0.5 && uFilterMode < 1.5) {
        // 1: warm_film — 胶片暖调（琥珀高光 + 温柔胶片对比 + 微暖暗部）
        float luma = dot(col, vec3(0.299, 0.587, 0.114));
        vec3 warmShadows = col + vec3(0.022, 0.012, 0.002) * (1.0 - luma);
        vec3 warmHighs = warmShadows * vec3(1.07, 1.01, 0.90);
        col = mix(warmHighs, smoothstep(0.0, 1.0, warmHighs), 0.16);
        grainBoost = 1.65;
        vigBoost = uVignette * 1.15;
      } else if (uFilterMode >= 1.5 && uFilterMode < 2.5) {
        // 2: nordic_cold — 北欧冷冽电影（清冷冰蓝阴影 + 银白雪光 + 克制饱和度）
        float luma = dot(col, vec3(0.299, 0.587, 0.114));
        vec3 muted = mix(vec3(luma), col, 0.86);
        col = muted * vec3(0.91, 0.98, 1.09) + vec3(0.004, 0.014, 0.028) * (1.0 - luma);
        col = mix(col, smoothstep(0.0, 1.0, col), 0.12);
        grainBoost = 1.15;
      } else if (uFilterMode >= 2.5) {
        // 3: vintage_gold — 复古金辉明信片（柔化黑位 + 暖金怀旧色调）
        float luma = dot(col, vec3(0.299, 0.587, 0.114));
        vec3 sepia = vec3(
          dot(col, vec3(0.393, 0.769, 0.189)),
          dot(col, vec3(0.349, 0.686, 0.168)),
          dot(col, vec3(0.272, 0.534, 0.131))
        );
        col = mix(col, sepia, 0.44);
        col = col * vec3(1.06, 1.00, 0.88) + vec3(0.032, 0.022, 0.008) * (1.0 - luma * 0.7);
        grainBoost = 2.0;
        vigBoost = uVignette * 1.35;
      }

      col = clamp(col, 0.0, 1.0);
      vec2 centered = vUv - 0.5;
      float dist = length(centered);

      float vig = 1.0 - smoothstep(0.42, 0.98, dist) * vigBoost;
      col *= vig;

      float grain = (rand(vUv * 600.0 + fract(uTime * 11.3)) - 0.5) * uGrain * grainBoost;
      col = clamp(col + grain, 0.0, 1.0);
      gl_FragColor = vec4(col, 1.0);
    }
  `,
};
