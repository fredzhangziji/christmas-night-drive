import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';

export interface PhotoPBRSet {
  map: THREE.Texture;
  normalMap: THREE.Texture;
  armMap: THREE.Texture; // R=AO, G=Roughness, B=Metalness (Poly Haven standard)
}

export interface CoreAssets {
  nightEnvMap: THREE.Texture;
  textures: {
    cabinWood: PhotoPBRSet;
    oakFloor: PhotoPBRSet;
    spruceBranch: THREE.Texture;
    xmasBranch: THREE.Texture;
    nordicWindow: THREE.Texture;
  };
  models: {
    car: THREE.Group;
    streetLamp: THREE.Group;
    lantern: THREE.Group;
  };
}

export interface DeferredModels {
  heater: THREE.Group;
  firePit: THREE.Group;
  rockingChair: THREE.Group;
  woodTable: THREE.Group;
  oilLamp: THREE.Group;
  coffeeMug: THREE.Group;
  rock: THREE.Group;
  stump: THREE.Group;
}

export interface LoadedAssets extends CoreAssets {
  models: CoreAssets['models'] & DeferredModels;
}

export type AssetProgressCallback = (percent: number, label: string) => void;

/**
 * 程序化午夜星空物理环境贴图烘焙器（替代 1.6 MB `night_sky_1k.hdr`）：
 * 在临时 Scene 中构建深邃午夜星空穹顶 + 清冷月光主高光 + 翡翠极光弧带 + 远村暖黄微辉 + 深蓝雪地反光半球，
 * 通过 `PMREMGenerator.fromScene(envScene, 0.04)` 零网络开销烘焙出无 NaN/Inf 的物理级 CubeUV 环境光！
 */
export function buildProceduralNightEnvMap(renderer: THREE.WebGLRenderer): THREE.Texture {
  const envScene = new THREE.Scene();

  const skyGeo = new THREE.SphereGeometry(40, 48, 24);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    toneMapped: false,
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vDir;

      float hash3(vec3 p) {
        p = fract(p * 0.1031);
        p += dot(p, p.zyx + 31.32);
        return fract((p.x + p.y) * p.z);
      }

      void main() {
        vec3 d = normalize(vDir);
        float up = clamp(d.y, 0.0, 1.0);
        float down = clamp(-d.y, 0.0, 1.0);

        // 上半球：深邃北欧午夜蓝天顶 -> 压暗地平线防止冰湖出现灰白水银反光
        vec3 horizon = vec3(0.052, 0.092, 0.172);
        vec3 midSky  = vec3(0.026, 0.058, 0.135);
        vec3 zenith  = vec3(0.012, 0.026, 0.072);
        vec3 upperCol = mix(horizon, midSky, smoothstep(0.0, 0.30, up));
        upperCol = mix(upperCol, zenith, smoothstep(0.24, 0.85, up));

        // 下半球：深邃雪夜地面冷蓝漫反射，保证车漆与车身下部阴影具有自然层次
        vec3 groundRim = vec3(0.026, 0.046, 0.082);
        vec3 nadir     = vec3(0.012, 0.022, 0.042);
        vec3 lowerCol  = mix(groundRim, nadir, smoothstep(0.0, 0.65, down));

        vec3 col = mix(lowerCol, upperCol, smoothstep(-0.04, 0.05, d.y));

        // 清冷月光主光源高光（与场景 moonLight 方向对齐，赋予跑车清漆与冰面锐利高光）
        vec3 moonDir = normalize(vec3(-0.42, 0.42, -0.80));
        float mDot = max(1e-4, dot(d, moonDir));
        float moonCore = pow(mDot, 160.0) * 3.4;
        float moonGlow = pow(mDot, 20.0) * 0.34 + pow(mDot, 5.0) * 0.08;
        col += vec3(0.76, 0.88, 1.05) * moonGlow + vec3(1.10, 1.20, 1.35) * moonCore;

        // 北向柔和翡翠-青蓝极光弧带（映射在冰湖与车顶漆面）
        float northMask = smoothstep(-0.15, -0.72, d.z);
        float wave = sin(d.x * 5.2 + 0.6) * 0.07 + cos(d.x * 2.8 - 0.4) * 0.05;
        float b1d = (d.y - (0.31 + wave)) / 0.10;
        float b2d = (d.y - (0.43 - wave * 0.7)) / 0.13;
        float band1 = exp(-b1d * b1d);
        float band2 = exp(-b2d * b2d);
        float curtains = 0.65 + 0.35 * sin(d.x * 16.0 + d.y * 5.0);
        vec3 auroraCol = mix(vec3(0.08, 0.46, 0.36), vec3(0.10, 0.32, 0.56), smoothstep(0.24, 0.52, d.y));
        col += auroraCol * (band1 * 0.78 + band2 * 0.42) * curtains * northMask;

        // 南向圣诞村落极克制暖黄地平线微光（车漆侧影呈现冷暖对比）
        float vYd = (d.y - 0.05) / 0.12;
        float villageArc = smoothstep(0.18, 0.78, d.z) * exp(-vYd * vYd);
        col += vec3(0.24, 0.13, 0.05) * villageArc;

        // 精细星空点缀（仅上半球）
        if (d.y > 0.08) {
          vec3 starCell = floor(d * 180.0);
          float s = hash3(starCell);
          if (s > 0.992) {
            float starAmp = smoothstep(0.992, 1.0, s) * smoothstep(0.08, 0.32, d.y);
            col += vec3(0.85, 0.93, 1.15) * starAmp * 1.45;
          }
        }

        // 严格钳制有限正值，彻底杜绝 HalfFloat NaN / Inf 溢出
        col = clamp(col, vec3(0.0), vec3(4.8));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  const skyDome = new THREE.Mesh(skyGeo, skyMat);
  envScene.add(skyDome);

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileCubemapShader();
  const renderTarget = pmrem.fromScene(envScene, 0.04);
  const envTex = renderTarget.texture;

  // 清理临时几何体、材质与 PMREM 内部着色器资源（保留 renderTarget.texture）
  skyGeo.dispose();
  skyMat.dispose();
  pmrem.dispose();

  return envTex;
}

function configureTexture(
  tex: THREE.Texture,
  repeatX: number,
  repeatY: number,
  isColor: boolean,
  maxAniso: number,
  clampS = false,
): THREE.Texture {
  tex.wrapS = clampS ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = Math.min(8, maxAniso);
  tex.needsUpdate = true;
  return tex;
}

function sanitizeGeometry(geo: THREE.BufferGeometry): void {
  const pos = geo.attributes.position;
  if (!pos || pos.count === 0) return;

  // 快速路径：computeBoundingSphere 即可 O(N) 检测任意 NaN/Inf 顶点，避免移动端主线程逐顶点双循环扫描
  geo.computeBoundingSphere();
  if (Number.isFinite(geo.boundingSphere?.radius)) return;

  let posDirty = false;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      pos.setXYZ(i, 0, 0, 0);
      posDirty = true;
    }
  }
  if (posDirty) {
    pos.needsUpdate = true;
    geo.computeBoundingSphere();
    geo.computeBoundingBox();
  }

  const nor = geo.attributes.normal;
  if (nor) {
    let norDirty = false;
    for (let i = 0; i < nor.count; i++) {
      if (
        !Number.isFinite(nor.getX(i)) ||
        !Number.isFinite(nor.getY(i)) ||
        !Number.isFinite(nor.getZ(i))
      ) {
        nor.setXYZ(i, 0, 1, 0);
        norDirty = true;
      }
    }
    if (norDirty) nor.needsUpdate = true;
  }
}

