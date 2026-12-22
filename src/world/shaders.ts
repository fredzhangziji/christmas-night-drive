import * as THREE from 'three';

/**
 * 1) Saltline 风格：通过 onBeforeCompile 向雪地 MeshStandardMaterial 注入
 *    - 雪面冰晶碎钻微闪（Snow Glint / Sparkle）：随车灯和视角动态闪烁细微星芒
 *    - 冰湖与山谷低空流动寒雾（Height-based Ground Mist）
 */
export function enhanceSnowGroundMaterial(
  mat: THREE.MeshStandardMaterial,
  timeUniform: { value: number },
): void {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = timeUniform;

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
        vec4 snowWp = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          snowWp = instanceMatrix * snowWp;
        #endif
        snowWp = modelMatrix * snowWp;
        vSnowWorldPos = snowWp.xyz;
        vSnowWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uTime;
        varying vec3 vSnowWorldPos;
        varying vec3 vSnowWorldNormal;

        float sparkleHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
        }`,
      )
      .replace(
        '#include <dithering_fragment>',
        `// 1) 雪面微晶碎钻反光（靠近玩家 42m 内，随观察角微闪烁）
        vec3 toCam = cameraPosition - vSnowWorldPos;
        float camDist = length(toCam);
        vec3 viewDirW = toCam / max(camDist, 0.001);
        float nearFade = 1.0 - smoothstep(10.0, 46.0, camDist);
        if (nearFade > 0.01) {
          vec2 cell = floor(vSnowWorldPos.xz * 7.5);
          float h1 = sparkleHash(cell);
          float h2 = sparkleHash(cell + 19.37);
          vec3 microN = normalize(vec3((h1 - 0.5) * 1.4, 1.0, (h2 - 0.5) * 1.4));
          float glint = pow(max(dot(microN, normalize(viewDirW + vec3(0.0, 0.45, 0.0))), 0.0), 42.0);
          float spark = step(0.915, h1) * glint * nearFade * (0.65 + 0.35 * sin(uTime * 3.5 + h2 * 40.0));
          gl_FragColor.rgb += vec3(0.85, 0.94, 1.0) * spark * 1.35;
        }

        // 2) 低空山谷/冰湖寒雾（y < 4.2m 柔和冷青薄雾）
        float mistH = 1.0 - smoothstep(-0.2, 4.4, vSnowWorldPos.y);
        float mistDist = smoothstep(14.0, 95.0, camDist);
        float mistWave = 0.72 + 0.28 * sin(vSnowWorldPos.x * 0.045 + uTime * 0.22) * cos(vSnowWorldPos.z * 0.04 - uTime * 0.16);
        vec3 mistCol = vec3(0.075, 0.145, 0.235);
        gl_FragColor.rgb = mix(gl_FragColor.rgb, mistCol, mistH * mistDist * mistWave * 0.42);

        #include <dithering_fragment>`,
      );
  };
  mat.customProgramCacheKey = () => 'snow-glint-mist-v3';
}

/**
 * 2) GLSL 真实翻滚立体火焰材质（替代原先的圆锥火焰，HDR 亮度自然触发 Bloom！）
 */
