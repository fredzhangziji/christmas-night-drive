import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';

export interface PhotoPBRSet {
  map: THREE.Texture;
  normalMap: THREE.Texture;
  armMap: THREE.Texture; // R=AO, G=Roughness, B=Metalness (Poly Haven standard)
}

export interface LoadedAssets {
  nightEnvMap: THREE.Texture;
  nightSkyEquirect: THREE.Texture;
  textures: {
    snow: PhotoPBRSet;
    asphaltSnow: PhotoPBRSet;
    cabinWood: PhotoPBRSet;
    oakFloor: PhotoPBRSet;
    stoneWall: PhotoPBRSet;
    pineBark: PhotoPBRSet;
    spruceBranch: THREE.Texture;
    xmasBranch: THREE.Texture;
    nordicWindow: THREE.Texture;
  };
  models: {
    car: THREE.Group;
    heater: THREE.Group;
    firePit: THREE.Group;
    streetLamp: THREE.Group;
    lantern: THREE.Group;
    rockingChair: THREE.Group;
    woodTable: THREE.Group;
    oilLamp: THREE.Group;
    coffeeMug: THREE.Group;
    rock: THREE.Group;
    stump: THREE.Group;
  };
}

export type AssetProgressCallback = (percent: number, label: string) => void;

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

