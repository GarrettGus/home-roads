import * as THREE from 'three';
import { CameraMode, Route, TimeOfDayPreset, WeatherPreset } from '../../types';
import { CinematicAssets } from './assets';
import { batchStatic } from './batch';
import { clamp, lerp, seededRandom } from './field';
import { cinematize, createCineUniforms } from './glsl';
import { Meadow } from './grass';
import { RoadStation, createGroundMaterial, createRoadMesh, createSunBlockTarget, createTerrainMeshes, renderSunBlock } from './ground';
import { WORLD_LOOKS, tintVector } from './looks';
import { createRockTexture, createSurfaceNoise, createWaterNormals } from './noise';
import { CinematicPost } from './post';
import { CinematicRider } from './rider';
import { CinematicSky, SkyLook, lookFor } from './sky';
import {
  PlainPalette, buildArchBridge, buildBalloon, buildChapel, buildFlock, buildHouse, buildLighthouse, buildParapets, buildSailboat,
  buildViaduct, buildWaterfall, createPlainMaterial, createStoneMaterial, rockArchGeometry, stackGeometry, traceStream,
} from './structures';
import { inSlices, nextTask } from './slices';
import { CinematicForest } from './trees';
import { CinematicWater } from './water';

export interface CinematicQuality {
  skyWidth: number;
  /** Render scale on top of CSS pixels. */
  scale: number;
  samples: number;
  shadow: number;
  grass: number;
  /** Adjust `scale` to hold a smooth frame rate. */
  adaptive: boolean;
}

export const defaultQuality = (): CinematicQuality => ({
  skyWidth: 4096,
  scale: Math.min(window.devicePixelRatio || 1, 1.5),
  samples: 4,
  shadow: 2048,
  grass: 1,
  adaptive: true,
});

export interface CinematicFrame {
  dt: number;
  /** A paused scene ticking over slowly; says nothing about the speed of the GPU. */
  idle: boolean;
  distanceM: number;
  speedMps: number;
  cadenceRpm: number;
  ghostDistanceM: number | null;
  cameraMode: CameraMode;
  /** Distance of the preview flight, or null while riding. */
  flyDistanceM: number | null;
}

/** The part of three's WebGLProgram that its types leave out. */
interface Program { isReady(): boolean; getUniforms(): unknown; getAttributes(): unknown }
interface PathPose { x: number; y: number; z: number; fx: number; fz: number; grade: number }

/** One invented place: land, sky, water, plants, buildings, riders and the camera that films them. */
export class CinematicWorld {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(50, 1.7, 0.6, 42000);
  private u = createCineUniforms();
  private sky!: CinematicSky;
  private water!: CinematicWater;
  private post!: CinematicPost;
  private forest!: CinematicForest;
  private meadow!: Meadow;
  private sun = new THREE.DirectionalLight(0xffffff, 1);
  private hemi = new THREE.HemisphereLight(0xffffff, 0x444444, Math.PI);
  private blockRT = createSunBlockTarget();
  private rider!: CinematicRider;
  private ghost!: CinematicRider;
  private glow!: THREE.MeshBasicMaterial;
  private balloonGlow = { value: 0 };
  private flock!: THREE.InstancedMesh;
  private flockAt = new THREE.Vector3();
  private balloons: Array<{ o: THREE.Object3D; home: THREE.Vector3; phase: number }> = [];
  private boats: Array<{ o: THREE.Object3D; home: THREE.Vector3; phase: number }> = [];
  private beam: THREE.Group | null = null;
  private snow!: THREE.Points;
  private disposables: Array<{ dispose(): void }> = [];
  private wheel = 0;
  private crank = 0;
  private camPos = new THREE.Vector3();
  private camAim = new THREE.Vector3();
  private camFresh = false;
  private lastMode = '';
  private size = new THREE.Vector2(2, 2);
  private slow = 0;
  private fast = 0;
  private scale: number;
  private readonly fullScale: number;
  private total: number;
  private env: { weather: WeatherPreset; time: TimeOfDayPreset } | null = null;
  private envStale = false;

  constructor(private renderer: THREE.WebGLRenderer, private assets: CinematicAssets, readonly route: Route, private riderColor: string, private quality = defaultQuality()) {
    this.scale = this.fullScale = quality.scale;
    this.total = assets.stations[assets.stations.length - 1].d;
  }

  /**
   * Builds the world without ever holding the page up for long. Resolves to false, with
   * the world unusable, once `live` turns false; dispose() is the caller's job either way.
   * @param env read late, so a change of weather while loading counts
   */
  async open(env: () => [WeatherPreset, TimeOfDayPreset], live: () => boolean): Promise<boolean> {
    if ((await inSlices(this.build(), live)) === null) return false;
    const [weather, time] = env(), look = lookFor(this.assets.id, weather, time);
    await this.sky.bakeSoon(look);
    if (!live()) return false;
    this.env = { weather, time };
    this.shine(look, weather, time);
    if ((await inSlices(this.compile(), live)) === null) return false;
    // Drivers compile in the background; asking for a result early would stall the page.
    const programs = (this.renderer.info.programs ?? []) as unknown as Program[];
    for (let i = 0; i < 1000 && programs.some((p) => !p.isReady()); i++) {
      await new Promise((r) => setTimeout(r, 10));
      if (!live()) return false;
    }
    return (await inSlices(this.settle([...programs]), live)) !== null;
  }

