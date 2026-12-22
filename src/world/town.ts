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
  createGlowTexture,
  createIceTexture,
  createRoadTexture,
  createSnowTexture,
  createWindowTexture,
  createWoodPlankTexture,
} from './textures';

interface AnimatedFlame {
  meshes: THREE.Mesh[];
  light?: THREE.PointLight;
  baseIntensity?: number;
  sparks?: {
    points: THREE.Points;
    positions: Float32Array;
    origin: THREE.Vector3;
  };
}

interface LandmarkBeacon {
  id: string;
  beam: THREE.Mesh;
  ring: THREE.Mesh;
  discovered: boolean;
}

export class TownWorld {
  group = new THREE.Group();
  collisions = new CollisionWorld();

  private treeLights: { mesh: THREE.Mesh; baseColor: THREE.Color; phase: number }[] = [];
  private treeStar!: THREE.Object3D;
  private flames: AnimatedFlame[] = [];
  private beacons: LandmarkBeacon[] = [];
  private cabinDoorPivot!: THREE.Group;
  private cabinDoorOpen = 0;
  private celebrationBoost = 0;

  private warmGlowTex = createGlowTexture('#ffdf9e', '#ff9633');
  private coldGlowTex = createGlowTexture('#b7f3ff', '#4bc7ff');
  private redGlowTex = createGlowTexture('#ffb0a8', '#ff3b30');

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

  private buildTerrain(): void {
    const segs = 148;
    const geo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, segs, segs);
    geo.rotateX(-Math.PI / 2);

    const pos = geo.attributes.position;
    const colors = new Float32Array(pos.count * 3);

    const lowSnow = new THREE.Color('#86a4c2');
    const midSnow = new THREE.Color('#c7daec');
    const highSnow = new THREE.Color('#dfeefc');
    const peakTint = new THREE.Color('#6684a8');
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

