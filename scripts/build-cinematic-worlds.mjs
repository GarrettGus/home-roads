#!/usr/bin/env node
/**
 * Builds the terrain and road line for the two invented "cinematic" worlds.
 *
 *   node scripts/build-cinematic-worlds.mjs [aurelia-pass|celestra-coast]
 *
 * Nothing here is real geography. Each world is authored as a road (control
 * points) plus a landform function, then run through hydraulic erosion so the
 * ridges and gullies look like water made them. Output, committed to the repo:
 *
 *   src/data/cinematic/<id>.height.bin  gzip of row-delta uint16 heights
 *   src/data/cinematic/<id>.json        grid metadata + road line (x, z, ele)
 *
 * Coordinates: metres, +X east, +Z south, road starts at (0, 0).
 */
import { gzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '../src/data/cinematic');

/* ------------------------------- maths ------------------------------- */
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, v) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const bump = (v, c, w) => Math.exp(-(((v - c) / w) ** 2));

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 2D gradient noise in about [-1, 1]. */
function makeNoise(seed) {
  const rand = mulberry32(seed);
  const perm = new Uint16Array(512);
  const p = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [p[i], p[j]] = [p[j], p[i]];
  }
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
  const gx = new Float64Array(256), gy = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    const a = (i / 256) * Math.PI * 2;
    gx[i] = Math.cos(a);
    gy[i] = Math.sin(a);
  }
  return (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y);
    const fx = x - xi, fy = y - yi;
    const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
    const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    const X = xi & 255, Y = yi & 255;
    const g = (ix, iy, dx, dy) => {
      const h = perm[perm[(X + ix) & 255] + ((Y + iy) & 255)];
      return gx[h] * dx + gy[h] * dy;
    };
    const a = lerp(g(0, 0, fx, fy), g(1, 0, fx - 1, fy), u);
    const b = lerp(g(0, 1, fx, fy - 1), g(1, 1, fx - 1, fy - 1), u);
    return lerp(a, b, v) * 1.5;
  };
}
const fbm = (n, x, y, oct, gain = 0.5) => {
  let s = 0, a = 1, f = 1, t = 0;
  for (let i = 0; i < oct; i++) {
    s += a * n(x * f + i * 17.3, y * f - i * 9.1);
    t += a;
    a *= gain;
    f *= 2.03;
  }
  return s / t;
};
/** Musgrave-style ridged multifractal in about [0, 1]: sharp crests, smoother valleys. */
const ridged = (n, x, y, oct) => {
  let s = 0, a = 0.5, f = 1, w = 1, t = 0;
  for (let i = 0; i < oct; i++) {
    let r = 1 - Math.abs(n(x * f + i * 31.7, y * f + i * 11.9));
    r = r * r * w;
    w = clamp(r * 1.9, 0, 1);
    s += r * a;
    t += a;
    a *= 0.5;
    f *= 2.07;
  }
  return s / t;
};

