import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { LoadedAssets, PhotoPBRSet } from './assets';
import {
  CABIN_POS,
  CollisionWorld,
  LAKE_CENTER,
  LAKE_RX,
  LAKE_RZ,
  PIER_BOUNDS,
  WORLD_SIZE,
  getRoadNetwork,
  getTerrainHeight,
  isOnFrozenLake,
  lakeNormalizedDist,
} from './terrain';
import { createContactShadowTexture, createGlowTexture } from './textures';
import { createVolumetricFlameMaterial, enhanceSnowGroundMaterial } from './shaders';

interface AnimatedFlame {
  light?: THREE.PointLight;
  baseIntensity?: number;
  sparks?: {
    points: THREE.Points;
    positions: Float32Array;
    origin: THREE.Vector3;
    maxRise: number;
  };
}

function makePhotoPBRMaterial(
  set: PhotoPBRSet,
  opts?: {
    color?: number;
    normalScale?: number;
    roughness?: number;
    metalness?: number;
    envMapIntensity?: number;
    aoMapIntensity?: number;
    transparent?: boolean;
  },
): THREE.MeshStandardMaterial {
  const ns = opts?.normalScale ?? 0.7;
  return new THREE.MeshStandardMaterial({
    color: opts?.color ?? 0xffffff,
    map: set.map,
    normalMap: set.normalMap,
    normalScale: new THREE.Vector2(ns, ns),
    aoMap: set.armMap,
    aoMapIntensity: opts?.aoMapIntensity ?? 0.85,
    roughnessMap: set.armMap,
    roughness: opts?.roughness ?? 1.0,
    metalnessMap: set.armMap,
    metalness: opts?.metalness ?? 0.04,
    envMapIntensity: opts?.envMapIntensity ?? 0.85,
    transparent: opts?.transparent ?? false,
  });
}

function ensureUv2(geo: THREE.BufferGeometry): void {
  const uv = geo.attributes.uv;
  if (uv && !geo.attributes.uv2) {
    geo.setAttribute('uv2', uv);
  }
}

/**
 * SpeedTree 工业级写实雪松树冠生成器：
 * 将 36 组按植物学黄金角螺旋排布、自然弧形微垂的立体针叶枝桠卡片合并为单一 BufferGeometry，
 * 搭配 512×512 照片级无黑边 Alpha PNG 贴图，实现照片级针叶冷杉林（彻底淘汰圆锥树！）。
 */
function buildPhotorealSpruceCrownGeometry(
  tiers: number,
  branchesPerTierBase: number,
  baseY: number,
  topY: number,
  maxRadius: number,
): THREE.BufferGeometry {
  const cards: THREE.BufferGeometry[] = [];
  const goldenAngle = 2.39996323;
  let branchIdx = 0;

  for (let t = 0; t < tiers; t++) {
    const f = t / Math.max(1, tiers - 1); // 0(树底) .. 1(树顶)
    const y = THREE.MathUtils.lerp(baseY, topY, f);
    const tierCount = Math.max(3, Math.round(branchesPerTierBase * (1 - f * 0.58)));
    const bLen = THREE.MathUtils.lerp(maxRadius, maxRadius * 0.28, Math.pow(f, 0.85));
    const bWidth = bLen * 0.86;

    for (let k = 0; k < tierCount; k++) {
      branchIdx++;
      const angle = (k / tierCount) * Math.PI * 2 + t * goldenAngle + (branchIdx % 3) * 0.14;

      // 微拱弯曲的枝桠卡片（3×3 分段弧面，避免平面交叉纸片感！）
      const card = new THREE.PlaneGeometry(bWidth, bLen, 2, 3);
      // 移位让枝根 (v=0) 对准原点，向外 (+Z) 伸展并自然下垂
      card.translate(0, bLen * 0.5, 0);
      const pos = card.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        const lx = pos.getX(i);
        const ly = pos.getY(i);
        const uNorm = ly / Math.max(0.01, bLen);
        // 枝梢自然受雪重微垂 + 两侧翼微卷
        const droop = -Math.pow(uNorm, 1.8) * bLen * 0.24 - Math.abs(lx) * 0.14;
        pos.setZ(i, droop);
      }

      // 将卡片从 +Y 平面放倒为向外伸展的松枝（底部微垂、顶部略扬）
      const tiltX = THREE.MathUtils.lerp(1.22, 0.72, f) + ((branchIdx % 5) - 2) * 0.04;
      const rollZ = ((branchIdx % 3) - 1) * 0.16;
      const mat = new THREE.Matrix4();
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(tiltX, angle, rollZ, 'YXZ'));
      const offsetR = Math.max(0.08, 0.28 * (1 - f));
      const p = new THREE.Vector3(
        Math.sin(angle) * offsetR,
        y + ((branchIdx % 3) - 1) * 0.12,
        Math.cos(angle) * offsetR,
      );
      mat.compose(p, q, new THREE.Vector3(1, 1, 1));
      card.applyMatrix4(mat);
      card.computeVertexNormals();
      cards.push(card);
    }
  }

  // 树顶竖直交叉两片雪松顶梢
  for (let s = 0; s < 2; s++) {
    const tip = new THREE.PlaneGeometry(maxRadius * 0.45, maxRadius * 0.65, 1, 2);
    tip.translate(0, topY + maxRadius * 0.26, 0);
    tip.rotateY((s * Math.PI) / 2);
    tip.computeVertexNormals();
    cards.push(tip);
  }

  const merged = mergeGeometries(cards, false);
  for (const c of cards) c.dispose();
  if (!merged) throw new Error('Failed to merge spruce foliage geometry');

  // 3A SpeedTree 核心技法：球形/圆锥向外法线传输（Spherical Normal Transfer）
  // 彻底消除交叉针叶卡片朝下背光产生的纯黑水平阴影带，让整棵树冠蓬松自然受光！
  const posAttr = merged.attributes.position;
  const norAttr = merged.attributes.normal;
  const midY = (baseY + topY) * 0.45;
  const tmpN = new THREE.Vector3();
  const sphereN = new THREE.Vector3();

  for (let i = 0; i < posAttr.count; i++) {
    const vx = posAttr.getX(i);
    const vy = posAttr.getY(i);
    const vz = posAttr.getZ(i);
    sphereN.set(vx, (vy - midY) * 0.35 + 1.4, vz);
    if (sphereN.lengthSq() < 1e-5) sphereN.set(0, 1, 0);
    else sphereN.normalize();

    tmpN.set(norAttr.getX(i), norAttr.getY(i), norAttr.getZ(i));
    if (!Number.isFinite(tmpN.x) || tmpN.lengthSq() < 1e-5) tmpN.copy(sphereN);
    else tmpN.lerp(sphereN, 0.88).normalize();
    norAttr.setXYZ(i, tmpN.x, tmpN.y, tmpN.z);
  }
  norAttr.needsUpdate = true;
  return merged;
}

export class TownWorld {
  group = new THREE.Group();
  collisions = new CollisionWorld();
  timeUniform = { value: 0 };

