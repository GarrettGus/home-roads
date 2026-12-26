import * as THREE from 'three';
import { CineUniforms, cinematize } from './glsl';
import { TerrainField, clamp, seededRandom, smoothstep, valueNoise } from './field';
import { RoadStation } from './ground';

/** Collects triangles with UVs in metres, for masonry and concrete. */
class Builder {
  pos: number[] = [];
  uv: number[] = [];
  idx: number[] = [];
  quad(a: number[], b: number[], c: number[], d: number[], uv: [number, number, number, number]): void {
    const n = this.pos.length / 3;
    this.pos.push(...a, ...b, ...c, ...d);
    const [u0, v0, u1, v1] = uv;
    this.uv.push(u0, v0, u1, v0, u1, v1, u0, v1);
    this.idx.push(n, n + 1, n + 2, n, n + 2, n + 3);
  }
  box(cx: number, cy: number, cz: number, w: number, h: number, d: number, rot = 0, taper = 1): void {
    const c = Math.cos(rot), s = Math.sin(rot);
    const p = (x: number, y: number, z: number): number[] => {
      const k = y > 0 ? taper : 1;
      return [cx + (c * x * w + s * z * d) * k * 0.5, cy + y * h * 0.5, cz + (-s * x * w + c * z * d) * k * 0.5];
    };
    const v = [p(-1, -1, 1), p(1, -1, 1), p(1, 1, 1), p(-1, 1, 1), p(-1, -1, -1), p(1, -1, -1), p(1, 1, -1), p(-1, 1, -1)];
    const y0 = cy - h / 2, y1 = cy + h / 2;
    this.quad(v[0], v[1], v[2], v[3], [0, y0, w, y1]);
    this.quad(v[5], v[4], v[7], v[6], [0, y0, w, y1]);
    this.quad(v[1], v[5], v[6], v[2], [0, y0, d, y1]);
    this.quad(v[4], v[0], v[3], v[7], [0, y0, d, y1]);
    this.quad(v[3], v[2], v[6], v[7], [0, 0, w, d]);
    this.quad(v[4], v[5], v[1], v[0], [0, 0, w, d]);
  }
  mesh(mat: THREE.Material): THREE.Mesh {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setIndex(this.idx);
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, mat);
    m.castShadow = m.receiveShadow = true;
    m.layers.enable(2);
    return m;
  }
}

/** Coursed rubble stone: 2.5 m x 2.5 m, as colour plus a matching normal map. */
export interface StoneTextures { map: THREE.CanvasTexture; normal: THREE.CanvasTexture }

/** Pauses between short stretches of work; see inSlices(). */
export function* paintStone(): Generator<void, StoneTextures> {
  const S = 1024, rnd = seededRandom(31);
  const mk = (fill: string): [HTMLCanvasElement, CanvasRenderingContext2D] => {
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const x = c.getContext('2d')!;
    x.fillStyle = fill;
    x.fillRect(0, 0, S, S);
    return [c, x];
  };
  const [mc, m] = mk('#4b453d');
  const [hc, h] = mk('#000');
  let y = 0;
  while (y < S) {
    const rh = Math.min(S - y, 62 + Math.floor(rnd() * 46));
    const rowH = S - y - rh < 40 ? S - y : rh;
    let x = -rnd() * 120;
    const start = x;
    while (x < S + start) {
      let w = 90 + rnd() * 150;
      if (S + start - (x + w) < 70) w = S + start - x;
      const l = 118 + rnd() * 62, warm = rnd() * 22;
      for (const ox of [0, S]) {
        const g = 4 + rnd() * 2;
        m.fillStyle = `rgb(${l + warm},${l + warm * 0.55},${l * 0.94})`;
        m.beginPath();
        m.roundRect(x + ox + g, y + g, w - g * 2, rowH - g * 2, 13);
        m.fill();
        const v = 150 + rnd() * 80;
        const gr = h.createLinearGradient(0, y, 0, y + rowH);
        gr.addColorStop(0, `rgb(${v * 0.75},0,0)`);
        gr.addColorStop(0.25, `rgb(${v},0,0)`);
        gr.addColorStop(0.8, `rgb(${v * 0.95},0,0)`);
        gr.addColorStop(1, `rgb(${v * 0.55},0,0)`);
        h.fillStyle = gr;
        h.beginPath();
        h.roundRect(x + ox + g, y + g, w - g * 2, rowH - g * 2, 13);
        h.fill();
      }
      x += w;
    }
    y += rowH;
  }
  yield;
  const mi = m.getImageData(0, 0, S, S);
  yield;
  const hi = h.getImageData(0, 0, S, S);
  const H = new Float32Array(S * S);
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
    if (i === 0 && j % 32 === 0) yield;
    const k = j * S + i;
    const n = valueNoise(i / 9, j / 9) * 0.5 + valueNoise(i / 3.1, j / 3.1) * 0.3 + valueNoise(i / 34, j / 34) * 0.5;
    H[k] = hi.data[k * 4] / 255 + n * 0.3;
    const f = 0.62 + n * 0.62;
    const moss = smoothstep(0.62, 0.8, valueNoise(i / 90 + 5, j / 90)) * 0.4;
    mi.data[k * 4] *= f * (1 - moss * 0.5);
    mi.data[k * 4 + 1] *= f * (1 - moss * 0.15);
    mi.data[k * 4 + 2] *= f * (1 - moss * 0.65);
  }
  m.putImageData(mi, 0, 0);
  const out = h.createImageData(S, S);
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
    if (i === 0 && j % 64 === 0) yield;
    const a = H[j * S + ((i + S - 1) % S)] - H[j * S + ((i + 1) % S)], b = H[((j + 1) % S) * S + i] - H[((j + S - 1) % S) * S + i];
    const o = (j * S + i) * 4;
    out.data[o] = clamp(127.5 + a * 210, 0, 255);
    out.data[o + 1] = clamp(127.5 + b * 210, 0, 255);
    out.data[o + 2] = 225;
    out.data[o + 3] = 255;
  }
  h.putImageData(out, 0, 0);
  const wrap = (c: HTMLCanvasElement): THREE.CanvasTexture => {
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8;
    t.repeat.set(0.4, 0.4);
    return t;
  };
  const map = wrap(mc);
  map.colorSpace = THREE.SRGBColorSpace;
  return { map, normal: wrap(hc) };
}