/* ------------------------------- road -------------------------------- */
/** Centripetal Catmull-Rom through control points, resampled to an even step. */
function splineRoad(ctrl, step) {
  const pts = [];
  const P = (i) => ctrl[clamp(i, 0, ctrl.length - 1)];
  for (let i = 0; i < ctrl.length - 1; i++) {
    const [p0, p1, p2, p3] = [P(i - 1), P(i), P(i + 1), P(i + 2)];
    const kn = (a, b) => Math.max(1e-3, Math.hypot(b.x - a.x, b.z - a.z) ** 0.5);
    const t0 = 0, t1 = t0 + kn(p0, p1), t2 = t1 + kn(p1, p2), t3 = t2 + kn(p2, p3);
    const n = Math.max(8, Math.ceil(Math.hypot(p2.x - p1.x, p2.z - p1.z) / 2));
    for (let k = 0; k < n; k++) {
      const t = lerp(t1, t2, k / n);
      const at = (key) => {
        const m = (a, b, ta, tb) => (a * (tb - t) + b * (t - ta)) / (tb - ta);
        const A1 = i === 0 ? p1[key] : m(p0[key], p1[key], t0, t1);
        const A2 = m(p1[key], p2[key], t1, t2);
        const A3 = i === ctrl.length - 2 ? p2[key] : m(p2[key], p3[key], t2, t3);
        return m(m(A1, A2, t0, t2), m(A2, A3, t1, t3), t1, t2);
      };
      pts.push({ x: at('x'), z: at('z') });
    }
  }
  pts.push({ x: ctrl.at(-1).x, z: ctrl.at(-1).z });
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
  const total = cum.at(-1), count = Math.round(total / step);
  const out = [];
  let j = 0;
  for (let i = 0; i <= count; i++) {
    const d = (total * i) / count;
    while (j < pts.length - 2 && cum[j + 1] < d) j++;
    const t = clamp((d - cum[j]) / Math.max(1e-6, cum[j + 1] - cum[j]), 0, 1);
    out.push({ x: lerp(pts[j].x, pts[j + 1].x, t), z: lerp(pts[j].z, pts[j + 1].z, t), d });
  }
  return out;
}

/** Elevation profile from [nearest control point index, ele] keys, eased and smoothed. */
function profileRoad(road, ctrl) {
  const keys = ctrl
    .filter((c) => c.y !== undefined)
    .map((c) => {
      let best = 0, bd = Infinity;
      road.forEach((p, i) => {
        const d = (p.x - c.x) ** 2 + (p.z - c.z) ** 2;
        if (d < bd) { bd = d; best = i; }
      });
      return { d: road[best].d, y: c.y };
    });
  const raw = road.map((p) => {
    let k = 0;
    while (k < keys.length - 2 && keys[k + 1].d < p.d) k++;
    const a = keys[k], b = keys[k + 1];
    return lerp(a.y, b.y, clamp((p.d - a.d) / (b.d - a.d), 0, 1));
  });
  const w = 22;
  return raw.map((_, i) => {
    let s = 0, n = 0;
    for (let j = i - w; j <= i + w; j++) {
      const q = 1 + Math.cos((Math.PI * (j - i)) / (w + 1));
      s += raw[clamp(j, 0, raw.length - 1)] * q;
      n += q;
    }
    return s / n;
  });
}

/* ------------------------------ erosion ------------------------------ */
/** Droplet erosion (after Hans T. Beyer, 2015). `mask` 0..1 scales how much a cell may change. */
function erode(h, N, cell, drops, seed, mask, opt = {}) {
  const rand = mulberry32(seed);
  const { inertia = 0.06, capacity = 5, minSlope = 0.01, erodeRate = 0.32, deposit = 0.28, evap = 0.014, steps = 72, radius = 3 } = opt;
  const brush = [];
  let bw = 0;
  for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
    const w = radius - Math.hypot(dx, dy);
    if (w > 0) { brush.push([dy * N + dx, w]); bw += w; }
  }
  for (const b of brush) b[1] /= bw;
  const inv = 1 / cell;
  for (let d = 0; d < drops; d++) {
    let x = radius + 1 + rand() * (N - 2 * radius - 3), y = radius + 1 + rand() * (N - 2 * radius - 3);
    let dx = 0, dy = 0, speed = 1, water = 1, sed = 0;
    for (let s = 0; s < steps; s++) {
      const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, i = yi * N + xi;
      const a = h[i], b = h[i + 1], c = h[i + N], e = h[i + N + 1];
      const gx = ((b - a) * (1 - fy) + (e - c) * fy) * inv, gy = ((c - a) * (1 - fx) + (e - b) * fx) * inv;
      const ho = a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + e * fx * fy;
      dx = dx * inertia - gx * (1 - inertia);
      dy = dy * inertia - gy * (1 - inertia);
      const l = Math.hypot(dx, dy);
      if (l < 1e-6) break;
      dx /= l; dy /= l;
      x += dx; y += dy;
      if (x < radius + 1 || y < radius + 1 || x > N - radius - 3 || y > N - radius - 3) break;
      const xj = x | 0, yj = y | 0, gx2 = x - xj, gy2 = y - yj, j = yj * N + xj;
      const hn = h[j] * (1 - gx2) * (1 - gy2) + h[j + 1] * gx2 * (1 - gy2) + h[j + N] * (1 - gx2) * gy2 + h[j + N + 1] * gx2 * gy2;
      // Capped: uncapped cliffs feed back into bottomless pits and spikes.
      const dh = clamp((hn - ho) * inv, -0.9, 0.9);
      const cap = Math.max(-dh, minSlope) * speed * water * capacity;
      if (sed > cap || dh > 0) {
        const amt = Math.min(0.35, dh > 0 ? Math.min(dh, sed) : (sed - cap) * deposit) * mask[i];
        sed -= amt;
        const q = amt * cell;
        h[i] += q * (1 - fx) * (1 - fy);
        h[i + 1] += q * fx * (1 - fy);
        h[i + N] += q * (1 - fx) * fy;
        h[i + N + 1] += q * fx * fy;
      } else {
        const amt = Math.min((cap - sed) * erodeRate, -dh * 0.5) * mask[i];
        for (const [o, w] of brush) h[i + o] -= amt * w * cell;
        sed += amt;
      }
      speed = Math.min(3, Math.sqrt(Math.max(0, speed * speed - dh * 4)));
      water *= 1 - evap;
    }
  }
}