  private assets: LoadedAssets;
  private treeLights: { mesh: THREE.Mesh; baseColor: THREE.Color; phase: number }[] = [];
  private flames: AnimatedFlame[] = [];
  private steamParticles: { points: THREE.Points; positions: Float32Array; origin: THREE.Vector3 }[] = [];
  private cabinDoorPivot!: THREE.Group;
  private cabinDoorOpen = 0;
  private celebrationBoost = 0;
  private cabinFireLight?: THREE.PointLight;

  private warmGlowTex = createGlowTexture('#ffdf9e', '#ff9633');
  private contactShadowTex = createContactShadowTexture();
  private flameMat = createVolumetricFlameMaterial(this.timeUniform);

  constructor(scene: THREE.Scene, assets: LoadedAssets) {
    this.assets = assets;

    this.buildTerrain();
    this.buildFrozenLake();
    this.buildRoadsAndStreetLamps();
    this.buildChristmasSquare();
    this.buildCampfireSite();
    this.buildLakePier();
    this.buildSummitOverlook();
    this.buildWalkInCabin();
    this.buildPhotorealSpruceForest();

    scene.add(this.group);
  }

  setShadowsEnabled(enabled: boolean): void {
    if (this.cabinFireLight) {
      this.cabinFireLight.castShadow = enabled;
    }
  }

