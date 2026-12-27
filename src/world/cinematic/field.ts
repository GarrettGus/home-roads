import { Route } from '../../types';

export interface CinematicWorldData {
  grid: { n: number; minX: number; minZ: number; cell: number; lo: number; hi: number };
  waterY: number;
  /** Flat [x, z, ele] triples. */
  road: number[];
  bridges: Array<[number, number]>;
}

export const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v));
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (a: number, b: number, v: number): number => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(x: number, y: number): number {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth value noise in [0, 1]. */
export function valueNoise(x: number, y: number): number {
  const xi = Math.floor(x), yi = Math.floor(y);
  let fx = x - xi, fy = y - yi;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  return lerp(
    lerp(hash2(xi, yi), hash2(xi + 1, yi), fx),
    lerp(hash2(xi, yi + 1), hash2(xi + 1, yi + 1), fx),
    fy
  );
}

/** Undoes writeWorld() in scripts/build-cinematic-worlds.mjs. */
export function decodeHeights(bytes: Uint8Array, grid: CinematicWorldData['grid']): Float32Array {
  const { n, lo, hi } = grid;
  if (bytes.length !== n * n * 2) throw new Error('Terrain file is damaged.');
  const out = new Float32Array(n * n);
  const q = (hi - lo) / 65535;
  for (let z = 0; z < n; z++) {
    let a = 0, b = 0;
    for (let x = 0; x < n; x++) {
      const i = z * n + x;
      const delta = (bytes[i] << 8) | bytes[n * n + i];
      const pred = x === 0 ? 0 : x === 1 ? a : 2 * a - b;
      const v = (pred + delta) & 0xffff;
      out[i] = lo + v * q;
      b = a;
      a = v;
    }
  }
  return out;
}

export interface RoadHit {
  /** Horizontal distance to the road centreline (Infinity when out of reach). */
  dist: number;
  /** Road surface height there, in scene units. */
  y: number;
  index: number;
}

const HASH_CELL = 32;
/** Cut and fill beside the road never reaches further than this. */
const ROAD_REACH = 26;
const ROAD_FLAT = 5.9;

/**
 * Height of the land anywhere, in scene space: the eroded grid, plus fine relief,
 * plus the bench the road is cut into. Everything placed in the world (terrain mesh,
 * trees, grass, walls) reads this one function, so nothing floats or sinks.
 */
export class TerrainField {
  readonly n: number;
  readonly minX: number;
  readonly minZ: number;
  readonly cell: number;
  readonly size: number;
  readonly waterY: number;
  readonly baseEle: number;
  /** Grid heights in scene units (route start = 0). */
  readonly h: Float32Array;
  readonly roadX: Float32Array;
  readonly roadY: Float32Array;
  readonly roadZ: Float32Array;
  readonly roadBridge: Uint8Array;
  private roadHash = new Map<number, number[]>();
  private coarse: number[] = [];

  /** @param shaped heights that already went through a TerrainField (scene units): used as they are. */
  constructor(data: Pick<CinematicWorldData, 'grid' | 'waterY'>, heights: Float32Array, route: Pick<Route, 'points'>, shaped = false) {
    this.n = data.grid.n;
    this.minX = data.grid.minX;
    this.minZ = data.grid.minZ;
    this.cell = data.grid.cell;
    this.size = (this.n - 1) * this.cell;
    this.baseEle = route.points[0].ele;
    this.waterY = data.waterY - this.baseEle;
    this.h = shaped ? heights : heights.map((v) => v - this.baseEle);

    const pts = route.points;
    this.roadX = Float32Array.from(pts, (p) => p.x);
    this.roadY = Float32Array.from(pts, (p) => p.ele - this.baseEle);
    this.roadZ = Float32Array.from(pts, (p) => p.z);
    this.roadBridge = Uint8Array.from(pts, (p) => (p.isBridge ? 1 : 0));
    for (let i = 0; i < pts.length; i++) {
      const cx = Math.floor(pts[i].x / HASH_CELL), cz = Math.floor(pts[i].z / HASH_CELL);
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const key = this.key(cx + dx, cz + dz);
          const list = this.roadHash.get(key);
          if (list) list.push(i);
          else this.roadHash.set(key, [i]);
        }
      }
      if (i % 10 === 0) this.coarse.push(i);
    }
  }

  private key(cx: number, cz: number): number {
    return (cx + 4096) * 8192 + (cz + 4096);
  }

  /** Distance to the road, good to a few metres, at any range. */
  roadDistance(x: number, z: number): number {
    let best = Infinity;
    for (const i of this.coarse) {
      const dx = this.roadX[i] - x, dz = this.roadZ[i] - z;
      const d = dx * dx + dz * dz;
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  }

  /** Exact nearest road point within HASH_CELL metres. */
  nearRoad(x: number, z: number, out: RoadHit): RoadHit {
    out.dist = Infinity;
    out.index = -1;
    const list = this.roadHash.get(this.key(Math.floor(x / HASH_CELL), Math.floor(z / HASH_CELL)));
    if (!list) return out;
    const { roadX, roadY, roadZ } = this;
    const last = roadX.length - 1;
    let ySum = 0, wSum = 0, best = Infinity;
    for (const i of list) {
      const j = Math.min(last, i + 1);
      const ax = roadX[i], az = roadZ[i];
      const ex = roadX[j] - ax, ez = roadZ[j] - az;
      const t = clamp(((x - ax) * ex + (z - az) * ez) / (ex * ex + ez * ez || 1), 0, 1);
      const dx = ax + ex * t - x, dz = az + ez * t - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < best) {
        best = d2;
        out.index = i;
      }
      // Weighted, so the land between two stacked hairpin legs has no seam.
      const w = 1 / (d2 * d2 + 0.01);
      ySum += (roadY[i] + (roadY[j] - roadY[i]) * t) * w;
      wSum += w;
    }
    out.dist = Math.sqrt(best);
    out.y = ySum / wSum;
    return out;
  }

  /** Grid height, Catmull-Rom filtered. Mirrors past the edges so far scenery keeps going. */
  raw(x: number, z: number): number {
    const { n, h } = this;
    const m = n - 1;
    let u = Math.abs((x - this.minX) / this.cell) % (2 * m);
    let v = Math.abs((z - this.minZ) / this.cell) % (2 * m);
    if (u > m) u = 2 * m - u;
    if (v > m) v = 2 * m - v;
    const i = Math.min(m - 1, Math.floor(u)), j = Math.min(m - 1, Math.floor(v));
    const fx = u - i, fz = v - j;
    if (i < 1 || j < 1 || i > n - 3 || j > n - 3) {
      const k = j * n + i;
      return lerp(lerp(h[k], h[k + 1], fx), lerp(h[k + n], h[k + n + 1], fx), fz);
    }
    const wx0 = fx * (-0.5 + fx * (1 - 0.5 * fx)), wx1 = 1 + fx * fx * (-2.5 + 1.5 * fx);
    const wx2 = fx * (0.5 + fx * (2 - 1.5 * fx)), wx3 = fx * fx * (-0.5 + 0.5 * fx);
    const wz0 = fz * (-0.5 + fz * (1 - 0.5 * fz)), wz1 = 1 + fz * fz * (-2.5 + 1.5 * fz);
    const wz2 = fz * (0.5 + fz * (2 - 1.5 * fz)), wz3 = fz * fz * (-0.5 + 0.5 * fz);
    let k = (j - 1) * n + i;
    const r0 = h[k - 1] * wx0 + h[k] * wx1 + h[k + 1] * wx2 + h[k + 2] * wx3;
    k += n;
    const r1 = h[k - 1] * wx0 + h[k] * wx1 + h[k + 1] * wx2 + h[k + 2] * wx3;
    k += n;
    const r2 = h[k - 1] * wx0 + h[k] * wx1 + h[k + 1] * wx2 + h[k + 2] * wx3;
    k += n;
    const r3 = h[k - 1] * wx0 + h[k] * wx1 + h[k + 1] * wx2 + h[k + 2] * wx3;
    return r0 * wz0 + r1 * wz1 + r2 * wz2 + r3 * wz3;
  }

  private hit: RoadHit = { dist: Infinity, y: 0, index: -1 };
  /** Road closeness of the last height() call: 1 on the road, 0 beyond the verge. */
  lastRoadEdge = 0;

  height(x: number, z: number): number {
    let y = this.raw(x, z);
    const hit = this.nearRoad(x, z, this.hit);
    this.lastRoadEdge = 0;
    const land = y - this.waterY;
    // Relief finer than the grid; none underwater so shorelines stay clean.
    const wild = smoothstep(6, 18, hit.dist) * smoothstep(0.4, 4, land);
    if (wild > 0) {
      y +=
        wild *
        ((valueNoise(x / 15, z / 15) - 0.5) * 1.7 +
          (valueNoise(x / 6.1 + 9, z / 6.1) - 0.5) * 0.7 +
          (valueNoise(x / 2.7, z / 2.7 + 5) - 0.5) * 0.24);
    }
    if (hit.dist < ROAD_REACH && !this.roadBridge[hit.index]) {
      const bench = hit.y - 0.13 - 0.05 * smoothstep(4, 6.5, hit.dist);
      const reach = clamp(ROAD_FLAT + 3 + Math.abs(y - bench) * 1.5, ROAD_FLAT + 3, ROAD_REACH);
      const t = smoothstep(ROAD_FLAT, reach, hit.dist);
      y = lerp(bench, y, t);
      this.lastRoadEdge = 1 - smoothstep(4.2, 9, hit.dist);
    }
    return y;
  }

  /** Upward component of the land's normal: 1 is flat, 0 is a wall. */
  flatness(x: number, z: number, e = 3): number {
    const dx = (this.raw(x + e, z) - this.raw(x - e, z)) / (2 * e);
    const dz = (this.raw(x, z + e) - this.raw(x, z - e)) / (2 * e);
    return 1 / Math.sqrt(1 + dx * dx + dz * dz);
  }
}