/** Slopes steeper than `talus` slump, which leaves scree aprons under the faces. */
function thermal(h, N, cell, talus, iters, mask) {
  const lim = talus * cell;
  for (let k = 0; k < iters; k++) {
    for (let y = 1; y < N - 1; y++) for (let x = 1; x < N - 1; x++) {
      const i = y * N + x;
      let bi = -1, bd = lim;
      for (const o of [1, -1, N, -N]) {
        const d = h[i] - h[i + o];
        if (d > bd) { bd = d; bi = i + o; }
      }
      if (bi >= 0) {
        const m = (bd - lim) * 0.28 * mask[i];
        h[i] -= m;
        h[bi] += m;
      }
    }
  }
}

/* ------------------------------- grid -------------------------------- */
function makeGrid(cfg) {
  const { N, size, cx, cz } = cfg;
  const cell = size / (N - 1);
  return { N, size, cell, minX: cx - size / 2, minZ: cz - size / 2, h: new Float32Array(N * N) };
}
const sampleGrid = (g, x, z) => {
  const u = clamp((x - g.minX) / g.cell, 0, g.N - 1.001), v = clamp((z - g.minZ) / g.cell, 0, g.N - 1.001);
  const i = u | 0, j = v | 0, fx = u - i, fy = v - j, k = j * g.N + i;
  return lerp(lerp(g.h[k], g.h[k + 1], fx), lerp(g.h[k + g.N], g.h[k + g.N + 1], fx), fy);
};

/** Distance from every cell to a set of polyline samples, with the index of the nearest one (jump flood). */
function nearestField(g, samples) {
  const { N } = g, near = new Int32Array(N * N).fill(-1);
  const put = (i, s) => {
    const x = Math.round((samples[s].x - g.minX) / g.cell), z = Math.round((samples[s].z - g.minZ) / g.cell);
    if (x >= 0 && z >= 0 && x < N && z < N) near[z * N + x] = s;
  };
  samples.forEach((_, s) => put(0, s));
  const d2 = (x, z, s) => (g.minX + x * g.cell - samples[s].x) ** 2 + (g.minZ + z * g.cell - samples[s].z) ** 2;
  for (let st = N >> 1; st >= 1; st >>= 1) {
    for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) {
      const i = z * N + x;
      let b = near[i], bd = b < 0 ? Infinity : d2(x, z, b);
      for (let dz = -st; dz <= st; dz += st) for (let dx = -st; dx <= st; dx += st) {
        const X = x + dx, Z = z + dz;
        if (X < 0 || Z < 0 || X >= N || Z >= N) continue;
        const s = near[Z * N + X];
        if (s < 0 || s === b) continue;
        const d = d2(x, z, s);
        if (d < bd) { bd = d; b = s; }
      }
      near[i] = b;
    }
  }
  const dist = new Float32Array(N * N);
  for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) dist[z * N + x] = Math.sqrt(d2(x, z, near[z * N + x]));
  return { near, dist };
}