const SNOW_TOPS = `
  {
    vec3 wn = normalize(cross(dFdx(vCineWP), dFdy(vCineWP)));
    float grime = texture2D(uNoiseTex, vec2(vCineWP.x + vCineWP.z, vCineWP.y * 0.35) / 9.0).b;
    diffuseColor.rgb *= 0.62 + 0.75 * grime;
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.84, 0.88, 0.94), uSnow * smoothstep(0.35, 0.8, abs(wn.y)));
  }`;

export function createStoneMaterial(u: CineUniforms, t: { map: THREE.Texture; normal: THREE.Texture }): THREE.Material {
  return cinematize(new THREE.MeshLambertMaterial({ map: t.map, normalMap: t.normal, side: THREE.DoubleSide }), u, { key: 'stone', color: SNOW_TOPS });
}
export function createPlainMaterial(u: CineUniforms, color: number, key = 'plain', opts: Partial<THREE.MeshLambertMaterialParameters> = {}): THREE.MeshLambertMaterial {
  return cinematize(new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide, ...opts }), u, { key, color: SNOW_TOPS });
}

/* ------------------------------ bridges ------------------------------ */

export interface Span { from: number; to: number }

/** Reads position and side vector at distance d along the stations. */
function along(st: RoadStation[], d: number): RoadStation {
  let lo = 0, hi = st.length - 1;
  while (lo < hi - 1) {
    const m = (lo + hi) >> 1;
    if (st[m].d <= d) lo = m;
    else hi = m;
  }
  const a = st[lo], b = st[hi], t = clamp((d - a.d) / Math.max(1e-6, b.d - a.d), 0, 1);
  const mix = (p: number, q: number): number => p + (q - p) * t;
  return { x: mix(a.x, b.x), y: mix(a.y, b.y), z: mix(a.z, b.z), rx: mix(a.rx, b.rx), rz: mix(a.rz, b.rz), d, bridge: a.bridge };
}

