import * as THREE from 'three';
import { CinematicWorldId, Route } from '../../types';
import { CinematicWorldData, TerrainField, clamp, decodeHeights, seededRandom } from './field';
import { RoadStation, TileData, buildTile, planTiles, roadStations } from './ground';
import { ForestRule, TreeKind, TreeSpot, decodeTrees, scatterTrees } from './trees';
import { WORLD_LOOKS, forestRule } from './looks';
import { CINEMATIC_DATA } from '../../data/cinematic';

const BIN_URLS = import.meta.glob('../../data/cinematic/*.bin', { query: '?url', import: 'default', eager: true }) as Record<string, string>;
const TEX_URLS = import.meta.glob('../../data/cinematic/tex/*.webp', { query: '?url', import: 'default', eager: true }) as Record<string, string>;

export interface SeaRock { x: number; z: number; height: number; radius: number; seed: number; arch: boolean; rot: number }

/** Everything about a world that is worth computing once: no GPU resources of its own. */
export interface CinematicAssets {
  id: CinematicWorldId;
  data: CinematicWorldData;
  field: TerrainField;
  stations: RoadStation[];
  tiles: TileData[];
  kinds: TreeKind[];
  used: number[];
  rule: ForestRule;
  spots: TreeSpot[];
  rocks: SeaRock[];
  tex: Record<string, THREE.Texture>;
}