    const mat = new THREE.MeshStandardMaterial({
      map: createSnowTexture(),
      vertexColors: true,
      roughness: 0.92,
      metalness: 0.04,
    });

    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = false;
    this.group.add(mesh);
  }

  private buildFrozenLake(): void {
    const iceGeo = new THREE.CircleGeometry(1, 72);
    iceGeo.rotateX(-Math.PI / 2);
    iceGeo.scale(LAKE_RX * 1.03, 1, LAKE_RZ * 1.03);

    const iceMat = new THREE.MeshStandardMaterial({
      map: createIceTexture(),
      color: 0x7cb8db,
      roughness: 0.14,
      metalness: 0.28,
      emissive: new THREE.Color('#0c273d'),
      emissiveIntensity: 0.45,
    });

    const lake = new THREE.Mesh(iceGeo, iceMat);
    lake.position.set(LAKE_CENTER.x, 0.04, LAKE_CENTER.z);
    this.group.add(lake);
  }

  private createRoadRibbon(
    curve: THREE.CatmullRomCurve3,
    segments: number,
    width: number,
    closed: boolean,
    roadTex: THREE.CanvasTexture,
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

      const ly = getTerrainHeight(lx, lz) + 0.11;
      const ry = getTerrainHeight(rx, rz) + 0.11;

      positions.push(lx, ly, lz, rx, ry, rz);
      uvs.push(0, distAcc / 14, 1, distAcc / 14);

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

    const mat = new THREE.MeshStandardMaterial({
      map: roadTex,
      transparent: true,
      roughness: 0.78,
      metalness: 0.08,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    return new THREE.Mesh(geo, mat);
  }

  private buildRoadsAndLights(): void {
    const net = getRoadNetwork();
    const roadTex = createRoadTexture();

    this.group.add(this.createRoadRibbon(net.mainLoop, 220, 9.4, true, roadTex));
    this.group.add(this.createRoadRibbon(net.summitBranch, 76, 8.2, false, roadTex));
    this.group.add(this.createRoadRibbon(net.cabinSpur, 26, 7.6, false, roadTex));

    // 环湖公路路灯 + 北海道风格反光雪桩
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x222a36, roughness: 0.7 });
    const lampBulbMat = new THREE.MeshBasicMaterial({ color: 0xffe4ad });
    const markerPostMat = new THREE.MeshStandardMaterial({ color: 0xd4dde8, roughness: 0.6 });
    const reflectorMat = new THREE.MeshBasicMaterial({ color: 0xff6b3d });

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

    // 盘山雪路反光红顶雪桩 + 间隔路灯（夜雾中极具公路电影导向感）
    for (let i = 4; i < net.summitSamples.length; i += 5) {
      const s = net.summitSamples[i];
      const nx = -s.tz;
      const nz = s.tx;
      for (const side of [-1, 1]) {
        const px = s.x + nx * 4.7 * side;
        const pz = s.z + nz * 4.7 * side;
        const py = getTerrainHeight(px, pz);
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.09, 1.5, 6), markerPostMat);
        post.position.set(px, py + 0.72, pz);
        this.group.add(post);

        const tip = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.24, 6), reflectorMat);
        tip.position.set(px, py + 1.38, pz);
        this.group.add(tip);
      }

      if (i % 15 === 4) {
        const lx = s.x + nx * 5.2;
        const lz = s.z + nz * 5.2;
        this.addStreetLamp(lx, lz, -nx, -nz, poleMat, lampBulbMat);
      }
    }

    // 东北岸「森林灯串木拱廊隧道段」：9 道跨路圣诞灯串木拱门，开车穿过极其震撼
    const archWoodMat = new THREE.MeshStandardMaterial({ color: 0x3f2a1d, roughness: 0.85 });
    const archLightMat = new THREE.MeshBasicMaterial({ color: 0xffd785 });
    for (let idx = 72; idx <= 104; idx += 4) {
      const s = net.mainLoopSamples[idx % net.mainLoopSamples.length];
      const y = getTerrainHeight(s.x, s.z);
      const arch = new THREE.Group();
      arch.position.set(s.x, y, s.z);
      arch.rotation.y = Math.atan2(s.tx, s.tz);

      const pillarGeo = new THREE.CylinderGeometry(0.24, 0.3, 6.4, 7);
      const pL = new THREE.Mesh(pillarGeo, archWoodMat);
      pL.position.set(-5.3, 3.1, 0);
      const pR = pL.clone();
      pR.position.x = 5.3;

      const beam = new THREE.Mesh(new THREE.BoxGeometry(11.6, 0.35, 0.38), archWoodMat);
      beam.position.set(0, 6.25, 0);
      arch.add(pL, pR, beam);

      // 拱梁下悬挂的一排暖金圣诞灯珠与光晕
      for (let k = -4; k <= 4; k += 2) {
        const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.14, 6, 6), archLightMat);
        bulb.position.set(k * 1.05, 5.95 - Math.abs(k) * 0.04, 0);
        arch.add(bulb);
      }

      const glow = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: this.warmGlowTex,
          transparent: true,
          opacity: 0.72,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      glow.position.set(0, 5.8, 0);
      glow.scale.set(9.5, 4.5, 1);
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
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.14, 5.4, 7), poleMat);
    pole.position.set(x, y + 2.7, z);
    this.group.add(pole);

    const headX = x + armDx * 0.75;
    const headZ = z + armDz * 0.75;
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.1, 0.1), poleMat);
    arm.position.set(x + armDx * 0.38, y + 5.25, z + armDz * 0.38);
    arm.rotation.y = Math.atan2(-armDz, armDx);
    this.group.add(arm);

    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.22, 8, 8), bulbMat);
    bulb.position.set(headX, y + 5.05, headZ);
    this.group.add(bulb);

    const glow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.78,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    glow.position.set(headX, y + 5.0, headZ);
    glow.scale.set(5.2, 5.2, 1);
    this.group.add(glow);
  }

  private buildChristmasSquare(): void {
    const cx = 0;
    const cz = 62;
    const baseY = getTerrainHeight(cx, cz);

    // 广场雪石圆台
    const plaza = new THREE.Mesh(
      new THREE.CylinderGeometry(18.5, 19.5, 0.25, 36),
      new THREE.MeshStandardMaterial({ color: 0x3b495c, roughness: 0.85 }),
    );
    plaza.position.set(cx, baseY + 0.05, cz);
    this.group.add(plaza);

    // 18m 巨型分层圣诞树
    const treeGroup = new THREE.Group();
    treeGroup.position.set(cx, baseY + 0.15, cz);

    const trunk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.95, 1.35, 3.2, 10),
      new THREE.MeshStandardMaterial({ color: 0x3c2516, roughness: 0.9 }),
    );
    trunk.position.y = 1.6;
    treeGroup.add(trunk);

    const leafMat = new THREE.MeshStandardMaterial({ color: 0x103527, roughness: 0.86 });
    const snowCapMat = new THREE.MeshStandardMaterial({ color: 0xd9ecff, roughness: 0.8 });

    const layers = 6;
    for (let i = 0; i < layers; i++) {
      const t = i / (layers - 1);
      const radius = 6.2 - t * 4.4;
      const height = 4.2 - t * 0.9;
      const yPos = 3.8 + i * 2.25;

      const cone = new THREE.Mesh(new THREE.ConeGeometry(radius, height, 14), leafMat);
      cone.position.y = yPos;
      treeGroup.add(cone);

      const snowRim = new THREE.Mesh(new THREE.ConeGeometry(radius * 0.72, height * 0.45, 14), snowCapMat);
      snowRim.position.y = yPos + height * 0.31;
      treeGroup.add(snowRim);
    }

    // 螺旋圣诞彩灯（110 颗动态闪烁暖灯）
    const palette = [
      new THREE.Color('#ffda7a'),
      new THREE.Color('#ff5e5e'),
      new THREE.Color('#63f5b2'),
      new THREE.Color('#80d4ff'),
      new THREE.Color('#ffaa4c'),
    ];
    const bulbGeo = new THREE.SphereGeometry(0.18, 6, 6);
    for (let i = 0; i < 110; i++) {
      const f = i / 110;
      const angle = f * Math.PI * 14;
      const y = 2.6 + f * 13.8;
      const r = (1 - f) * 5.75 + 0.48;
      const col = palette[i % palette.length];
      const mat = new THREE.MeshBasicMaterial({ color: col.clone() });
      const bulb = new THREE.Mesh(bulbGeo, mat);
      bulb.position.set(Math.cos(angle) * r, y, Math.sin(angle) * r);
      treeGroup.add(bulb);
      this.treeLights.push({ mesh: bulb, baseColor: col, phase: i * 0.42 });
    }

    // 树顶发光金星
    const starGroup = new THREE.Group();
    starGroup.position.y = 17.6;
    const starCore = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.95, 0),
      new THREE.MeshBasicMaterial({ color: 0xfff0aa }),
    );
    const starGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    starGlow.scale.set(9.5, 9.5, 1);
    starGroup.add(starCore, starGlow);
    treeGroup.add(starGroup);
    this.treeStar = starGroup;

    // 树下多彩礼物盒
    const giftColors = [0xc93b3b, 0x267054, 0xd4a13c, 0x3b6ca8, 0xa8477e];
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2 + 0.2;
      const dist = 3.2 + (i % 3) * 1.25;
      const w = 0.8 + (i % 3) * 0.35;
      const h = 0.7 + ((i + 1) % 3) * 0.32;
      const gift = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, w),
        new THREE.MeshStandardMaterial({ color: giftColors[i % giftColors.length], roughness: 0.65 }),
      );
      gift.position.set(Math.cos(a) * dist, h * 0.5, Math.sin(a) * dist);
      gift.rotation.y = a;
      treeGroup.add(gift);
    }

    // 广场主暖光点光源（照亮周围积雪与树下礼盒）
    const squareLight = new THREE.PointLight(0xffb866, 28, 48, 1.5);
    squareLight.position.set(0, 8.5, 0);
    treeGroup.add(squareLight);

    this.group.add(treeGroup);
    this.collisions.addCircle(cx, cz, 4.4, true, true);

    // 广场周围 5 栋北欧尖顶暖灯木屋
    const houses = [
      { x: -24, z: 54, rot: 0.55, scale: 1.05 },
      { x: -22, z: 75, rot: -0.65, scale: 0.95 },
      { x: 24, z: 46, rot: -2.4, scale: 1.0 },
      { x: 18, z: 86, rot: -2.75, scale: 1.1 },
      { x: -4, z: 96, rot: 3.1, scale: 0.92 },
    ];
    const windowTex = createWindowTexture();
    const logTex = createWoodPlankTexture(0.95);
    for (const h of houses) {
      this.addNordicHouse(h.x, h.z, h.rot, h.scale, logTex, windowTex);
    }

    // 广场边两个可爱戴红围巾的雪人
    this.addSnowman(9.5, 55.5, -0.5);
    this.addSnowman(-10.5, 58.2, 0.7);
  }

  private addNordicHouse(
    x: number,
    z: number,
    rotY: number,
    scale: number,
    logTex: THREE.CanvasTexture,
    windowTex: THREE.CanvasTexture,
  ): void {
    const y = getTerrainHeight(x, z);
    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.rotation.y = rotY;
    g.scale.setScalar(scale);

    const wallMat = new THREE.MeshStandardMaterial({ map: logTex, roughness: 0.88 });
    const roofSnowMat = new THREE.MeshStandardMaterial({ color: 0xd9ebff, roughness: 0.85 });
    const roofDarkMat = new THREE.MeshStandardMaterial({ color: 0x261d19, roughness: 0.9 });
    const winMat = new THREE.MeshBasicMaterial({ map: windowTex });

    const body = new THREE.Mesh(new THREE.BoxGeometry(7.2, 4.4, 6.0), wallMat);
    body.position.y = 2.2;
    g.add(body);

    // 尖顶人字屋顶 + 厚积雪层
    const roof = new THREE.Mesh(new THREE.ConeGeometry(5.6, 3.4, 4), roofDarkMat);
    roof.position.y = 6.0;
    roof.rotation.y = Math.PI / 4;
    g.add(roof);

    const roofSnow = new THREE.Mesh(new THREE.ConeGeometry(5.45, 3.1, 4), roofSnowMat);
    roofSnow.position.y = 6.26;
    roofSnow.rotation.y = Math.PI / 4;
    g.add(roofSnow);

    // 石砌烟囱
    const chimney = new THREE.Mesh(
      new THREE.BoxGeometry(0.95, 2.4, 0.95),
      new THREE.MeshStandardMaterial({ color: 0x4b4e57, roughness: 0.95 }),
    );
    chimney.position.set(1.8, 6.8, -1.0);
    g.add(chimney);

    // 暖光格子窗（前后左右）
    const winGeo = new THREE.PlaneGeometry(1.45, 1.45);
    const placements: [number, number, number, number][] = [
      [-1.7, 2.4, 3.04, 0],
      [1.7, 2.4, 3.04, 0],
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

    // 门廊暖灯与光晕
    const door = new THREE.Mesh(
      new THREE.BoxGeometry(1.3, 2.5, 0.15),
      new THREE.MeshStandardMaterial({ color: 0x4b2616, roughness: 0.8 }),
    );
    door.position.set(0, 1.25, 3.02);
    g.add(door);

    const porchGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.82,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    porchGlow.position.set(0, 3.1, 3.5);
    porchGlow.scale.set(5.6, 5.6, 1);
    g.add(porchGlow);

    this.group.add(g);
    this.collisions.addCircle(x, z, 4.9 * scale, true, true);
  }

  private addSnowman(x: number, z: number, rotY: number): void {
    const y = getTerrainHeight(x, z);
    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.rotation.y = rotY;
    const snowMat = new THREE.MeshStandardMaterial({ color: 0xe3f1ff, roughness: 0.8 });
    const b1 = new THREE.Mesh(new THREE.SphereGeometry(0.75, 12, 10), snowMat);
    b1.position.y = 0.65;
    const b2 = new THREE.Mesh(new THREE.SphereGeometry(0.54, 12, 10), snowMat);
    b2.position.y = 1.6;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.38, 12, 10), snowMat);
    head.position.y = 2.3;
    const scarf = new THREE.Mesh(
      new THREE.TorusGeometry(0.36, 0.1, 8, 16),
      new THREE.MeshStandardMaterial({ color: 0xc93535, roughness: 0.8 }),
    );
    scarf.rotation.x = Math.PI / 2;
    scarf.position.y = 1.98;
    const nose = new THREE.Mesh(
      new THREE.ConeGeometry(0.08, 0.38, 8),
      new THREE.MeshStandardMaterial({ color: 0xf27d29 }),
    );
    nose.rotation.x = Math.PI / 2;
    nose.position.set(0, 2.3, 0.45);
    g.add(b1, b2, head, scarf, nose);
    this.group.add(g);
    this.collisions.addCircle(x, z, 0.9, true, true);
  }

  private buildCampfireSite(): void {
    const cx = 92;
    const cz = 10;
    const baseY = getTerrainHeight(cx, cz);

    // 篝火石圈与木柴
    const fireGroup = new THREE.Group();
    fireGroup.position.set(cx, baseY, cz);

    const stoneMat = new THREE.MeshStandardMaterial({ color: 0x454d59, roughness: 0.95 });
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      const stone = new THREE.Mesh(new THREE.DodecahedronGeometry(0.35), stoneMat);
      stone.position.set(Math.cos(a) * 1.15, 0.22, Math.sin(a) * 1.15);
      fireGroup.add(stone);
    }

    const logMat = new THREE.MeshStandardMaterial({ color: 0x3b2314, roughness: 0.9 });
    for (let i = 0; i < 4; i++) {
      const log = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.16, 1.7, 7), logMat);
      log.position.y = 0.35;
      log.rotation.z = Math.PI / 2.6;
      log.rotation.y = (i / 4) * Math.PI;
      fireGroup.add(log);
    }

    const fireLight = new THREE.PointLight(0xff7f32, 24, 30, 1.5);
    fireLight.position.set(0, 1.8, 0);
    fireGroup.add(fireLight);

    const flameMeshes = this.createFlameMeshes(fireGroup, new THREE.Vector3(0, 0.6, 0), 1.0);
    const sparks = this.createRisingSparks(new THREE.Vector3(cx, baseY + 0.8, cz), 36);
    this.flames.push({
      meshes: flameMeshes,
      light: fireLight,
      baseIntensity: 24,
      sparks,
    });

    // 围炉原木长凳
    for (let i = 0; i < 3; i++) {
      const a = i * 2.1 + 0.5;
      const bench = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 2.8, 8), logMat);
      bench.rotation.z = Math.PI / 2;
      bench.rotation.y = a + Math.PI / 2;
      bench.position.set(Math.cos(a) * 4.2, 0.34, Math.sin(a) * 4.2);
      fireGroup.add(bench);
    }

    this.group.add(fireGroup);
    this.collisions.addCircle(cx, cz, 1.5, true, true);

    // 两顶透着琥珀暖光的雪地露营帐篷
    const tents = [
      { x: cx + 7.5, z: cz - 5.2, rot: -2.2 },
      { x: cx + 5.8, z: cz + 7.8, rot: 2.3 },
    ];
    const tentMat = new THREE.MeshStandardMaterial({
      color: 0xd98a4e,
      emissive: new THREE.Color('#ff8e38'),
      emissiveIntensity: 0.45,
      roughness: 0.85,
    });
    for (const t of tents) {
      const ty = getTerrainHeight(t.x, t.z);
      const tent = new THREE.Mesh(new THREE.ConeGeometry(2.8, 3.1, 4), tentMat);
      tent.position.set(t.x, ty + 1.55, t.z);
      tent.rotation.y = t.rot;
      this.group.add(tent);
      this.collisions.addCircle(t.x, t.z, 2.7, true, true);
    }
  }

  private createFlameMeshes(parent: THREE.Object3D, pos: THREE.Vector3, scale: number): THREE.Mesh[] {
    const meshes: THREE.Mesh[] = [];
    const specs = [
      { r: 0.52, h: 1.5, col: 0xff621a, y: 0.45 },
      { r: 0.36, h: 1.2, col: 0xffa726, y: 0.55 },
      { r: 0.22, h: 0.85, col: 0xfff0a0, y: 0.45 },
    ];
    for (const sp of specs) {
      const m = new THREE.Mesh(
        new THREE.ConeGeometry(sp.r * scale, sp.h * scale, 7),
        new THREE.MeshBasicMaterial({ color: sp.col, transparent: true, opacity: 0.9 }),
      );
      m.position.set(pos.x, pos.y + sp.y * scale, pos.z);
      parent.add(m);
      meshes.push(m);
    }

    const glow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.78,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    glow.position.set(pos.x, pos.y + 0.9 * scale, pos.z);
    glow.scale.set(5.2 * scale, 5.2 * scale, 1);
    parent.add(glow);

    return meshes;
  }

  private createRisingSparks(origin: THREE.Vector3, count: number) {
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = origin.x + (Math.random() - 0.5) * 1.1;
      positions[i * 3 + 1] = origin.y + Math.random() * 4.5;
      positions[i * 3 + 2] = origin.z + (Math.random() - 0.5) * 1.1;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      size: 0.26,
      map: this.warmGlowTex,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const points = new THREE.Points(geo, mat);
    this.group.add(points);
    return { points, positions, origin };
  }

  private buildLakePier(): void {
    const woodTex = createWoodPlankTexture(0.82);
    woodTex.repeat.set(6, 1.5);
    const deckMat = new THREE.MeshStandardMaterial({ map: woodTex, roughness: 0.85 });
    const postMat = new THREE.MeshStandardMaterial({ color: 0x35251a, roughness: 0.9 });

    const len = PIER_BOUNDS.maxX - PIER_BOUNDS.minX;
    const cx = (PIER_BOUNDS.minX + PIER_BOUNDS.maxX) * 0.5;
    const deck = new THREE.Mesh(
      new THREE.BoxGeometry(len, 0.24, PIER_BOUNDS.halfWidth * 2),
      deckMat,
    );
    deck.position.set(cx, PIER_BOUNDS.deckY - 0.12, PIER_BOUNDS.centerZ);
    this.group.add(deck);

    // 栈桥灯柱与温暖风灯（两侧）
    for (let x = PIER_BOUNDS.minX + 3; x <= PIER_BOUNDS.maxX - 1; x += 6.5) {
      for (const side of [-1, 1]) {
        const z = PIER_BOUNDS.centerZ + side * (PIER_BOUNDS.halfWidth - 0.22);
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.22, 1.9, 0.22), postMat);
        post.position.set(x, PIER_BOUNDS.deckY + 0.45, z);
        this.group.add(post);

        const lantern = new THREE.Mesh(
          new THREE.BoxGeometry(0.28, 0.36, 0.28),
          new THREE.MeshBasicMaterial({ color: 0xffdf99 }),
        );
        lantern.position.set(x, PIER_BOUNDS.deckY + 1.55, z);
        this.group.add(lantern);

        const glow = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: this.warmGlowTex,
            transparent: true,
            opacity: 0.72,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          }),
        );
        glow.position.set(x, PIER_BOUNDS.deckY + 1.55, z);
        glow.scale.set(3.4, 3.4, 1);
        this.group.add(glow);
      }
    }

    // 尽头观景木长椅
    const bench = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.52, 2.3), postMat);
    bench.position.set(PIER_BOUNDS.maxX - 1.3, PIER_BOUNDS.deckY + 0.26, PIER_BOUNDS.centerZ);
    this.group.add(bench);

    // 阻止车辆直接碾上狭窄木栈桥（行人可自由走上栈桥）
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

    const woodTex = createWoodPlankTexture(0.9);
    woodTex.repeat.set(3, 3);
    const deckMat = new THREE.MeshStandardMaterial({ map: woodTex, roughness: 0.85 });
    const railMat = new THREE.MeshStandardMaterial({ color: 0x3b271a, roughness: 0.9 });

    // 朝向冰湖与圣诞广场的观景木平台（位于南缘）
    const deck = new THREE.Mesh(new THREE.BoxGeometry(15, 0.4, 7.5), deckMat);
    deck.position.set(sx, baseY + 0.16, sz + 6.8);
    this.group.add(deck);

    // 南侧观景木护栏与暖灯串
    const rail = new THREE.Mesh(new THREE.BoxGeometry(15, 0.14, 0.16), railMat);
    rail.position.set(sx, baseY + 1.35, sz + 10.4);
    this.group.add(rail);

    for (let i = -3; i <= 3; i++) {
      const px = sx + i * 2.3;
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.3, 0.18), railMat);
      post.position.set(px, baseY + 0.72, sz + 10.4);
      this.group.add(post);

      const bulb = new THREE.Mesh(
        new THREE.SphereGeometry(0.12, 6, 6),
        new THREE.MeshBasicMaterial({ color: 0xffe2a2 }),
      );
      bulb.position.set(px, baseY + 1.52, sz + 10.4);
      this.group.add(bulb);
    }

    // 观景望远镜与山顶发光小圣诞树
    const scopeStand = new THREE.Mesh(
      new THREE.CylinderGeometry(0.08, 0.14, 1.4, 8),
      new THREE.MeshStandardMaterial({ color: 0x2f3b4c, metalness: 0.5, roughness: 0.4 }),
    );
    scopeStand.position.set(sx - 2.4, baseY + 0.95, sz + 9.4);
    const scopeTube = new THREE.Mesh(
      new THREE.CylinderGeometry(0.12, 0.16, 0.9, 8),
      new THREE.MeshStandardMaterial({ color: 0xb78b46, metalness: 0.6, roughness: 0.35 }),
    );
    scopeTube.rotation.x = Math.PI / 2 + 0.2;
    scopeTube.position.set(sx - 2.4, baseY + 1.72, sz + 9.5);
    this.group.add(scopeStand, scopeTube);

    const glow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.72,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    glow.position.set(sx, baseY + 3.2, sz + 8.5);
    glow.scale.set(11, 6, 1);
    this.group.add(glow);

    // 阻止车冲下观景台护栏
    this.collisions.addBox(sx, sz + 10.6, 16, 1.2, true, true);
  }

  /**
   * V2 亮点：真正可推门步入的森林暖炉木屋！
   * 室内有石砌壁炉、跳动炉火、落地全景雪景窗、圣诞袜与热可可木桌
   */
  private buildWalkInCabin(): void {
    const cx = CABIN_POS.x;
    const cz = CABIN_POS.z;
    const w = CABIN_POS.width;
    const d = CABIN_POS.depth;
    const baseY = getTerrainHeight(cx, cz);
    const floorY = baseY + CABIN_POS.floorHeightOffset;
    const wallH = 3.6;

    const cabin = new THREE.Group();
    cabin.position.set(cx, floorY, cz);

    const logTex = createWoodPlankTexture(1.0);
    const wallMat = new THREE.MeshStandardMaterial({ map: logTex, roughness: 0.85 });
    const floorTex = createWoodPlankTexture(1.15);
    floorTex.repeat.set(3, 3);
    const floorMat = new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.78 });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0x9ec8e8,
      transparent: true,
      opacity: 0.22,
      roughness: 0.1,
      metalness: 0.1,
      side: THREE.DoubleSide,
    });
    const frameMat = new THREE.MeshStandardMaterial({ color: 0x2f1d14, roughness: 0.85 });

    // 室内木地板 + 南侧门廊
    const floor = new THREE.Mesh(new THREE.BoxGeometry(w, 0.36, d), floorMat);
    floor.position.y = -0.18;
    cabin.add(floor);

    const porch = new THREE.Mesh(new THREE.BoxGeometry(4.6, 0.32, 2.2), floorMat);
    porch.position.set(0, -0.2, d * 0.5 + 1.05);
    cabin.add(porch);

    // 温暖深红圣诞地毯
    const rug = new THREE.Mesh(
      new THREE.PlaneGeometry(4.2, 3.2),
      new THREE.MeshStandardMaterial({ color: 0x7c2529, roughness: 0.95 }),
    );
    rug.rotation.x = -Math.PI / 2;
    rug.position.set(0, 0.02, -0.3);
    cabin.add(rug);

    // 1) 北侧墙（背墙，安放石砌壁炉 + 两侧小窗）
    const backWall = new THREE.Mesh(new THREE.BoxGeometry(w, wallH, 0.34), wallMat);
    backWall.position.set(0, wallH * 0.5, -d * 0.5);
    cabin.add(backWall);

    // 2) 东侧全景玻璃落地窗墙（面向冰湖和极光！）
    const eastLower = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.9, d), wallMat);
    eastLower.position.set(w * 0.5, 0.45, 0);
    const eastUpper = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.65, d), wallMat);
    eastUpper.position.set(w * 0.5, wallH - 0.325, 0);
    const eastGlass = new THREE.Mesh(new THREE.PlaneGeometry(d - 1.2, 2.1), glassMat);
    eastGlass.position.set(w * 0.5, 1.95, 0);
    eastGlass.rotation.y = Math.PI / 2;
    cabin.add(eastLower, eastUpper, eastGlass);

    // 东窗立柱框
    for (const wz of [-d * 0.5 + 0.3, -1.3, 1.3, d * 0.5 - 0.3]) {
      const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.36, wallH, 0.24), frameMat);
      mullion.position.set(w * 0.5, wallH * 0.5, wz);
      cabin.add(mullion);
    }

    // 3) 西侧玻璃窗墙（看松林飞雪）
    const westLower = eastLower.clone();
    westLower.position.x = -w * 0.5;
    const westUpper = eastUpper.clone();
    westUpper.position.x = -w * 0.5;
    const westGlass = eastGlass.clone();
    westGlass.position.x = -w * 0.5;
    cabin.add(westLower, westUpper, westGlass);
    for (const wz of [-d * 0.5 + 0.3, 0, d * 0.5 - 0.3]) {
      const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.36, wallH, 0.24), frameMat);
      mullion.position.set(-w * 0.5, wallH * 0.5, wz);
      cabin.add(mullion);
    }

    // 4) 南侧前墙（中间留宽 2.7m 门洞 + 自动推开木门）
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

    // 可旋转推开的木门
    this.cabinDoorPivot = new THREE.Group();
    this.cabinDoorPivot.position.set(-CABIN_POS.doorHalfWidth + 0.08, 0, d * 0.5);
    const doorW = CABIN_POS.doorHalfWidth * 2 - 0.16;
    const doorMesh = new THREE.Mesh(
      new THREE.BoxGeometry(doorW, wallH - 0.95, 0.14),
      new THREE.MeshStandardMaterial({ color: 0x562d1b, roughness: 0.8 }),
    );
    doorMesh.position.set(doorW * 0.5, (wallH - 0.95) * 0.5, 0);
    // 门上小圣诞花环
    const wreath = new THREE.Mesh(
      new THREE.TorusGeometry(0.34, 0.09, 8, 16),
      new THREE.MeshStandardMaterial({ color: 0x1a5c3a, roughness: 0.8 }),
    );
    wreath.position.set(doorW * 0.5, 1.75, 0.1);
    this.cabinDoorPivot.add(doorMesh, wreath);
    cabin.add(this.cabinDoorPivot);

    // 双坡屋顶 + 室内深木天花与南北封口三角山墙（严丝合缝无漏光）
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
      new THREE.MeshStandardMaterial({ color: 0xd8ecff, roughness: 0.84 }),
    );
    roofSlopeL.position.set(-w * 0.27, wallH + 1.12, 0.4);
    roofSlopeL.rotation.z = 0.46;
    const roofSlopeR = roofSlopeL.clone();
    roofSlopeR.position.x = w * 0.27;
    roofSlopeR.rotation.z = -0.46;
    cabin.add(roofSlopeL, roofSlopeR);

    // 室内木质内顶板（避免仰头看到冰冷白色屋顶底面，增强温暖木屋包裹感）
    const innerCeilingL = new THREE.Mesh(
      new THREE.PlaneGeometry(w * 0.64, d + 0.2),
      new THREE.MeshStandardMaterial({ color: 0x3b2416, roughness: 0.9, side: THREE.DoubleSide }),
    );
    innerCeilingL.rotation.x = Math.PI / 2;
    innerCeilingL.rotation.y = -0.46;
    innerCeilingL.position.set(-w * 0.26, wallH + 0.96, 0);
    const innerCeilingR = innerCeilingL.clone();
    innerCeilingR.rotation.y = 0.46;
    innerCeilingR.position.x = w * 0.26;
    cabin.add(innerCeilingL, innerCeilingR);

    // 室内北墙石砌壁炉 + 跳跃炉火 + 圣诞袜
    const stoneMat = new THREE.MeshStandardMaterial({ color: 0x525660, roughness: 0.94 });
    const hearthBase = new THREE.Mesh(new THREE.BoxGeometry(2.6, 2.3, 1.15), stoneMat);
    hearthBase.position.set(0, 1.15, -d * 0.5 + 0.65);
    const hearthChimney = new THREE.Mesh(new THREE.BoxGeometry(1.5, 3.8, 0.95), stoneMat);
    hearthChimney.position.set(0, 4.1, -d * 0.5 + 0.6);
    const fireboxDark = new THREE.Mesh(
      new THREE.BoxGeometry(1.45, 1.25, 0.2),
      new THREE.MeshBasicMaterial({ color: 0x1c0d07 }),
    );
    fireboxDark.position.set(0, 0.8, -d * 0.5 + 1.15);
    const mantel = new THREE.Mesh(new THREE.BoxGeometry(2.9, 0.18, 1.35), frameMat);
    mantel.position.set(0, 2.35, -d * 0.5 + 0.72);
    cabin.add(hearthBase, hearthChimney, fireboxDark, mantel);

    // 挂在壁炉台上的 3 只红白圣诞袜
    for (let i = -1; i <= 1; i++) {
      const sock = new THREE.Mesh(
        new THREE.BoxGeometry(0.24, 0.52, 0.14),
        new THREE.MeshStandardMaterial({ color: i === 0 ? 0x26754f : 0xc93535 }),
      );
      sock.position.set(i * 0.72, 2.0, -d * 0.5 + 1.32);
      cabin.add(sock);
    }

    // 壁炉暖光点光源与 3D 跳动火焰
    const cabinFireLight = new THREE.PointLight(0xff8e3c, 22, 18, 1.4);
    cabinFireLight.position.set(0, 1.45, -d * 0.5 + 1.9);
    cabin.add(cabinFireLight);

    const hearthFlames = this.createFlameMeshes(
      cabin,
      new THREE.Vector3(0, 0.3, -d * 0.5 + 1.25),
      0.62,
    );
    this.flames.push({
      meshes: hearthFlames,
      light: cabinFireLight,
      baseIntensity: 22,
    });

    // 室内小圆木桌 + 两杯圣诞热可可
    const tableTop = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.9, 0.1, 16), frameMat);
    tableTop.position.set(1.85, 0.85, 0.5);
    const tableLeg = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.2, 0.85, 10), frameMat);
    tableLeg.position.set(1.85, 0.42, 0.5);
    const mugMat = new THREE.MeshStandardMaterial({ color: 0xe84a4a, roughness: 0.5 });
    const mug1 = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.09, 0.18, 10), mugMat);
    mug1.position.set(1.65, 0.99, 0.45);
    const mug2 = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.09, 0.18, 10), new THREE.MeshStandardMaterial({ color: 0xf4ede4 }));
    mug2.position.set(2.08, 0.99, 0.62);
    cabin.add(tableTop, tableLeg, mug1, mug2);

    // 室内角落迷你发光圣诞树
    const miniTree = new THREE.Mesh(
      new THREE.ConeGeometry(0.72, 2.1, 10),
      new THREE.MeshStandardMaterial({ color: 0x164a34, roughness: 0.85 }),
    );
    miniTree.position.set(-3.1, 1.2, -2.5);
    const miniStar = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.18),
      new THREE.MeshBasicMaterial({ color: 0xffe48f }),
    );
    miniStar.position.set(-3.1, 2.35, -2.5);
    cabin.add(miniTree, miniStar);

    // 门廊挂灯与远距温柔光晕（让玩家在夜雾公路上远远就看见这座暖灯小屋）
    const porchLightGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: this.warmGlowTex,
        transparent: true,
        opacity: 0.9,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    porchLightGlow.position.set(0, 3.1, d * 0.5 + 1.1);
    porchLightGlow.scale.set(7.5, 7.5, 1);
    cabin.add(porchLightGlow);

    this.group.add(cabin);

    // 碰撞规则：
    // 1) 车辆不能开进小屋（完整外框）
    this.collisions.addBox(cx, cz, w + 1.2, d + 1.4, true, false);
    // 2) 步行者：北/东/西实墙 + 南墙左右两段，中间留出可推门走入的通道！
    this.collisions.addBox(cx, cz - d * 0.5, w, 0.6, false, true);
    this.collisions.addBox(cx + w * 0.5, cz, 0.6, d, false, true);
    this.collisions.addBox(cx - w * 0.5, cz, 0.6, d, false, true);
    this.collisions.addBox(cx - w * 0.5 + sideW * 0.5, cz + d * 0.5, sideW, 0.6, false, true);
    this.collisions.addBox(cx + w * 0.5 - sideW * 0.5, cz + d * 0.5, sideW, 0.6, false, true);
    // 室内壁炉碰撞
    this.collisions.addBox(cx, cz - d * 0.5 + 0.7, 2.6, 1.2, false, true);
  }

  private buildPineForest(): void {
    const net = getRoadNetwork();
    const candidates: { x: number; y: number; z: number; scale: number; rot: number }[] = [];

    // 确定性伪随机生成，每次进入森林布局一致美观
    let seed = 20261224;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    const targetCount = 460;
    let attempts = 0;
    while (candidates.length < targetCount && attempts < 3600) {
      attempts++;
      const angle = rand() * Math.PI * 2;
      const dist = 24 + Math.pow(rand(), 0.72) * 182;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;

      // 避开冰湖与湖岸近滩
      if (lakeNormalizedDist(x, z) < 1.15) continue;
      // 避开公路
      if (net.distanceToRoad(x, z) < 8.4) continue;
      // 避开 5 大地标开阔地
      if (Math.hypot(x, z - 62) < 35) continue; // 广场
      if (Math.hypot(x - 92, z - 10) < 14) continue; // 篝火营地
      if (Math.hypot(x - 12, z + 128) < 19) continue; // 山顶观景台
      // 清出雪山观景台正南向全景视野走廊（直望冰湖、灯廊与圣诞树广场）
      if (z > -126 && z < -62 && x > -22 && x < 44) continue;
      if (Math.hypot(x - CABIN_POS.x, z - CABIN_POS.z) < 15) continue; // 暖炉小屋
      if (Math.hypot(x + 48, z + 12) < 14) continue; // 栈桥岸边

      const y = getTerrainHeight(x, z);
      const scale = 0.72 + rand() * 0.95;
      candidates.push({ x, y, z, scale, rot: rand() * Math.PI * 2 });
    }

    const count = candidates.length;
    const trunkGeo = new THREE.CylinderGeometry(0.24, 0.42, 2.8, 6);
    const lowerConeGeo = new THREE.ConeGeometry(2.35, 5.2, 7);
    const upperConeGeo = new THREE.ConeGeometry(1.7, 4.4, 7);
    const snowCapGeo = new THREE.ConeGeometry(1.48, 2.2, 7);

    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x2d1e14, roughness: 0.95 });
    const pineMat = new THREE.MeshStandardMaterial({ color: 0x0d2820, roughness: 0.9 });
    const snowMat = new THREE.MeshStandardMaterial({ color: 0xcbe0f5, roughness: 0.86 });

    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, count);
    const lowers = new THREE.InstancedMesh(lowerConeGeo, pineMat, count);
    const uppers = new THREE.InstancedMesh(upperConeGeo, pineMat, count);
    const snowCaps = new THREE.InstancedMesh(snowCapGeo, snowMat, count);

    const dummy = new THREE.Object3D();
    for (let i = 0; i < count; i++) {
      const c = candidates[i];
      dummy.rotation.set(0, c.rot, 0);
      dummy.scale.setScalar(c.scale);

      dummy.position.set(c.x, c.y + 1.3 * c.scale, c.z);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);

      dummy.position.set(c.x, c.y + 4.3 * c.scale, c.z);
      dummy.updateMatrix();
      lowers.setMatrixAt(i, dummy.matrix);

      dummy.position.set(c.x, c.y + 7.2 * c.scale, c.z);
      dummy.updateMatrix();
      uppers.setMatrixAt(i, dummy.matrix);

      dummy.position.set(c.x, c.y + 8.45 * c.scale, c.z);
      dummy.updateMatrix();
      snowCaps.setMatrixAt(i, dummy.matrix);

      // 仅对可行驶范围内的树注册柔和树干碰撞
      if (Math.hypot(c.x, c.z) < 168) {
        this.collisions.addCircle(c.x, c.z, 0.72 * c.scale, true, true);
      }
    }

    this.group.add(trunks, lowers, uppers, snowCaps);
  }

  private buildLandmarkBeacons(): void {
    const beamGeo = new THREE.CylinderGeometry(0.45, 1.5, 42, 16, 1, true);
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
        opacity: 0.14,
        side: THREE.DoubleSide,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const beam = new THREE.Mesh(beamGeo, beamMat);
      // 小屋光柱放门廊前一点，方便开车从远方辨认
      const bx = def.x;
      const bz = def.id === 'cabin' ? def.z + CABIN_POS.depth * 0.5 + 1.8 : def.z;
      beam.position.set(bx, y + 21, bz);
      this.group.add(beam);

      const ringMat = new THREE.MeshBasicMaterial({
        color: 0xffd98a,
        transparent: true,
        opacity: 0.45,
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
    beamMat.opacity = 0.05;
    const ringMat = b.ring.material as THREE.MeshBasicMaterial;
    ringMat.color.set('#6ef2c4');
    ringMat.opacity = 0.25;
  }

  triggerCelebration(): void {
    this.celebrationBoost = 24;
  }

  update(dt: number, elapsed: number, playerPos: THREE.Vector3): void {
    if (this.celebrationBoost > 0) {
      this.celebrationBoost = Math.max(0, this.celebrationBoost - dt);
    }

    // 圣诞树彩灯温柔呼吸闪烁 + 顶星旋转
    const speedMul = this.celebrationBoost > 0 ? 3.5 : 1.0;
    for (let i = 0; i < this.treeLights.length; i++) {
      const item = this.treeLights[i];
      const pulse = 0.55 + 0.45 * Math.sin(elapsed * 2.4 * speedMul + item.phase);
      const mat = item.mesh.material as THREE.MeshBasicMaterial;
      mat.color.copy(item.baseColor).multiplyScalar(0.55 + pulse * 0.75);
    }
    if (this.treeStar) {
      this.treeStar.rotation.y = elapsed * 0.85;
    }

    // 篝火与壁炉火焰动态摇曳 + 火星飘升
    for (const f of this.flames) {
      for (let i = 0; i < f.meshes.length; i++) {
        const m = f.meshes[i];
        const flick = 0.85 + 0.28 * Math.sin(elapsed * (9 + i * 3.1) + i * 1.7);
        m.scale.set(0.92 + 0.14 * Math.cos(elapsed * 11 + i), flick, 0.92 + 0.14 * Math.sin(elapsed * 10 + i));
      }
      if (f.light && f.baseIntensity) {
        f.light.intensity = f.baseIntensity * (0.86 + 0.18 * Math.sin(elapsed * 13.5) + 0.08 * Math.cos(elapsed * 23));
      }
      if (f.sparks) {
        const p = f.sparks.positions;
        const count = p.length / 3;
        for (let i = 0; i < count; i++) {
          const idx = i * 3;
          p[idx + 1] += (1.1 + (i % 4) * 0.35) * dt;
          p[idx] += Math.sin(elapsed * 2.5 + i) * 0.35 * dt;
          p[idx + 2] += Math.cos(elapsed * 2.2 + i) * 0.35 * dt;
          if (p[idx + 1] > f.sparks.origin.y + 5.2) {
            p[idx] = f.sparks.origin.x + (Math.random() - 0.5) * 0.9;
            p[idx + 1] = f.sparks.origin.y;
            p[idx + 2] = f.sparks.origin.z + (Math.random() - 0.5) * 0.9;
          }
        }
        f.sparks.points.geometry.attributes.position.needsUpdate = true;
      }
    }

    // 暖炉木屋自动感应推门（靠近木门 4.8m 时自动优雅推开）
    const doorWorldX = CABIN_POS.x;
    const doorWorldZ = CABIN_POS.z + CABIN_POS.depth * 0.5;
    const distToDoor = Math.hypot(playerPos.x - doorWorldX, playerPos.z - doorWorldZ);
    const targetOpen = distToDoor < 5.0 ? 1 : 0;
    this.cabinDoorOpen = THREE.MathUtils.lerp(this.cabinDoorOpen, targetOpen, dt * 3.8);
    if (this.cabinDoorPivot) {
      this.cabinDoorPivot.rotation.y = -this.cabinDoorOpen * 1.48;
    }

    // 打卡点光柱呼吸动画
    for (const b of this.beacons) {
      if (!b.discovered) {
        const pulse = 0.1 + 0.06 * Math.sin(elapsed * 2.2);
        (b.beam.material as THREE.MeshBasicMaterial).opacity = pulse;
        const s = 0.92 + 0.14 * Math.sin(elapsed * 2.6);
        b.ring.scale.set(s, s, 1);
      }
    }
  }
}