/** A curved masonry viaduct on tall round arches. */
export function buildViaduct(st: RoadStation[], span: Span, field: TerrainField, stone: THREE.Material): THREE.Group {
  const g = new THREE.Group(), b = new Builder();
  const d0 = st[span.from].d - 10, d1 = st[span.to].d + 10;
  const bay = 21, n = Math.round((d1 - d0) / bay), w = (d1 - d0) / n, pier = 3.6, open = w - pier;
  const half = 4.7;
  const floor = (s: RoadStation): number => Math.min(field.raw(s.x, s.z), field.waterY) - 3;
  /** Underside of the masonry at distance d: the arch, or the foot of a pier. */
  const under = (d: number): { y: number; pier: boolean } => {
    const k = clamp(Math.floor((d - d0) / w), 0, n - 1), c = d0 + (k + 0.5) * w, q = (d - c) / (open / 2);
    const s = along(st, d);
    if (Math.abs(q) >= 1) return { y: floor(s), pier: true };
    return { y: s.y - 1.6 - (open / 2) * (1 - Math.sqrt(1 - q * q)), pier: false };
  };
  const ds: number[] = [];
  for (let k = 0; k < n; k++) {
    const c = d0 + (k + 0.5) * w;
    ds.push(d0 + k * w);
    for (let i = 0; i <= 22; i++) ds.push(c - Math.cos((i / 22) * Math.PI) * (open / 2) * 0.99999);
  }
  ds.push(d1);
  const P = (s: RoadStation, side: number, y: number): number[] => [s.x + s.rx * side, y, s.z + s.rz * side];
  for (let i = 0; i < ds.length - 1; i++) {
    const a = along(st, ds[i]), c = along(st, ds[i + 1]), ua = under(ds[i]), uc = under(ds[i + 1]);
    const isPier = ua.pier || uc.pier;
    const ya = isPier ? floor(a) : ua.y, yc = isPier ? floor(c) : uc.y;
    for (const side of [-half, half]) {
      // Piers lean out toward the water; the arches between them are flush.
      const foot = isPier ? 1.16 : 1;
      b.quad(P(a, side * foot, ya), P(c, side * foot, yc), P(c, side, c.y + 0.05), P(a, side, a.y + 0.05), [ds[i], ya, ds[i + 1], c.y]);
    }
    if (!isPier) b.quad(P(a, -half, ya), P(c, -half, yc), P(c, half, yc), P(a, half, ya), [0, ds[i], half * 2, ds[i + 1]]);
    if (ua.pier !== uc.pier) {
      const s = ua.pier ? a : c, top = s.y - 1.6 - open / 2;
      b.quad(P(s, -half * 1.16, floor(s)), P(s, half * 1.16, floor(s)), P(s, half, top + 0.3), P(s, -half, top + 0.3), [0, floor(s), half * 2, top]);
    }
  }
  // String course, parapet and cap.
  for (let d = d0; d < d1 - 0.1; d += 3) {
    const a = along(st, d), c = along(st, Math.min(d1, d + 3));
    for (const s of [-1, 1]) {
      const strip = (i0: number, i1: number, y0: number, y1: number): void => {
        const A = P(a, s * i0, a.y + y0), B = P(c, s * i0, c.y + y0), C = P(c, s * i1, c.y + y1), D = P(a, s * i1, a.y + y1);
        b.quad(A, B, C, D, [d, y0 + i0, d + 3, y0 + i0 + Math.hypot(i1 - i0, y1 - y0)]);
      };
      strip(half, half + 0.32, -0.42, -0.36);
      strip(half + 0.32, half + 0.32, -0.36, 0.02);
      strip(half + 0.32, half, 0.02, 0.04);
      strip(half, half, 0.04, 0.96);
      strip(half + 0.09, half + 0.09, 0.96, 1.12);
      strip(half + 0.09, half - 0.56, 1.12, 1.12);
      strip(half - 0.56, half - 0.56, 1.12, 0.96);
      strip(half - 0.47, half - 0.47, 0.96, 0);
      strip(half - 0.47, 3.7, 0.03, 0.03);
    }
  }
  g.add(b.mesh(stone));
  return g;
}

