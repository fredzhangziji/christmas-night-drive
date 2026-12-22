import * as THREE from 'three';

/**
 * 物理写实雪地微晶闪烁 + 远景柔和低空寒雾（克制自然，绝不破坏真实照片 PBR 质感）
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
        varying vec3 vSnowWorldPos;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 snowWp = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          snowWp = instanceMatrix * snowWp;
        #endif
        snowWp = modelMatrix * snowWp;
        vSnowWorldPos = snowWp.xyz;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uTime;
        varying vec3 vSnowWorldPos;

        float sparkleHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
        }`,
      )
      .replace(
        '#include <dithering_fragment>',
        `// 柔和低空湖谷薄雾（保留纯净照片级粉雪法线质感，移除易显粗糙的方块闪点）
        vec3 toCam = cameraPosition - vSnowWorldPos;
        float camDist = length(toCam);
        float mistH = 1.0 - smoothstep(0.0, 3.6, vSnowWorldPos.y);
        float mistDist = smoothstep(26.0, 125.0, camDist);
        vec3 mistCol = vec3(0.032, 0.056, 0.098);
        gl_FragColor.rgb = mix(gl_FragColor.rgb, mistCol, mistH * mistDist * 0.34);

        #include <dithering_fragment>`,
      );
  };
  mat.customProgramCacheKey = () => 'photoreal-snow-v4';
}

/**
 * 物理色温自然木柴火焰 Shader（克制柔美，无刺眼过曝塑料三角）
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
        pos.x += sin(uTime * 5.2 + uv.y * 5.5) * 0.06 * uv.y;
        pos.z += cos(uTime * 4.4 + uv.y * 4.8) * 0.05 * uv.y;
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
          p *= 2.08;
          a *= 0.5;
        }
        return v;
      }

      void main() {
        vec2 p = vUv;
        float dx = (p.x - 0.5) * 2.0;

        float n1 = fbm(vec2(p.x * 4.2, p.y * 3.4 - uTime * 2.4));
        float n2 = fbm(vec2(p.x * 8.4 + 3.7, p.y * 6.2 - uTime * 3.8));
        float turb = n1 * 0.62 + n2 * 0.38;

        float width = mix(0.82, 0.06, pow(p.y, 0.8));
        float radial = 1.0 - smoothstep(width * 0.2, width, abs(dx + (turb - 0.5) * 0.55 * p.y));
        float vertical = smoothstep(0.0, 0.16, p.y) * smoothstep(1.0, 0.15, p.y + (turb - 0.44) * 0.46);
        float shape = radial * vertical * (0.5 + turb * 0.85);

        if (shape < 0.04) discard;

        vec3 tipCol  = vec3(0.85, 0.18, 0.02);
        vec3 midCol  = vec3(1.25, 0.52, 0.09);
        vec3 coreCol = vec3(1.65, 1.25, 0.65);

        vec3 col = mix(tipCol, midCol, smoothstep(0.18, 0.56, shape));
        col = mix(col, coreCol, smoothstep(0.62, 0.94, shape) * (1.0 - p.y * 0.6));

        gl_FragColor = vec4(col, clamp(shape * 0.92, 0.0, 0.95));
      }
    `,
  });
}

/**
 * 极克制物理摄影机镜头微调 Pass（在 OutputPass 完成 ACESFilmic 之后运行，不篡改真实 PBR 色准）
 */
export const CinematicGradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uTime: { value: 0 },
    uVignette: { value: 0.26 },
    uGrain: { value: 0.012 },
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
      vec3 col = clamp(texture2D(tDiffuse, vUv).rgb, 0.0, 1.0);
      vec2 centered = vUv - 0.5;
      float dist = length(centered);

      // 极温和镜头暗角与细微去色带抖动，100% 尊重物理光色
      float vig = 1.0 - smoothstep(0.42, 0.98, dist) * uVignette;
      col *= vig;

      float grain = (rand(vUv * 600.0 + fract(uTime * 11.3)) - 0.5) * uGrain;
      col = clamp(col + grain, 0.0, 1.0);
      gl_FragColor = vec4(col, 1.0);
    }
  `,
};