  private *build(): Generator<void, true> {
    const { renderer, assets, route, quality } = this;
    const { field, stations: st, id, tex } = assets, u = this.u, look = WORLD_LOOKS[id], scene = this.scene;
    u.uNoiseTex.value = createSurfaceNoise();
    yield;
    const waves = createWaterNormals();
    u.uHeightTex.value = assets.height;
    u.uNormalTex.value = assets.normal;
    u.uForestTex.value = assets.forest;
    u.uSunBlock.value = this.blockRT.texture;
    u.uWorld.value.set(field.minX, field.minZ, 1 / field.size, field.waterY);
    this.disposables.push(u.uNoiseTex.value, waves, assets.height, assets.normal, assets.forest, this.blockRT);
    yield;

    this.sky = new CinematicSky(renderer, u, quality.skyWidth);
    scene.add(this.sky.dome, this.sun, this.sun.target, this.hemi);
    for (const o of [this.sky.dome, this.sun, this.hemi]) o.layers.enable(2);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(quality.shadow, quality.shadow);
    this.sun.shadow.bias = -0.0006;
    this.sun.shadow.normalBias = 0.06;
    Object.assign(this.sun.shadow.camera, { left: -78, right: 78, top: 78, bottom: -78, near: 1, far: 900 });

    yield;

    // Land
    const groundTex = { grass: tex.grass, dirt: tex.dirt, rock: createRockTexture() };
    this.own(groundTex.rock);
    const { asphalt, stone: stoneTex } = assets;
    const plants = assets.used.flatMap((k) => [tex[`bark-${assets.kinds[k].bark}-color`], tex[`bark-${assets.kinds[k].bark}-normal`], tex[`leaf-${assets.kinds[k].leaf}`]]);
    for (const t of new Set([u.uNoiseTex.value, waves, assets.height, assets.normal, assets.forest, ...Object.values(groundTex), ...Object.values(asphalt), ...Object.values(stoneTex), ...plants])) {
      renderer.initTexture(t as THREE.Texture);
      yield;
    }
    const groundMat = createGroundMaterial(u, look.ground, groundTex, true);
    const rockMat = createGroundMaterial(u, look.ground, groundTex, false);
    this.own(groundMat, rockMat);
    this.addOwned(createTerrainMeshes(assets.tiles, groundMat));
    yield;
    for (const r of assets.rocks) {
      const m = new THREE.Mesh(r.arch ? rockArchGeometry(r.seed, r.radius * 1.5, r.height, r.radius * 0.24) : stackGeometry(r.seed, r.height, r.radius, false), rockMat);
      m.position.set(r.x, field.waterY, r.z);
      m.rotation.y = r.arch ? Math.PI / 2 + (r.rot - 3.14) * 0.16 : r.rot;
      m.castShadow = m.receiveShadow = true;
      m.layers.enable(2);
      this.addOwned(m);
      yield;
    }

    // Road
    const roadMat = cinematize(
      new THREE.MeshStandardMaterial({ map: asphalt.map, normalMap: asphalt.normal, roughnessMap: asphalt.rough, roughness: 0.92, metalness: 0 }),
      u,
      {
        key: 'road',
        vertexHead: 'varying vec2 vRoad;',
        vertexBody: 'vRoad = uv;',
        fragmentHead: 'varying vec2 vRoad;',
        color: `
          {
            float e = abs(vRoad.x * 2.0 - 1.0);
            float n = texture2D(uNoiseTex, vCineWP.xz / 7.0).b, m = texture2D(uNoiseTex, vCineWP.xz / 47.0).b;
            // Grit and needles gather where tyres never sweep.
            float grit = smoothstep(0.86, 1.03, e + (n - 0.5) * 0.3);
            diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.11, 0.092, 0.066), grit * 0.75);
            diffuseColor.rgb *= 0.8 + 0.42 * m;
            float track = smoothstep(0.09, 0.02, min(abs(e - 0.3), abs(e - 0.66)));
            float snow = uSnow * smoothstep(0.42, 0.75, e * 0.55 + n * 0.75 - track * 0.42);
            diffuseColor.rgb = mix(diffuseColor.rgb * mix(1.0, 0.62, uSnow), vec3(0.8, 0.84, 0.9), snow);
            cineRough = mix(1.0, 0.72, uSnow * (1.0 - snow));
          }`,
      }
    );
    this.own(asphalt.map, asphalt.normal, asphalt.rough, roadMat);
    this.addOwned(createRoadMesh(st, roadMat));
    yield;

    // Things people built
    const stone = createStoneMaterial(u, stoneTex);
    this.own(stoneTex.map, stoneTex.normal, stone);
    this.addOwned(buildParapets(st, field, stone));
    yield;
    const plain = (c: number): THREE.MeshLambertMaterial => {
      const m = createPlainMaterial(u, c);
      this.own(m);
      return m;
    };
    this.glow = cinematize(new THREE.MeshBasicMaterial({ color: 0xffffff }), u, { key: 'glow' });
    this.own(this.glow);
    const palette: PlainPalette = { white: plain(0xe4dfd3), roof: plain(0x5a4034), dark: plain(0x24211f), stone, glow: this.glow, red: plain(0x9c2f22) };
    const concrete = plain(0xb9ae9b);
    for (const [a, b] of assets.data.bridges) {
      this.addOwned(id === 'aurelia-pass' ? buildViaduct(st, { from: a, to: b }, field, stone) : buildArchBridge(st, { from: a, to: b }, field, concrete));
      yield;
    }
    yield* id === 'aurelia-pass' ? this.furnishAurelia(palette) : this.furnishCelestra(palette);
    this.addGantry(3, 'START', route.name, palette);
    yield;
    this.addGantry(st.length - 4, 'FINISH', route.finishLandmark ?? route.name, palette);
    yield;

    this.own(...(yield* batchStatic(scene, [this.sky.dome, ...this.balloons.map((b) => b.o), ...this.boats.map((b) => b.o), ...(this.beam ? [this.beam] : [])])));
    yield;

    // Water
    this.water = new CinematicWater(u, look.water, field.waterY, waves);
    scene.add(this.water.mesh);
    yield;

    // Plants
    this.forest = new CinematicForest(renderer, u, assets.kinds, assets.used.map((k) => tintVector(look.tints[assets.kinds[k].name])), tex, assets.spots, assets.used);
    yield* this.forest.build();
    this.meadow = new Meadow(field, u, look.meadow, quality.grass);
    scene.add(this.forest.group, this.meadow.group);
    yield;

    this.flock = buildFlock(u, 16, id === 'aurelia-pass' ? 0x17181c : 0xeceae4);
    this.addOwned(this.flock);
    this.own(this.flock.material as THREE.Material);
    this.snow = this.createSnow();
    scene.add(this.snow);

    yield;
    this.setRiderColor(this.riderColor);
    yield;
    const ghostMat = new THREE.MeshBasicMaterial({ color: 0x5fd0ff, transparent: true, opacity: 0.3, depthWrite: false });
    this.own(ghostMat);
    this.ghost = new CinematicRider('#5fd0ff', () => ghostMat);
    this.ghost.group.traverse((o) => { o.castShadow = false; });
    this.ghost.group.visible = false;
    scene.add(this.ghost.group);

    this.post = new CinematicPost(renderer, scene, this.camera, quality.samples);
    return true;
  }