/** One great open concrete arch, in the manner of the 1930s coast-road bridges. */
export function buildArchBridge(st: RoadStation[], span: Span, field: TerrainField, concrete: THREE.Material): THREE.Group {
  const g = new THREE.Group(), b = new Builder();
  const d0 = st[span.from].d - 8, d1 = st[span.to].d + 8, len = d1 - d0;
  const half = 4.9;
  const P = (s: RoadStation, side: number, y: number): number[] => [s.x + s.rx * side, y, s.z + s.rz * side];
  const mid = (d0 + d1) / 2, reach = len * 0.33;
  const ground = (d: number): number => { const s = along(st, d); return field.raw(s.x, s.z); };
  const spring = Math.max(field.waterY + 4, Math.min(ground(mid - reach), ground(mid + reach)) + 1);
  const crown = along(st, mid).y - 3.4;
  const rib = (d: number): number => { const q = (d - mid) / reach; return spring + (crown - spring) * (1 - q * q); };
  // Deck slab and girders
  for (let d = d0; d < d1 - 0.1; d += 4) {
    const a = along(st, d), c = along(st, Math.min(d1, d + 4)), e = d + 4;
    for (const s of [-1, 1]) {
      const strip = (i0: number, i1: number, y0: number, y1: number): void =>
        b.quad(P(a, s * i0, a.y + y0), P(c, s * i0, c.y + y0), P(c, s * i1, c.y + y1), P(a, s * i1, a.y + y1), [d, y0, e, y0 + Math.hypot(i1 - i0, y1 - y0)]);
      strip(half, half, -0.5, 0.06);
      strip(half, 3.7, 0.06, 0.03);
      strip(half - 0.7, half, -0.55, -0.5);
      strip(half - 0.7, half - 0.7, -1.7, -0.55);
      strip(half - 1.3, half - 0.7, -1.7, -1.7);
      strip(half - 1.3, half - 1.3, -0.55, -1.7);
      strip(0, half - 1.3, -0.55, -0.55);
      strip(half - 0.05, half - 0.05, 0.92, 1.1);
      strip(half - 0.33, half - 0.05, 1.1, 1.1);
      strip(half - 0.33, half - 0.33, 1.1, 0.92);
      strip(half - 0.05, half - 0.33, 0.92, 0.92);
    }
  }
  // Balusters
  for (let d = d0; d < d1; d += 1.05) {
    const s = along(st, d), post = Math.round((d - d0) / 1.05) % 8 === 0;
    for (const side of [-1, 1]) b.box(s.x + s.rx * side * (half - 0.19), s.y + (post ? 0.6 : 0.48), s.z + s.rz * side * (half - 0.19), post ? 0.42 : 0.24, post ? 1.2 : 0.96, post ? 0.42 : 0.17, Math.atan2(-s.rz, s.rx));
  }
  // Twin arch ribs, thicker at the feet
  const N = 48;
  for (const side of [-1, 1]) for (let i = 0; i < N; i++) {
    const da = mid - reach + (2 * reach * i) / N, dc = mid - reach + (2 * reach * (i + 1)) / N;
    const a = along(st, da), c = along(st, dc), ya = rib(da), yc = rib(dc);
    const th = (d: number): number => 1.5 + 1.9 * Math.abs((d - mid) / reach) ** 2;
    const i0 = side * (half - 2.6), i1 = side * (half - 0.7);
    b.quad(P(a, i1, ya - th(da)), P(c, i1, yc - th(dc)), P(c, i1, yc), P(a, i1, ya), [da, ya - th(da), dc, ya]);
    b.quad(P(a, i0, ya - th(da)), P(c, i0, yc - th(dc)), P(c, i0, yc), P(a, i0, ya), [da, ya - th(da), dc, ya]);
    b.quad(P(a, i0, ya), P(c, i0, yc), P(c, i1, yc), P(a, i1, ya), [0, da, 1.9, dc]);
    b.quad(P(a, i0, ya - th(da)), P(c, i0, yc - th(dc)), P(c, i1, yc - th(dc)), P(a, i1, ya - th(da)), [0, da, 1.9, dc]);
  }
  // Columns: on the arch over the water, on the ground at each end
  const step = (2 * reach) / 14;
  for (let d = mid - reach - step * Math.floor((mid - reach - d0) / step); d < d1 - 2; d += step) {
    const s = along(st, d), on = Math.abs(d - mid) < reach - 0.5;
    const top = s.y - 1.6, foot = on ? rib(d) - 0.4 : ground(d) - 3;
    if (top - foot < 0.5) continue;
    const rot = Math.atan2(-s.rz, s.rx), main = Math.abs(Math.abs(d - mid) - reach) < step * 0.5;
    for (const side of [-1, 1]) b.box(s.x + s.rx * side * (half - 1.65), (top + foot) / 2, s.z + s.rz * side * (half - 1.65), main ? 2.4 : 1.15, top - foot, main ? 3 : 0.95, rot);
    b.box(s.x, top - 0.5, s.z, half * 1.5, 1, main ? 2.2 : 0.8, rot);
  }
  g.add(b.mesh(concrete));
  return g;
}

/** Low dry-stone wall wherever the ground falls away beside the road. */
export function buildParapets(st: RoadStation[], field: TerrainField, stone: THREE.Material): THREE.Mesh {
  const b = new Builder();
  const wall = 4.75, wide = 0.46;
  for (const side of [-1, 1]) {
    const need = st.map((s) => {
      if (s.bridge) return 0;
      const drop = s.y - Math.max(field.waterY, field.raw(s.x + s.rx * side * 17, s.z + s.rz * side * 17));
      return drop > 3.4 ? 1 : 0;
    });
    // Close small gaps, drop short stubs.
    const on = need.map((_, i) => {
      let c = 0;
      for (let k = -9; k <= 9; k++) c += need[clamp(i + k, 0, need.length - 1)];
      return c > 8 && !st[i].bridge;
    });
    for (let i = 0; i < st.length - 1; i++) {
      if (!on[i] || !on[i + 1]) continue;
      if (i % 26 === 25) continue; // drainage gaps
      const a = st[i], c = st[i + 1];
      const H = (s: RoadStation): number => 0.6 + 0.09 * (valueNoise(s.d / 2.3, side + 3) - 0.5) * 2;
      const P = (s: RoadStation, o: number, y: number): number[] => [s.x + s.rx * side * o, s.y + y, s.z + s.rz * side * o];
      const u: [number, number] = [a.d, c.d];
      b.quad(P(a, wall, -0.3), P(c, wall, -0.3), P(c, wall + 0.03, H(c)), P(a, wall + 0.03, H(a)), [u[0], 0, u[1], 0.9]);
      b.quad(P(a, wall + wide, -1.6), P(c, wall + wide, -1.6), P(c, wall + wide - 0.03, H(c)), P(a, wall + wide - 0.03, H(a)), [u[0], 0, u[1], 2.2]);
      b.quad(P(a, wall + 0.03, H(a)), P(c, wall + 0.03, H(c)), P(c, wall + wide - 0.03, H(c)), P(a, wall + wide - 0.03, H(a)), [u[0], 0.4, u[1], 0.9]);
      if (!on[i - 1] || (i - 1) % 26 === 25) b.quad(P(a, wall, -0.3), P(a, wall + wide, -0.3), P(a, wall + wide, H(a)), P(a, wall, H(a)), [0, 0, wide, 0.9]);
      if (!on[i + 2] || (i + 1) % 26 === 25) b.quad(P(c, wall, -0.3), P(c, wall + wide, -0.3), P(c, wall + wide, H(c)), P(c, wall, H(c)), [0, 0, wide, 0.9]);
    }
  }
  const m = b.mesh(stone);
  m.frustumCulled = false;
  return m;
}