export function createVolumetricFlameMaterial(timeUniform: { value: number }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: timeUniform,
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      uniform float uTime;
      void main() {
        vUv = uv;
        vec3 pos = position;
        float sway = sin(uTime * 6.5 + uv.y * 5.0) * 0.08 * uv.y;
        pos.x += sway;
        pos.z += cos(uTime * 5.4 + uv.y * 4.5) * 0.06 * uv.y;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      uniform float uTime;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }
      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
          mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }
      float fbm(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 4; i++) {
          v += a * noise(p);
          p *= 2.05;
          a *= 0.5;
        }
        return v;
      }

      void main() {
        vec2 p = vUv;
        float dx = (p.x - 0.5) * 2.0;

        // 向上滚涌的湍流火焰噪声
        float n1 = fbm(vec2(p.x * 3.8, p.y * 3.2 - uTime * 2.6));
        float n2 = fbm(vec2(p.x * 7.5 + 4.1, p.y * 6.0 - uTime * 4.2));
        float turb = n1 * 0.65 + n2 * 0.35;

        // 火焰自然收尖外轮廓
        float width = mix(0.88, 0.08, pow(p.y, 0.85));
        float radial = 1.0 - smoothstep(width * 0.25, width, abs(dx + (turb - 0.5) * 0.52 * p.y));
        float vertical = smoothstep(0.0, 0.14, p.y) * smoothstep(1.0, 0.18, p.y + (turb - 0.45) * 0.42);
        float shape = radial * vertical * (0.55 + turb * 0.85);

        if (shape < 0.03) discard;

        // 物理火焰黑体色温：底部炽白亮黄 → 中段明亮暖橙 → 尖端深橘红
        vec3 tipCol  = vec3(1.15, 0.22, 0.03);
        vec3 midCol  = vec3(1.65, 0.72, 0.12);
        vec3 coreCol = vec3(2.2, 1.85, 1.15);

        vec3 col = mix(tipCol, midCol, smoothstep(0.18, 0.55, shape));
        col = mix(col, coreCol, smoothstep(0.58, 0.92, shape) * (1.0 - p.y * 0.55));

        gl_FragColor = vec4(col, clamp(shape * 1.15, 0.0, 1.0));
      }
    `,
  });
}

/**
 * 3) PMREM 离屏极光雪夜环境反射生成器（让冰湖、车漆、湿雪公路真实映射极光与暖灯！）
 */
export function buildNightEnvironmentMap(renderer: THREE.WebGLRenderer): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x060f1d);

  // 冷蓝夜空天穹 + 翡翠极光带 + 地平线暖琥珀雪镇微光反射带
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(20, 24, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          float y = vDir.y;
          vec3 ground = vec3(0.06, 0.09, 0.15);
          vec3 horizon = vec3(0.12, 0.22, 0.36);
          vec3 zenith = vec3(0.02, 0.05, 0.12);

          vec3 col = y < 0.0
            ? mix(horizon, ground, clamp(-y * 3.0, 0.0, 1.0))
            : mix(horizon, zenith, pow(clamp(y, 0.0, 1.0), 0.7));

          // 翡翠极光反射带（倒映在冰湖与车漆引擎盖上极其高级）
          float auroraBand = exp(-pow((y - 0.28) / 0.16, 2.0)) * smoothstep(-0.2, 0.8, -vDir.z);
          col += vec3(0.16, 0.88, 0.65) * auroraBand * 0.85;

          // 南侧圣诞小镇暖光反射带
          float townGlow = exp(-pow((y - 0.04) / 0.14, 2.0)) * smoothstep(-0.1, 0.9, vDir.z);
          col += vec3(0.95, 0.58, 0.24) * townGlow * 0.65;

          // 柔和月光反射高光点
          vec3 moonDir = normalize(vec3(-0.42, 0.38, -0.82));
          float moon = pow(max(dot(normalize(vDir), moonDir), 0.0), 64.0);
          col += vec3(1.1, 1.25, 1.5) * moon * 1.6;

          gl_FragColor = vec4(col, 1.0);
        }
      `,
    }),
  );
  envScene.add(sky);

  const rt = pmrem.fromScene(envScene, 0.04);
  pmrem.dispose();
  sky.geometry.dispose();
  (sky.material as THREE.Material).dispose();
  return rt.texture;
}

/**
 * 4) 自定义电影级调色 + 镜头暗角 + 极细动态胶片颗粒 + 轻微边缘色散 ShaderPass 配置
 */
export const CinematicGradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uVignette: { value: 0.38 },
    uGrain: { value: 0.022 },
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
    varying vec2 vUv;

    float rand(vec2 co) {
      return fract(sin(dot(co.xy, vec2(12.9898, 78.233))) * 43758.5453);
    }

    void main() {
      vec2 centered = vUv - 0.5;
      float dist = length(centered);

      // 极克制的广角边缘光学色散（此时已经过 OutputPass 色调映射，全部通道严格在 [0,1] 安全区间）
      vec2 caOffset = centered * dist * 0.0018;
      float r = texture2D(tDiffuse, vUv + caOffset).r;
      float g = texture2D(tDiffuse, vUv).g;
      float b = texture2D(tDiffuse, vUv - caOffset).b;
      vec3 col = clamp(vec3(r, g, b), 0.0, 1.0);

      // 北欧深夜公路电影 Split Toning（冷青阴影 vs 暖琥珀高光）
      float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
      vec3 shadowTint = vec3(0.92, 0.96, 1.06);
      vec3 highlightTint = vec3(1.05, 1.01, 0.94);
      col = clamp(col * mix(shadowTint, highlightTint, smoothstep(0.18, 0.82, lum)), 0.0, 1.0);

      // 柔和电影 S 曲线（在 [0,1] LDR 空间安全提纯对比度，绝不会产生负通道溢色）
      vec3 sCurve = col * col * (3.0 - 2.0 * col);
      col = mix(col, sCurve, 0.14);

      // 柔和电影暗角
      float vig = 1.0 - smoothstep(0.36, 0.94, dist) * uVignette;
      col *= vig;

      // 极细腻动态胶片颗粒（消除暗部天空渐变带）
      float grain = (rand(vUv * 540.0 + fract(uTime * 13.7)) - 0.5) * uGrain;
      col = clamp(col + grain, 0.0, 1.0);

      gl_FragColor = vec4(col, 1.0);
    }
  `,
};