/**
 * Bends the land so it meets the road. The offset between road and land is
 * carried sideways and faded out, so the local slope and gullies survive.
 */
function meetRoad(g, road, nf, reach, keep = () => 1) {
  const off = road.map((p) => (p.bridge ? null : p.y - sampleGrid(g, p.x, p.z)));
  // Bridge spans borrow the offset at each end.
  for (let i = 0; i < off.length; i++) if (off[i] === null) {
    let a = i, b = i;
    while (a > 0 && off[a] === null) a--;
    while (b < off.length - 1 && road[b].bridge) b++;
    off[i] = 0;
  }
  const w = 10;
  const soft = off.map((_, i) => {
    let s = 0;
    for (let j = i - w; j <= i + w; j++) s += off[clamp(j, 0, off.length - 1)];
    return s / (2 * w + 1);
  });
  const { N } = g;
  for (let i = 0; i < N * N; i++) {
    const s = nf.near[i];
    if (road[s].bridge) continue;
    const near = 1 - smooth(20, 90, nf.dist[i]);
    const fall = 1 - smooth(0, reach, nf.dist[i]);
    if (fall <= 0) continue;
    g.h[i] += lerp(soft[s], off[s], near) * fall * keep(i);
  }
}

function writeWorld(id, g, road, meta) {
  const { N } = g;
  let lo = Infinity, hi = -Infinity;
  for (const v of g.h) { if (v < lo) lo = v; if (v > hi) hi = v; }
  const q = (hi - lo) / 65535;
  const u16 = new Uint16Array(N * N);
  for (let z = 0; z < N; z++) {
    let a = 0, b = 0;
    for (let x = 0; x < N; x++) {
      const v = Math.round((g.h[z * N + x] - lo) / q);
      // Second-order row delta: smooth land becomes near-zero bytes.
      const pred = x === 0 ? 0 : x === 1 ? a : 2 * a - b;
      u16[z * N + x] = (v - pred) & 0xffff;
      b = a;
      a = v;
    }
  }
  const lowBytes = Buffer.alloc(N * N), highBytes = Buffer.alloc(N * N);
  for (let i = 0; i < N * N; i++) { lowBytes[i] = u16[i] & 255; highBytes[i] = u16[i] >> 8; }
  const bin = gzipSync(Buffer.concat([highBytes, lowBytes]), { level: 9 });
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, `${id}.height.bin`), bin);
  const r = (v, d = 2) => Number(v.toFixed(d));
  const json = {
    grid: { n: N, minX: r(g.minX), minZ: r(g.minZ), cell: r(g.cell, 6), lo: r(lo, 4), hi: r(hi, 4) },
    ...meta,
    /** Flat [x, z, ele] triples. */
    road: road.flatMap((p) => [r(p.x), r(p.z), r(p.y)]),
    bridges: bridgeRuns(road),
  };
  writeFileSync(join(OUT_DIR, `${id}.json`), JSON.stringify(json) + '\n');
  let up = 0, maxG = 0;
  for (let i = 1; i < road.length; i++) {
    const dy = road[i].y - road[i - 1].y;
    if (dy > 0) up += dy;
    maxG = Math.max(maxG, Math.abs(dy) / (road[i].d - road[i - 1].d));
  }
  console.log(id, `${(bin.length / 1e6).toFixed(2)} MB`, `heights ${lo.toFixed(0)}..${hi.toFixed(0)}`, `road ${(road.at(-1).d / 1000).toFixed(2)} km`, `+${up.toFixed(0)} m`, `max grade ${(maxG * 100).toFixed(1)}%`);
}
function bridgeRuns(road) {
  const out = [];
  let s = -1;
  road.forEach((p, i) => {
    if (p.bridge && s < 0) s = i;
    if (!p.bridge && s >= 0) { out.push([s, i - 1]); s = -1; }
  });
  return out;
}