export async function gunzip(res: Response): Promise<Uint8Array> {
  if (!res.ok || !res.body) throw new Error(`Could not load scenery (${res.status}).`);
  const raw = new Uint8Array(await res.arrayBuffer());
  // Some static hosts unzip on the way through.
  if (raw[0] !== 0x1f || raw[1] !== 0x8b) return raw;
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const loadBin = async (name: string): Promise<Uint8Array> => {
  const url = BIN_URLS[`../../data/cinematic/${name}`];
  if (!url) throw new Error(`Missing scenery file ${name}.`);
  return gunzip(await fetch(url));
};

let shared: Promise<{ kinds: TreeKind[]; tex: Record<string, THREE.Texture> }> | null = null;
function loadShared(): Promise<{ kinds: TreeKind[]; tex: Record<string, THREE.Texture> }> {
  shared ??= (async () => {
    const loader = new THREE.TextureLoader();
    const tex: Record<string, THREE.Texture> = {};
    const [kinds] = await Promise.all([
      loadBin('trees.bin').then(decodeTrees),
      ...Object.entries(TEX_URLS).map(async ([path, url]) => {
        const name = path.split('/').pop()!.replace('.webp', '');
        const t = await loader.loadAsync(url);
        t.wrapS = t.wrapT = THREE.RepeatWrapping;
        t.anisotropy = 8;
        if (!name.endsWith('-normal')) t.colorSpace = THREE.SRGBColorSpace;
        tex[name] = t;
      }),
    ]);
    return { kinds, tex };
  })().catch((err) => {
    shared = null; // let the next attempt try again
    throw err;
  });
  return shared;
}

/** Sea stacks, offshore of the cliffs, with a skirt of shallows so the sea breaks around them. */
function placeSeaRocks(id: CinematicWorldId, field: TerrainField, st: RoadStation[]): SeaRock[] {
  if (id !== 'celestra-coast') return [];
  const rnd = seededRandom(404), out: SeaRock[] = [];
  const add = (x: number, z: number, height: number, radius: number, arch = false): void => {
    if (field.raw(x, z) > field.waterY - 0.8) return;
    if (out.some((o) => Math.hypot(o.x - x, o.z - z) < (o.radius + radius) * 1.25)) return;
    out.push({ x, z, height, radius, seed: out.length + 1, arch, rot: rnd() * 6.283 });
  };
  const shore = (s: RoadStation): number => {
    for (let o = 20; o < 500; o += 6) if (field.raw(s.x - o, s.z) < field.waterY - 0.5) return o;
    return 500;
  };
  // Set pieces: [station fraction, metres offshore, height, radius, arch]
  for (const [f, off, h, r, a] of [
    [0.13, 150, 62, 24, 0], [0.145, 250, 38, 17, 0], [0.158, 175, 24, 11, 0],
    [0.27, 190, 46, 46, 1], [0.283, 120, 30, 12, 0],
    [0.415, 230, 74, 27, 0], [0.43, 320, 44, 19, 0],
    [0.54, 210, 56, 22, 0], [0.555, 130, 33, 13, 0],
    [0.71, 480, 52, 22, 0], [0.725, 560, 34, 15, 0], [0.735, 430, 21, 10, 0],
    [0.86, 200, 66, 25, 0], [0.875, 300, 40, 17, 0], [0.955, 260, 48, 42, 1], [0.985, 330, 70, 24, 0],
  ]) {
    const s = st[Math.floor(f * (st.length - 1))];
    add(s.x - shore(s) - off, s.z, h, r, a === 1);
  }
  for (let i = 40; i < st.length; i += 26) {
    const s = st[i], o = shore(s);
    if (rnd() < 0.75) add(s.x - o - 14 - rnd() * 80, s.z + (rnd() - 0.5) * 70, 2.5 + rnd() * 8, 3.5 + rnd() * 6);
  }
  for (const o of out) {
    const reach = o.radius * 1.5 + 60, { cell, n, h } = field;
    const i0 = Math.floor((o.x - reach - field.minX) / cell), i1 = Math.ceil((o.x + reach - field.minX) / cell);
    const j0 = Math.floor((o.z - reach - field.minZ) / cell), j1 = Math.ceil((o.z + reach - field.minZ) / cell);
    for (let j = clamp(j0, 0, n - 1); j <= clamp(j1, 0, n - 1); j++) for (let i = clamp(i0, 0, n - 1); i <= clamp(i1, 0, n - 1); i++) {
      const d = Math.hypot(field.minX + i * cell - o.x, field.minZ + j * cell - o.z) - o.radius;
      const bed = field.waterY - 0.35 - Math.max(0, d) * 0.14;
      if (h[j * n + i] < bed) h[j * n + i] = bed;
    }
  }
  return out;
}

const nextTask = (): Promise<void> => new Promise((r) => setTimeout(r));
let current: { key: string; job: Promise<CinematicAssets>; done: CinematicAssets | null } | null = null;

/** The world for this route if it is already in memory. */
export function preparedCinematicWorld(route: Route): CinematicAssets | null {
  return current?.key === route.id ? current.done : null;
}

/** Loads and assembles a world. Only the latest is kept: each holds ~100 MB of geometry. */
export function prepareCinematicWorld(route: Route, onProgress: (stage: string, pct: number) => void = () => {}): Promise<CinematicAssets> {
  if (current?.key === route.id) return current.job;
  const entry: NonNullable<typeof current> = { key: route.id, job: build(route, onProgress), done: null };
  current = entry;
  entry.job.then(
    (a) => { entry.done = a; },
    () => { if (current === entry) current = null; }
  );
  return entry.job;
}

async function build(route: Route, onProgress: (stage: string, pct: number) => void): Promise<CinematicAssets> {
  const id = route.cinematic;
  if (!id) throw new Error('This route has no cinematic world.');
  onProgress('Loading terrain and foliage…', 5);
  const data = CINEMATIC_DATA[id];
  const [bytes, { kinds, tex }] = await Promise.all([loadBin(`${id}.height.bin`), loadShared()]);
  onProgress('Shaping the land…', 25);
  await nextTask();
  const field = new TerrainField(data, decodeHeights(bytes, data.grid), route);
  const stations = roadStations(field);
  const rocks = placeSeaRocks(id, field, stations);

  const tiles: TileData[] = [], plan = planTiles(field);
  let t0 = performance.now();
  for (let i = 0; i < plan.length; i++) {
    const t = buildTile(field, plan[i]);
    if (t) tiles.push(t);
    if (performance.now() - t0 > 30) {
      onProgress('Carving ridges and cliffs…', Math.round(30 + (30 * i) / plan.length));
      await nextTask();
      t0 = performance.now();
    }
  }
  const { rule, used } = forestRule(id, field, stations, kinds);
  const gen = scatterTrees(field, rule, id === 'aurelia-pass' ? 5 : 6);
  let step = gen.next();
  while (!step.done) {
    onProgress('Planting the forest…', Math.round(60 + 38 * step.value));
    await nextTask();
    step = gen.next();
  }
  onProgress('Waiting for the light…', 99);
  return { id, data, field, stations, tiles, kinds, used, rule, spots: step.value, rocks, tex };
}

export { WORLD_LOOKS };
