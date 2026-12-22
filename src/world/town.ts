import * as THREE from 'three';
import {
  CABIN_POS,
  CollisionWorld,
  LANDMARK_DEFS,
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
import {
  createContactShadowTexture,
  createGlowTexture,
  createIcePBR,
  createRoadPBR,
  createSnowPBR,
  createStonePBR,
  createWindowTexture,
  createWoodPBR,
} from './textures';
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

interface LandmarkBeacon {
  id: string;
  beam: THREE.Mesh;
  ring: THREE.Mesh;
  discovered: boolean;
}

/**
 * 构建带自然锯齿垂枝扰动和枝梢自然覆雪顶点色的北欧冷杉树冠几何体（告别生硬圆锥）
 */
function createOrganicSpruceLayerGeo(
  baseRadius: number,
  height: number,
  radialSegs: number,
  heightSegs: number,
  seed: number,
): THREE.BufferGeometry {
  const geo = new THREE.ConeGeometry(baseRadius, height, radialSegs, heightSegs, false);
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);

  const deepPine = new THREE.Color('#0c261d');
  const midPine = new THREE.Color('#143a2b');
  const frostSnow = new THREE.Color('#d2e4f6');
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    let z = pos.getZ(i);

    const hNorm = (y + height * 0.5) / height; // 0(底边) .. 1(顶端)
    const r = Math.hypot(x, z);
    if (r > 0.01) {
      const ang = Math.atan2(z, x);
      // 模拟 6~9 束蓬松下垂松枝簇
      const branchWave =
        Math.sin(ang * 7.0 + seed) * 0.16 +
        Math.cos(ang * 13.0 - seed * 1.7) * 0.09 +
        Math.sin(hNorm * 9.0 + ang * 4.0) * 0.05;
      const radialScale = 1.0 + branchWave * (1.0 - hNorm * 0.65);
      x *= radialScale;
      z *= radialScale;
      // 外缘松枝微微自然下垂
      y -= (1.0 - hNorm) * Math.max(0, branchWave) * 0.85;
      pos.setXYZ(i, x, y, z);

      // 顶点色：底缘深阴影绿 → 中段北欧墨绿 → 上缘/外挑枝背自然落雪！
      const snowCatch = Math.max(0, Math.min(1, (hNorm - 0.42) * 1.65 + branchWave * 0.9));
      tmp.copy(deepPine).lerp(midPine, Math.min(1, hNorm * 1.3));
      tmp.lerp(frostSnow, snowCatch * snowCatch * 0.88);
    } else {
      // 顶尖与底心
      tmp.copy(hNorm > 0.5 ? frostSnow : deepPine);
    }

    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }

  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  return geo;
}

export class TownWorld {
  group = new THREE.Group();
  collisions = new CollisionWorld();
  timeUniform = { value: 0 };

  private treeLights: { mesh: THREE.Mesh; baseColor: THREE.Color; phase: number }[] = [];
  private treeStar!: THREE.Object3D;
  private flames: AnimatedFlame[] = [];
  private steamParticles: { points: THREE.Points; positions: Float32Array; origin: THREE.Vector3 }[] = [];
  private beacons: LandmarkBeacon[] = [];
  private cabinDoorPivot!: THREE.Group;
  private cabinDoorOpen = 0;
  private celebrationBoost = 0;
  private cabinFireLight?: THREE.PointLight;

  private warmGlowTex = createGlowTexture('#ffdf9e', '#ff9633');
  private contactShadowTex = createContactShadowTexture();
  private flameMat = createVolumetricFlameMaterial(this.timeUniform);

  constructor(scene: THREE.Scene) {
    this.buildTerrain();
    this.buildFrozenLake();
    this.buildRoadsAndLights();
    this.buildChristmasSquare();
    this.buildCampfireSite();
    this.buildLakePier();
    this.buildSummitOverlook();
    this.buildWalkInCabin();
    this.buildPineForest();
    this.buildLandmarkBeacons();

    scene.add(this.group);
  }

  setShadowsEnabled(enabled: boolean): void {
    if (this.cabinFireLight) {
      this.cabinFireLight.castShadow = enabled;
    }
  }

  private addContactShadow(x: number, y: number, z: number, radiusX: number, radiusZ = radiusX, opacity = 0.65): void {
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
    m.position.set(x, y + 0.06, z);
    this.group.add(m);
  }

  private buildTerrain(): void {
    const segs = 152;
    const geo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, segs, segs);
    geo.rotateX(-Math.PI / 2);

    const pos = geo.attributes.position;
    const colors = new Float32Array(pos.count * 3);

    const lowSnow = new THREE.Color('#6f8fb0');
    const midSnow = new THREE.Color('#b6cce2');
    const highSnow = new THREE.Color('#d8e8f8');
    const peakTint = new THREE.Color('#516e92');
    const tmp = new THREE.Color();

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      const y = getTerrainHeight(x, z);
      pos.setY(i, y);