/* ----------------------------- landmarks ----------------------------- */

export interface PlainPalette { white: THREE.Material; roof: THREE.Material; dark: THREE.Material; stone: THREE.Material; glow: THREE.MeshBasicMaterial; red: THREE.Material }

export function buildLighthouse(p: PlainPalette): THREE.Group {
  const g = new THREE.Group();
  const add = (geo: THREE.BufferGeometry, mat: THREE.Material, y: number): THREE.Mesh => {
    const m = new THREE.Mesh(geo, mat);
    m.position.y = y;
    m.castShadow = m.receiveShadow = true;
    m.layers.enable(2);
    g.add(m);
    return m;
  };
  const prof = Array.from({ length: 13 }, (_, i) => { const t = i / 12; return new THREE.Vector2(4.1 - 1.55 * t ** 0.75, t * 25); });
  add(new THREE.LatheGeometry(prof, 40), p.white, 0);
  add(new THREE.CylinderGeometry(3.35, 3.0, 4.6, 40, 1, true), p.red, 14);
  add(new THREE.CylinderGeometry(3.7, 2.9, 0.8, 40), p.white, 25.3);
  for (const y of [26.3, 26.75]) add(new THREE.TorusGeometry(3.55, 0.045, 6, 48).rotateX(Math.PI / 2), p.dark, y);
  for (let i = 0; i < 20; i++) { const a = (i / 20) * 6.283; const m = add(new THREE.CylinderGeometry(0.035, 0.035, 1.1, 5), p.dark, 26.2); m.position.x = Math.cos(a) * 3.55; m.position.z = Math.sin(a) * 3.55; }
  add(new THREE.CylinderGeometry(1.95, 1.95, 1, 24), p.white, 26.2);
  add(new THREE.CylinderGeometry(0.85, 0.85, 2.1, 16), p.glow, 27.9);
  for (let i = 0; i < 10; i++) { const a = (i / 10) * 6.283; const m = add(new THREE.CylinderGeometry(0.06, 0.06, 2.6, 5), p.dark, 28); m.position.x = Math.cos(a) * 1.85; m.position.z = Math.sin(a) * 1.85; }
  add(new THREE.SphereGeometry(2.15, 28, 12, 0, 6.283, 0, 1.45), p.red, 29.1);
  add(new THREE.CylinderGeometry(0.1, 0.1, 1.8, 6), p.dark, 31.8);
  for (let i = 0; i < 4; i++) { const m = add(new THREE.BoxGeometry(0.75, 1.25, 0.3), p.dark, 5 + i * 5.2); const a = 0.6 + i * 0.4, r = 4.0 - 1.55 * ((5 + i * 5.2) / 25) ** 0.75; m.position.x = Math.cos(a) * r; m.position.z = Math.sin(a) * r; m.rotation.y = Math.PI / 2 - a; }
  return g;
}

/** A small house: walls, overhanging pitched roof, windows that light up at dusk. */
export function buildHouse(p: PlainPalette, w: number, d: number, h: number, walls: THREE.Material): THREE.Group {
  const g = new THREE.Group();
  const add = (geo: THREE.BufferGeometry, mat: THREE.Material): THREE.Mesh => {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = m.receiveShadow = true;
    m.layers.enable(2);
    g.add(m);
    return m;
  };
  const rise = w * 0.42;
  const s = new THREE.Shape([[-w / 2, -3], [w / 2, -3], [w / 2, h], [0, h + rise], [-w / 2, h]].map(([x, y]) => new THREE.Vector2(x, y)));
  add(new THREE.ExtrudeGeometry(s, { depth: d, bevelEnabled: false }).translate(0, 0, -d / 2), walls);
  const o = 0.55, k = Math.hypot(w / 2 + o, rise * (1 + (2 * o) / w));
  for (const e of [-1, 1]) {
    const r = add(new THREE.BoxGeometry(k, 0.2, d + 1.1), p.roof);
    const a = Math.atan2(rise, w / 2);
    r.position.set((e * Math.cos(a) * k) / 2, h + rise + 0.12 - (Math.sin(a) * k) / 2, 0);
    r.rotation.z = -e * a;
  }
  add(new THREE.BoxGeometry(0.8, 2, 0.8), walls).position.set(w * 0.22, h + rise * 0.95, d * 0.2);
  const win = (x: number, y: number, z: number, ry: number, ww = 0.95, wh = 1.25): void => {
    const f = add(new THREE.BoxGeometry(ww + 0.26, wh + 0.26, 0.1), p.dark);
    const q = add(new THREE.PlaneGeometry(ww, wh), p.glow);
    f.position.set(x, y, z);
    f.rotation.y = q.rotation.y = ry;
    q.position.set(x + Math.sin(ry) * 0.07, y, z + Math.cos(ry) * 0.07);
  };
  for (let z = -d / 2 + 1.6; z < d / 2 - 1; z += 2.7) for (const e of [-1, 1]) win(e * (w / 2 + 0.01), 1.7, z, (e * Math.PI) / 2);
  for (const e of [-1, 1]) { win(-w * 0.22, 1.7, e * (d / 2 + 0.01), e > 0 ? 0 : Math.PI); win(w * 0.22, 1.7, e * (d / 2 + 0.01), e > 0 ? 0 : Math.PI); }
  return g;
}