function createDracoGltfLoader(): { dracoLoader: DRACOLoader; gltfLoader: GLTFLoader } {
  const dracoLoader = new DRACOLoader();
  dracoLoader.setDecoderPath('./draco/');
  // 移动端/微信 WebView 仅开 2 个 Draco WASM Worker，大幅降低峰值内存与主线程争抢
  dracoLoader.setWorkerLimit(2);
  const gltfLoader = new GLTFLoader();
  gltfLoader.setDRACOLoader(dracoLoader);
  return { dracoLoader, gltfLoader };
}

function prepareLoadedModel(root: THREE.Group, maxAniso: number): THREE.Group {
  const aniso = Math.min(8, maxAniso);
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      sanitizeGeometry(obj.geometry);
      obj.castShadow = true;
      obj.receiveShadow = true;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (m instanceof THREE.MeshStandardMaterial) {
          if (m.map) m.map.anisotropy = aniso;
          if (m.normalMap) m.normalMap.anisotropy = aniso;
        }
      }
    }
  });
  return root;
}

/**
 * 阶段 1（首屏阻塞核心资源，总计 <= 1.25 MB）：
 * 仅加载 5 组小体积核心贴图 + 3 个核心模型（跑车、路灯、灯笼）并烘焙程序化星空环境光，
 * 让玩家以 2~3 倍速度率先进入圣诞广场，其余 8 个配角模型交由阶段 2 后台静默载入。
 */