  private addContactShadow(x: number, y: number, z: number, radiusX: number, radiusZ = radiusX, opacity = 0.58): void {
    const geo = new THREE.PlaneGeometry(radiusX * 2, radiusZ * 2);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      map: this.contactShadowTex,
      transparent: true,
      opacity,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y + 0.05, z);
    this.group.add(m);
  }

  private buildTerrain(): void {
    const segs = 160;
    const geo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, segs, segs);
    geo.rotateX(-Math.PI / 2);
    ensureUv2(geo);

    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      pos.setY(i, getTerrainHeight(x, z));
    }
    geo.computeVertexNormals();

    // 真实 Poly Haven 照片扫描粉雪 PBR（低 normalScale 柔和细腻，绝无假噪点！）
    const mat = makePhotoPBRMaterial(this.assets.textures.snow, {
      color: 0xdbe6f2,
      normalScale: 0.42,
      roughness: 0.96,
      metalness: 0.02,
      envMapIntensity: 0.65,
      aoMapIntensity: 0.65,
    });
    enhanceSnowGroundMaterial(mat, this.timeUniform);

    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    this.group.add(mesh);
  }

  /**
   * 物理写实深邃黑冰湖面（彻底告别假大理石蓝条纹，靠真实星空 HDRI 镜像倒影出极光与繁星！）
   */
  private buildFrozenLake(): void {
    const iceGeo = new THREE.CircleGeometry(1, 72);
    iceGeo.rotateX(-Math.PI / 2);
    iceGeo.scale(LAKE_RX * 1.03, 1, LAKE_RZ * 1.03);
    ensureUv2(iceGeo);

    const iceMat = new THREE.MeshPhysicalMaterial({
      color: 0x040b14,
      normalMap: this.assets.textures.snow.normalMap,
      normalScale: new THREE.Vector2(0.08, 0.08),
      roughness: 0.04,
      metalness: 0.28,
      clearcoat: 1.0,
      clearcoatRoughness: 0.04,
      envMapIntensity: 2.1,
    });

    const lake = new THREE.Mesh(iceGeo, iceMat);
    lake.position.set(LAKE_CENTER.x, 0.04, LAKE_CENTER.z);
    lake.receiveShadow = true;
    this.group.add(lake);
  }

  private createRoadRibbon(
    curve: THREE.CatmullRomCurve3,
    segments: number,
    width: number,
    closed: boolean,
    roadMat: THREE.MeshStandardMaterial,
  ): THREE.Mesh {
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    let distAcc = 0;
    let prevPt: THREE.Vector3 | null = null;

    for (let i = 0; i <= segments; i++) {
      const t = closed && i === segments ? 0 : i / segments;
      const pt = curve.getPointAt(t);
      const tan = curve.getTangentAt(t);
      const len = Math.hypot(tan.x, tan.z) || 1;
      const nx = -tan.z / len;
      const nz = tan.x / len;

      if (prevPt) distAcc += Math.hypot(pt.x - prevPt.x, pt.z - prevPt.z);
      prevPt = pt;

      const lx = pt.x + nx * width * 0.5;
      const lz = pt.z + nz * width * 0.5;
      const rx = pt.x - nx * width * 0.5;
      const rz = pt.z - nz * width * 0.5;

      const ly = getTerrainHeight(lx, lz) + 0.08;
      const ry = getTerrainHeight(rx, rz) + 0.08;

      positions.push(lx, ly, lz, rx, ry, rz);
      uvs.push(0, distAcc / 10, 1, distAcc / 10);

      if (i < segments) {
        const base = i * 2;
        indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setAttribute('uv2', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();

    const mesh = new THREE.Mesh(geo, roadMat);
    mesh.receiveShadow = true;
    return mesh;
  }

  private buildRoadsAndStreetLamps(): void {
    const net = getRoadNetwork();

    // Poly Haven 真实照片扫描积雪沥青路面 PBR（带左右柔和边缘透明羽化融入雪地）
    const roadMat = makePhotoPBRMaterial(this.assets.textures.asphaltSnow, {
      color: 0xc2ccd8,
      normalScale: 0.72,
      roughness: 0.78, // 湿冷积雪沥青在车头大灯下自然漫反射与微高光
      metalness: 0.06,
      envMapIntensity: 0.95,
      transparent: true,
    });
    roadMat.polygonOffset = true;
    roadMat.polygonOffsetFactor = -2;
    roadMat.polygonOffsetUnits = -2;
    roadMat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <alphamap_fragment>',
        `#include <alphamap_fragment>
        float edgeFade = smoothstep(0.0, 0.14, vMapUv.x) * smoothstep(1.0, 0.86, vMapUv.x);
        diffuseColor.a *= edgeFade;`,
      );
    };
    roadMat.customProgramCacheKey = () => 'photoreal-asphalt-snow-edge';

    this.group.add(this.createRoadRibbon(net.mainLoop, 220, 9.8, true, roadMat));
    this.group.add(this.createRoadRibbon(net.summitBranch, 76, 8.6, false, roadMat));
    this.group.add(this.createRoadRibbon(net.cabinSpur, 26, 7.8, false, roadMat));

    // 预配置 Poly Haven 真实欧式路灯 street_lamp_01（把灯泡设为自然温暖 2700K 钨丝色温）
    const lampTemplate = this.assets.models.streetLamp;
    lampTemplate.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const m = obj.material as THREE.MeshStandardMaterial;
        const mn = (m?.name || '').toLowerCase();
        if (mn.includes('bulb')) {
          obj.material = new THREE.MeshStandardMaterial({
            color: 0xffe4b8,
            emissive: new THREE.Color('#ffbe66'),
            emissiveIntensity: 3.0,
            roughness: 0.2,
          });
        } else if (mn.includes('glass')) {
          obj.material = new THREE.MeshPhysicalMaterial({
            color: 0xfff0d4,
            roughness: 0.12,
            transparent: true,
            opacity: 0.45,
          });
        }
      }
    });

    const lampSamples = net.mainLoopSamples;
    for (let i = 0; i < lampSamples.length; i += 10) {
      const s = lampSamples[i];
      const side = (i / 10) % 2 === 0 ? 1 : -1;
      const nx = -s.tz;
      const nz = s.tx;
      const lx = s.x + nx * 5.6 * side;
      const lz = s.z + nz * 5.6 * side;
      if (isOnFrozenLake(lx, lz)) continue;

      this.placeRealisticStreetLamp(lx, lz, Math.atan2(-nx * side, -nz * side), i % 30 === 0);
    }

    // 盘山雪路精致红白反光雪桩 + 间隔真实路灯
    const markerPostMat = new THREE.MeshStandardMaterial({ color: 0xcbd4de, roughness: 0.55 });
    const reflectorMat = new THREE.MeshStandardMaterial({
      color: 0xd94326,
      emissive: new THREE.Color('#cc3318'),
      emissiveIntensity: 1.4,
      roughness: 0.25,
    });
    for (let i = 5; i < net.summitSamples.length; i += 6) {
      const s = net.summitSamples[i];
      const nx = -s.tz;
      const nz = s.tx;
      for (const side of [-1, 1]) {
        const px = s.x + nx * 4.7 * side;
        const pz = s.z + nz * 4.7 * side;
        const py = getTerrainHeight(px, pz);
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.065, 1.35, 8), markerPostMat);
        post.position.set(px, py + 0.65, pz);
        post.castShadow = true;
        this.group.add(post);

        const tip = new THREE.Mesh(new THREE.CylinderGeometry(0.062, 0.062, 0.2, 8), reflectorMat);
        tip.position.set(px, py + 1.24, pz);
        this.group.add(tip);
      }
      if (i % 18 === 5) {
        this.placeRealisticStreetLamp(s.x + nx * 5.3, s.z + nz * 5.3, Math.atan2(-nx, -nz), false);
      }
    }
  }

  private placeRealisticStreetLamp(x: number, z: number, rotY: number, addRealPointLight: boolean): void {
    const y = getTerrainHeight(x, z);
    const lamp = this.assets.models.streetLamp.clone();
    lamp.position.set(x, y - 0.05, z);
    lamp.rotation.y = rotY;
    lamp.scale.setScalar(1.32); // 原始 3.87m -> 5.1m 真实街道灯高度
    this.group.add(lamp);

    // 温和空气光晕精灵
    const glow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.3,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    glow.position.set(x, y + 4.7, z);
    glow.scale.set(3.2, 3.2, 1);
    this.group.add(glow);

    // 精选关键路口挂真实物理衰减暖点光，照亮下方积雪沥青与松枝
    if (addRealPointLight) {
      const pl = new THREE.PointLight(0xffbe74, 24, 26, 1.8);
      pl.position.set(x, y + 4.6, z);
      this.group.add(pl);
    }
  }

  private buildChristmasSquare(): void {
    const cx = 0;
    const cz = 62;
    const baseY = getTerrainHeight(cx, cz);

    // 广场真实天然石板铺装（Poly Haven castle_wall_slates PBR）
    const plazaGeo = new THREE.CylinderGeometry(18.5, 19.2, 0.22, 48);
    ensureUv2(plazaGeo);
    const plazaMat = makePhotoPBRMaterial(this.assets.textures.stoneWall, {
      color: 0x8a95a4,
      normalScale: 0.55,
      roughness: 0.85,
      metalness: 0.04,
      envMapIntensity: 0.65,
    });
    const plaza = new THREE.Mesh(plazaGeo, plazaMat);
    plaza.position.set(cx, baseY + 0.04, cz);
    plaza.receiveShadow = true;
    this.group.add(plaza);

    this.addContactShadow(cx, baseY + 0.14, cz, 7.6, 7.6, 0.72);

    // 15.5m 照片级写实圣诞巨树（SpeedTree 78 组带酒红球/微灯照片级松枝卡片 + 真实松树皮主干）
    const treeGroup = new THREE.Group();
    treeGroup.position.set(cx, baseY + 0.15, cz);

    const barkGeo = new THREE.CylinderGeometry(0.22, 0.78, 12.5, 14);
    ensureUv2(barkGeo);
    const barkMat = makePhotoPBRMaterial(this.assets.textures.pineBark, {
      normalScale: 0.9,
      roughness: 0.95,
    });
    const trunk = new THREE.Mesh(barkGeo, barkMat);
    trunk.position.y = 6.2;
    trunk.castShadow = true;
    trunk.receiveShadow = true;
    treeGroup.add(trunk);

    const xmasCrownGeo = buildPhotorealSpruceCrownGeometry(10, 11, 1.8, 14.2, 5.2);
    const xmasFoliageMat = new THREE.MeshStandardMaterial({
      map: this.assets.textures.xmasBranch,
      alphaTest: 0.34,
      side: THREE.DoubleSide,
      roughness: 0.84,
      metalness: 0.04,
      emissive: new THREE.Color('#0c1712'),
      emissiveIntensity: 0.45,
      envMapIntensity: 0.72,
    });
    const crownMesh = new THREE.Mesh(xmasCrownGeo, xmasFoliageMat);
    crownMesh.castShadow = true;
    crownMesh.receiveShadow = true;
    treeGroup.add(crownMesh);

    // 克制精巧的真实尺寸暖金微灯珠（半径 0.065m，自然温暖点缀在针叶间，不再是假大彩球！）
    const warmCols = [new THREE.Color('#ffda8c'), new THREE.Color('#ffb85c'), new THREE.Color('#fff0cc')];
    const bulbGeo = new THREE.SphereGeometry(0.068, 6, 6);
    for (let i = 0; i < 68; i++) {
      const f = i / 68;
      const angle = f * Math.PI * 16;
      const y = 2.3 + f * 11.6;
      const r = (1 - f) * 4.55 + 0.35;
      const col = warmCols[i % warmCols.length];
      const mat = new THREE.MeshStandardMaterial({
        color: col,
        emissive: col,
        emissiveIntensity: 2.2,
        roughness: 0.2,
      });
      const bulb = new THREE.Mesh(bulbGeo, mat);
      bulb.position.set(Math.cos(angle) * r, y, Math.sin(angle) * r);
      treeGroup.add(bulb);
      this.treeLights.push({ mesh: bulb, baseColor: col, phase: i * 0.55 });
    }

    // 树顶精致暖金星
    const starGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.72,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    starGlow.position.y = 15.2;
    starGlow.scale.set(4.2, 4.2, 1);
    treeGroup.add(starGlow);

    // 圣诞树柔和物理暖光（自然洒落在下方石板与松针上）
    const treeWarmLight = new THREE.PointLight(0xffba6a, 46, 38, 1.65);
    treeWarmLight.position.set(0, 6.2, 0);
    treeGroup.add(treeWarmLight);

    this.group.add(treeGroup);
    this.collisions.addCircle(cx, cz, 4.2, true, true);

    // 广场四周摆放 4 盏真实欧式铸铁路灯
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      this.placeRealisticStreetLamp(cx + Math.cos(a) * 14.5, cz + Math.sin(a) * 14.5, a + Math.PI, true);
    }

    // 广场周围 5 栋真实照片原木 + 照片级冰霜暖窗北欧木屋
    const houses = [
      { x: -24, z: 54, rot: 0.55, scale: 1.05 },
      { x: -22, z: 75, rot: -0.65, scale: 0.95 },
      { x: 24, z: 46, rot: -2.4, scale: 1.0 },
      { x: 18, z: 86, rot: -2.75, scale: 1.1 },
      { x: -4, z: 96, rot: 3.1, scale: 0.92 },
    ];
    for (const h of houses) {
      this.addPhotorealNordicHouse(h.x, h.z, h.rot, h.scale);
    }
  }

  private addPhotorealNordicHouse(x: number, z: number, rotY: number, scale: number): void {
    const y = getTerrainHeight(x, z);
    this.addContactShadow(x, y, z, 5.4 * scale, 5.0 * scale, 0.7);

    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.rotation.y = rotY;
    g.scale.setScalar(scale);

    const wallMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0xb8a898,
      normalScale: 0.75,
      roughness: 0.9,
    });
    const roofSnowMat = makePhotoPBRMaterial(this.assets.textures.snow, {
      color: 0xd4e2f0,
      normalScale: 0.35,
      roughness: 0.95,
    });
    const stoneMat = makePhotoPBRMaterial(this.assets.textures.stoneWall, {
      normalScale: 0.7,
      roughness: 0.92,
    });
    // 照片级冰霜暖光木窗（自然微弱暖黄自发光，绝不过曝失真！）
    const winMat = new THREE.MeshStandardMaterial({
      map: this.assets.textures.nordicWindow,
      emissiveMap: this.assets.textures.nordicWindow,
      emissive: new THREE.Color('#ffcf8c'),
      emissiveIntensity: 1.15,
      roughness: 0.25,
    });

    const bodyGeo = new THREE.BoxGeometry(7.2, 4.3, 6.0);
    ensureUv2(bodyGeo);
    const body = new THREE.Mesh(bodyGeo, wallMat);
    body.position.y = 2.15;
    body.castShadow = true;
    body.receiveShadow = true;
    g.add(body);

    // 真实双坡厚雪屋顶 + 南北山墙
    const gableShape = new THREE.Shape();
    gableShape.moveTo(-3.65, 0);
    gableShape.lineTo(3.65, 0);
    gableShape.lineTo(0, 2.35);
    gableShape.closePath();
    const gableGeo = new THREE.ExtrudeGeometry(gableShape, { depth: 6.0, bevelEnabled: false });
    ensureUv2(gableGeo);
    const gable = new THREE.Mesh(gableGeo, wallMat);
    gable.position.set(0, 4.25, -3.0);
    gable.castShadow = true;
    g.add(gable);

    const slopeGeo = new THREE.BoxGeometry(4.85, 0.28, 7.1);
    ensureUv2(slopeGeo);
    const roofL = new THREE.Mesh(slopeGeo, roofSnowMat);
    roofL.position.set(-1.95, 5.42, 0);
    roofL.rotation.z = 0.56;
    roofL.castShadow = true;
    roofL.receiveShadow = true;
    const roofR = roofL.clone();
    roofR.position.x = 1.95;
    roofR.rotation.z = -0.56;
    g.add(roofL, roofR);

    const chimneyGeo = new THREE.BoxGeometry(0.95, 2.6, 0.95);
    ensureUv2(chimneyGeo);
    const chimney = new THREE.Mesh(chimneyGeo, stoneMat);
    chimney.position.set(1.75, 6.3, -1.1);
    chimney.castShadow = true;
    g.add(chimney);

    const winGeo = new THREE.PlaneGeometry(1.65, 1.65);
    const placements: [number, number, number, number][] = [
      [-1.85, 2.35, 3.04, 0],
      [1.85, 2.35, 3.04, 0],
      [0, 2.35, -3.04, Math.PI],
      [3.64, 2.35, 0, Math.PI / 2],
      [-3.64, 2.35, 0, -Math.PI / 2],
    ];
    for (const [wx, wy, wz, ry] of placements) {
      const w = new THREE.Mesh(winGeo, winMat);
      w.position.set(wx, wy, wz);
      w.rotation.y = ry;
      g.add(w);
    }

    // 真实实木门 + 门廊 Poly Haven 古董黄铜灯笼
    const door = new THREE.Mesh(new THREE.BoxGeometry(1.25, 2.45, 0.16), wallMat);
    door.position.set(0, 1.22, 3.02);
    g.add(door);

    const lantern = this.cloneLitLantern(1.4);
    lantern.position.set(0.95, 2.4, 3.15);
    g.add(lantern);

    this.group.add(g);
    this.collisions.addCircle(x, z, 4.9 * scale, true, true);
  }

  private cloneLitLantern(scale = 1.5): THREE.Group {
    const wrap = new THREE.Group();
    const model = this.assets.models.lantern.clone();
    model.scale.setScalar(scale);
    model.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const mn = ((obj.material as THREE.Material)?.name || '').toLowerCase();
        if (mn.includes('glass')) {
          obj.material = new THREE.MeshStandardMaterial({
            color: 0xffe4b0,
            emissive: new THREE.Color('#ffae48'),
            emissiveIntensity: 2.2,
            transparent: true,
            opacity: 0.85,
            roughness: 0.2,
          });
        }
      }
    });
    wrap.add(model);
    return wrap;
  }

  private addVolumetricFire(parent: THREE.Object3D, pos: THREE.Vector3, width: number, height: number): void {
    const planeGeo = new THREE.PlaneGeometry(width, height, 6, 10);
    for (let i = 0; i < 3; i++) {
      const m = new THREE.Mesh(planeGeo, this.flameMat);
      m.position.set(pos.x, pos.y + height * 0.45, pos.z);
      m.rotation.y = (i / 3) * Math.PI;
      parent.add(m);
    }
  }

  private buildCampfireSite(): void {
    const cx = 92;
    const cz = 10;
    const baseY = getTerrainHeight(cx, cz);

    const fireGroup = new THREE.Group();
    fireGroup.position.set(cx, baseY, cz);

    // 真实 Poly Haven 3A 扫描石砌篝火坑 stone_fire_pit（真实物理比例，与旁边摇椅自然协调！）
    const pit = this.assets.models.firePit.clone();
    pit.position.y = 0.2;
    pit.scale.setScalar(1.05);
    fireGroup.add(pit);

    const fireLight = new THREE.PointLight(0xff8432, 32, 32, 1.65);
    fireLight.position.set(0, 1.35, 0);
    fireGroup.add(fireLight);

    this.addVolumetricFire(fireGroup, new THREE.Vector3(0, 0.22, 0), 1.05, 1.45);
    const sparks = this.createRisingParticles(new THREE.Vector3(cx, baseY + 0.6, cz), 26, 2.0, 0.14, '#ffcf7a');
    this.flames.push({ light: fireLight, baseIntensity: 32, sparks });

    // 篝火旁真实木摇椅（自然实寸比例）、老木桌和古董油灯
    const table = this.assets.models.woodTable.clone();
    table.scale.setScalar(1.85);
    table.position.set(2.9, 0, 1.5);
    fireGroup.add(table);

    const lantern = this.cloneLitLantern(1.4);
    lantern.position.set(2.9, 0.78, 1.5);
    fireGroup.add(lantern);

    for (let i = 0; i < 2; i++) {
      const chair = this.assets.models.rockingChair.clone();
      chair.scale.setScalar(1.16);
      const ang = i === 0 ? -2.25 : 1.05;
      chair.position.set(Math.cos(ang) * 2.85, -0.06, Math.sin(ang) * 2.85);
      chair.rotation.y = -ang - Math.PI / 2;
      fireGroup.add(chair);
    }

    this.group.add(fireGroup);
    this.collisions.addCircle(cx, cz, 1.6, true, true);
  }

  private createRisingParticles(
    origin: THREE.Vector3,
    count: number,
    maxRise: number,
    size: number,
    tintHex: string,
  ) {
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = origin.x + (Math.random() - 0.5) * 0.75;
      positions[i * 3 + 1] = origin.y + Math.random() * maxRise;
      positions[i * 3 + 2] = origin.z + (Math.random() - 0.5) * 0.75;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      size,
      color: new THREE.Color(tintHex),
      map: this.warmGlowTex,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const points = new THREE.Points(geo, mat);
    this.group.add(points);
    return { points, positions, origin, maxRise };
  }

  private buildLakePier(): void {
    const deckMat = makePhotoPBRMaterial(this.assets.textures.oakFloor, {
      color: 0xa89684,
      normalScale: 0.65,
      roughness: 0.88,
    });
    const postMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0x8e7c6c,
      normalScale: 0.7,
      roughness: 0.92,
    });

    const len = PIER_BOUNDS.maxX - PIER_BOUNDS.minX;
    const cx = (PIER_BOUNDS.minX + PIER_BOUNDS.maxX) * 0.5;
    const deckGeo = new THREE.BoxGeometry(len, 0.24, PIER_BOUNDS.halfWidth * 2);
    ensureUv2(deckGeo);
    const deck = new THREE.Mesh(deckGeo, deckMat);
    deck.position.set(cx, PIER_BOUNDS.deckY - 0.12, PIER_BOUNDS.centerZ);
    deck.receiveShadow = true;
    deck.castShadow = true;
    this.group.add(deck);

    // 栈桥两侧实木柱顶安放真实 Poly Haven 黄铜玻璃灯笼 Lantern_01 + 柔和暖光晕与物理点光！
    let pierIdx = 0;
    for (let x = PIER_BOUNDS.minX + 3; x <= PIER_BOUNDS.maxX - 1; x += 6.5) {
      pierIdx++;
      for (const side of [-1, 1]) {
        const z = PIER_BOUNDS.centerZ + side * (PIER_BOUNDS.halfWidth - 0.22);
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.85, 0.18), postMat);
        post.position.set(x, PIER_BOUNDS.deckY + 0.42, z);
        post.castShadow = true;
        this.group.add(post);

        const lantern = this.cloneLitLantern(1.48);
        lantern.position.set(x, PIER_BOUNDS.deckY + 1.35, z);
        this.group.add(lantern);

        const lGlow = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: this.warmGlowTex,
            transparent: true,
            opacity: 0.38,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          }),
        );
        lGlow.position.set(x, PIER_BOUNDS.deckY + 1.54, z);
        lGlow.scale.set(2.2, 2.2, 1);
        this.group.add(lGlow);
      }
      if (pierIdx % 2 === 1) {
        const pl = new THREE.PointLight(0xffb562, 16, 18, 1.7);
        pl.position.set(x, PIER_BOUNDS.deckY + 1.7, PIER_BOUNDS.centerZ);
        this.group.add(pl);
      }
    }

    // 栈桥尽头温暖柔和物理点光（倒映在镜面黑冰湖上！）
    const pierLight = new THREE.PointLight(0xffb866, 20, 24, 1.65);
    pierLight.position.set(PIER_BOUNDS.maxX - 1.5, PIER_BOUNDS.deckY + 2.0, PIER_BOUNDS.centerZ);
    this.group.add(pierLight);

    const chair = this.assets.models.rockingChair.clone();
    chair.position.set(PIER_BOUNDS.maxX - 1.8, PIER_BOUNDS.deckY - 0.05, PIER_BOUNDS.centerZ);
    chair.rotation.y = Math.PI / 2;
    this.group.add(chair);

    this.collisions.addBox(cx, PIER_BOUNDS.centerZ, len + 1.5, PIER_BOUNDS.halfWidth * 2 + 1.2, true, false);
  }

  private buildSummitOverlook(): void {
    const sx = 12;
    const sz = -128;
    const baseY = getTerrainHeight(sx, sz);

    const deckMat = makePhotoPBRMaterial(this.assets.textures.oakFloor, {
      color: 0xa2907e,
      normalScale: 0.65,
      roughness: 0.88,
    });
    const railMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0x867464,
      normalScale: 0.7,
      roughness: 0.92,
    });

    const deckGeo = new THREE.BoxGeometry(15, 0.36, 7.5);
    ensureUv2(deckGeo);
    const deck = new THREE.Mesh(deckGeo, deckMat);
    deck.position.set(sx, baseY + 0.16, sz + 6.8);
    deck.receiveShadow = true;
    this.group.add(deck);

    const rail = new THREE.Mesh(new THREE.BoxGeometry(15, 0.12, 0.14), railMat);
    rail.position.set(sx, baseY + 1.3, sz + 10.4);
    rail.castShadow = true;
    this.group.add(rail);

    for (let i = -3; i <= 3; i++) {
      const px = sx + i * 2.3;
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.16, 1.25, 0.16), railMat);
      post.position.set(px, baseY + 0.7, sz + 10.4);
      post.castShadow = true;
      this.group.add(post);

      if (i % 2 === 0) {
        const lantern = this.cloneLitLantern(1.3);
        lantern.position.set(px, baseY + 1.36, sz + 10.4);
        this.group.add(lantern);
      }
    }

    // 山顶观景台两盏真实路灯 + 柔和暖光
    this.placeRealisticStreetLamp(sx - 6.8, sz + 6.2, Math.PI * 0.3, true);
    this.placeRealisticStreetLamp(sx + 6.8, sz + 6.2, -Math.PI * 0.3, false);

    this.collisions.addBox(sx, sz + 10.6, 16, 1.2, true, true);
  }

  /**
   * 3A 写实森林暖炉木屋：
   * 真实 Poly Haven brown_planks_04 原木墙 + oak_wood_planks 橡木地板 + scandinavian_masonry_heater 真实北欧砖石暖炉
   * + Rockingchair_01 古董摇椅 + WoodenTable_02 老木桌 + vintage_oil_lamp 古董油灯 + coffeeMug.glb 陶瓷杯！
   */
  private buildWalkInCabin(): void {
    const cx = CABIN_POS.x;
    const cz = CABIN_POS.z;
    const w = CABIN_POS.width;
    const d = CABIN_POS.depth;
    const baseY = getTerrainHeight(cx, cz);
    const floorY = baseY + CABIN_POS.floorHeightOffset;
    const wallH = 3.6;

    this.addContactShadow(cx, baseY, cz, w * 0.7, d * 0.72, 0.72);

    const cabin = new THREE.Group();
    cabin.position.set(cx, floorY, cz);

    const wallMat = makePhotoPBRMaterial(this.assets.textures.cabinWood, {
      color: 0xb6a492,
      normalScale: 0.72,
      roughness: 0.9,
      envMapIntensity: 0.5,
    });
    const floorMat = makePhotoPBRMaterial(this.assets.textures.oakFloor, {
      color: 0xbba894,
      normalScale: 0.55,
      roughness: 0.68,
      envMapIntensity: 0.65,
    });
    const roofSnowMat = makePhotoPBRMaterial(this.assets.textures.snow, {
      color: 0xd4e2f0,
      normalScale: 0.35,
      roughness: 0.95,
    });
    const frameMat = new THREE.MeshStandardMaterial({ color: 0x2a1d15, roughness: 0.85 });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0xc2daf0,
      transparent: true,
      opacity: 0.12,
      roughness: 0.05,
      metalness: 0.1,
      envMapIntensity: 1.1,
      side: THREE.DoubleSide,
    });

    const floorGeo = new THREE.BoxGeometry(w, 0.36, d);
    ensureUv2(floorGeo);
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.position.y = -0.18;
    floor.receiveShadow = true;
    cabin.add(floor);

    const porchGeo = new THREE.BoxGeometry(4.6, 0.32, 2.2);
    ensureUv2(porchGeo);
    const porch = new THREE.Mesh(porchGeo, floorMat);
    porch.position.set(0, -0.2, d * 0.5 + 1.05);
    porch.receiveShadow = true;
    cabin.add(porch);

    // 北墙
    const backWallGeo = new THREE.BoxGeometry(w, wallH, 0.34);
    ensureUv2(backWallGeo);
    const backWall = new THREE.Mesh(backWallGeo, wallMat);
    backWall.position.set(0, wallH * 0.5, -d * 0.5);
    backWall.receiveShadow = true;
    cabin.add(backWall);

    // 东侧全景透明玻璃落地窗
    const eastLower = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.85, d), wallMat);
    eastLower.position.set(w * 0.5, 0.425, 0);
    const eastUpper = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.65, d), wallMat);
    eastUpper.position.set(w * 0.5, wallH - 0.325, 0);
    const eastGlass = new THREE.Mesh(new THREE.PlaneGeometry(d - 1.2, 2.15), glassMat);
    eastGlass.position.set(w * 0.5, 1.92, 0);
    eastGlass.rotation.y = Math.PI / 2;
    cabin.add(eastLower, eastUpper, eastGlass);

    for (const wz of [-d * 0.5 + 0.3, -1.3, 1.3, d * 0.5 - 0.3]) {
      const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.34, wallH, 0.18), frameMat);
      mullion.position.set(w * 0.5, wallH * 0.5, wz);
      cabin.add(mullion);
    }

    // 西侧全景玻璃窗
    const westLower = eastLower.clone();
    westLower.position.x = -w * 0.5;
    const westUpper = eastUpper.clone();
    westUpper.position.x = -w * 0.5;
    const westGlass = eastGlass.clone();
    westGlass.position.x = -w * 0.5;
    cabin.add(westLower, westUpper, westGlass);
    for (const wz of [-d * 0.5 + 0.3, 0, d * 0.5 - 0.3]) {
      const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.34, wallH, 0.18), frameMat);
      mullion.position.set(-w * 0.5, wallH * 0.5, wz);
      cabin.add(mullion);
    }

    // 南墙 + 自动推开实木门（全部开启 castShadow 严格遮挡屋外车头大灯不穿墙！）
    const sideW = (w - CABIN_POS.doorHalfWidth * 2) * 0.5;
    const frontL = new THREE.Mesh(new THREE.BoxGeometry(sideW, wallH, 0.34), wallMat);
    frontL.position.set(-w * 0.5 + sideW * 0.5, wallH * 0.5, d * 0.5);
    frontL.castShadow = true;
    frontL.receiveShadow = true;
    const frontR = frontL.clone();
    frontR.position.x = w * 0.5 - sideW * 0.5;
    const lintel = new THREE.Mesh(new THREE.BoxGeometry(CABIN_POS.doorHalfWidth * 2 + 0.2, 0.9, 0.36), wallMat);
    lintel.position.set(0, wallH - 0.45, d * 0.5);
    lintel.castShadow = true;
    cabin.add(frontL, frontR, lintel);

    this.cabinDoorPivot = new THREE.Group();
    this.cabinDoorPivot.position.set(-CABIN_POS.doorHalfWidth + 0.08, 0, d * 0.5);
    const doorW = CABIN_POS.doorHalfWidth * 2 - 0.16;
    const doorMesh = new THREE.Mesh(new THREE.BoxGeometry(doorW, wallH - 0.95, 0.14), wallMat);
    doorMesh.position.set(doorW * 0.5, (wallH - 0.95) * 0.5, 0);
    doorMesh.castShadow = true;
    const handle = new THREE.Mesh(
      new THREE.SphereGeometry(0.055, 10, 10),
      new THREE.MeshStandardMaterial({ color: 0xd4aa62, metalness: 0.85, roughness: 0.25 }),
    );
    handle.position.set(doorW - 0.24, 1.12, 0.12);
    this.cabinDoorPivot.add(doorMesh, handle);
    cabin.add(this.cabinDoorPivot);

    // 严丝合缝木质三角山墙 + 双坡厚雪顶 + 深色内顶板与木梁
    const gableShape = new THREE.Shape();
    gableShape.moveTo(-w * 0.5 - 0.1, 0);
    gableShape.lineTo(w * 0.5 + 0.1, 0);
    gableShape.lineTo(0, 2.4);
    gableShape.closePath();
    const gableGeo = new THREE.ExtrudeGeometry(gableShape, { depth: 0.34, bevelEnabled: false });
    ensureUv2(gableGeo);
    const gableBack = new THREE.Mesh(gableGeo, wallMat);
    gableBack.position.set(0, wallH - 0.05, -d * 0.5 - 0.17);
    const gableFront = new THREE.Mesh(gableGeo, wallMat);
    gableFront.position.set(0, wallH - 0.05, d * 0.5 - 0.17);
    cabin.add(gableBack, gableFront);

    const roofSlopeL = new THREE.Mesh(new THREE.BoxGeometry(w * 0.68, 0.3, d + 2.6), roofSnowMat);
    roofSlopeL.position.set(-w * 0.27, wallH + 1.12, 0.4);
    roofSlopeL.rotation.z = 0.46;
    const roofSlopeR = roofSlopeL.clone();
    roofSlopeR.position.x = w * 0.27;
    roofSlopeR.rotation.z = -0.46;
    cabin.add(roofSlopeL, roofSlopeR);

    const innerCeilingL = new THREE.Mesh(new THREE.BoxGeometry(w * 0.64, 0.14, d + 0.1), wallMat);
    innerCeilingL.position.set(-w * 0.26, wallH + 0.95, 0);
    innerCeilingL.rotation.z = 0.46;
    const innerCeilingR = innerCeilingL.clone();
    innerCeilingR.position.x = w * 0.26;
    innerCeilingR.rotation.z = -0.46;
    cabin.add(innerCeilingL, innerCeilingR);

    for (const bz of [-2.4, 0, 2.4]) {
      const tieBeam = new THREE.Mesh(new THREE.BoxGeometry(w - 0.3, 0.22, 0.22), frameMat);
      tieBeam.position.set(0, wallH - 0.08, bz);
      cabin.add(tieBeam);
    }

    // === 真实 3A 模型内饰：斯堪的纳维亚真实砖石暖炉壁炉 + 直通屋顶黑色铸铁排烟管 ===
    const heater = this.assets.models.heater.clone();
    heater.position.set(-0.95, 0.0, -d * 0.5 + 1.05);
    heater.scale.setScalar(1.22);
    cabin.add(heater);

    // 接续暖炉顶部烟口直通斜顶屋梁的真实哑光黑铸铁烟囱管
    const fluePipe = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.11, 2.3, 14),
      new THREE.MeshStandardMaterial({ color: 0x1b1e23, metalness: 0.72, roughness: 0.52 }),
    );
    fluePipe.position.set(-0.98, 3.85, -d * 0.5 + 0.88);
    fluePipe.castShadow = true;
    cabin.add(fluePipe);

    // 炉火精准对齐斯堪的纳维亚暖炉金属双开炉门缝隙
    const cabinFireLight = new THREE.PointLight(0xff9244, 15, 16, 1.75);
    cabinFireLight.position.set(-0.92, 1.25, -d * 0.5 + 2.35);
    cabinFireLight.castShadow = true;
    cabinFireLight.shadow.mapSize.set(512, 512);
    cabinFireLight.shadow.bias = -0.002;
    cabin.add(cabinFireLight);
    this.cabinFireLight = cabinFireLight;

    this.addVolumetricFire(cabin, new THREE.Vector3(-0.96, 0.44, -d * 0.5 + 1.72), 0.36, 0.42);
    this.flames.push({ light: cabinFireLight, baseIntensity: 15 });

    // 北墙右侧悬挂壁挂木托架 + 真实古董黄铜灯笼（自然真实，替代违和的室内窗贴片！）
    const wallBracket = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.12, 0.42), frameMat);
    wallBracket.position.set(1.9, 2.25, -d * 0.5 + 0.36);
    const wallLantern = this.cloneLitLantern(1.45);
    wallLantern.position.set(1.9, 1.88, -d * 0.5 + 0.48);
    cabin.add(wallBracket, wallLantern);

    // === 暖炉与东侧落地窗之间的黄金主视野：老木桌 + 古董铜油灯 + 陶瓷杯 + 双摇椅 ===
    const woodTable = this.assets.models.woodTable.clone();
    woodTable.scale.setScalar(1.8);
    woodTable.position.set(1.45, 0, -1.55);
    cabin.add(woodTable);

    const oilLamp = this.assets.models.oilLamp.clone();
    oilLamp.scale.setScalar(0.56);
    oilLamp.position.set(1.32, 0.75, -1.62);
    oilLamp.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const mn = ((obj.material as THREE.Material)?.name || '').toLowerCase();
        if (mn.includes('flame')) {
          obj.material = new THREE.MeshStandardMaterial({
            color: 0xffe6a8,
            emissive: new THREE.Color('#ffaa3d'),
            emissiveIntensity: 3.0,
          });
        }
      }
    });
    cabin.add(oilLamp);

    const lampLight = new THREE.PointLight(0xffb562, 8.5, 10, 1.75);
    lampLight.position.set(1.32, 1.15, -1.62);
    cabin.add(lampLight);

    const mug = this.assets.models.coffeeMug.clone();
    mug.scale.setScalar(0.022);
    mug.position.set(1.62, 0.81, -1.48);
    cabin.add(mug);

    const steamOrigin = new THREE.Vector3(cx + 1.62, floorY + 0.9, cz - 1.48);
    const steam = this.createRisingParticles(steamOrigin, 8, 0.45, 0.08, '#dce8f5');
    (steam.points.material as THREE.PointsMaterial).opacity = 0.2;
    this.steamParticles.push(steam);

    const chair1 = this.assets.models.rockingChair.clone();
    chair1.position.set(0.55, -0.08, -0.45);
    chair1.rotation.y = 2.65; // 斜对暖炉与老木桌
    cabin.add(chair1);

    const chair2 = this.assets.models.rockingChair.clone();
    chair2.position.set(2.55, -0.08, -0.55);
    chair2.rotation.y = -2.35; // 斜对老木桌、暖炉与窗外雪林
    cabin.add(chair2);

    // 门廊真实黄铜灯笼 + 柔和门廊灯光（引导远方车辆一眼认出暖灯小屋，彻底替代假光柱！）
    const porchLantern = this.cloneLitLantern(1.55);
    porchLantern.position.set(1.45, 2.4, d * 0.5 + 0.35);
    cabin.add(porchLantern);

    const porchLight = new THREE.PointLight(0xffb562, 20, 22, 1.7);
    porchLight.position.set(0, 2.75, d * 0.5 + 1.6);
    cabin.add(porchLight);

    this.group.add(cabin);

    this.collisions.addBox(cx, cz, w + 1.2, d + 1.4, true, false);
    this.collisions.addBox(cx, cz - d * 0.5, w, 0.6, false, true);
    this.collisions.addBox(cx + w * 0.5, cz, 0.6, d, false, true);
    this.collisions.addBox(cx - w * 0.5, cz, 0.6, d, false, true);
    this.collisions.addBox(cx - w * 0.5 + sideW * 0.5, cz + d * 0.5, sideW, 0.6, false, true);
    this.collisions.addBox(cx + w * 0.5 - sideW * 0.5, cz + d * 0.5, sideW, 0.6, false, true);
    this.collisions.addBox(cx - 0.95, cz - d * 0.5 + 1.05, 1.6, 1.6, false, true);
  }

  /**
   * 260 棵 3A SpeedTree 写实覆雪针叶松林（仅 3 次 Draw Calls：树干 + 针叶卡片簇 + 树底阴影！）
   */
  private buildPhotorealSpruceForest(): void {
    const net = getRoadNetwork();
    const candidates: { x: number; y: number; z: number; scale: number; rot: number }[] = [];

    let seed = 20261224;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const targetCount = 260;
    let attempts = 0;
    while (candidates.length < targetCount && attempts < 3600) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 24 + Math.pow(rand(), 0.72) * 176;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;

      if (lakeNormalizedDist(x, z) < 1.15) continue;
      if (net.distanceToRoad(x, z) < 8.6) continue;
      if (Math.hypot(x, z - 62) < 35) continue;
      if (Math.hypot(x - 92, z - 10) < 14) continue;
      if (Math.hypot(x - 12, z + 128) < 19) continue;
      if (z > -126 && z < -62 && x > -22 && x < 44) continue; // 雪山观景台全景走廊
      if (Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z) < 15) continue;
      if (Math.hypot(x + 48, z + 12) < 14) continue;

      const y = getTerrainHeight(x, z);
      const scale = 0.78 + rand() * 0.92;
      candidates.push({ x, y, z, scale, rot: rand() * Math.PI * 2 });
    }

    const count = candidates.length;
    const trunkGeo = new THREE.CylinderGeometry(0.11, 0.36, 9.2, 8);
    trunkGeo.translate(0, 4.6, 0);
    ensureUv2(trunkGeo);

    const crownGeo = buildPhotorealSpruceCrownGeometry(6, 7, 1.9, 9.2, 3.2);
    const shadowPlaneGeo = new THREE.PlaneGeometry(5.6, 5.6);
    shadowPlaneGeo.rotateX(-Math.PI / 2);

    const trunkMat = makePhotoPBRMaterial(this.assets.textures.pineBark, {
      normalScale: 0.85,
      roughness: 0.95,
    });
    const foliageMat = new THREE.MeshStandardMaterial({
      map: this.assets.textures.spruceBranch,
      alphaTest: 0.34,
      side: THREE.DoubleSide,
      roughness: 0.86,
      metalness: 0.03,
      emissive: new THREE.Color('#091310'),
      emissiveIntensity: 0.42,
      envMapIntensity: 0.68,
    });
    const contactMat = new THREE.MeshBasicMaterial({
      map: this.contactShadowTex,
      transparent: true,
      opacity: 0.52,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });

    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, count);
    const crowns = new THREE.InstancedMesh(crownGeo, foliageMat, count);
    const shadows = new THREE.InstancedMesh(shadowPlaneGeo, contactMat, count);

    trunks.castShadow = true;
    crowns.castShadow = true;
    crowns.receiveShadow = true;

    const dummy = new THREE.Object3D();
    for (let i = 0; i < count; i++) {
      const c = candidates[i];
      dummy.position.set(c.x, c.y - 0.1, c.z);
      dummy.rotation.set(0, c.rot, 0);
      dummy.scale.setScalar(c.scale);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);
      crowns.setMatrixAt(i, dummy.matrix);

      dummy.position.set(c.x, c.y + 0.06, c.z);
      dummy.rotation.set(0, 0, 0);
      dummy.updateMatrix();
      shadows.setMatrixAt(i, dummy.matrix);

      if (Math.hypot(c.x, c.z) < 168) {
        this.collisions.addCircle(c.x, c.z, 0.7 * c.scale, true, true);
      }
    }

    this.group.add(trunks, crowns, shadows);
  }

  markLandmarkDiscovered(_id: string): void {
    // 物理写实版本不再使用反物理垂直光柱，打卡进度通过罗盘与烟花演出反馈
  }

  triggerCelebration(): void {
    this.celebrationBoost = 24;
  }

  update(dt: number, elapsed: number, playerPos: THREE.Vector3): void {
    this.timeUniform.value = elapsed;

    if (this.celebrationBoost > 0) {
      this.celebrationBoost = Math.max(0, this.celebrationBoost - dt);
    }

    const speedMul = this.celebrationBoost > 0 ? 3.2 : 1.0;
    for (let i = 0; i < this.treeLights.length; i++) {
      const item = this.treeLights[i];
      const pulse = 0.55 + 0.45 * Math.sin(elapsed * 2.1 * speedMul + item.phase);
      const mat = item.mesh.material as THREE.MeshStandardMaterial;
      mat.emissiveIntensity = 1.0 + pulse * 1.8;
    }

    for (const f of this.flames) {
      if (f.light && f.baseIntensity) {
        f.light.intensity =
          f.baseIntensity * (0.86 + 0.14 * Math.sin(elapsed * 11.5) + 0.06 * Math.cos(elapsed * 19.3));
      }
      if (f.sparks) {
        const p = f.sparks.positions;
        const count = p.length / 3;
        for (let i = 0; i < count; i++) {
          const idx = i * 3;
          p[idx + 1] += (0.95 + (i % 4) * 0.28) * dt;
          p[idx] += Math.sin(elapsed * 2.4 + i) * 0.28 * dt;
          p[idx + 2] += Math.cos(elapsed * 2.1 + i) * 0.28 * dt;
          if (p[idx + 1] > f.sparks.origin.y + f.sparks.maxRise) {
            p[idx] = f.sparks.origin.x + (Math.random() - 0.5) * 0.65;
            p[idx + 1] = f.sparks.origin.y;
            p[idx + 2] = f.sparks.origin.z + (Math.random() - 0.5) * 0.65;
          }
        }
        f.sparks.points.geometry.attributes.position.needsUpdate = true;
      }
    }

    for (const st of this.steamParticles) {
      const p = st.positions;
      const count = p.length / 3;
      for (let i = 0; i < count; i++) {
        const idx = i * 3;
        p[idx + 1] += 0.18 * dt;
        p[idx] += Math.sin(elapsed * 1.6 + i) * 0.04 * dt;
        if (p[idx + 1] > st.origin.y + 0.45) {
          p[idx] = st.origin.x + (Math.random() - 0.5) * 0.08;
          p[idx + 1] = st.origin.y;
          p[idx + 2] = st.origin.z + (Math.random() - 0.5) * 0.08;
        }
      }
      st.points.geometry.attributes.position.needsUpdate = true;
    }

    const doorWorldX = CABIN_POS.x;
    const doorWorldZ = CABIN_POS.z + CABIN_POS.depth * 0.5;
    const distToDoor = Math.hypot(playerPos.x - doorWorldX, playerPos.z - doorWorldZ);
    const targetOpen = distToDoor < 5.0 ? 1 : 0;
    this.cabinDoorOpen = THREE.MathUtils.lerp(this.cabinDoorOpen, targetOpen, dt * 3.8);
    if (this.cabinDoorPivot) {
      this.cabinDoorPivot.rotation.y = -this.cabinDoorOpen * 1.48;
    }
  }
}