  /** Asks for every shader the first frame needs, one material at a time. */
  private *compile(): Generator<void, true> {
    const seen = new Set<string>(), todo: THREE.Mesh[] = [];
    this.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.material) return;
      const key = `${(m.material as THREE.Material).uuid}:${(o as THREE.InstancedMesh).isInstancedMesh ?? false}:${(o as THREE.BatchedMesh).isBatchedMesh ?? false}`;
      if (!seen.has(key)) todo.push(m);
      seen.add(key);
    });
    for (const m of todo) {
      // Shaders for a buffer differ from shaders for the screen.
      this.renderer.setRenderTarget(this.blockRT);
      this.renderer.compile(m, this.camera, this.scene);
      this.renderer.setRenderTarget(null);
      yield;
    }
    return true;
  }

  /** Collects the finished shaders, which the first frame would otherwise do all at once. */
  private *settle(programs: Program[]): Generator<void, true> {
    for (const p of programs) {
      p.getUniforms();
      p.getAttributes();
      yield;
    }
    return true;
  }

  /** Back to the state of a freshly opened world, for another ride through the same place. */
  restart(): void {
    this.camFresh = false;
    this.lastMode = '';
    this.wheel = this.crank = this.slow = this.fast = this.stalls = 0;
    this.u.uTime.value = 0;
    this.flockAt.set(0, 0, 0);
    this.scale = this.quality.scale = this.fullScale;
  }

  private own(...d: Array<{ dispose(): void }>): void {
    this.disposables.push(...d);
  }
  /** Adds to the scene and remembers its geometry for disposal. */
  private addOwned(o: THREE.Object3D): void {
    this.scene.add(o);
    o.traverse((c) => {
      const g = (c as THREE.Mesh).geometry;
      if (g) this.own(g);
    });
  }

  /** Station at a fraction of the route plus a sideways offset, sitting on the land. */
  private beside(frac: number, side: number): { x: number; y: number; z: number; s: RoadStation; flat: number } {
    const { stations: st, field } = this.assets, s = st[Math.round(frac * (st.length - 1))];
    const x = s.x + s.rx * side, z = s.z + s.rz * side;
    return { x, y: field.height(x, z), z, s, flat: field.flatness(x, z, 6) };
  }

  /** The gentlest dry spot near a wish. */
  private site(frac: number, side: number, spread = 0.012): { x: number; y: number; z: number; s: RoadStation } {
    let best = this.beside(frac, side), score = -Infinity;
    for (let i = -8; i <= 8; i++) for (let k = -3; k <= 3; k++) {
      const p = this.beside(clamp(frac + (i / 8) * spread, 0, 1), side * (1 + k * 0.12));
      const v = p.flat * 10 - Math.abs(i) * 0.04 - Math.abs(k) * 0.05 - (p.y - this.assets.field.waterY < 2.2 ? 20 : 0);
      if (v > score) { score = v; best = p; }
    }
    return best;
  }

  private place(o: THREE.Object3D, p: { x: number; y: number; z: number; s: RoadStation }, turn = 0, dy = 0): void {
    o.position.set(p.x, p.y + dy, p.z);
    // Long side along the road, front toward it.
    o.rotation.y = Math.atan2(p.s.x - p.x, p.s.z - p.z) + turn;
    this.addOwned(o);
  }

  private *furnishAurelia(pal: PlainPalette): Generator<void, void> {
    const { field } = this.assets, rnd = seededRandom(12);
    const timber = createPlainMaterial(this.u, 0x5b3c26), lime = createPlainMaterial(this.u, 0xd8cfbd);
    this.own(timber, lime);
    // Hamlet where the lake road leaves the shore for the viaduct.
    this.place(buildChapel(pal), this.site(0.205, -46), Math.PI / 2, 0.3);
    yield;
    for (const [f, o] of [[0.196, 34], [0.2, 62], [0.207, 38], [0.2125, 70], [0.216, 36], [0.19, -34]]) {
      this.place(buildHouse(pal, 7 + rnd() * 2.5, 9 + rnd() * 4, 3.4 + rnd() * 1.4, rnd() < 0.5 ? timber : rnd() < 0.5 ? lime : pal.stone), this.site(f, o, 0.004), (rnd() - 0.5) * 0.5 + (rnd() < 0.5 ? Math.PI / 2 : 0), 0.2);
      yield;
    }
    // Refuge at the end of the climb.
    this.place(buildHouse(pal, 11, 18, 5, pal.stone), this.site(0.988, 26, 0.008), Math.PI / 2, 0.2);
    for (const [x, z, w] of [[180, -3350, 20], [-520, -3150, 26], [2050, -3800, 14]]) {
      this.addFall(x, z, w);
      yield;
    }
    const paint = [[0xc8402a, 0xf0c23c, 0xf3ead6], [0x2f6f9f, 0xf3ead6, 0xe07b2c], [0x7a2f63, 0xe9a13a, 0xf6e7c8], [0x2e7d5b, 0xf2dfa8, 0xc8402a], [0xe07b2c, 0xf6e7c8, 0x2f4f7f]];
    [[900, 170, -760], [1650, 260, -1150], [350, 330, -1300], [2150, 210, -1500], [1300, 420, -1750]].forEach(([x, y, z], i) => {
      const b = buildBalloon(this.u, paint[i], this.balloonGlow);
      this.addOwned(b);
      this.balloons.push({ o: b, home: new THREE.Vector3(x, field.waterY + y, z), phase: i * 1.7 });
    });
    const boat = buildSailboat(this.u);
    this.addOwned(boat);
    this.boats.push({ o: boat, home: new THREE.Vector3(1050, field.waterY, -560), phase: 0.4 });
  }

  private *furnishCelestra(pal: PlainPalette): Generator<void, void> {
    const { field, stations: st } = this.assets, rnd = seededRandom(21);
    const wash = [0xe9e4d8, 0xe6d2b0, 0xd9e0df, 0xe8c9b4].map((c) => createPlainMaterial(this.u, c));
    this.own(...wash);
    const end = st[st.length - 1];
    // Lighthouse: good ground on the headland, dead ahead as the rider comes to the finish.
    const wx = end.x + end.rz * 105 - end.rx * 34, wz = end.z - end.rx * 105 - end.rz * 34;
    let lx = end.x, lz = end.z, best = Infinity;
    for (let dz = -200; dz <= 200; dz += 8) for (let dx = -200; dx <= 200; dx += 8) {
      const x = wx + dx, z = wz + dz, d = Math.hypot(dx, dz);
      if (d < best && field.raw(x, z) > end.y - 26 && field.flatness(x, z, 12) > 0.92 && field.roadDistance(x, z) > 40) best = d, lx = x, lz = z;
    }
    yield;
    const light = buildLighthouse(pal);
    light.position.set(lx, field.height(lx, lz) - 0.4, lz);
    this.addOwned(light);
    this.beam = this.createBeam();
    this.beam.position.copy(light.position);
    this.beam.position.y += 28.2;
    const keeper = buildHouse(pal, 7.5, 13, 3.6, pal.white);
    keeper.position.set(lx + 20, field.height(lx + 20, lz + 9) + 0.1, lz + 9);
    keeper.rotation.y = 0.4;
    this.addOwned(keeper);
    // Fishing village behind the beach.
    for (let i = 0; i < 19; i++) {
      const f = 0.622 + (i / 19) * 0.062 + (rnd() - 0.5) * 0.002, side = (i % 3 === 0 ? 58 : 27) + rnd() * 12;
      this.place(buildHouse(pal, 6.5 + rnd() * 2, 8.5 + rnd() * 4, 3.3 + (rnd() < 0.35 ? 2.7 : 0), wash[Math.floor(rnd() * 4)]), this.site(f, side, 0.0015), (rnd() - 0.5) * 0.3 + (rnd() < 0.6 ? Math.PI / 2 : 0), 0.15);
      yield;
    }
    this.place(buildHouse(pal, 8, 12, 3.6, pal.white), this.site(0.3, 60), 0.3, 0.2);
    // Creeks that reach the sea the short way.
    for (const f of [0.115, 0.285, 0.475, 0.8]) {
      const p = this.beside(f, -13);
      this.addFall(p.x, p.z, 7);
      yield;
    }
    for (const [f, off, ph] of [[0.2, 900, 0], [0.42, 1300, 2], [0.6, 700, 3], [0.66, 980, 4.4], [0.82, 1200, 1]]) {
      const s = st[Math.round(f * (st.length - 1))], b = buildSailboat(this.u);
      this.addOwned(b);
      this.boats.push({ o: b, home: new THREE.Vector3(s.x - off, field.waterY, s.z), phase: ph });
    }
  }

  private addFall(x: number, z: number, width: number): void {
    const path = traceStream(this.assets.field, x, z);
    if (path.length < 6) return;
    const m = buildWaterfall(this.u, this.assets.field, path, width);
    this.own(m.material as THREE.Material);
    this.addOwned(m);
  }

  private createBeam(): THREE.Group {
    const g = new THREE.Group(), len = 900;
    const geo = new THREE.CylinderGeometry(34, 0.5, len, 24, 1, true).translate(0, len / 2, 0).rotateZ(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, toneMapped: false,
      uniforms: { uNight: this.u.uNight },
      vertexShader: 'varying float vL; varying vec3 vN, vV; void main() { vL = position.x / 900.0; vN = normalize(normalMatrix * normal); vec4 p = modelViewMatrix * vec4(position, 1.0); vV = normalize(-p.xyz); gl_Position = projectionMatrix * p; }',
      fragmentShader: 'varying float vL; varying vec3 vN, vV; uniform float uNight; void main() { float e = pow(abs(dot(normalize(vN), normalize(vV))), 2.0); gl_FragColor = vec4(vec3(1.0, 0.86, 0.6) * e * 0.05 * uNight * pow(1.0 - vL, 2.0), 1.0); }',
    });
    this.own(geo, mat);
    for (const a of [0, Math.PI]) {
      const m = new THREE.Mesh(geo, mat);
      m.rotation.y = a;
      m.frustumCulled = false;
      m.renderOrder = 8;
      g.add(m);
    }
    this.scene.add(g);
    return g;
  }

  /** Slim timber posts and a cloth banner: a village race, not a trade fair. */
  private addGantry(i: number, word: string, name: string, pal: PlainPalette): void {
    const st = this.assets.stations, s = st[i];
    const c = document.createElement('canvas');
    c.width = 2048;
    c.height = 224;
    const x = c.getContext('2d')!;
    x.fillStyle = word === 'START' ? '#1f3d36' : '#7a2a1c';
    x.fillRect(0, 0, 2048, 224);
    x.strokeStyle = '#e9dcc0';
    x.lineWidth = 4;
    x.strokeRect(20, 20, 2008, 184);
    x.fillStyle = '#f2e8d2';
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    x.font = '600 96px Georgia, "Times New Roman", serif';
    const text = `${word}  ·  ${name}`;
    const w = x.measureText(text).width;
    if (w > 1900) x.font = `600 ${Math.floor((96 * 1900) / w)}px Georgia, "Times New Roman", serif`;
    x.fillText(text, 1024, 116);
    const map = new THREE.CanvasTexture(c);
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 8;
    const cloth = cinematize(new THREE.MeshLambertMaterial({ map }), this.u, { key: 'cloth' });
    this.own(map, cloth);
    const g = new THREE.Group();
    const post = new THREE.CylinderGeometry(0.075, 0.1, 6.2, 10);
    for (const e of [-1, 1]) {
      const p = new THREE.Mesh(post, pal.dark);
      p.position.set(e * 4.45, 2.9, 0);
      g.add(p);
    }
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 9.2, 8).rotateZ(Math.PI / 2), pal.dark);
    bar.position.y = 5.86;
    g.add(bar);
    for (const e of [0, Math.PI]) {
      const b = new THREE.Mesh(new THREE.PlaneGeometry(8.6, 0.94), cloth);
      b.position.set(0, 5.34, e ? -0.02 : 0.02);
      b.rotation.y = e;
      g.add(b);
    }
    g.traverse((o) => { o.castShadow = o.receiveShadow = true; });
    g.position.set(s.x, s.y, s.z);
    g.rotation.y = Math.atan2(-s.rz, s.rx) + Math.PI;
    this.addOwned(g);
  }

  private createSnow(): THREE.Points {
    const n = 4200, p = new Float32Array(n * 3), rnd = seededRandom(3);
    for (let i = 0; i < n * 3; i++) p[i] = rnd();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(p, 3));
    const m = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, toneMapped: false,
      uniforms: { uTime: this.u.uTime, uAmbUp: this.u.uAmbUp, uPx: { value: 1 } },
      vertexShader: `
        uniform float uTime, uPx; varying float vA;
        void main() {
          vec3 box = vec3(46.0, 26.0, 46.0);
          vec3 q = position * box + vec3(sin(uTime * 0.7 + position.y * 40.0) * 0.7 + uTime * 1.1, -uTime * (1.3 + position.x), cos(uTime * 0.6 + position.x * 30.0) * 0.7);
          q = mod(q - cameraPosition, box) - box * 0.5 + cameraPosition;
          vec4 v = viewMatrix * vec4(q, 1.0);
          gl_Position = projectionMatrix * v;
          float d = -v.z;
          vA = smoothstep(0.8, 2.5, d) * (1.0 - smoothstep(14.0, 23.0, d));
          gl_PointSize = clamp(uPx * 0.034 / max(d, 0.5), 1.5, 16.0);
        }`,
      fragmentShader: `varying float vA; uniform vec3 uAmbUp;
        void main() { float r = length(gl_PointCoord - 0.5); gl_FragColor = vec4(uAmbUp * 3.0, vA * 0.9 * smoothstep(0.5, 0.15, r)); }`,
    });
    this.own(g, m);
    const pts = new THREE.Points(g, m);
    pts.frustumCulled = false;
    pts.renderOrder = 9;
    pts.visible = false;
    return pts;
  }

  setRiderColor(hex: string): void {
    if (this.rider && this.riderColor === hex) return;
    this.riderColor = hex;
    const u = this.u;
    if (this.rider) {
      this.scene.remove(this.rider.group);
      this.rider.dispose();
    }
    this.rider = new CinematicRider(hex, (m) => cinematize(m, u, { key: 'rider' }));
    this.scene.add(this.rider.group);
  }

  setEnvironment(weather: WeatherPreset, time: TimeOfDayPreset): void {
    if (this.env?.weather === weather && this.env.time === time) return;
    this.env = { weather, time };
    this.envStale = true; // the sky is repainted once, on the next frame
  }

  private applyEnvironment(weather: WeatherPreset, time: TimeOfDayPreset): void {
    const { id } = this.assets, look = lookFor(id, weather, time);
    this.sky.bake(look);
    this.shine(look, weather, time);
  }

  /** Lights the land from the sky just painted. */
  private shine(look: SkyLook, weather: WeatherPreset, time: TimeOfDayPreset): void {
    const { id, field } = this.assets, u = this.u, base = WORLD_LOOKS[id];
    renderSunBlock(this.renderer, this.blockRT, field, this.assets.height, this.sky.sunDir);
    this.sun.color.copy(this.sky.sunLight);
    u.uSunCol.value.copy(this.sky.sunLight);
    this.hemi.color.copy(this.sky.ambientUp);
    this.hemi.groundColor.copy(this.sky.ambientDown);
    this.scene.environment = this.sky.envMap;
    this.post.setLook(look.exposure, { morning: 0.45, midday: 0.12, golden: 1, dusk: 0.7, night: 0 }[time]);
    u.uSnow.value = weather === 'snow' ? 1 : 0;
    u.uAutumn.value = weather === 'october' ? 1 : 0;
    u.uNight.value = time === 'night' ? 1 : time === 'dusk' ? 0.3 : 0;
    this.snow.visible = weather === 'snow';
    const thick = weather === 'snow' ? 3.2 : weather === 'october' ? 1.5 : 1;
    const mist = time === 'morning' ? 5e-4 : time === 'golden' ? 7e-5 : time === 'dusk' || time === 'night' ? 1.6e-4 : 0;
    u.uHaze.value.set(base.haze[0] * thick * (time === 'midday' ? 0.7 : 1), base.haze[1], mist, 26);
    // Windows: warm lamps after sunset, plain sky-reflecting glass by day.
    const lamp = { morning: 0.12, midday: 0, golden: 0.35, dusk: 1, night: 1 }[time];
    this.glow.color.copy(this.sky.ambientUp).multiplyScalar(0.4);
    this.glow.color.lerp(new THREE.Color(1, 0.5, 0.17).multiplyScalar(2.4 / look.exposure), lamp);
    this.balloonGlow.value = lamp > 0.9 ? 0.55 / look.exposure : 0;
    this.renderer.shadowMap.needsUpdate = true;
  }

  resize(w: number, h: number): void {
    this.size.set(w, h);
    this.camera.aspect = w / h;
    this.applyScale();
  }

  private applyScale(): void {
    const { x: w, y: h } = this.size;
    this.post.setSize(w, h, this.scale);
    this.water.setSize(w * this.scale * 0.6, h * this.scale * 0.6);
    (this.snow.material as THREE.ShaderMaterial).uniforms.uPx.value = h * this.scale;
  }

  /** Road position and a heading smooth enough to film from. */
  private poseAt(distanceM: number, spread = 7): PathPose {
    const k = this.total / Math.max(1, this.route.lengthM), d = clamp(distanceM * k, 0, this.total);
    const p = this.lineAt(d), a = this.lineAt(Math.max(0, d - spread)), b = this.lineAt(Math.min(this.total, d + spread));
    const dx = b.x - a.x, dz = b.z - a.z, l = Math.hypot(dx, dz) || 1;
    return { ...p, fx: dx / l, fz: dz / l, grade: (b.y - a.y) / l };
  }
  private lineAt(d: number): { x: number; y: number; z: number } {
    const st = this.assets.stations;
    let lo = 0, hi = st.length - 1;
    while (lo < hi - 1) {
      const m = (lo + hi) >> 1;
      if (st[m].d <= d) lo = m;
      else hi = m;
    }
    const a = st[lo], b = st[hi], t = clamp((d - a.d) / Math.max(1e-6, b.d - a.d), 0, 1);
    return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), z: lerp(a.z, b.z, t) };
  }

  update(f: CinematicFrame): void {
    this.u.uTime.value += f.dt;
    const time = this.u.uTime.value, flying = f.flyDistanceM !== null, mode = flying ? 'fly' : f.cameraMode;
    if (mode !== this.lastMode) this.camFresh = false;
    this.lastMode = mode;
    const { field } = this.assets;

    // Riders
    const p = this.poseAt(flying ? f.flyDistanceM! : f.distanceM), lane = 1.75, rx = -p.fz, rz = p.fx;
    const at = new THREE.Vector3(p.x + rx * lane, p.y + 0.055, p.z + rz * lane), yaw = Math.atan2(p.fx, p.fz);
    this.wheel = (this.wheel + (f.speedMps / 0.34) * f.dt) % (Math.PI * 2);
    this.crank = (this.crank + (f.cadenceRpm / 60) * Math.PI * 2 * f.dt) % (Math.PI * 2);
    const seat = (r: CinematicRider, q: PathPose, side: number): void => {
      r.group.position.set(q.x - q.fz * side, q.y + 0.055, q.z + q.fx * side);
      r.group.rotation.set(-Math.atan(q.grade), Math.atan2(q.fx, q.fz), 0, 'YXZ');
    };
    seat(this.rider, p, lane);
    // Lean into the bend.
    const a = this.poseAt(f.distanceM + 9), turn = Math.atan2(p.fx * a.fz - p.fz * a.fx, p.fx * a.fx + p.fz * a.fz);
    this.rider.group.rotation.z = clamp((turn * f.speedMps * f.speedMps) / 9 / 9.8, -0.4, 0.4);
    this.rider.pose(this.crank, this.wheel);
    this.rider.group.visible = !flying && mode !== 'cockpit';
    this.ghost.group.visible = !flying && f.ghostDistanceM !== null && f.ghostDistanceM >= 0;
    if (this.ghost.group.visible) {
      seat(this.ghost, this.poseAt(f.ghostDistanceM!), 0.5);
      this.ghost.pose(this.crank * 1 + 0.8, this.wheel);
    }

    // Camera
    const want = new THREE.Vector3(), aim = new THREE.Vector3();
    let fov = 50, near = 0.8, ease = 5;
    if (flying) {
      const d = f.flyDistanceM!, s = Math.sin(d / 430), h = Math.sin(d / 610 + 0.8);
      const back = this.poseAt(d - 26, 30), ahead = this.poseAt(d + 95, 40);
      const side = -(8 + 9 * s), up = 15 + 9 * h;
      want.set(back.x - back.fz * side, back.y + up, back.z + back.fx * side);
      want.y = Math.max(want.y, field.height(want.x, want.z) + 9);
      aim.set(ahead.x + ahead.fz * 14, ahead.y + 5 + 5 * h, ahead.z - ahead.fx * 14);
      fov = 54;
      near = 1.2;
      ease = 2.2;
    } else if (mode === 'cockpit') {
      want.set(at.x + p.fx * 0.25, at.y + 1.5, at.z + p.fz * 0.25);
      const q = this.poseAt(f.distanceM + 26, 12);
      aim.set(q.x + rx * 0.6, q.y + 1.75, q.z + rz * 0.6);
      fov = 62;
      near = 0.4;
      ease = 11;
    } else if (mode === 'scenic') {
      // A slow orbit on the open side of the road.
      const sway = Math.sin(time * 0.07);
      const q = this.poseAt(f.distanceM + 20, 14);
      want.set(at.x - p.fx * 10.5 - rx * (3.6 + sway * 1.6), at.y + 4.6 + sway * 1.1, at.z - p.fz * 10.5 - rz * (3.6 + sway * 1.6));
      want.y = Math.max(want.y, field.height(want.x, want.z) + 1.6);
      aim.set(lerp(at.x, q.x, 0.6), lerp(at.y, q.y, 0.6) + 2.1, lerp(at.z, q.z, 0.6));
      fov = 46;
      ease = 3;
    } else {
      const q = this.poseAt(f.distanceM + 17, 12);
      want.set(at.x - p.fx * 5.7 - rx * 0.55, at.y + 1.98, at.z - p.fz * 5.7 - rz * 0.55);
      want.y = Math.max(want.y, field.height(want.x, want.z) + 0.9);
      aim.set(q.x + rx * 0.9, q.y + 1.95, q.z + rz * 0.9);
      fov = 52;
    }
    const jump = this.camPos.distanceTo(want) > 90;
    if (!this.camFresh || jump) {
      this.camPos.copy(want);
      this.camAim.copy(aim);
      this.camFresh = true;
    } else {
      // Carry the camera with the rider first, so speed never stretches the framing.
      const lead = flying ? 0 : f.speedMps * f.dt;
      this.camPos.x += p.fx * lead;
      this.camPos.z += p.fz * lead;
      const k = 1 - Math.exp(-ease * f.dt);
      this.camPos.lerp(want, k);
      this.camAim.lerp(aim, k);
    }
    const cam = this.camera;
    cam.fov = fov + clamp(f.speedMps - 7, 0, 14) * (flying ? 0 : 0.35);
    cam.near = near;
    cam.updateProjectionMatrix();
    cam.position.copy(this.camPos);
    cam.lookAt(this.camAim);
    cam.updateMatrixWorld();

    this.renderAt(flying ? this.camPos : at, flying ? new THREE.Vector3(p.fx, 0, p.fz).multiplyScalar(60) : new THREE.Vector3(p.fx, 0, p.fz).multiplyScalar(38), f.dt, yaw);
    if (this.quality.adaptive && !f.idle) this.adapt(f.dt);
  }

  /** Free camera, used for stills. */
  shoot(pos: THREE.Vector3, target: THREE.Vector3, fov: number): void {
    const cam = this.camera;
    cam.fov = fov;
    cam.near = 0.8;
    cam.updateProjectionMatrix();
    cam.position.copy(pos);
    cam.lookAt(target);
    cam.updateMatrixWorld();
    this.meadow.update(pos, 400);
    this.renderAt(pos, target.clone().sub(pos).setLength(40), 0, 0);
  }

  private renderAt(focus: THREE.Vector3, lead: THREE.Vector3, dt: number, _yaw: number): void {
    if (this.envStale && this.env) {
      this.envStale = false;
      this.applyEnvironment(this.env.weather, this.env.time);
    }
    const u = this.u, time = u.uTime.value;
    u.uFocus.value.copy(focus);
    this.forest.update(this.camera);
    this.meadow.update(focus);

    // Shadows cover the ground just ahead, snapped to whole texels so they don't crawl.
    const light = this.sun, dir = this.sky.sunDir, c = focus.clone().add(lead), texel = 156 / this.quality.shadow;
    c.y = Math.max(this.assets.field.height(c.x, c.z), focus.y - 30);
    const right = new THREE.Vector3(dir.z, 0, -dir.x).normalize(), up = new THREE.Vector3().crossVectors(dir, right);
    c.addScaledVector(right, Math.round(c.dot(right) / texel) * texel - c.dot(right));
    c.addScaledVector(up, Math.round(c.dot(up) / texel) * texel - c.dot(up));
    light.target.position.copy(c);
    light.position.copy(c).addScaledVector(dir, 420);
    light.target.updateMatrixWorld();

    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), one = new THREE.Vector3(1, 1, 1), v = new THREE.Vector3();
    const goal = v.copy(focus).addScaledVector(lead, 3.2);
    if (this.flockAt.distanceTo(goal) > 500) this.flockAt.copy(goal);
    this.flockAt.lerp(goal, 1 - Math.exp(-0.25 * dt));
    for (let i = 0; i < this.flock.count; i++) {
      const r = 16 + (i % 5) * 11, w = (0.24 + (i % 3) * 0.05) * (i % 2 ? 1 : -1), a = time * w + i * 2.4;
      q.setFromEuler(e.set(0, -a + (w > 0 ? 0 : Math.PI) , w > 0 ? 0.35 : -0.35, 'YXZ'));
      m.compose(new THREE.Vector3(this.flockAt.x + Math.cos(a) * r, this.flockAt.y + 17 + (i % 7) * 5 + Math.sin(time * 0.4 + i) * 2.5, this.flockAt.z + Math.sin(a) * r), q, one);
      this.flock.setMatrixAt(i, m);
    }
    this.flock.instanceMatrix.needsUpdate = true;
    for (const b of this.balloons) {
      b.o.position.set(b.home.x + Math.sin(time * 0.008 + b.phase) * 90, b.home.y + Math.sin(time * 0.05 + b.phase) * 8, b.home.z + Math.cos(time * 0.007 + b.phase) * 60);
      b.o.rotation.y = time * 0.02 + b.phase;
    }
    for (const b of this.boats) {
      const t = time * 0.012 + b.phase;
      b.o.position.set(b.home.x + Math.sin(t) * 60, b.home.y - 0.15 + Math.sin(time * 0.9 + b.phase) * 0.12, b.home.z + Math.cos(t) * 160);
      b.o.rotation.set(Math.sin(time * 0.8 + b.phase) * 0.03, Math.atan2(Math.cos(t) * 60, -Math.sin(t) * 160), 0.16 + Math.sin(time * 0.6) * 0.03, 'YXZ');
    }
    if (this.beam) {
      this.beam.visible = u.uNight.value > 0;
      this.beam.rotation.y = time * 0.45;
    }

    if (this.camera.position.y > this.assets.field.waterY + 0.5) this.water.renderMirror(this.renderer, this.scene, this.camera);
    this.post.render(time);
  }

  /** Trades resolution for smoothness on slower graphics hardware, and gives it back when there is room. */
  private stalls = 0;

  private adapt(dt: number): void {
    // One or two long frames are a stall (tab switch, shader compile); a run of them is a slow GPU.
    this.stalls = dt > 0.09 ? this.stalls + 1 : 0;
    if (this.stalls > 0 && this.stalls < 4) return;
    this.slow = dt > 1 / 38 ? this.slow + dt : Math.max(0, this.slow - dt * 2);
    this.fast = dt < 1 / 56 ? this.fast + dt : Math.max(0, this.fast - dt * 6);
    const floor = 0.5;
    if (this.slow > 1.2 && this.scale > floor) {
      this.scale = Math.max(floor, this.scale * 0.82);
      this.slow = this.fast = 0;
      this.quality.scale = Math.min(this.quality.scale, this.scale * 1.25); // do not bounce back to what just failed
      this.applyScale();
    } else if (this.fast > 12 && this.scale < this.quality.scale) {
      this.scale = Math.min(this.quality.scale, this.scale * 1.12);
      this.fast = 0;
      this.applyScale();
    }
  }

  /** Also for a world that was given up halfway. */
  dispose(): void {
    for (const part of [this.rider, this.ghost, this.sky, this.water, this.post, this.forest, this.meadow, this.flock] as Array<{ dispose(): void } | undefined>) part?.dispose();
    this.sun.dispose();
    for (const d of new Set(this.disposables)) d.dispose();
    this.scene.clear();
  }
}

