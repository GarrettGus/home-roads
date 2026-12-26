import * as THREE from 'three';
import { seededRandom } from './field';

/** Pixels of the textures below, painted once and shared by every world. */
export const painted: Record<string, Uint8Array<ArrayBuffer>> = {};
/** Paints whatever is not painted yet; meant for a worker. */
export function paintNoise(): Record<string, Uint8Array<ArrayBuffer>> {
  return {
    surface: surfaceNoisePixels(),
    water: waterNormalsPixels(),
    cloud: cloudNoisePixels(),
    rock: rockPixels(),
  };
}

/** Tileable gradient noise on a `period`-cell torus. */
function tilePerlin(seed: number, period: number, dims: 2 | 3) {
  const rand = seededRandom(seed);
  const count = dims === 3 ? period ** 3 : period ** 2;
  const g = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const a = rand() * Math.PI * 2, c = dims === 3 ? rand() * 2 - 1 : 0, s = Math.sqrt(1 - c * c);
    g[i * 3] = Math.cos(a) * s;
    g[i * 3 + 1] = Math.sin(a) * s;
    g[i * 3 + 2] = c;
  }
  const f = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
  return (x: number, y: number, z = 0): number => {
    x *= period; y *= period; z *= period;
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    const fx = x - xi, fy = y - yi, fz = dims === 3 ? z - zi : 0;
    const u = f(fx), v = f(fy), w = f(fz);
    let r = 0;
    for (let k = 0; k < (dims === 3 ? 2 : 1); k++) for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
      const X = (xi + i) % period, Y = (yi + j) % period, Z = dims === 3 ? (zi + k) % period : 0;
      const o = (Z * period * period + Y * period + X) * 3;
      const d = g[o] * (fx - i) + g[o + 1] * (fy - j) + g[o + 2] * (fz - k);
      r += d * (i ? u : 1 - u) * (j ? v : 1 - v) * (dims === 3 ? (k ? w : 1 - w) : 1);
    }
    return r;
  };
}

/** Tileable inverted cellular noise: puffy blobs, the shape of cumulus. */
function tileWorley(seed: number, period: number) {
  const rand = seededRandom(seed);
  const p = new Float32Array(period ** 3 * 3).map(() => rand());
  return (x: number, y: number, z: number): number => {
    x *= period; y *= period; z *= period;
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    let best = 9;
    for (let k = -1; k <= 1; k++) for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const X = (xi + i + period) % period, Y = (yi + j + period) % period, Z = (zi + k + period) % period;
      const o = (Z * period * period + Y * period + X) * 3;
      const dx = xi + i + p[o] - x, dy = yi + j + p[o + 1] - y, dz = zi + k + p[o + 2] - z;
      const d = dx * dx + dy * dy + dz * dz;
      if (d < best) best = d;
    }
    return 1 - Math.min(1, Math.sqrt(best));
  };
}

/** R: billowy cloud shape. G: finer billows that eat its edges. */
export function createCloudNoise(): THREE.Data3DTexture {
  const n = 48, data = (painted.cloud ??= cloudNoisePixels());
  const tex = new THREE.Data3DTexture(data, n, n, n);
  tex.format = THREE.RGFormat;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}
function cloudNoisePixels(): Uint8Array<ArrayBuffer> {
  const n = 48;
  const p1 = tilePerlin(3, 4, 3), p2 = tilePerlin(4, 8, 3), p3 = tilePerlin(5, 16, 3);
  const w1 = tileWorley(6, 4), w2 = tileWorley(7, 8), w3 = tileWorley(8, 16);
  const data = new Uint8Array(n * n * n * 2);
  let o = 0;
  for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const X = x / n, Y = y / n, Z = z / n;
    const per = 0.5 + 0.75 * (p1(X, Y, Z) + 0.5 * p2(X, Y, Z) + 0.25 * p3(X, Y, Z));
    const a = w1(X, Y, Z), b = w2(X, Y, Z), c = w3(X, Y, Z);
    data[o++] = 255 * Math.max(0, Math.min(1, per * 0.55 + (a * 0.625 + b * 0.25 + c * 0.125) * 0.62));
    data[o++] = 255 * Math.max(0, Math.min(1, b * 0.6 + c * 0.4));
  }
  return data;
}

/** RG: slopes of a rough surface (for normals). B: soft fbm. A: sharper crackle. */
export function createSurfaceNoise(): THREE.DataTexture {
  const n = 512, data = (painted.surface ??= surfaceNoisePixels());
  return repeatTexture(data, n);
}
function surfaceNoisePixels(): Uint8Array<ArrayBuffer> {
  const n = 512;
  const oct = [8, 16, 32, 64, 128].map((p, i) => tilePerlin(20 + i, p, 2));
  const h = new Float32Array(n * n), ridge = new Float32Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    let a = 1, s = 0, r = 0;
    for (const f of oct) {
      const v = f(x / n, y / n);
      s += v * a;
      r += (1 - Math.min(1, Math.abs(v) * 3.2)) * a;
      a *= 0.55;
    }
    h[y * n + x] = s;
    ridge[y * n + x] = r / 2.1;
  }
  const data = new Uint8Array(n * n * 4);
  const at = (x: number, y: number) => {
    const i = ((y + n) % n) * n + ((x + n) % n);
    return h[i] * 0.8 - ridge[i] * 0.35;
  };
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = y * n + x;
    data[i * 4] = 127.5 + 127.5 * Math.max(-1, Math.min(1, (at(x - 1, y) - at(x + 1, y)) * 3.2));
    data[i * 4 + 1] = 127.5 + 127.5 * Math.max(-1, Math.min(1, (at(x, y - 1) - at(x, y + 1)) * 3.2));
    data[i * 4 + 2] = 255 * Math.max(0, Math.min(1, 0.5 + h[i] * 0.72));
    data[i * 4 + 3] = 255 * Math.max(0, Math.min(1, ridge[i]));
  }
  return data;
}