export function buildChapel(p: PlainPalette): THREE.Group {
  const g = buildHouse(p, 7, 14, 6, p.white);
  const part = (geo: THREE.BufferGeometry, mat: THREE.Material, y: number): THREE.Mesh => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(0, y, 8.4);
    m.castShadow = m.receiveShadow = true;
    m.layers.enable(2);
    g.add(m);
    return m;
  };
  part(new THREE.BoxGeometry(4.2, 21, 4.2), p.white, 7);
  part(new THREE.BoxGeometry(4.8, 0.4, 4.8), p.stone, 17.6);
  part(new THREE.ConeGeometry(3.3, 11, 4).rotateY(Math.PI / 4), p.roof, 23.2);
  part(new THREE.CylinderGeometry(0.06, 0.06, 2, 5), p.dark, 29.4);
  part(new THREE.BoxGeometry(0.9, 0.12, 0.12), p.dark, 29.6);
  for (const a of [0, 1, 2, 3]) {
    const m = part(new THREE.PlaneGeometry(1.1, 2.3), p.glow, 14.6), r = (a * Math.PI) / 2;
    m.rotation.y = r;
    m.position.x += Math.sin(r) * 2.13;
    m.position.z += Math.cos(r) * 2.13;
  }
  return g;
}

/** Weathered sea stack: a noisy column, cliff-sided and grass-topped (the ground shader does the rest). */
export function stackGeometry(seed: number, height: number, radius: number, arch: boolean): THREE.BufferGeometry {
  const around = 80, up = 60;
  const pos: number[] = [], idx: number[] = [];
  const n = (a: number, y: number, f: number, s: number): number => valueNoise(Math.cos(a) * f + seed * 7.1 + 40, Math.sin(a) * f + y * s + 40);
  for (let j = 0; j <= up; j++) {
    const t = j / up, y = -9 + t * (height + 9);
    const body = t < 0.93 ? 1 : Math.sqrt(Math.max(0, 1 - ((t - 0.93) / 0.07) ** 2));
    for (let i = 0; i <= around; i++) {
      const a = (i / around) * Math.PI * 2;
      let r = radius * (1.18 - 0.42 * t) * (0.62 + 0.75 * n(a, t, 1.1, 0.9));
      // Beds stick out where the rock is hard and undercut where the sea works.
      r += radius * 0.17 * (valueNoise(y / 5.5 + seed, 2) - 0.5) + radius * 0.24 * (n(a, y / 9, 3.6, 1) - 0.5) + radius * 0.09 * (n(a, y / 3, 11, 1) - 0.5);
      r *= 1 - 0.2 * Math.exp(-((y - 1.5) ** 2) / 9);
      r *= body;
      const x = Math.cos(a) * r * (arch ? 1.5 : 1.12), z = Math.sin(a) * r * (arch ? 0.62 : 0.9);
      pos.push(x, y + (t > 0.93 ? (valueNoise(x / 7 + seed, z / 7) - 0.5) * 3 : 0), z);
      if (i < around && j < up) {
        const k = j * (around + 1) + i;
        idx.push(k, k + around + 1, k + 1, k + 1, k + around + 1, k + around + 2);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** A natural arch: a bent, noisy tube of rock standing in the sea. */
export function rockArchGeometry(seed: number, span: number, height: number, thick: number): THREE.BufferGeometry {
  const L = 70, R = 30, pos: number[] = [], idx: number[] = [];
  for (let j = 0; j <= L; j++) {
    const t = j / L, a = Math.PI * t, cx = -Math.cos(a) * span * 0.5, cy = Math.sin(a) ** 0.72 * height - 7;
    const tx = Math.sin(a) * span, ty = Math.cos(a) * height, tl = Math.hypot(tx, ty) || 1;
    const nx = -ty / tl, ny = tx / tl;
    const w = thick * (0.72 + 0.85 * Math.abs(Math.cos(a)) ** 1.6);
    for (let i = 0; i <= R; i++) {
      const b = (i / R) * Math.PI * 2, c = Math.cos(b), s = Math.sin(b);
      const k = w * (0.62 + 0.62 * valueNoise(c * 1.3 + t * 6 + seed, s * 1.3 + 9) + 0.3 * (valueNoise(c * 4 + t * 26, s * 4 + seed) - 0.5));
      const up = c > 0 ? 1.25 : 0.8;
      pos.push(cx + nx * c * k * up, cy + ny * c * k * up, s * k * 1.25);
      if (i < R && j < L) { const q = j * (R + 1) + i; idx.push(q, q + 1, q + R + 1, q + 1, q + R + 2, q + R + 1); }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Hot-air balloon with panelled envelope; `scale` 1 is about 24 m tall. */
export function buildBalloon(u: CineUniforms, colors: number[], glow: THREE.IUniform): THREE.Group {
  const g = new THREE.Group();
  const prof: THREE.Vector2[] = [];
  for (let i = 0; i <= 26; i++) {
    const t = i / 26, a = t * Math.PI * 0.86;
    prof.push(new THREE.Vector2(Math.max(0.02, Math.sin(a) * 8.6 * (t > 0.62 ? 1 - (t - 0.62) * 0.36 : 1)), 13 + Math.cos(a) * 9.6));
  }
  const geo = new THREE.LatheGeometry(prof.reverse(), 48);
  const pos = geo.attributes.position, col = new Float32Array(pos.count * 3), c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const a = Math.atan2(pos.getZ(i), pos.getX(i)), seg = Math.floor(((a + Math.PI) / (Math.PI * 2)) * 24);
    const band = pos.getY(i) > 12 && pos.getY(i) < 15.5;
    c.set(band ? colors[2] : colors[seg % 2]);
    col.set([c.r, c.g, c.b], i * 3);
    const puff = 1 + 0.022 * Math.cos(a * 24);
    pos.setX(i, pos.getX(i) * puff);
    pos.setZ(i, pos.getZ(i) * puff);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.computeVertexNormals();
  const env = new THREE.Mesh(geo, cinematize(new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }), u, {
    key: 'balloon',
    uniforms: { uGlow: glow },
    fragmentHead: 'uniform float uGlow;',
    light: `reflectedLight.directDiffuse += cineDirect * diffuseColor.rgb * 0.13 * max(0.0, 0.6 - dot(normal, normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz)));
            totalEmissiveRadiance += diffuseColor.rgb * vec3(1.0, 0.62, 0.3) * uGlow;`,
  }));
  const basket = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.2, 1.5), createPlainMaterial(u, 0x5a3a20));
  basket.position.y = 0.6;
  g.add(env, basket);
  const rope = new THREE.CylinderGeometry(0.03, 0.03, 3.4, 4);
  for (const [x, z] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const r = new THREE.Mesh(rope, basket.material);
    r.position.set(x * 1.2, 2.8, z * 1.2);
    r.rotation.set(z * 0.28, 0, -x * 0.28);
    g.add(r);
  }
  g.traverse((o) => o.layers.enable(2));
  return g;
}

export function buildSailboat(u: CineUniforms): THREE.Group {
  const g = new THREE.Group();
  const hull = new THREE.SphereGeometry(1, 20, 10, 0, 6.283, 1.57, 1.57);
  hull.scale(1.5, 1.4, 5);
  const white = createPlainMaterial(u, 0xe9e6df), dark = createPlainMaterial(u, 0x6b4526);
  const h = new THREE.Mesh(hull, white);
  h.position.y = 0.9;
  const deck = new THREE.Mesh(new THREE.CircleGeometry(1, 20).rotateX(-Math.PI / 2).scale(1.5, 1, 5), dark);
  deck.position.y = 0.9;
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.09, 13, 6), white);
  mast.position.set(0, 7.2, 0.6);
  const sail = (pts: number[][], belly: number): THREE.Mesh => {
    const s = new THREE.PlaneGeometry(1, 1, 8, 8), p = s.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const a = p.getX(i) + 0.5, b = p.getY(i) + 0.5;
      const z0 = pts[0][0] + (pts[2][0] - pts[0][0]) * b, z1 = pts[1][0] + (pts[2][0] - pts[1][0]) * b;
      const y0 = pts[0][1] + (pts[2][1] - pts[0][1]) * b, y1 = pts[1][1] + (pts[2][1] - pts[1][1]) * b;
      p.setXYZ(i, Math.sin(a * 3.14) * Math.sin(b * 3.14) * belly, y0 + (y1 - y0) * a, z0 + (z1 - z0) * a);
    }
    s.computeVertexNormals();
    return new THREE.Mesh(s, white);
  };
  g.add(h, deck, mast, sail([[0.5, 2.2], [-4.2, 2.3], [0.5, 13.4]], 0.8), sail([[0.8, 1.7], [4.8, 1.3], [0.7, 12]], 0.7));
  g.traverse((o) => o.layers.enable(2));
  return g;
}