/* ============================ AURELIA PASS ============================ */
function buildAurelia() {
  const ctrl = [
    { x: 0, z: 0, y: 6 }, { x: 420, z: -70 }, { x: 820, z: 20, y: 5 }, { x: 1240, z: -40 }, { x: 1640, z: -10, y: 8 },
    { x: 2020, z: -170 }, { x: 2300, z: -420, y: 24 },
    // viaduct over the eastern arm of the lake
    { x: 2480, z: -700, y: 27 }, { x: 2600, z: -1020, y: 29 },
    { x: 2700, z: -1330, y: 41 }, { x: 2680, z: -1700, y: 64 }, { x: 2760, z: -2080, y: 88 },
    // hairpins
    { x: 2830, z: -2230 }, { x: 2895, z: -2255, y: 98 }, { x: 2935, z: -2195 }, { x: 2925, z: -1850 }, { x: 2935, z: -1560 },
    { x: 2975, z: -1495, y: 143 }, { x: 3035, z: -1520 }, { x: 3060, z: -1800 }, { x: 3070, z: -2150 },
    { x: 3115, z: -2220, y: 188 }, { x: 3175, z: -2190 }, { x: 3190, z: -1900 }, { x: 3200, z: -1640 },
    { x: 3245, z: -1575, y: 229 }, { x: 3305, z: -1605 }, { x: 3330, z: -1900 }, { x: 3340, z: -2300, y: 273 },
    // balcony road along the north shoulder, high above the lake
    { x: 3240, z: -2680 }, { x: 3020, z: -2960, y: 316 }, { x: 2700, z: -3080 }, { x: 2380, z: -3010, y: 350 },
    { x: 2060, z: -3090 }, { x: 1740, z: -3010, y: 384 }, { x: 1440, z: -3060 }, { x: 1180, z: -2960, y: 408 }, { x: 960, z: -2990, y: 412 },
  ];
  const road = splineRoad(ctrl, 4);
  profileRoad(road, ctrl).forEach((y, i) => (road[i].y = y));
  for (const p of road) p.bridge = p.z < -455 && p.z > -1010 && p.x < 2660;

  const g = makeGrid({ N: 1408, size: 12600, cx: 900, cz: -2100 });
  const { N } = g;
  const n1 = makeNoise(11), n2 = makeNoise(23), n3 = makeNoise(37), n4 = makeNoise(53);
  const rf = nearestField(g, road);

  // Lake as a chain of soft discs; <0 inside, metres outside.
  const discs = [
    [-1150, -900, 420], [-700, -980, 620], [-100, -940, 760], [500, -1000, 800], [1050, -960, 780], [1500, -880, 660],
    [1880, -840, 470], [2200, -780, 300], [2480, -760, 230], [2760, -690, 190], [3020, -590, 130],
  ];
  const lakeSdf = (x, z) => {
    const wx = x + 70 * n2(x / 420, z / 420) + 22 * n3(x / 120, z / 120), wz = z + 70 * n2(x / 420 + 9, z / 420) + 22 * n3(x / 120 + 5, z / 120);
    let k = 0;
    for (const [cx, cz, r] of discs) k += Math.exp(-(Math.hypot(wx - cx, wz - cz) - r) / 90);
    return -90 * Math.log(k);
  };
  // Valley floor spine: lake axis, west outlet (kept low so the evening sun gets in).
  const spine = [];
  const spinePts = [[-6200, 300], [-4200, -350], [-2300, -760], [-900, -950], [1100, -960], [2300, -800], [3000, -600]];
  for (let i = 0; i < spinePts.length - 1; i++) for (let t = 0; t < 1; t += 0.02) spine.push({ x: lerp(spinePts[i][0], spinePts[i + 1][0], t), z: lerp(spinePts[i][1], spinePts[i + 1][1], t) });
  const sf = nearestField(g, spine);

  const lakeD = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const k = j * N + i, x = g.minX + i * g.cell, z = g.minZ + j * g.cell;
    const d = sf.dist[k];
    const ls = (lakeD[k] = lakeSdf(x, z));
    const wx = x + 380 * n1(x / 2100, z / 2100), wz = z + 380 * n1(x / 2100 + 7, z / 2100 + 3);
    const rid = ridged(n2, wx / 2500, wz / 2500, 7);
    const rid2 = ridged(n4, wx / 1050 + 3, wz / 1050, 5);
    // North wall is the hero range; the south stays lower.
    const north = smooth(200, -2600, z + 950);
    const amp = lerp(980, 2350, north);
    const rise = smooth(420, 4300, d) ** 1.12;
    const foot = smooth(120, 1400, d);
    let h = 7 + foot * (70 + 95 * (0.5 + 0.5 * fbm(n3, x / 900, z / 900, 5))) + rise * amp * (0.24 + 0.86 * rid) + rise * 260 * rid2;
    // Two named summits so the skyline has a subject across the water.
    const horn = (px, pz, r, a, e) => a * Math.max(0, 1 - Math.hypot(wx - px, (wz - pz) * 1.1) / r) ** e;
    h += horn(700, -5150, 1900, 1150, 1.35) + horn(-1500, -4700, 1650, 860, 1.3) + horn(2700, -5350, 1700, 780, 1.3) + horn(5200, -2800, 1900, 700, 1.4);
    // West gate stays open.
    h *= lerp(1, 0.45, smooth(-2600, -5200, x) * smooth(1900, 600, d));
    // Lake basin and shore shelf.
    const shore = smooth(0, 150, ls);
    h = ls < 0 ? -1.2 - 34 * smooth(0, -330, ls) - 3.5 * smooth(0, -30, ls) + 1.2 * n3(x / 60, z / 60) : lerp(0.4 + ls * 0.045, h, shore);
    g.h[k] = h;
  }
  const mask = new Float32Array(N * N);
  for (let i = 0; i < N * N; i++) mask[i] = smooth(-4, 60, lakeD[i]) * lerp(0.35, 1, smooth(60, 260, rf.dist[i]));
  // The balcony road looks out over the lake, so the land below it has to fall away.
  const balcony = (slack, reach) => {
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const k = j * N + i, d = rf.dist[k], s = rf.near[k], p = road[s];
      if (d > reach || p.z > -2560) continue;
      const a = road[Math.max(0, s - 3)], b = road[Math.min(road.length - 1, s + 3)];
      const x = g.minX + i * g.cell, z = g.minZ + j * g.cell;
      const side = ((x - p.x) * -(b.z - a.z) + (z - p.z) * (b.x - a.x)) / Math.hypot(b.x - a.x, b.z - a.z); // - is lakeward
      if (side > 0) continue;
      const cap = p.y + slack - 0.42 * Math.max(0, d - 14) + 0.00012 * d * d + 14 * fbm(n3, x / 170, z / 170, 4) * smooth(30, 200, d);
      const w = smooth(0, -14, side) * (1 - smooth(reach * 0.65, reach, d));
      if (g.h[k] > cap) g.h[k] = lerp(g.h[k], cap, w);
    }
  };
  balcony(2, 1250);
  meetRoad(g, road, rf, 420, (i) => smooth(-10, 25, lakeD[i]));
  erode(g.h, N, g.cell, 1500000, 7, mask);
  thermal(g.h, N, g.cell, 1.35, 10, mask);
  erode(g.h, N, g.cell, 350000, 8, mask, { radius: 2, steps: 48 });
  // Deposits must not silt up the shoreline: re-seat the lake bed.
  for (let i = 0; i < N * N; i++) if (lakeD[i] < 0) g.h[i] = Math.min(g.h[i], -0.5 - 0.05 * -lakeD[i]);
  meetRoad(g, road, rf, 200, (i) => smooth(-6, 14, lakeD[i]));
  balcony(1, 420);
  writeWorld('aurelia-pass', g, road, { waterY: 0 });
}