/** Tileable water ripples as slopes in RG, height in B: a sum of many wind-aligned waves. */
/**
 * Fractured rock that tiles: plates of stone at several sizes, each tilted its own way,
 * with dark joints between. RG = slope, B = tone, A = 1 in open rock and 0 in the cracks.
 */
export function createRockTexture(): THREE.DataTexture {
  const n = 512, data = (painted.rock ??= rockPixels());
  return repeatTexture(data, n);
}
function rockPixels(): Uint8Array<ArrayBuffer> {
  const n = 512, h = new Float32Array(n * n), tone = new Float32Array(n * n), crack = new Float32Array(n * n).fill(1);
  const layers: Array<[cells: number, amp: number, stretch: number]> = [[5, 1, 1.5], [11, 0.5, 1.3], [27, 0.22, 1], [61, 0.09, 1]];
  layers.forEach(([cells, amp, stretch], li) => {
    const rnd = seededRandom(900 + li * 17), cy = Math.round(cells / stretch), count = cells * cy;
    const px = new Float32Array(count), py = new Float32Array(count), sx = new Float32Array(count), sy = new Float32Array(count), lift = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      px[i] = rnd(); py[i] = rnd();
      sx[i] = (rnd() - 0.5) * 1.7; sy[i] = (rnd() - 0.5) * 1.7; lift[i] = rnd();
    }
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      // Wobble the joints so they don't read as straight-edged mosaic.
      const wob = Math.sin((x / n) * 6.2832 * 3 + li) * 0.12 + Math.sin(((x + 2 * y) / n) * 6.2832 * 7 + li * 2) * 0.07;
      const wob2 = Math.sin((y / n) * 6.2832 * 4 + li) * 0.12 + Math.sin(((y - x) / n) * 6.2832 * 9) * 0.06;
      const u = (x / n) * cells + wob, v = (y / n) * cy + wob2, ui = Math.floor(u), vi = Math.floor(v);
      let d1 = 9, d2 = 9, best = 0, bx = 0, by = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const k = ((((vi + j) % cy) + cy) % cy) * cells + ((((ui + i) % cells) + cells) % cells);
        const dx = ui + i + px[k] - u, dy = vi + j + py[k] - v, d = Math.hypot(dx, dy);
        if (d < d1) { d2 = d1; d1 = d; best = k; bx = dx; by = dy; } else if (d < d2) d2 = d;
      }
      const o = y * n + x, joint = Math.min(1, (d2 - d1) / 0.13);
      h[o] += amp * (lift[best] * 0.9 + bx * sx[best] + by * sy[best] - 0.55 * (1 - joint));
      tone[o] += (lift[best] - 0.5) * (li < 2 ? 0.3 : 0.16);
      if (li < 3) crack[o] = Math.min(crack[o], 1 - (1 - joint) * [0.9, 0.7, 0.45][li]);
    }
  });
  const data = new Uint8Array(n * n * 4);
  const to8 = (v: number): number => Math.max(0, Math.min(255, v * 255));
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const o = y * n + x;
    const dx = h[y * n + ((x + n - 1) % n)] - h[y * n + ((x + 1) % n)], dy = h[((y + n - 1) % n) * n + x] - h[((y + 1) % n) * n + x];
    data[o * 4] = to8(0.5 + dx * 2.2);
    data[o * 4 + 1] = to8(0.5 + dy * 2.2);
    data[o * 4 + 2] = to8(0.55 + tone[o]);
    data[o * 4 + 3] = to8(crack[o]);
  }
  return data;
}

export function createWaterNormals(): THREE.DataTexture {
  const n = 256, data = (painted.water ??= waterNormalsPixels());
  return repeatTexture(data, n);
}
function waterNormalsPixels(): Uint8Array<ArrayBuffer> {
  const n = 256;
  const rand = seededRandom(77);
  const waves = Array.from({ length: 52 }, () => {
    const k = 2 + Math.floor(rand() ** 1.6 * 26);
    const ang = (rand() - 0.5) * 2.5;
    const kx = Math.round(k * Math.cos(ang)), ky = Math.round(k * Math.sin(ang));
    const len = Math.hypot(kx, ky) || 1;
    return { kx: (kx || 1) * 2 * Math.PI, ky: ky * 2 * Math.PI, a: 1 / len ** 1.15, p: rand() * 6.283 };
  });
  const sx = new Float32Array(n * n), sy = new Float32Array(n * n), hh = new Float32Array(n * n);
  let m = 0, mh = 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = y * n + x;
    for (const w of waves) {
      const ph = (w.kx * x) / n + (w.ky * y) / n + w.p;
      // Peaked crests, rounded troughs.
      const c = Math.cos(ph) * w.a * (1 + 0.35 * Math.sin(ph));
      sx[i] += (c * w.kx) / 6.283;
      sy[i] += (c * w.ky) / 6.283;
      hh[i] += Math.sin(ph) * w.a;
    }
    m = Math.max(m, Math.abs(sx[i]), Math.abs(sy[i]));
    mh = Math.max(mh, Math.abs(hh[i]));
  }
  const data = new Uint8Array(n * n * 4);
  for (let i = 0; i < n * n; i++) {
    data[i * 4] = 127.5 + (127.5 * sx[i]) / m;
    data[i * 4 + 1] = 127.5 + (127.5 * sy[i]) / m;
    data[i * 4 + 2] = 127.5 + (127.5 * hh[i]) / mh;
    data[i * 4 + 3] = 255;
  }
  return data;
}

function repeatTexture(data: Uint8Array, n: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, n, n, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}