/* ----------------------------- waterfalls ---------------------------- */

/** Follows the fall line from a start point to standing water. */
export function traceStream(field: TerrainField, x: number, z: number, max = 260): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  let dx = 0, dz = 0;
  for (let i = 0; i < max; i++) {
    const y = field.raw(x, z);
    out.push(new THREE.Vector3(x, y, z));
    if (y < field.waterY + 0.2) break;
    const e = 6;
    const gx = field.raw(x + e, z) - field.raw(x - e, z), gz = field.raw(x, z + e) - field.raw(x, z - e), l = Math.hypot(gx, gz) || 1;
    dx = dx * 0.55 - (gx / l) * 0.45;
    dz = dz * 0.55 - (gz / l) * 0.45;
    const m = Math.hypot(dx, dz) || 1;
    x += (dx / m) * 5;
    z += (dz / m) * 5;
  }
  return out;
}

export function buildWaterfall(u: CineUniforms, field: TerrainField, path: THREE.Vector3[], width: number): THREE.Mesh {
  const pos: number[] = [], uv: number[] = [], steep: number[] = [], idx: number[] = [];
  let run = 0;
  const lanes = 6;
  path.forEach((p, i) => {
    const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i + 1)];
    const dx = b.x - a.x, dz = b.z - a.z, l = Math.hypot(dx, dz) || 1;
    if (i > 0) run += p.distanceTo(path[i - 1]);
    const s = smoothstep(0.25, 1.1, Math.abs(b.y - a.y) / l), w = width * (0.5 + 0.7 * (i / path.length));
    for (let k = 0; k <= lanes; k++) {
      const q = k / lanes - 0.5, x = p.x - (dz / l) * w * q, z = p.z + (dx / l) * w * q;
      const y = Math.max(field.height(x, z), p.y - 1.2) + 0.55 + s * 0.8 - Math.abs(q) * 0.7;
      pos.push(x - (dx / l) * -s * 0.6, y, z - (dz / l) * -s * 0.6);
      uv.push(k / lanes, run);
      steep.push(s);
      if (i > 0 && k < lanes) { const o = i * (lanes + 1) + k; idx.push(o - lanes - 1, o - lanes, o, o - lanes, o + 1, o); }
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('aSteep', new THREE.Float32BufferAttribute(steep, 1));
  g.setIndex(idx);
  g.computeVertexNormals();
  const mat = cinematize(new THREE.MeshLambertMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide }), u, {
    key: 'waterfall',
    vertexHead: 'attribute float aSteep; varying float vSteep; varying vec2 vFall;',
    vertexBody: 'vSteep = aSteep; vFall = uv;',
    fragmentHead: 'varying float vSteep; varying vec2 vFall;',
    color: `
      {
        float sp = mix(3.0, 13.0, vSteep);
        float a = texture2D(uNoiseTex, vec2(vFall.x * 0.32, vFall.y / 46.0 - uTime * sp / 46.0)).b;
        float b = texture2D(uNoiseTex, vec2(vFall.x * 0.9 + 0.3, vFall.y / 21.0 - uTime * sp * 1.25 / 21.0)).a;
        float edge = smoothstep(0.0, 0.28, vFall.x) * smoothstep(1.0, 0.72, vFall.x);
        float foam = smoothstep(0.34, 0.72, a * 0.8 + b * 0.55 - (1.0 - edge) * 0.4);
        diffuseColor.rgb = mix(vec3(0.16, 0.24, 0.25), vec3(0.88, 0.92, 0.94), mix(foam * 0.7, 0.35 + 0.65 * foam, vSteep));
        diffuseColor.a = clamp(edge * (0.35 + 0.8 * foam + 0.3 * vSteep), 0.0, 1.0);
      }`,
    normal: 'normal = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz + normal * 0.5);',
  });
  const m = new THREE.Mesh(g, mat);
  m.renderOrder = 3;
  m.layers.enable(2);
  return m;
}

/** Gulls (or choughs) wheeling on the updraught. Wings beat in the vertex shader. */
export function buildFlock(u: CineUniforms, count: number, color: number): THREE.InstancedMesh {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0.32, 0, 0, -0.38, 0.52, 0.05, 0.06, 1.15, 0, -0.16, 0, 0, 0.32, 0, 0, -0.38, -0.52, 0.05, 0.06, -1.15, 0, -0.16], 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(Array.from({ length: 8 }, () => [0, 1, 0]).flat(), 3));
  g.setIndex([0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6]);
  const mat = cinematize(new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide }), u, {
    key: 'bird',
    vertexHead: 'uniform float uTime;',
    vertexBody: 'float beat = sin(uTime * 7.0 + instanceMatrix[3].x * 0.05) * (0.4 + 0.6 * sin(uTime * 0.6 + instanceMatrix[3].z)); transformed.y += abs(position.x) * beat * 0.42;',
  });
  const m = new THREE.InstancedMesh(g, mat, count);
  m.frustumCulled = false;
  return m;
}