      const radial = Math.hypot(x, z);
      if (radial > 164) {
        tmp.copy(midSnow).lerp(peakTint, Math.min(1, (radial - 164) / 55));
      } else if (y < 1.2) {
        tmp.copy(lowSnow).lerp(midSnow, Math.max(0, y / 1.2));
      } else {
        tmp.copy(midSnow).lerp(highSnow, Math.min(1, (y - 1.2) / 18));
      }
      colors[i * 3] = tmp.r;
      colors[i * 3 + 1] = tmp.g;
      colors[i * 3 + 2] = tmp.b;
    }

    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.computeVertexNormals();

    const snowPbr = createSnowPBR();
    const mat = new THREE.MeshStandardMaterial({
      map: snowPbr.map,
      normalMap: snowPbr.normalMap,
      normalScale: new THREE.Vector2(0.85, 0.85),
      roughnessMap: snowPbr.roughnessMap,
      roughness: 0.92,
      metalness: 0.05,
      envMapIntensity: 0.72,
      vertexColors: true,
    });
    // 注入雪面冰晶碎钻微闪与山谷低空流动寒雾
    enhanceSnowGroundMaterial(mat, this.timeUniform);

    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    this.group.add(mesh);
  }

  private buildFrozenLake(): void {
    const iceGeo = new THREE.CircleGeometry(1, 72);
    iceGeo.rotateX(-Math.PI / 2);
    iceGeo.scale(LAKE_RX * 1.03, 1, LAKE_RZ * 1.03);

    const icePbr = createIcePBR();
    const iceMat = new THREE.MeshStandardMaterial({
      map: icePbr.map,
      normalMap: icePbr.normalMap,
      normalScale: new THREE.Vector2(0.95, 0.95),
      roughnessMap: icePbr.roughnessMap,
      roughness: 0.85, // 由 roughnessMap 控制：裸冰 0.07 镜面反射极光，霜斑哑光
      metalness: 0.34,
      envMapIntensity: 1.95,
      emissive: new THREE.Color('#092033'),
      emissiveIntensity: 0.35,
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

      if (prevPt) {
        distAcc += Math.hypot(pt.x - prevPt.x, pt.z - prevPt.z);
      }
      prevPt = pt;

      const lx = pt.x + nx * width * 0.5;
      const lz = pt.z + nz * width * 0.5;
      const rx = pt.x - nx * width * 0.5;
      const rz = pt.z - nz * width * 0.5;

      const ly = getTerrainHeight(lx, lz) + 0.1;
      const ry = getTerrainHeight(rx, rz) + 0.1;

      positions.push(lx, ly, lz, rx, ry, rz);
      uvs.push(0, distAcc / 13, 1, distAcc / 13);

      if (i < segments) {
        const base = i * 2;
        indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();

    const mesh = new THREE.Mesh(geo, roadMat);
    mesh.receiveShadow = true;
    return mesh;
  }

  private buildRoadsAndLights(): void {
    const net = getRoadNetwork();
    const roadPbr = createRoadPBR();
    const roadMat = new THREE.MeshStandardMaterial({
      map: roadPbr.map,
      normalMap: roadPbr.normalMap,
      normalScale: new THREE.Vector2(1.25, 1.25),
      roughnessMap: roadPbr.roughnessMap,
      roughness: 1.0, // 完全由 roughnessMap 控制：湿滑压实车辙 0.14 强烈反射灯光！
      metalness: 0.22,
      envMapIntensity: 1.45,
      transparent: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    this.group.add(this.createRoadRibbon(net.mainLoop, 220, 9.6, true, roadMat));
    this.group.add(this.createRoadRibbon(net.summitBranch, 76, 8.4, false, roadMat));
    this.group.add(this.createRoadRibbon(net.cabinSpur, 26, 7.8, false, roadMat));

    // 环湖公路北欧铁艺路灯 + 北海道反光雪桩（HDR 亮灯触发 Bloom 暖晕！）
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x1b222c, roughness: 0.45, metalness: 0.65 });
    const lampBulbMat = new THREE.MeshStandardMaterial({
      color: 0xffe4ad,
      emissive: new THREE.Color('#ffbe64'),
      emissiveIntensity: 2.8,
      roughness: 0.2,
    });
    const markerPostMat = new THREE.MeshStandardMaterial({ color: 0xd4dde8, roughness: 0.5 });
    const reflectorMat = new THREE.MeshStandardMaterial({
      color: 0xff6238,
      emissive: new THREE.Color('#ff4922'),
      emissiveIntensity: 1.9,
      roughness: 0.25,
    });

    const lampSamples = net.mainLoopSamples;
    for (let i = 0; i < lampSamples.length; i += 8) {
      const s = lampSamples[i];
      const side = (i / 8) % 2 === 0 ? 1 : -1;
      const nx = -s.tz;
      const nz = s.tx;
      const lx = s.x + nx * 5.6 * side;
      const lz = s.z + nz * 5.6 * side;
      if (isOnFrozenLake(lx, lz)) continue;

      this.addStreetLamp(lx, lz, -nx * side, -nz * side, poleMat, lampBulbMat);
    }

    // 盘山雪路反光红顶雪桩 + 间隔路灯
    for (let i = 4; i < net.summitSamples.length; i += 5) {
      const s = net.summitSamples[i];
      const nx = -s.tz;
      const nz = s.tx;
      for (const side of [-1, 1]) {
        const px = s.x + nx * 4.7 * side;
        const pz = s.z + nz * 4.7 * side;
        const py = getTerrainHeight(px, pz);
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.09, 1.5, 8), markerPostMat);
        post.position.set(px, py + 0.72, pz);
        post.castShadow = true;
        this.group.add(post);

        const tip = new THREE.Mesh(new THREE.CylinderGeometry(0.095, 0.095, 0.24, 8), reflectorMat);
        tip.position.set(px, py + 1.38, pz);
        this.group.add(tip);
      }

      if (i % 15 === 4) {
        const lx = s.x + nx * 5.2;
        const lz = s.z + nz * 5.2;
        this.addStreetLamp(lx, lz, -nx, -nz, poleMat, lampBulbMat);
      }
    }

    // 东北岸「森林灯串木拱廊隧道段」
    const woodPbr = createWoodPBR(0.75, 1, 2);
    const archWoodMat = new THREE.MeshStandardMaterial({
      map: woodPbr.map,
      normalMap: woodPbr.normalMap,
      roughnessMap: woodPbr.roughnessMap,
      roughness: 0.9,
    });
    const archLightMat = new THREE.MeshStandardMaterial({
      color: 0xffe49c,
      emissive: new THREE.Color('#ffbe55'),
      emissiveIntensity: 3.0,
    });

    for (let idx = 72; idx <= 104; idx += 4) {
      const s = net.mainLoopSamples[idx % net.mainLoopSamples.length];
      const y = getTerrainHeight(s.x, s.z);
      const arch = new THREE.Group();
      arch.position.set(s.x, y, s.z);
      arch.rotation.y = Math.atan2(s.tx, s.tz);

      const pillarGeo = new THREE.CylinderGeometry(0.24, 0.3, 6.4, 10);
      const pL = new THREE.Mesh(pillarGeo, archWoodMat);
      pL.position.set(-5.3, 3.1, 0);
      pL.castShadow = true;
      const pR = pL.clone();
      pR.position.x = 5.3;

      const beam = new THREE.Mesh(new THREE.BoxGeometry(11.6, 0.36, 0.4), archWoodMat);
      beam.position.set(0, 6.25, 0);
      arch.add(pL, pR, beam);

      for (let k = -4; k <= 4; k += 2) {
        const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.14, 8, 8), archLightMat);
        bulb.position.set(k * 1.05, 5.95 - Math.abs(k) * 0.04, 0);
        arch.add(bulb);
      }

      const glow = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: this.warmGlowTex,
          transparent: true,
          opacity: 0.42,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      glow.position.set(0, 5.8, 0);
      glow.scale.set(9.5, 4.2, 1);
      arch.add(glow);

      this.group.add(arch);
    }
  }

  private addStreetLamp(
    x: number,
    z: number,
    armDx: number,
    armDz: number,
    poleMat: THREE.Material,
    bulbMat: THREE.Material,
  ): void {
    const y = getTerrainHeight(x, z);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.14, 5.4, 10), poleMat);
    pole.position.set(x, y + 2.7, z);
    pole.castShadow = true;
    this.group.add(pole);

    const headX = x + armDx * 0.78;
    const headZ = z + armDz * 0.78;
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.98, 0.1, 0.1), poleMat);
    arm.position.set(x + armDx * 0.38, y + 5.25, z + armDz * 0.38);
    arm.rotation.y = Math.atan2(-armDz, armDx);
    this.group.add(arm);

    // 路灯灯罩
    const shade = new THREE.Mesh(new THREE.ConeGeometry(0.36, 0.24, 10), poleMat);
    shade.position.set(headX, y + 5.18, headZ);
    this.group.add(shade);

    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.18, 8, 8), bulbMat);
    bulb.position.set(headX, y + 5.02, headZ);
    this.group.add(bulb);

    // 轻柔空气晕光（搭配 HDR Bloom 更通透自然）
    const glow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.45,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    glow.position.set(headX, y + 4.95, headZ);
    glow.scale.set(4.5, 4.5, 1);
    this.group.add(glow);
  }

  private buildChristmasSquare(): void {
    const cx = 0;
    const cz = 62;
    const baseY = getTerrainHeight(cx, cz);

    // 广场石板圆台（使用毛石 PBR 凹凸贴图，压实有湿润微光！）
    const stonePbr = createStonePBR(6, 6);
    const plaza = new THREE.Mesh(
      new THREE.CylinderGeometry(18.5, 19.5, 0.26, 40),
      new THREE.MeshStandardMaterial({
        map: stonePbr.map,
        normalMap: stonePbr.normalMap,
        normalScale: new THREE.Vector2(0.8, 0.8),
        roughnessMap: stonePbr.roughnessMap,
        color: 0x60738a,
        roughness: 0.72,
        metalness: 0.15,
      }),
    );
    plaza.position.set(cx, baseY + 0.05, cz);
    plaza.receiveShadow = true;
    this.group.add(plaza);

    // 巨型圣诞树底接触阴影
    this.addContactShadow(cx, baseY + 0.14, cz, 8.2, 8.2, 0.78);

    // 18m 有机垂枝巨型圣诞树
    const treeGroup = new THREE.Group();
    treeGroup.position.set(cx, baseY + 0.15, cz);

    const barkPbr = createWoodPBR(0.55, 2, 2);
    const trunk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.95, 1.38, 3.3, 12),
      new THREE.MeshStandardMaterial({
        map: barkPbr.map,
        normalMap: barkPbr.normalMap,
        roughness: 0.92,
      }),
    );
    trunk.position.y = 1.6;
    trunk.castShadow = true;
    treeGroup.add(trunk);

    const spruceMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.86,
      metalness: 0.04,
    });

    const layers = 6;
    for (let i = 0; i < layers; i++) {
      const t = i / (layers - 1);
      const radius = 6.3 - t * 4.4;
      const height = 4.3 - t * 0.85;
      const yPos = 3.8 + i * 2.25;

      const geo = createOrganicSpruceLayerGeo(radius, height, 22, 4, i * 2.3 + 0.7);
      const cone = new THREE.Mesh(geo, spruceMat);
      cone.position.y = yPos;
      cone.castShadow = true;
      cone.receiveShadow = true;
      treeGroup.add(cone);
    }

    // 螺旋圣诞彩灯（HDR 自发光，Bloom 晕出柔和霓虹星芒！）
    const palette = [
      new THREE.Color('#ffda7a'),
      new THREE.Color('#ff5454'),
      new THREE.Color('#5ef5b0'),
      new THREE.Color('#70ceff'),
      new THREE.Color('#ff9d3b'),
    ];
    const bulbGeo = new THREE.SphereGeometry(0.17, 8, 8);
    for (let i = 0; i < 120; i++) {
      const f = i / 120;
      const angle = f * Math.PI * 15;
      const y = 2.6 + f * 13.8;
      const r = (1 - f) * 5.8 + 0.48;
      const col = palette[i % palette.length];
      const mat = new THREE.MeshStandardMaterial({
        color: col.clone(),
        emissive: col.clone(),
        emissiveIntensity: 2.6,
        roughness: 0.2,
      });
      const bulb = new THREE.Mesh(bulbGeo, mat);
      bulb.position.set(Math.cos(angle) * r, y, Math.sin(angle) * r);
      treeGroup.add(bulb);
      this.treeLights.push({ mesh: bulb, baseColor: col, phase: i * 0.42 });
    }

    // 树顶 HDR 发光金星
    const starGroup = new THREE.Group();
    starGroup.position.y = 17.65;
    const starCore = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.95, 0),
      new THREE.MeshStandardMaterial({
        color: 0xfff5c0,
        emissive: new THREE.Color('#ffd36e'),
        emissiveIntensity: 3.4,
        metalness: 0.4,
        roughness: 0.15,
      }),
    );
    const starGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.65,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    starGlow.scale.set(8.5, 8.5, 1);
    starGroup.add(starCore, starGlow);
    treeGroup.add(starGroup);
    this.treeStar = starGroup;

    // 树下带金色丝带的圣诞礼盒
    const giftColors = [0xb93232, 0x1e664b, 0xc89532, 0x2f5f99, 0x993e72];
    const ribbonMat = new THREE.MeshStandardMaterial({
      color: 0xf7d27a,
      metalness: 0.65,
      roughness: 0.28,
    });
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2 + 0.2;
      const dist = 3.2 + (i % 3) * 1.28;
      const w = 0.8 + (i % 3) * 0.34;
      const h = 0.68 + ((i + 1) % 3) * 0.32;
      const giftGrp = new THREE.Group();
      const box = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, w),
        new THREE.MeshStandardMaterial({
          color: giftColors[i % giftColors.length],
          roughness: 0.55,
          metalness: 0.12,
        }),
      );
      box.castShadow = true;
      box.receiveShadow = true;
      const rib1 = new THREE.Mesh(new THREE.BoxGeometry(w + 0.03, h + 0.03, w * 0.16), ribbonMat);
      const rib2 = new THREE.Mesh(new THREE.BoxGeometry(w * 0.16, h + 0.03, w + 0.03), ribbonMat);
      giftGrp.add(box, rib1, rib2);
      giftGrp.position.set(Math.cos(a) * dist, h * 0.5, Math.sin(a) * dist);
      giftGrp.rotation.y = a;
      treeGroup.add(giftGrp);
    }

    const squareLight = new THREE.PointLight(0xffb45c, 42, 54, 1.45);
    squareLight.position.set(0, 9.2, 0);
    treeGroup.add(squareLight);

    this.group.add(treeGroup);
    this.collisions.addCircle(cx, cz, 4.4, true, true);

    // 广场周围 5 栋精修北欧暖灯木屋
    const houses = [
      { x: -24, z: 54, rot: 0.55, scale: 1.05 },
      { x: -22, z: 75, rot: -0.65, scale: 0.95 },
      { x: 24, z: 46, rot: -2.4, scale: 1.0 },
      { x: 18, z: 86, rot: -2.75, scale: 1.1 },
      { x: -4, z: 96, rot: 3.1, scale: 0.92 },
    ];
    const windowTex = createWindowTexture();
    const logPbr = createWoodPBR(0.9, 2, 2);
    const houseStonePbr = createStonePBR(1, 2);
    for (const h of houses) {
      this.addNordicHouse(h.x, h.z, h.rot, h.scale, logPbr, houseStonePbr, windowTex);
    }

    this.addSnowman(9.5, 55.5, -0.5);
    this.addSnowman(-10.5, 58.2, 0.7);
  }

  private addNordicHouse(
    x: number,
    z: number,
    rotY: number,
    scale: number,
    logPbr: ReturnType<typeof createWoodPBR>,
    stonePbr: ReturnType<typeof createStonePBR>,
    windowTex: THREE.CanvasTexture,
  ): void {
    const y = getTerrainHeight(x, z);
    this.addContactShadow(x, y, z, 5.4 * scale, 5.0 * scale, 0.72);

    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.rotation.y = rotY;
    g.scale.setScalar(scale);

    const wallMat = new THREE.MeshStandardMaterial({
      map: logPbr.map,
      normalMap: logPbr.normalMap,
      normalScale: new THREE.Vector2(1.2, 1.2),
      roughnessMap: logPbr.roughnessMap,
      roughness: 0.9,
    });
    const roofSnowMat = new THREE.MeshStandardMaterial({ color: 0xd2e6fa, roughness: 0.82 });
    const roofDarkMat = new THREE.MeshStandardMaterial({ color: 0x221915, roughness: 0.92 });
    // HDR 暖黄窗光，触发 Bloom 后如同真实雪夜灯火
    const winMat = new THREE.MeshStandardMaterial({
      map: windowTex,
      emissiveMap: windowTex,
      emissive: new THREE.Color('#ffbe6b'),
      emissiveIntensity: 1.9,
      roughness: 0.2,
    });

    const body = new THREE.Mesh(new THREE.BoxGeometry(7.2, 4.4, 6.0), wallMat);
    body.position.y = 2.2;
    body.castShadow = true;
    body.receiveShadow = true;
    g.add(body);

    const roof = new THREE.Mesh(new THREE.ConeGeometry(5.6, 3.4, 4), roofDarkMat);
    roof.position.y = 6.0;
    roof.rotation.y = Math.PI / 4;
    roof.castShadow = true;
    g.add(roof);

    const roofSnow = new THREE.Mesh(new THREE.ConeGeometry(5.48, 3.12, 4), roofSnowMat);
    roofSnow.position.y = 6.26;
    roofSnow.rotation.y = Math.PI / 4;
    roofSnow.receiveShadow = true;
    g.add(roofSnow);

    const chimney = new THREE.Mesh(
      new THREE.BoxGeometry(0.95, 2.5, 0.95),
      new THREE.MeshStandardMaterial({
        map: stonePbr.map,
        normalMap: stonePbr.normalMap,
        roughnessMap: stonePbr.roughnessMap,
        roughness: 0.92,
      }),
    );
    chimney.position.set(1.8, 6.85, -1.0);
    g.add(chimney);

    const winGeo = new THREE.PlaneGeometry(1.48, 1.48);
    const placements: [number, number, number, number][] = [
      [-1.75, 2.4, 3.04, 0],
      [1.75, 2.4, 3.04, 0],
      [0, 2.4, -3.04, Math.PI],
      [3.64, 2.4, 0, Math.PI / 2],
      [-3.64, 2.4, 0, -Math.PI / 2],
    ];
    for (const [wx, wy, wz, ry] of placements) {
      const w = new THREE.Mesh(winGeo, winMat);
      w.position.set(wx, wy, wz);
      w.rotation.y = ry;
      g.add(w);
    }

    const door = new THREE.Mesh(
      new THREE.BoxGeometry(1.3, 2.5, 0.16),
      new THREE.MeshStandardMaterial({ color: 0x452214, roughness: 0.82 }),
    );
    door.position.set(0, 1.25, 3.02);
    g.add(door);

    const porchLamp = new THREE.Mesh(
      new THREE.SphereGeometry(0.14, 8, 8),
      new THREE.MeshStandardMaterial({
        color: 0xffe4a8,
        emissive: new THREE.Color('#ffba52'),
        emissiveIntensity: 3.0,
      }),
    );
    porchLamp.position.set(0, 2.95, 3.3);
    g.add(porchLamp);

    const porchGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.48,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    porchGlow.position.set(0, 2.95, 3.45);
    porchGlow.scale.set(4.8, 4.8, 1);
    g.add(porchGlow);

    this.group.add(g);
    this.collisions.addCircle(x, z, 4.9 * scale, true, true);
  }

  private addSnowman(x: number, z: number, rotY: number): void {
    const y = getTerrainHeight(x, z);
    this.addContactShadow(x, y, z, 1.15, 1.15, 0.65);
    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.rotation.y = rotY;
    const snowMat = new THREE.MeshStandardMaterial({ color: 0xdfeffd, roughness: 0.78 });
    const b1 = new THREE.Mesh(new THREE.SphereGeometry(0.75, 16, 12), snowMat);
    b1.position.y = 0.65;
    b1.castShadow = true;
    b1.receiveShadow = true;
    const b2 = new THREE.Mesh(new THREE.SphereGeometry(0.54, 16, 12), snowMat);
    b2.position.y = 1.6;
    b2.castShadow = true;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.38, 16, 12), snowMat);
    head.position.y = 2.3;
    head.castShadow = true;
    const scarf = new THREE.Mesh(
      new THREE.TorusGeometry(0.36, 0.1, 10, 20),
      new THREE.MeshStandardMaterial({ color: 0xc22b2b, roughness: 0.85 }),
    );
    scarf.rotation.x = Math.PI / 2;
    scarf.position.y = 1.98;
    const hat = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.28, 0.42, 12),
      new THREE.MeshStandardMaterial({ color: 0x1b2029, roughness: 0.85 }),
    );
    hat.position.set(0, 2.75, 0);
    const hatBrim = new THREE.Mesh(
      new THREE.CylinderGeometry(0.42, 0.42, 0.05, 14),
      new THREE.MeshStandardMaterial({ color: 0x1b2029, roughness: 0.85 }),
    );
    hatBrim.position.set(0, 2.58, 0);
    const nose = new THREE.Mesh(
      new THREE.ConeGeometry(0.08, 0.38, 10),
      new THREE.MeshStandardMaterial({ color: 0xf27d29, roughness: 0.65 }),
    );
    nose.rotation.x = Math.PI / 2;
    nose.position.set(0, 2.3, 0.45);
    g.add(b1, b2, head, scarf, hat, hatBrim, nose);
    this.group.add(g);
    this.collisions.addCircle(x, z, 0.9, true, true);
  }

  /**
   * 3 片交叉立体 GLSL 火焰 + 底部炽热余烬木炭层（彻底告别圆锥塑料火！）
   */
  private addVolumetricFire(parent: THREE.Object3D, pos: THREE.Vector3, width: number, height: number): void {
    const planeGeo = new THREE.PlaneGeometry(width, height, 6, 10);
    for (let i = 0; i < 3; i++) {
      const m = new THREE.Mesh(planeGeo, this.flameMat);
      m.position.set(pos.x, pos.y + height * 0.46, pos.z);
      m.rotation.y = (i / 3) * Math.PI;
      parent.add(m);
    }

    // 发光余烬碳火床（HDR 暖红橙触发柔和 Bloom）
    const ember = new THREE.Mesh(
      new THREE.CylinderGeometry(width * 0.42, width * 0.5, 0.14, 12),
      new THREE.MeshStandardMaterial({
        color: 0x3a1206,
        emissive: new THREE.Color('#ff4c12'),
        emissiveIntensity: 2.8,
        roughness: 0.9,
      }),
    );
    ember.position.set(pos.x, pos.y + 0.06, pos.z);
    parent.add(ember);
  }

  private buildCampfireSite(): void {
    const cx = 92;
    const cz = 10;
    const baseY = getTerrainHeight(cx, cz);
    this.addContactShadow(cx, baseY, cz, 3.2, 3.2, 0.6);

    const fireGroup = new THREE.Group();
    fireGroup.position.set(cx, baseY, cz);

    const stonePbr = createStonePBR(1, 1);
    const stoneMat = new THREE.MeshStandardMaterial({
      map: stonePbr.map,
      normalMap: stonePbr.normalMap,
      roughnessMap: stonePbr.roughnessMap,
      roughness: 0.92,
    });
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      const stone = new THREE.Mesh(new THREE.DodecahedronGeometry(0.36, 1), stoneMat);
      stone.position.set(Math.cos(a) * 1.18, 0.22, Math.sin(a) * 1.18);
      stone.castShadow = true;
      stone.receiveShadow = true;
      fireGroup.add(stone);
    }

    const logPbr = createWoodPBR(0.65, 1, 1);
    const logMat = new THREE.MeshStandardMaterial({
      map: logPbr.map,
      normalMap: logPbr.normalMap,
      roughness: 0.9,
    });
    for (let i = 0; i < 5; i++) {
      const log = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.16, 1.7, 9), logMat);
      log.position.y = 0.32;
      log.rotation.z = Math.PI / 2.7;
      log.rotation.y = (i / 5) * Math.PI * 2;
      fireGroup.add(log);
    }

    const fireLight = new THREE.PointLight(0xff7d2c, 38, 36, 1.45);
    fireLight.position.set(0, 1.9, 0);
    fireGroup.add(fireLight);

    this.addVolumetricFire(fireGroup, new THREE.Vector3(0, 0.22, 0), 1.65, 2.2);
    const sparks = this.createRisingParticles(new THREE.Vector3(cx, baseY + 0.7, cz), 42, 5.4, 0.25, '#ffd784');
    this.flames.push({
      light: fireLight,
      baseIntensity: 38,
      sparks,
    });

    for (let i = 0; i < 3; i++) {
      const a = i * 2.1 + 0.5;
      const bench = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 2.9, 10), logMat);
      bench.rotation.z = Math.PI / 2;
      bench.rotation.y = a + Math.PI / 2;
      bench.position.set(Math.cos(a) * 4.2, 0.34, Math.sin(a) * 4.2);
      bench.castShadow = true;
      bench.receiveShadow = true;
      fireGroup.add(bench);
    }

    this.group.add(fireGroup);
    this.collisions.addCircle(cx, cz, 1.5, true, true);

    const tents = [
      { x: cx + 7.5, z: cz - 5.2, rot: -2.2 },
      { x: cx + 5.8, z: cz + 7.8, rot: 2.3 },
    ];
    const tentMat = new THREE.MeshStandardMaterial({
      color: 0xd48448,
      emissive: new THREE.Color('#ff842d'),
      emissiveIntensity: 0.78,
      roughness: 0.88,
    });
    for (const t of tents) {
      const ty = getTerrainHeight(t.x, t.z);
      this.addContactShadow(t.x, ty, t.z, 3.2, 3.2, 0.65);
      const tent = new THREE.Mesh(new THREE.ConeGeometry(2.8, 3.1, 4), tentMat);
      tent.position.set(t.x, ty + 1.55, t.z);
      tent.rotation.y = t.rot;
      tent.castShadow = true;
      this.group.add(tent);
      this.collisions.addCircle(t.x, t.z, 2.7, true, true);
    }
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
      positions[i * 3] = origin.x + (Math.random() - 0.5) * 0.9;
      positions[i * 3 + 1] = origin.y + Math.random() * maxRise;
      positions[i * 3 + 2] = origin.z + (Math.random() - 0.5) * 0.9;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      size,
      color: new THREE.Color(tintHex),
      map: this.warmGlowTex,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const points = new THREE.Points(geo, mat);
    this.group.add(points);
    return { points, positions, origin, maxRise };
  }

  private buildLakePier(): void {
    const woodPbr = createWoodPBR(0.82, 6, 1.5);
    const deckMat = new THREE.MeshStandardMaterial({
      map: woodPbr.map,
      normalMap: woodPbr.normalMap,
      normalScale: new THREE.Vector2(1.1, 1.1),
      roughnessMap: woodPbr.roughnessMap,
      roughness: 0.82,
    });
    const postMat = new THREE.MeshStandardMaterial({ color: 0x312218, roughness: 0.88 });
    const lanternMat = new THREE.MeshStandardMaterial({
      color: 0xffe6aa,
      emissive: new THREE.Color('#ffba52'),
      emissiveIntensity: 2.7,
    });

    const len = PIER_BOUNDS.maxX - PIER_BOUNDS.minX;
    const cx = (PIER_BOUNDS.minX + PIER_BOUNDS.maxX) * 0.5;
    const deck = new THREE.Mesh(
      new THREE.BoxGeometry(len, 0.24, PIER_BOUNDS.halfWidth * 2),
      deckMat,
    );
    deck.position.set(cx, PIER_BOUNDS.deckY - 0.12, PIER_BOUNDS.centerZ);
    deck.receiveShadow = true;
    deck.castShadow = true;
    this.group.add(deck);

    for (let x = PIER_BOUNDS.minX + 3; x <= PIER_BOUNDS.maxX - 1; x += 6.5) {
      for (const side of [-1, 1]) {
        const z = PIER_BOUNDS.centerZ + side * (PIER_BOUNDS.halfWidth - 0.22);
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.22, 1.9, 0.22), postMat);
        post.position.set(x, PIER_BOUNDS.deckY + 0.45, z);
        post.castShadow = true;
        this.group.add(post);

        const lantern = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.34, 0.26), lanternMat);
        lantern.position.set(x, PIER_BOUNDS.deckY + 1.55, z);
        this.group.add(lantern);

        const glow = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: this.warmGlowTex,
            transparent: true,
            opacity: 0.42,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          }),
        );
        glow.position.set(x, PIER_BOUNDS.deckY + 1.55, z);
        glow.scale.set(3.2, 3.2, 1);
        this.group.add(glow);
      }
    }

    const bench = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.52, 2.3), postMat);
    bench.position.set(PIER_BOUNDS.maxX - 1.3, PIER_BOUNDS.deckY + 0.26, PIER_BOUNDS.centerZ);
    bench.castShadow = true;
    this.group.add(bench);

    this.collisions.addBox(
      cx,
      PIER_BOUNDS.centerZ,
      len + 1.5,
      PIER_BOUNDS.halfWidth * 2 + 1.2,
      true,
      false,
    );
  }

  private buildSummitOverlook(): void {
    const sx = 12;
    const sz = -128;
    const baseY = getTerrainHeight(sx, sz);

    const woodPbr = createWoodPBR(0.88, 3, 2);
    const deckMat = new THREE.MeshStandardMaterial({
      map: woodPbr.map,
      normalMap: woodPbr.normalMap,
      roughnessMap: woodPbr.roughnessMap,
      roughness: 0.82,
    });
    const railMat = new THREE.MeshStandardMaterial({ color: 0x362317, roughness: 0.88 });
    const bulbMat = new THREE.MeshStandardMaterial({
      color: 0xffe4a2,
      emissive: new THREE.Color('#ffbc54'),
      emissiveIntensity: 2.8,
    });

    const deck = new THREE.Mesh(new THREE.BoxGeometry(15, 0.4, 7.5), deckMat);
    deck.position.set(sx, baseY + 0.16, sz + 6.8);
    deck.receiveShadow = true;
    this.group.add(deck);

    const rail = new THREE.Mesh(new THREE.BoxGeometry(15, 0.14, 0.16), railMat);
    rail.position.set(sx, baseY + 1.35, sz + 10.4);
    rail.castShadow = true;
    this.group.add(rail);

    for (let i = -3; i <= 3; i++) {
      const px = sx + i * 2.3;
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.3, 0.18), railMat);
      post.position.set(px, baseY + 0.72, sz + 10.4);
      post.castShadow = true;
      this.group.add(post);

      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 8), bulbMat);
      bulb.position.set(px, baseY + 1.52, sz + 10.4);
      this.group.add(bulb);
    }

    // 吃进 PMREM 极光环境反射的拉丝黄铜望远镜
    const scopeStand = new THREE.Mesh(
      new THREE.CylinderGeometry(0.08, 0.14, 1.4, 12),
      new THREE.MeshStandardMaterial({ color: 0x263140, metalness: 0.78, roughness: 0.28 }),
    );
    scopeStand.position.set(sx - 2.4, baseY + 0.95, sz + 9.4);
    scopeStand.castShadow = true;

    const scopeTube = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.16, 0.95, 14),
      new THREE.MeshStandardMaterial({ color: 0xd4a454, metalness: 0.85, roughness: 0.22 }),
    );
    scopeTube.rotation.x = Math.PI / 2 + 0.18;
    scopeTube.position.set(sx - 2.4, baseY + 1.72, sz + 9.5);
    scopeTube.castShadow = true;
    this.group.add(scopeStand, scopeTube);

    this.collisions.addBox(sx, sz + 10.6, 16, 1.2, true, true);
  }

  /**
   * V3 精装版：可步入式森林暖炉木屋
   * - 粗粝毛石 PBR 凹凸壁炉 + 发光余烬 + GLSL 真实翻滚火焰 + 炉火实时阴影
   * - 粗壮斜向木梁椽条 + 窗边垂坠亚麻窗帘 + 暖光复古落地灯 + 实木靠背椅 + 冒热气的热可可
   */
  private buildWalkInCabin(): void {
    const cx = CABIN_POS.x;
    const cz = CABIN_POS.z;
    const w = CABIN_POS.width;
    const d = CABIN_POS.depth;
    const baseY = getTerrainHeight(cx, cz);
    const floorY = baseY + CABIN_POS.floorHeightOffset;
    const wallH = 3.6;

    this.addContactShadow(cx, baseY, cz, w * 0.7, d * 0.72, 0.75);

    const cabin = new THREE.Group();
    cabin.position.set(cx, floorY, cz);

    const logPbr = createWoodPBR(1.0, 2, 2);
    const wallMat = new THREE.MeshStandardMaterial({
      map: logPbr.map,
      normalMap: logPbr.normalMap,
      normalScale: new THREE.Vector2(1.4, 1.4),
      roughnessMap: logPbr.roughnessMap,
      roughness: 0.86,
    });

    const floorPbr = createWoodPBR(1.12, 3, 3);
    const floorMat = new THREE.MeshStandardMaterial({
      map: floorPbr.map,
      normalMap: floorPbr.normalMap,
      normalScale: new THREE.Vector2(1.1, 1.1),
      roughnessMap: floorPbr.roughnessMap,
      roughness: 0.62, // 温润打蜡木地板，微微倒映暖炉火光！
      metalness: 0.08,
    });

    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0xa4d0f0,
      transparent: true,
      opacity: 0.18,
      roughness: 0.06,
      metalness: 0.12,
      envMapIntensity: 1.8,
      side: THREE.DoubleSide,
    });
    const frameMat = new THREE.MeshStandardMaterial({ color: 0x2b1a12, roughness: 0.78 });
    const curtainMat = new THREE.MeshStandardMaterial({ color: 0x6b2824, roughness: 0.94 });

    // 室内打蜡木地板 + 南侧门廊
    const floor = new THREE.Mesh(new THREE.BoxGeometry(w, 0.36, d), floorMat);
    floor.position.y = -0.18;
    floor.receiveShadow = true;
    cabin.add(floor);

    const porch = new THREE.Mesh(new THREE.BoxGeometry(4.6, 0.32, 2.2), floorMat);
    porch.position.set(0, -0.2, d * 0.5 + 1.05);
    porch.receiveShadow = true;
    cabin.add(porch);

    // 温暖厚绒圣诞地毯（带烫金边框）
    const rugOuter = new THREE.Mesh(
      new THREE.PlaneGeometry(4.4, 3.4),
      new THREE.MeshStandardMaterial({ color: 0x8f6632, roughness: 0.95 }),
    );
    rugOuter.rotation.x = -Math.PI / 2;
    rugOuter.position.set(0, 0.015, -0.25);
    rugOuter.receiveShadow = true;
    const rug = new THREE.Mesh(
      new THREE.PlaneGeometry(4.05, 3.05),
      new THREE.MeshStandardMaterial({ color: 0x6f1e22, roughness: 0.96 }),
    );
    rug.rotation.x = -Math.PI / 2;
    rug.position.set(0, 0.022, -0.25);
    rug.receiveShadow = true;
    cabin.add(rugOuter, rug);

    // 1) 北侧背墙
    const backWall = new THREE.Mesh(new THREE.BoxGeometry(w, wallH, 0.34), wallMat);
    backWall.position.set(0, wallH * 0.5, -d * 0.5);
    backWall.receiveShadow = true;
    cabin.add(backWall);

    // 2) 东侧全景玻璃落地窗墙（附柔和垂坠亚麻窗帘）
    const eastLower = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.85, d), wallMat);
    eastLower.position.set(w * 0.5, 0.425, 0);
    const eastUpper = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.65, d), wallMat);
    eastUpper.position.set(w * 0.5, wallH - 0.325, 0);
    const eastGlass = new THREE.Mesh(new THREE.PlaneGeometry(d - 1.2, 2.15), glassMat);
    eastGlass.position.set(w * 0.5, 1.92, 0);
    eastGlass.rotation.y = Math.PI / 2;
    cabin.add(eastLower, eastUpper, eastGlass);

    for (const wz of [-d * 0.5 + 0.3, -1.3, 1.3, d * 0.5 - 0.3]) {
      const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.36, wallH, 0.22), frameMat);
      mullion.position.set(w * 0.5, wallH * 0.5, wz);
      cabin.add(mullion);
    }

    // 窗帘两侧束帘（柔化硬直线窗框）
    for (const sideZ of [-d * 0.5 + 0.8, d * 0.5 - 0.8]) {
      const curt = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.3, 2.45, 10), curtainMat);
      curt.position.set(w * 0.5 - 0.28, 1.9, sideZ);
      cabin.add(curt);
    }

    // 3) 西侧全景玻璃窗墙
    const westLower = eastLower.clone();
    westLower.position.x = -w * 0.5;
    const westUpper = eastUpper.clone();
    westUpper.position.x = -w * 0.5;
    const westGlass = eastGlass.clone();
    westGlass.position.x = -w * 0.5;
    cabin.add(westLower, westUpper, westGlass);
    for (const wz of [-d * 0.5 + 0.3, 0, d * 0.5 - 0.3]) {
      const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.36, wallH, 0.22), frameMat);
      mullion.position.set(-w * 0.5, wallH * 0.5, wz);
      cabin.add(mullion);
    }

    // 4) 南侧前墙 + 自动感应推开木门
    const sideW = (w - CABIN_POS.doorHalfWidth * 2) * 0.5;
    const frontL = new THREE.Mesh(new THREE.BoxGeometry(sideW, wallH, 0.34), wallMat);
    frontL.position.set(-w * 0.5 + sideW * 0.5, wallH * 0.5, d * 0.5);
    const frontR = frontL.clone();
    frontR.position.x = w * 0.5 - sideW * 0.5;
    const lintel = new THREE.Mesh(
      new THREE.BoxGeometry(CABIN_POS.doorHalfWidth * 2 + 0.2, 0.9, 0.36),
      wallMat,
    );
    lintel.position.set(0, wallH - 0.45, d * 0.5);
    cabin.add(frontL, frontR, lintel);

    this.cabinDoorPivot = new THREE.Group();
    this.cabinDoorPivot.position.set(-CABIN_POS.doorHalfWidth + 0.08, 0, d * 0.5);
    const doorW = CABIN_POS.doorHalfWidth * 2 - 0.16;
    const doorMesh = new THREE.Mesh(
      new THREE.BoxGeometry(doorW, wallH - 0.95, 0.15),
      new THREE.MeshStandardMaterial({
        map: logPbr.map,
        normalMap: logPbr.normalMap,
        color: 0x6c3820,
        roughness: 0.76,
      }),
    );
    doorMesh.position.set(doorW * 0.5, (wallH - 0.95) * 0.5, 0);
    // 黄铜门把手
    const handle = new THREE.Mesh(
      new THREE.SphereGeometry(0.07, 10, 10),
      new THREE.MeshStandardMaterial({ color: 0xe6bc68, metalness: 0.85, roughness: 0.2 }),
    );
    handle.position.set(doorW - 0.25, 1.15, 0.13);
    const wreath = new THREE.Mesh(
      new THREE.TorusGeometry(0.36, 0.095, 10, 20),
      new THREE.MeshStandardMaterial({ color: 0x165233, roughness: 0.85 }),
    );
    wreath.position.set(doorW * 0.5, 1.75, 0.11);
    this.cabinDoorPivot.add(doorMesh, handle, wreath);
    cabin.add(this.cabinDoorPivot);

    // 双坡屋顶 + 南北严丝合缝木质三角山墙 + 粗壮室内暴露木椽横梁！
    const roofPeakH = 2.4;
    const gableShape = new THREE.Shape();
    gableShape.moveTo(-w * 0.5 - 0.1, 0);
    gableShape.lineTo(w * 0.5 + 0.1, 0);
    gableShape.lineTo(0, roofPeakH);
    gableShape.closePath();
    const gableGeo = new THREE.ExtrudeGeometry(gableShape, { depth: 0.34, bevelEnabled: false });
    const gableBack = new THREE.Mesh(gableGeo, wallMat);
    gableBack.position.set(0, wallH - 0.05, -d * 0.5 - 0.17);
    const gableFront = new THREE.Mesh(gableGeo, wallMat);
    gableFront.position.set(0, wallH - 0.05, d * 0.5 - 0.17);
    cabin.add(gableBack, gableFront);

    const roofSlopeL = new THREE.Mesh(
      new THREE.BoxGeometry(w * 0.68, 0.3, d + 2.6),
      new THREE.MeshStandardMaterial({ color: 0xd4e9ff, roughness: 0.84 }),
    );
    roofSlopeL.position.set(-w * 0.27, wallH + 1.12, 0.4);
    roofSlopeL.rotation.z = 0.46;
    const roofSlopeR = roofSlopeL.clone();
    roofSlopeR.position.x = w * 0.27;
    roofSlopeR.rotation.z = -0.46;
    cabin.add(roofSlopeL, roofSlopeR);

    // 室内深木内顶板（与双坡屋顶完全同轴同倾角，严丝合缝包裹屋顶）
    const innerCeilingMat = new THREE.MeshStandardMaterial({
      map: logPbr.map,
      normalMap: logPbr.normalMap,
      color: 0x5c3924,
      roughness: 0.9,
    });
    const innerCeilingL = new THREE.Mesh(new THREE.BoxGeometry(w * 0.64, 0.14, d + 0.1), innerCeilingMat);
    innerCeilingL.position.set(-w * 0.26, wallH + 0.95, 0);
    innerCeilingL.rotation.z = 0.46;
    const innerCeilingR = innerCeilingL.clone();
    innerCeilingR.position.x = w * 0.26;
    innerCeilingR.rotation.z = -0.46;
    cabin.add(innerCeilingL, innerCeilingR);

    // 3 根厚重北欧横向木屋梁（仰头质感直接拉满！）
    for (const bz of [-2.4, 0, 2.4]) {
      const tieBeam = new THREE.Mesh(new THREE.BoxGeometry(w - 0.3, 0.24, 0.24), frameMat);
      tieBeam.position.set(0, wallH - 0.08, bz);
      cabin.add(tieBeam);
    }

    // 粗粝毛石 PBR 壁炉 + 铁艺炉栅 + GLSL 真实翻滚火焰 + 实时炉火阴影
    const stonePbr = createStonePBR(2, 2);
    const stoneMat = new THREE.MeshStandardMaterial({
      map: stonePbr.map,
      normalMap: stonePbr.normalMap,
      normalScale: new THREE.Vector2(1.85, 1.85),
      roughnessMap: stonePbr.roughnessMap,
      roughness: 0.92,
    });
    const hearthBase = new THREE.Mesh(new THREE.BoxGeometry(2.8, 2.35, 1.25), stoneMat);
    hearthBase.position.set(0, 1.175, -d * 0.5 + 0.68);
    hearthBase.castShadow = true;
    hearthBase.receiveShadow = true;

    const hearthStep = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.18, 1.65), stoneMat);
    hearthStep.position.set(0, 0.09, -d * 0.5 + 0.88);
    hearthStep.receiveShadow = true;

    const hearthChimney = new THREE.Mesh(new THREE.BoxGeometry(1.65, 3.8, 1.0), stoneMat);
    hearthChimney.position.set(0, 4.1, -d * 0.5 + 0.6);

    const fireboxDark = new THREE.Mesh(
      new THREE.BoxGeometry(1.56, 1.28, 0.22),
      new THREE.MeshBasicMaterial({ color: 0x120704 }),
    );
    fireboxDark.position.set(0, 0.82, -d * 0.5 + 1.22);

    const mantel = new THREE.Mesh(new THREE.BoxGeometry(3.15, 0.22, 1.45), frameMat);
    mantel.position.set(0, 2.4, -d * 0.5 + 0.78);
    mantel.castShadow = true;
    cabin.add(hearthBase, hearthStep, hearthChimney, fireboxDark, mantel);

    // 炉膛铁艺火花栏栅
    const ironMat = new THREE.MeshStandardMaterial({ color: 0x191d24, metalness: 0.8, roughness: 0.38 });
    for (let i = -3; i <= 3; i++) {
      const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.65, 6), ironMat);
      bar.position.set(i * 0.22, 0.5, -d * 0.5 + 1.38);
      cabin.add(bar);
    }

    // 3 只带绒白滚边的圣诞袜
    for (let i = -1; i <= 1; i++) {
      const sock = new THREE.Mesh(
        new THREE.BoxGeometry(0.24, 0.5, 0.13),
        new THREE.MeshStandardMaterial({ color: i === 0 ? 0x1d6844 : 0xb82b2b, roughness: 0.85 }),
      );
      sock.position.set(i * 0.76, 2.02, -d * 0.5 + 1.42);
      const cuff = new THREE.Mesh(
        new THREE.BoxGeometry(0.27, 0.12, 0.15),
        new THREE.MeshStandardMaterial({ color: 0xf4ece2, roughness: 0.9 }),
      );
      cuff.position.set(i * 0.76, 2.26, -d * 0.5 + 1.42);
      cabin.add(sock, cuff);
    }

    // 壁炉旁劈柴柴火筐
    for (let i = 0; i < 6; i++) {
      const firewood = new THREE.Mesh(
        new THREE.CylinderGeometry(0.08, 0.09, 0.65, 8),
        wallMat,
      );
      firewood.rotation.z = Math.PI / 2;
      firewood.position.set(-1.95, 0.2 + Math.floor(i / 3) * 0.15, -d * 0.5 + 1.05 + (i % 3) * 0.17);
      cabin.add(firewood);
    }

    // 壁炉暖光实时阴影点光源（柔和暖橘火光，照出毛石凹凸而不刺眼过曝）
    const cabinFireLight = new THREE.PointLight(0xff8a3c, 16, 17, 1.5);
    cabinFireLight.position.set(0, 1.28, -d * 0.5 + 2.15);
    cabinFireLight.castShadow = true;
    cabinFireLight.shadow.mapSize.set(512, 512);
    cabinFireLight.shadow.bias = -0.002;
    cabin.add(cabinFireLight);
    this.cabinFireLight = cabinFireLight;

    this.addVolumetricFire(cabin, new THREE.Vector3(0, 0.24, -d * 0.5 + 1.3), 1.15, 1.25);
    this.flames.push({
      light: cabinFireLight,
      baseIntensity: 16,
    });

    // 精致圆木茶桌 + 两把实木椅 + 两杯冒袅袅热气的圣诞热可可
    const tableTop = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 0.95, 0.1, 24), frameMat);
    tableTop.position.set(1.85, 0.85, 0.55);
    tableTop.castShadow = true;
    tableTop.receiveShadow = true;
    const tableLeg = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.22, 0.85, 14), frameMat);
    tableLeg.position.set(1.85, 0.42, 0.55);
    tableLeg.castShadow = true;

    const mugMat1 = new THREE.MeshStandardMaterial({ color: 0xc93535, roughness: 0.28, metalness: 0.08 });
    const mugMat2 = new THREE.MeshStandardMaterial({ color: 0xf4ede4, roughness: 0.28, metalness: 0.08 });
    const mug1 = new THREE.Mesh(new THREE.CylinderGeometry(0.095, 0.085, 0.18, 14), mugMat1);
    mug1.position.set(1.62, 0.99, 0.48);
    const mug2 = new THREE.Mesh(new THREE.CylinderGeometry(0.095, 0.085, 0.18, 14), mugMat2);
    mug2.position.set(2.08, 0.99, 0.65);
    cabin.add(tableTop, tableLeg, mug1, mug2);

    // 实木靠背休闲椅
    const chair = new THREE.Group();
    chair.position.set(0.55, 0, 1.3);
    chair.rotation.y = 0.55;
    const seat = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.08, 0.65), frameMat);
    seat.position.y = 0.48;
    seat.castShadow = true;
    const back = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.72, 0.08), frameMat);
    back.position.set(0, 0.85, -0.28);
    back.castShadow = true;
    chair.add(seat, back);
    for (const [lx, lz] of [[-0.28, -0.26], [0.28, -0.26], [-0.28, 0.26], [0.28, 0.26]]) {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.03, 0.48, 8), frameMat);
      leg.position.set(lx, 0.24, lz);
      chair.add(leg);
    }
    cabin.add(chair);

    // 热可可杯口极轻柔淡白热气（低透明度防抢镜）
    const steamOrigin = new THREE.Vector3(cx + 1.85, floorY + 1.12, cz + 0.55);
    const steam = this.createRisingParticles(steamOrigin, 10, 0.65, 0.1, '#d8e8f8');
    (steam.points.material as THREE.PointsMaterial).opacity = 0.24;
    this.steamParticles.push(steam);

    // 室内复古暖光布罩落地灯（温柔暖黄，不过曝）
    const lampStand = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.04, 1.85, 8), ironMat);
    lampStand.position.set(3.2, 0.92, -2.5);
    const lampShade = new THREE.Mesh(
      new THREE.CylinderGeometry(0.22, 0.38, 0.42, 16, 1, true),
      new THREE.MeshStandardMaterial({
        color: 0xffe4b8,
        emissive: new THREE.Color('#ffaf52'),
        emissiveIntensity: 1.15,
        side: THREE.DoubleSide,
        roughness: 0.78,
      }),
    );
    lampShade.position.set(3.2, 1.92, -2.5);
    cabin.add(lampStand, lampShade);

    // 室内角落精致多层次小圣诞树（带发光小灯珠）
    const miniSpruceMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.84 });
    const miniL1 = new THREE.Mesh(createOrganicSpruceLayerGeo(0.75, 1.15, 14, 3, 1.1), miniSpruceMat);
    miniL1.position.set(-3.1, 0.85, -2.5);
    const miniL2 = new THREE.Mesh(createOrganicSpruceLayerGeo(0.54, 1.0, 14, 3, 2.2), miniSpruceMat);
    miniL2.position.set(-3.1, 1.55, -2.5);
    const miniStar = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.16),
      new THREE.MeshStandardMaterial({
        color: 0xfff0a8,
        emissive: new THREE.Color('#ffd366'),
        emissiveIntensity: 3.0,
      }),
    );
    miniStar.position.set(-3.1, 2.18, -2.5);
    cabin.add(miniL1, miniL2, miniStar);

    // 门廊挂灯与温柔光晕
    const porchBulb = new THREE.Mesh(
      new THREE.SphereGeometry(0.16, 10, 10),
      new THREE.MeshStandardMaterial({
        color: 0xffe6ac,
        emissive: new THREE.Color('#ffba52'),
        emissiveIntensity: 3.2,
      }),
    );
    porchBulb.position.set(0, 3.05, d * 0.5 + 1.0);
    cabin.add(porchBulb);

    const porchLightGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.55,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    porchLightGlow.position.set(0, 3.05, d * 0.5 + 1.1);
    porchLightGlow.scale.set(6.4, 6.4, 1);
    cabin.add(porchLightGlow);

    this.group.add(cabin);

    // 碰撞规则：车绕行，人可步入正门
    this.collisions.addBox(cx, cz, w + 1.2, d + 1.4, true, false);
    this.collisions.addBox(cx, cz - d * 0.5, w, 0.6, false, true);
    this.collisions.addBox(cx + w * 0.5, cz, 0.6, d, false, true);
    this.collisions.addBox(cx - w * 0.5, cz, 0.6, d, false, true);
    this.collisions.addBox(cx - w * 0.5 + sideW * 0.5, cz + d * 0.5, sideW, 0.6, false, true);
    this.collisions.addBox(cx + w * 0.5 - sideW * 0.5, cz + d * 0.5, sideW, 0.6, false, true);
    this.collisions.addBox(cx, cz - d * 0.5 + 0.75, 2.8, 1.35, false, true);
  }

  /**
   * 440 棵有机垂枝北欧积雪冷杉林（InstancedMesh + 自然波浪树冠 + 实时大灯投射阴影 + 树底 Contact AO）
   */
  private buildPineForest(): void {
    const net = getRoadNetwork();
    const candidates: { x: number; y: number; z: number; scale: number; rot: number }[] = [];

    let seed = 20261224;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const targetCount = 440;
    let attempts = 0;
    while (candidates.length < targetCount && attempts < 3600) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 24 + Math.pow(rand(), 0.72) * 182;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;

      if (lakeNormalizedDist(x, z) < 1.15) continue;
      if (net.distanceToRoad(x, z) < 8.4) continue;
      if (Math.hypot(x, z - 62) < 35) continue;
      if (Math.hypot(x - 92, z - 10) < 14) continue;
      if (Math.hypot(x - 12, z + 128) < 19) continue;
      if (z > -126 && z < -62 && x > -22 && x < 44) continue; // 雪山观景台全景走廊
      if (Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z) < 15) continue;
      if (Math.hypot(x + 48, z + 12) < 14) continue;

      const y = getTerrainHeight(x, z);
      const scale = 0.74 + rand() * 0.96;
      candidates.push({ x, y, z, scale, rot: rand() * Math.PI * 2 });
    }

    const count = candidates.length;
    const trunkGeo = new THREE.CylinderGeometry(0.22, 0.44, 3.0, 8);
    const layer1Geo = createOrganicSpruceLayerGeo(2.6, 4.4, 15, 3, 1.3);
    const layer2Geo = createOrganicSpruceLayerGeo(2.05, 4.0, 15, 3, 4.1);
    const layer3Geo = createOrganicSpruceLayerGeo(1.42, 3.4, 14, 3, 7.6);
    const shadowPlaneGeo = new THREE.PlaneGeometry(5.6, 5.6);
    shadowPlaneGeo.rotateX(-Math.PI / 2);

    const barkPbr = createWoodPBR(0.45, 1, 2);
    const trunkMat = new THREE.MeshStandardMaterial({
      map: barkPbr.map,
      normalMap: barkPbr.normalMap,
      roughness: 0.95,
    });
    const foliageMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.04,
    });
    const contactMat = new THREE.MeshBasicMaterial({
      map: this.contactShadowTex,
      transparent: true,
      opacity: 0.56,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });

    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, count);
    const layer1 = new THREE.InstancedMesh(layer1Geo, foliageMat, count);
    const layer2 = new THREE.InstancedMesh(layer2Geo, foliageMat, count);
    const layer3 = new THREE.InstancedMesh(layer3Geo, foliageMat, count);
    const shadows = new THREE.InstancedMesh(shadowPlaneGeo, contactMat, count);

    trunks.castShadow = true;
    layer1.castShadow = true;
    layer2.castShadow = true;
    layer1.receiveShadow = true;

    const dummy = new THREE.Object3D();
    for (let i = 0; i < count; i++) {
      const c = candidates[i];
      dummy.rotation.set(0, c.rot, 0);
      dummy.scale.setScalar(c.scale);

      dummy.position.set(c.x, c.y + 1.4 * c.scale, c.z);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);

      dummy.position.set(c.x, c.y + 3.8 * c.scale, c.z);
      dummy.updateMatrix();
      layer1.setMatrixAt(i, dummy.matrix);

      dummy.position.set(c.x, c.y + 6.1 * c.scale, c.z);
      dummy.rotation.y = c.rot + 0.9;
      dummy.updateMatrix();
      layer2.setMatrixAt(i, dummy.matrix);

      dummy.position.set(c.x, c.y + 8.15 * c.scale, c.z);
      dummy.rotation.y = c.rot + 1.8;
      dummy.updateMatrix();
      layer3.setMatrixAt(i, dummy.matrix);

      dummy.position.set(c.x, c.y + 0.08, c.z);
      dummy.rotation.set(0, 0, 0);
      dummy.updateMatrix();
      shadows.setMatrixAt(i, dummy.matrix);

      if (Math.hypot(c.x, c.z) < 168) {
        this.collisions.addCircle(c.x, c.z, 0.72 * c.scale, true, true);
      }
    }

    this.group.add(trunks, layer1, layer2, layer3, shadows);
  }

  private buildLandmarkBeacons(): void {
    const beamGeo = new THREE.CylinderGeometry(0.36, 1.35, 42, 16, 1, true);
    const ringGeo = new THREE.RingGeometry(2.1, 2.75, 32);
    ringGeo.rotateX(-Math.PI / 2);

    for (const def of LANDMARK_DEFS) {
      const y =
        def.id === 'pier'
          ? PIER_BOUNDS.deckY
          : def.id === 'cabin'
            ? getTerrainHeight(def.x, def.z) + CABIN_POS.floorHeightOffset
            : getTerrainHeight(def.x, def.z);

      const beamMat = new THREE.MeshBasicMaterial({
        color: 0xffd786,
        transparent: true,
        opacity: 0.11,
        side: THREE.DoubleSide,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const beam = new THREE.Mesh(beamGeo, beamMat);
      const bx = def.x;
      const bz = def.id === 'cabin' ? def.z + CABIN_POS.depth * 0.5 + 1.8 : def.z;
      beam.position.set(bx, y + 21, bz);
      this.group.add(beam);

      const ringMat = new THREE.MeshBasicMaterial({
        color: 0xffd98a,
        transparent: true,
        opacity: 0.42,
        side: THREE.DoubleSide,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.position.set(bx, y + 0.14, bz);
      this.group.add(ring);

      this.beacons.push({ id: def.id, beam, ring, discovered: false });
    }
  }

  markLandmarkDiscovered(id: string): void {
    const b = this.beacons.find((item) => item.id === id);
    if (!b) return;
    b.discovered = true;
    const beamMat = b.beam.material as THREE.MeshBasicMaterial;
    beamMat.color.set('#6ef2c4');
    beamMat.opacity = 0.04;
    const ringMat = b.ring.material as THREE.MeshBasicMaterial;
    ringMat.color.set('#6ef2c4');
    ringMat.opacity = 0.22;
  }

  triggerCelebration(): void {
    this.celebrationBoost = 24;
  }

  update(dt: number, elapsed: number, playerPos: THREE.Vector3): void {
    this.timeUniform.value = elapsed;

    if (this.celebrationBoost > 0) {
      this.celebrationBoost = Math.max(0, this.celebrationBoost - dt);
    }

    // 圣诞树 HDR 彩灯柔和脉动闪烁
    const speedMul = this.celebrationBoost > 0 ? 3.5 : 1.0;
    for (let i = 0; i < this.treeLights.length; i++) {
      const item = this.treeLights[i];
      const pulse = 0.5 + 0.5 * Math.sin(elapsed * 2.3 * speedMul + item.phase);
      const mat = item.mesh.material as THREE.MeshStandardMaterial;
      mat.emissiveIntensity = 1.2 + pulse * 2.2;
    }
    if (this.treeStar) {
      this.treeStar.rotation.y = elapsed * 0.85;
    }

    // 篝火与壁炉光照脉动 + 上升火星
    for (const f of this.flames) {
      if (f.light && f.baseIntensity) {
        f.light.intensity =
          f.baseIntensity * (0.85 + 0.17 * Math.sin(elapsed * 12.5) + 0.08 * Math.cos(elapsed * 21.3));
      }
      if (f.sparks) {
        const p = f.sparks.positions;
        const count = p.length / 3;
        for (let i = 0; i < count; i++) {
          const idx = i * 3;
          p[idx + 1] += (1.1 + (i % 4) * 0.32) * dt;
          p[idx] += Math.sin(elapsed * 2.6 + i) * 0.35 * dt;
          p[idx + 2] += Math.cos(elapsed * 2.2 + i) * 0.35 * dt;
          if (p[idx + 1] > f.sparks.origin.y + f.sparks.maxRise) {
            p[idx] = f.sparks.origin.x + (Math.random() - 0.5) * 0.85;
            p[idx + 1] = f.sparks.origin.y;
            p[idx + 2] = f.sparks.origin.z + (Math.random() - 0.5) * 0.85;
          }
        }
        f.sparks.points.geometry.attributes.position.needsUpdate = true;
      }
    }

    // 热可可杯袅袅热气
    for (const st of this.steamParticles) {
      const p = st.positions;
      const count = p.length / 3;
      for (let i = 0; i < count; i++) {
        const idx = i * 3;
        p[idx + 1] += 0.24 * dt;
        p[idx] += Math.sin(elapsed * 1.9 + i) * 0.06 * dt;
        if (p[idx + 1] > st.origin.y + 0.85) {
          p[idx] = st.origin.x + (Math.random() - 0.5) * 0.38;
          p[idx + 1] = st.origin.y;
          p[idx + 2] = st.origin.z + (Math.random() - 0.5) * 0.22;
        }
      }
      st.points.geometry.attributes.position.needsUpdate = true;
    }

    // 暖炉木屋自动感应推门
    const doorWorldX = CABIN_POS.x;
    const doorWorldZ = CABIN_POS.z + CABIN_POS.depth * 0.5;
    const distToDoor = Math.hypot(playerPos.x - doorWorldX, playerPos.z - doorWorldZ);
    const targetOpen = distToDoor < 5.0 ? 1 : 0;
    this.cabinDoorOpen = THREE.MathUtils.lerp(this.cabinDoorOpen, targetOpen, dt * 3.8);
    if (this.cabinDoorPivot) {
      this.cabinDoorPivot.rotation.y = -this.cabinDoorOpen * 1.48;
    }

    for (const b of this.beacons) {
      if (!b.discovered) {
        const pulse = 0.08 + 0.05 * Math.sin(elapsed * 2.2);
        (b.beam.material as THREE.MeshBasicMaterial).opacity = pulse;
        const s = 0.92 + 0.14 * Math.sin(elapsed * 2.6);
        b.ring.scale.set(s, s, 1);
      }
    }
  }
}