export async function loadCoreRealisticAssets(
  renderer: THREE.WebGLRenderer,
  onProgress?: AssetProgressCallback,
): Promise<CoreAssets> {
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const texLoader = new THREE.TextureLoader();
  const { dracoLoader, gltfLoader } = createDracoGltfLoader();

  // 2 组英雄 PBR 材质 + 3 张枝叶/木窗贴图 + 3 个核心 Draco 模型 = 8 项首屏资源
  const totalTasks = 8;
  let completed = 0;

  const track = <T>(p: Promise<T>, label: string): Promise<T> =>
    p.then((res) => {
      completed++;
      const pct = Math.min(92, Math.round(10 + (completed / totalTasks) * 82));
      onProgress?.(pct, label);
      return res;
    });

  const loadTex = (path: string, rx: number, ry: number, isColor: boolean, clampS = false) =>
    texLoader.loadAsync(path).then((t) => configureTexture(t, rx, ry, isColor, maxAniso, clampS));

  const loadPBR = async (
    dir: string,
    rx: number,
    ry: number,
    label: string,
    clampS = false,
  ): Promise<PhotoPBRSet> => {
    const [map, normalMap, armMap] = await Promise.all([
      loadTex(`./assets/textures/${dir}/diff.webp`, rx, ry, true, clampS),
      loadTex(`./assets/textures/${dir}/nor.webp`, rx, ry, false, clampS),
      loadTex(`./assets/textures/${dir}/arm.webp`, rx, ry, false, clampS),
    ]);
    completed++;
    const pct = Math.min(92, Math.round(10 + (completed / totalTasks) * 82));
    onProgress?.(pct, label);
    return { map, normalMap, armMap };
  };

  const loadCoreModel = async (path: string, label: string): Promise<THREE.Group> => {
    const gltf = await gltfLoader.loadAsync(path);
    const root = prepareLoadedModel(gltf.scene, maxAniso);
    completed++;
    const pct = Math.min(92, Math.round(10 + (completed / totalTasks) * 82));
    onProgress?.(pct, label);
    return root;
  };

  onProgress?.(10, '正在极速加载核心圣诞广场材质与跑车模型…');

  try {
    const [
      cabinWood,
      oakFloor,
      spruceBranch,
      xmasBranch,
      nordicWindow,
      car,
      streetLamp,
      lantern,
    ] = await Promise.all([
      loadPBR('brown_planks_04', 2, 2, '北欧木屋原木 PBR 材质已就绪'),
      loadPBR('oak_wood_planks', 3, 3, '室内橡木地板 PBR 材质已就绪'),
      track(
        texLoader.loadAsync('./assets/textures/foliage/spruce_branch.webp').then((t) => {
          t.colorSpace = THREE.SRGBColorSpace;
          t.anisotropy = Math.min(8, maxAniso);
          return t;
        }),
        '冷杉覆雪针叶卡片已就绪',
      ),
      track(
        texLoader.loadAsync('./assets/textures/foliage/xmas_branch.webp').then((t) => {
          t.colorSpace = THREE.SRGBColorSpace;
          t.anisotropy = Math.min(8, maxAniso);
          return t;
        }),
        '写实圣诞树枝叶贴图已就绪',
      ),
      track(
        texLoader.loadAsync('./assets/textures/nordic_window.webp').then((t) => {
          t.colorSpace = THREE.SRGBColorSpace;
          t.anisotropy = Math.min(8, maxAniso);
          return t;
        }),
        '北欧暖光冰霜木窗贴图已就绪',
      ),
      loadCoreModel('./assets/models/ferrari.glb', '写实跑车与碳纤维真皮驾驶舱已加载'),
      loadCoreModel('./assets/models/street_lamp_01.glb', '欧式铸铁路灯已加载'),
      loadCoreModel('./assets/models/Lantern_01.glb', '古董黄铜灯笼已加载'),
    ]);

    onProgress?.(94, '正在实时烘焙程序化深邃午夜星空环境光贴图…');
    const nightEnvMap = buildProceduralNightEnvMap(renderer);

    return {
      nightEnvMap,
      textures: {
        cabinWood,
        oakFloor,
        spruceBranch,
        xmasBranch,
        nordicWindow,
      },
      models: {
        car,
        streetLamp,
        lantern,
      },
    };
  } finally {
    dracoLoader.dispose();
  }
}

/**
 * 阶段 2（后台静默增量加载 8 个配角模型）：
 * 使用独立 DracoLoader（workerLimit=2）静默解码，完成后立即释放 Worker 与临时 URL。
 */
export async function loadDeferredPropModels(
  renderer: THREE.WebGLRenderer,
): Promise<DeferredModels> {
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const { dracoLoader, gltfLoader } = createDracoGltfLoader();

  const loadProp = async (path: string): Promise<THREE.Group> => {
    const gltf = await gltfLoader.loadAsync(path);
    return prepareLoadedModel(gltf.scene, maxAniso);
  };

  try {
    const [
      heater,
      firePit,
      rockingChair,
      woodTable,
      oilLamp,
      coffeeMug,
      rock,
      stump,
    ] = await Promise.all([
      loadProp('./assets/models/scandinavian_masonry_heater.glb'),
      loadProp('./assets/models/stone_fire_pit.glb'),
      loadProp('./assets/models/Rockingchair_01.glb'),
      loadProp('./assets/models/WoodenTable_02.glb'),
      loadProp('./assets/models/vintage_oil_lamp.glb'),
      loadProp('./assets/models/coffeeMug.glb'),
      loadProp('./assets/models/rock_07.glb'),
      loadProp('./assets/models/tree_stump_01.glb'),
    ]);

    return {
      heater,
      firePit,
      rockingChair,
      woodTable,
      oilLamp,
      coffeeMug,
      rock,
      stump,
    };
  } finally {
    dracoLoader.dispose();
  }
}

export async function loadAllRealisticAssets(
  renderer: THREE.WebGLRenderer,
  onProgress?: AssetProgressCallback,
): Promise<LoadedAssets> {
  const [core, deferred] = await Promise.all([
    loadCoreRealisticAssets(renderer, onProgress),
    loadDeferredPropModels(renderer),
  ]);
  return {
    ...core,
    models: {
      ...core.models,
      ...deferred,
    },
  };
}