export async function loadAllRealisticAssets(
  renderer: THREE.WebGLRenderer,
  onProgress?: AssetProgressCallback,
): Promise<LoadedAssets> {
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const texLoader = new THREE.TextureLoader();
  const rgbeLoader = new RGBELoader();
  // 以 FloatType 加载以便精准清洗 NaN/Inf 与校准午夜深蓝 IBL 色调，彻底杜绝 HalfFloat Bloom 黑屏与灰白湖面！
  rgbeLoader.setDataType(THREE.FloatType);

  const dracoLoader = new DRACOLoader();
  dracoLoader.setDecoderPath('./draco/');
  const gltfLoader = new GLTFLoader();
  gltfLoader.setDRACOLoader(dracoLoader);

  const totalTasks = 21;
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

  const sanitizeGeometry = (geo: THREE.BufferGeometry): void => {
    const pos = geo.attributes.position;
    if (pos) {
      let dirty = false;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        const y = pos.getY(i);
        const z = pos.getZ(i);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
          pos.setXYZ(i, 0, 0, 0);
          dirty = true;
        }
      }
      if (dirty) {
        pos.needsUpdate = true;
        geo.computeBoundingSphere();
        geo.computeBoundingBox();
      }
    }
    const nor = geo.attributes.normal;
    if (nor) {
      let dirty = false;
      for (let i = 0; i < nor.count; i++) {
        if (!Number.isFinite(nor.getX(i)) || !Number.isFinite(nor.getY(i)) || !Number.isFinite(nor.getZ(i))) {
          nor.setXYZ(i, 0, 1, 0);
          dirty = true;
        }
      }
      if (dirty) nor.needsUpdate = true;
    }
  };

  const loadModel = async (path: string, label: string): Promise<THREE.Group> => {
    const gltf = await gltfLoader.loadAsync(path);
    const root = gltf.scene;
    root.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        sanitizeGeometry(obj.geometry);
        obj.castShadow = true;
        obj.receiveShadow = true;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m instanceof THREE.MeshStandardMaterial) {
            if (m.map) m.map.anisotropy = Math.min(8, maxAniso);
            if (m.normalMap) m.normalMap.anisotropy = Math.min(8, maxAniso);
          }
        }
      }
    });
    completed++;
    const pct = Math.min(92, Math.round(10 + (completed / totalTasks) * 82));
    onProgress?.(pct, label);
    return root;
  };

  onProgress?.(10, '正在加载极速压缩 WebP 照片材质与 Draco 写实 3D 模型…');

  // 并行加载所有真实 HDRI、WebP 照片扫描 PBR 纹理与 Draco 压缩写实 3D 模型
  const [
    rawHdri,
    snow,
    asphaltSnow,
    cabinWood,
    oakFloor,
    stoneWall,
    pineBark,
    spruceBranch,
    xmasBranch,
    nordicWindow,
    car,
    heater,
    firePit,
    streetLamp,
    lantern,
    rockingChair,
    woodTable,
    oilLamp,
    coffeeMug,
    rock,
    stump,
  ] = await Promise.all([
    track(rgbeLoader.loadAsync('./assets/hdri/night_sky_1k.hdr'), '真实夜空物理 HDRI 已加载'),
    loadPBR('snow_02', 42, 42, '照片级粉雪 PBR 材质已就绪'),
    loadPBR('asphalt_snow', 1, 1, '积雪沥青公路 PBR 材质已就绪', true),
    loadPBR('brown_planks_04', 2, 2, '北欧木屋原木 PBR 材质已就绪'),
    loadPBR('oak_wood_planks', 3, 3, '室内橡木地板 PBR 材质已就绪'),
    loadPBR('castle_wall_slates', 3, 3, '天然石材 PBR 材质已就绪'),
    loadPBR('pine_bark', 2, 3, '欧洲红松树皮 PBR 材质已就绪'),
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
    loadModel('./assets/models/ferrari.glb', '写实汽车与碳纤维真皮驾驶舱已加载'),
    loadModel('./assets/models/scandinavian_masonry_heater.glb', '斯堪的纳维亚真实暖炉已加载'),
    loadModel('./assets/models/stone_fire_pit.glb', '天然石砌篝火坑已加载'),
    loadModel('./assets/models/street_lamp_01.glb', '欧式铸铁路灯已加载'),
    loadModel('./assets/models/Lantern_01.glb', '古董黄铜灯笼已加载'),
    loadModel('./assets/models/Rockingchair_01.glb', '古董实木摇椅已加载'),
    loadModel('./assets/models/WoodenTable_02.glb', '乡村实木茶桌已加载'),
    loadModel('./assets/models/vintage_oil_lamp.glb', '古董铜制油灯已加载'),
    loadModel('./assets/models/coffeeMug.glb', '陶瓷咖啡杯已加载'),
    loadModel('./assets/models/rock_07.glb', '北欧冰湖天然岩石已加载'),
    loadModel('./assets/models/tree_stump_01.glb', '林间覆雪古树桩已加载'),
  ]);

  // 清洗 HDR 浮点像素并压暗灰白地平线辉光、微调深邃午夜蓝偏色，让冰湖与车漆反射清冷深蓝星空而非亮灰水银！
  onProgress?.(94, '正在烘焙深邃午夜星空物理环境光贴图…');
  const hdrData = rawHdri.image?.data as Float32Array | undefined;
  const hdrW = rawHdri.image?.width ?? 0;
  const hdrH = rawHdri.image?.height ?? 0;
  if (hdrData && hdrW > 0 && hdrH > 0) {
    const rgbTint = [0.74, 0.88, 1.18];
    for (let y = 0; y < hdrH; y++) {
      const v = y / Math.max(1, hdrH - 1);
      const horizonDist = Math.abs(v - 0.5);
      const horizonDamper = 0.48 + 0.52 * THREE.MathUtils.smoothstep(horizonDist, 0.02, 0.24);
      const energyScale = 0.56 * horizonDamper;
      for (let x = 0; x < hdrW; x++) {
        const idx = (y * hdrW + x) * 4;
        for (let c = 0; c < 3; c++) {
          let val = hdrData[idx + c];
          if (!Number.isFinite(val) || val < 0) val = 0;
          else if (val > 6.5) val = 6.5;
          hdrData[idx + c] = val * energyScale * rgbTint[c];
        }
        hdrData[idx + 3] = 1.0;
      }
    }
    rawHdri.needsUpdate = true;
  }
  rawHdri.mapping = THREE.EquirectangularReflectionMapping;
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const nightEnvMap = pmrem.fromEquirectangular(rawHdri).texture;
  pmrem.dispose();
  dracoLoader.dispose();

  return {
    nightEnvMap,
    nightSkyEquirect: rawHdri,
    textures: {
      snow,
      asphaltSnow,
      cabinWood,
      oakFloor,
      stoneWall,
      pineBark,
      spruceBranch,
      xmasBranch,
      nordicWindow,
    },
    models: {
      car,
      heater,
      firePit,
      streetLamp,
      lantern,
      rockingChair,
      woodTable,
      oilLamp,
      coffeeMug,
      rock,
      stump,
    },
  };
}