/* =========================== CELESTRA COAST =========================== */
function buildCelestra() {
  const g = makeGrid({ N: 1408, size: 12600, cx: -400, cz: -4000 });
  const { N } = g;
  const n1 = makeNoise(101), n2 = makeNoise(131), n3 = makeNoise(151), n4 = makeNoise(173);

  // The shoreline runs north; x = coast(z). West is open sea.
  const trend = (z) => 210 * Math.sin(z / 760 + 0.5) + 150 * Math.sin(z / 1730 + 2.1) - 230;
  const trend0 = trend(0);
  const cove = (z) => bump(z, -2950, 175);          // bridged inlet
  const bay = (z) => bump(z, -5480, 640);           // beach
  const cape = (z) => bump(z, -8060, 420);
  const head = (z) => bump(z, -8220, 370);          // lighthouse head
  const coast = (z) => trend(z) - trend0 - 62 + 430 * cove(z) + 330 * bay(z) - 570 * head(z) + 26 * n1(z / 210, 3) + 11 * n2(z / 70, 8);
  const smoothCoast = (z) => trend(z) - trend0 - 62 + 330 * bay(z) - 60 * cape(z);

  const elev = [[0, 46], [-900, 78], [-1700, 96], [-2600, 78], [-3300, 82], [-3900, 104], [-4600, 62], [-5150, 24], [-5480, 11], [-5900, 15], [-6700, 62], [-7500, 92], [-8080, 98]];
  const ctrl = [];
  for (let z = 0; z >= -8080; z -= 202) {
    const wig = 34 * Math.sin(z / 175) * (1 - cove(z)) * (1 - 0.7 * bay(z));
    const off = 62 + wig * smooth(0, -400, z) - 26 * bay(z);
    ctrl.push({ x: smoothCoast(z) + off, z });
  }
  ctrl[0].x = 0;
  ctrl.push({ x: ctrl.at(-1).x - 120, z: -8230 }, { x: ctrl.at(-1).x - 250, z: -8290 });
  for (const [z, y] of elev) {
    let b = ctrl[0];
    for (const c of ctrl) if (Math.abs(c.z - z) < Math.abs(b.z - z)) b = c;
    b.y = y;
  }
  ctrl.at(-1).y = 101;
  const x0 = ctrl[0].x;
  for (const c of ctrl) c.x -= x0;
  const road = splineRoad(ctrl, 4);
  profileRoad(road, ctrl).forEach((y, i) => (road[i].y = y));

  const rf = nearestField(g, road);
  const shorePts = [];
  for (let z = g.minZ; z < g.minZ + g.size; z += 5) shorePts.push({ x: coast(z) - x0, z });
  const cf = nearestField(g, shorePts);

  const inland = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const k = j * N + i, x = g.minX + i * g.cell, z = g.minZ + j * g.cell;
    const sgn = x > coast(z) - x0 ? 1 : -1;
    const s = (inland[k] = sgn * cf.dist[k]);
    const b = bay(z), cv = cove(z);
    if (s < 0) {
      const d = -s, lagoon = clamp(b + cv * 0.9, 0, 1);
      const shelf = lerp(5, 1.6, lagoon) * smooth(0, 45, d) + lerp(26, 5, lagoon) * smooth(40, lerp(420, 900, lagoon), d) + 46 * smooth(400, 2400, d);
      const reef = 0.75 * fbm(n3, x / 130, z / 130, 4) * smooth(10, 120, d) * lerp(3.4, 2.4, lagoon);
      g.h[k] = -0.15 - Math.max(0.1, shelf + reef);
      continue;
    }
    const top = road[rf.near[k]].y;
    const wx = x + 220 * n1(x / 1300, z / 1300), wz = z + 220 * n1(x / 1300 + 5, z / 1300);
    // Cliff, then rolling headland, then ribbed green mountains.
    const cliffW = lerp(30, 230, b) + 10 * n2(x / 45, z / 45);
    const cliff = smooth(-2, cliffW, s) ** lerp(0.72, 1.5, b);
    const down = top * cliff;
    const beach = 0.2 + s * 0.045;
    const roll = 9 * fbm(n3, x / 190, z / 190, 4) * smooth(30, 160, s);
    const r = ridged(n2, wx / 1500, wz / 1500, 7), r2 = ridged(n4, wx / 620, wz / 620, 5);
    const rise = smooth(110, 2700, s);
    let h = Math.max(down, beach * b) + roll + 95 * smooth(60, 700, s) + rise * (1180 * (0.2 + 0.95 * r) + 190 * r2);
    // The inlet under the bridge is a ravine that carries on inland to a waterfall wall.
    const axis = Math.abs(z + 2950 + 60 * Math.sin(x / 190));
    const rav = (1 - smooth(18, 165, axis)) * (1 - smooth(500, 1000, s + coast(z) * 0));
    h = lerp(h, Math.min(h, 2 + s * 0.16), rav);
    g.h[k] = h;
  }
  // The bridge reaches as far as the ground does not.
  const gap = road.map((p, i) => (Math.abs(p.z + 2950) < 420 && sampleGrid(g, p.x, p.z) < p.y - 16 ? i : -1)).filter((i) => i >= 0);
  for (let i = gap[0]; i <= gap.at(-1); i++) road[i].bridge = true;
  const mask = new Float32Array(N * N);
  for (let i = 0; i < N * N; i++) mask[i] = smooth(6, 90, inland[i]) * lerp(0.4, 1, smooth(40, 220, rf.dist[i]));
  const keep = (i) => smooth(4, 40, inland[i]);
  meetRoad(g, road, rf, 260, keep);
  erode(g.h, N, g.cell, 1500000, 9, mask);
  thermal(g.h, N, g.cell, 1.7, 6, mask);
  erode(g.h, N, g.cell, 300000, 10, mask, { radius: 2, steps: 48 });
  for (let i = 0; i < N * N; i++) if (inland[i] < 0) g.h[i] = Math.min(g.h[i], -0.2);
  meetRoad(g, road, rf, 130, keep);
  // Sight lines: land falls away on the sea side of the road and climbs gently on the other.
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const k = j * N + i, d = rf.dist[k];
    if (d > 700 || inland[k] < 0) continue;
    const s = rf.near[k], p = road[s], a = road[Math.max(0, s - 3)], b = road[Math.min(road.length - 1, s + 3)];
    const x = g.minX + i * g.cell, z = g.minZ + j * g.cell;
    const l = Math.hypot(b.x - a.x, b.z - a.z);
    const side = ((x - p.x) * -(b.z - a.z) + (z - p.z) * (b.x - a.x)) / l; // + is landward
    const sea = smooth(12, -12, side);
    const drop = lerp(0.11, 0.035, smooth(-7850, -8050, z));
    const cap = lerp(p.y + 3 + 0.27 * d + 0.0006 * d * d, p.y + 1.2 - drop * d, sea) + 1.8 * fbm(n3, x / 90, z / 90, 2) * smooth(8, 40, d);
    const over = g.h[k] - cap;
    if (over > 0) g.h[k] = Math.max(0.6, lerp(cap + Math.min(over, 5 * Math.log1p(over / 5)) * 0.25, g.h[k], smooth(420, 700, d)));
  }
  writeWorld('celestra-coast', g, road, { waterY: 0 });
}

const only = process.argv[2];
if (!only || only === 'aurelia-pass') buildAurelia();
if (!only || only === 'celestra-coast') buildCelestra();
