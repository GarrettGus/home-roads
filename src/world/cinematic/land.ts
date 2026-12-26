import { CinematicWorldId, Route } from '../../types';
import { CinematicWorldData, TerrainField, clamp, decodeHeights, seededRandom } from './field';
import { RoadStation, TileData, buildTile, fieldPixels, planTiles, roadStations } from './ground';
import { TreeSpot, forestPixels, scatterTrees } from './trees';
import { forestRule } from './looks';

export interface SeaRock { x: number; z: number; height: number; radius: number; seed: number; arch: boolean; rot: number }

/** Plain data only: this crosses into a worker. */
export interface LandRequest {
  id: CinematicWorldId;
  data: Pick<CinematicWorldData, 'grid' | 'waterY'>;
  points: Route['points'];
  /** The unzipped height file. */
  bytes: Uint8Array;
  /** Names of the tree kinds, in file order. */
  kinds: string[];
}

export interface Land {
  /** Finished grid heights in scene units, for a TerrainField of the same shape. */
  heights: Float32Array;
  tiles: TileData[];
  rocks: SeaRock[];
  used: number[];
  /** See packSpots(): a list of 50,000 objects is slow to hand over, one array is not. */
  spots: Float64Array;
  field: ReturnType<typeof fieldPixels>;
  forest: Uint8Array<ArrayBuffer>;
}

export interface LandStep { stage: string; pct: number }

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

/** Everything about a world that is pure arithmetic. Same request, same land, on whichever thread it runs. */
export function* shapeLand({ id, data, points, bytes, kinds }: LandRequest): Generator<LandStep, Land> {
  const field = new TerrainField(data, decodeHeights(bytes, data.grid), { points });
  const stations = roadStations(field);
  const rocks = placeSeaRocks(id, field, stations);
  const tiles: TileData[] = [], plan = planTiles(field);
  for (let i = 0; i < plan.length; i++) {
    const t = buildTile(field, plan[i]);
    if (t) tiles.push(t);
    yield { stage: 'Carving ridges and cliffs…', pct: Math.round(30 + (30 * i) / plan.length) };
  }
  const { rule, used } = forestRule(id, field, stations, kinds.map((name) => ({ name })));
  const planting = (part: number): LandStep => ({ stage: 'Planting the forest…', pct: Math.round(60 + 35 * part) });
  const gen = scatterTrees(field, rule, id === 'aurelia-pass' ? 5 : 6);
  let step = gen.next();
  while (!step.done) {
    yield planting(step.value);
    step = gen.next();
  }
  const forest = forestPixels(field, step.value, rule);
  yield planting(1);
  return { heights: field.h, tiles, rocks, used, spots: packSpots(step.value), field: fieldPixels(field), forest };
}

const SPOT = 7;
export function packSpots(spots: TreeSpot[]): Float64Array {
  const out = new Float64Array(spots.length * SPOT);
  let o = 0;
  for (const s of spots) {
    out[o++] = s.x; out[o++] = s.y; out[o++] = s.z; out[o++] = s.s; out[o++] = s.rot; out[o++] = s.kind; out[o++] = s.tint;
  }
  return out;
}
export function* unpackSpots(a: Float64Array): Generator<void, TreeSpot[]> {
  const out: TreeSpot[] = [];
  for (let o = 0; o < a.length; o += SPOT) {
    if (out.length % 4000 === 3999) yield;
    out.push({ x: a[o], y: a[o + 1], z: a[o + 2], s: a[o + 3], rot: a[o + 4], kind: a[o + 5], tint: a[o + 6] });
  }
  return out;
}

/** The buffers in a land, to move rather than copy between threads. */
export const landBuffers = (l: Land): ArrayBuffer[] =>
  [l.heights, l.spots, l.field.half, l.field.nor, l.forest, ...l.tiles.flatMap((t) => [t.position, t.normal, t.edge])].map((a) => a.buffer as ArrayBuffer);
