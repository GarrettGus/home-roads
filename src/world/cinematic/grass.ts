import * as THREE from 'three';
import { CineUniforms, cinematize } from './glsl';
import { TerrainField, seededRandom, smoothstep, valueNoise } from './field';

export interface MeadowLook {
  low: number;
  tipA: number;
  tipB: number;
  height: number;
  /** Flower colours and how much of the meadow they fill (0..1). */
  flowers: number[];
  bloom: number;
}

const CELL = 14;
const REACH = 54;
const TUFTS = 980;
const FLOWERS = 90;

interface Slot { grass: THREE.Mesh; flowers: THREE.Mesh; key: string }

/** Blades of grass and wildflowers around the rider, planted cell by cell as they ride. */
export class Meadow {
  readonly group = new THREE.Group();
  private slots: Slot[] = [];
  private free: Slot[] = [];
  private live = new Map<string, Slot>();
  private disposables: Array<{ dispose(): void }> = [];
  private hit = { dist: 0, y: 0, index: 0 };

  constructor(private field: TerrainField, u: CineUniforms, private look: MeadowLook, density: number) {
    const blades = this.tuftGeometry(7);
    const petals = this.flowerGeometry();
    const c = (hex: number): THREE.Color => new THREE.Color(hex);
    const sway = `
      {
        float t = position.y;
        float gust = sin(uTime * 1.7 + iPos.x * 0.22 + iPos.z * 0.13) * 0.6 + sin(uTime * 3.9 + iPos.x * 0.9) * 0.25;
        float cs = cos(iVar.x), sn = sin(iVar.x);
        vec3 q = position * vec3(iVar.w, iPos.w, iVar.w);
        q = vec3(cs * q.x + sn * q.z, q.y, -sn * q.x + cs * q.z);
        q.xz += vec2(0.8, 0.45) * gust * t * t * 0.16 * iPos.w;
        float d = length(cameraPosition.xz - iPos.xz);
        // Each tuft shrinks away at its own distance, so there is no edge to see.
        float keep = 1.0 - smoothstep(0.55, 1.0, d / ${REACH.toFixed(1)} + iVar.y * 0.42);
        transformed = iPos.xyz + q * keep;
        vT = t; vHue = iVar.z; vRnd = iVar.y;
      }`;
    const head = 'attribute vec4 iPos; attribute vec4 iVar; uniform float uTime; varying float vT; varying float vHue; varying float vRnd;';
    const light = `
      float gback = pow(max(0.0, dot(normalize(vCineWP - cameraPosition), uSunDir)), 3.0);
      reflectedLight.directDiffuse += cineDirect * diffuseColor.rgb * vec3(1.1, 1.05, 0.6) * (0.06 + 0.5 * gback) * vT;`;
    const gm = cinematize(new THREE.MeshLambertMaterial({ side: THREE.DoubleSide }), u, {
      key: 'grass',
      uniforms: { uLow: { value: c(look.low) }, uTipA: { value: c(look.tipA) }, uTipB: { value: c(look.tipB) } },
      vertexHead: head,
      vertexBody: sway,
      vertexNormal: 'objectNormal = normalize(vec3(normal.x * 0.4, 1.0, normal.z * 0.4));',
      fragmentHead: 'varying float vT; varying float vHue; varying float vRnd; uniform vec3 uLow, uTipA, uTipB;',
      color: `
        vec3 tip = mix(uTipA, uTipB, vHue);
        tip = mix(tip, tip.grr * vec3(1.5, 0.95, 0.4), uAutumn * 0.55);
        diffuseColor.rgb = mix(uLow, tip, smoothstep(0.0, 0.85, vT)) * (0.75 + 0.5 * vRnd);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.8, 0.85, 0.92), uSnow * smoothstep(0.15, 0.8, vT) * 0.9);
        cineAO = mix(0.4, 1.0, vT);`,
      normal: 'normal = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz + normal * 0.25);',
      light,
    });
    const cols = Array.from({ length: 4 }, (_, i) => c(look.flowers[i % look.flowers.length]));
    const fm = cinematize(new THREE.MeshLambertMaterial({ side: THREE.DoubleSide }), u, {
      key: 'flowers',
      uniforms: { uCols: { value: cols }, uLow: { value: c(look.low) } },
      vertexHead: `${head} attribute float aPetal; varying float vPetal;`,
      vertexBody: `${sway} vPetal = aPetal;`,
      vertexNormal: 'objectNormal = vec3(0.0, 1.0, 0.0);',
      fragmentHead: 'varying float vT; varying float vHue; varying float vRnd; varying float vPetal; uniform vec3 uCols[4]; uniform vec3 uLow;',
      color: `
        vec3 pc = uCols[int(vHue * 3.99)] * (0.75 + 0.5 * vRnd);
        diffuseColor.rgb = vPetal < 0.5 ? uLow * 1.7 : (vPetal > 1.5 ? vec3(0.75, 0.5, 0.06) : pc);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.8, 0.85, 0.92), uSnow * 0.9);`,
      normal: 'normal = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);',
      light,
    });
    this.disposables.push(gm, fm, blades, petals);

    const n = Math.round(TUFTS * density), nf = Math.round(FLOWERS * density);
    const side = Math.ceil(REACH / CELL) * 2 + 1;
    for (let i = 0; i < side * side; i++) {
      const mk = (src: THREE.BufferGeometry, count: number, mat: THREE.Material): THREE.Mesh => {
        const g = new THREE.InstancedBufferGeometry();
        g.index = src.index;
        for (const [k, a] of Object.entries(src.attributes)) g.setAttribute(k, a);
        g.setAttribute('iPos', new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage));
        g.setAttribute('iVar', new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage));
        g.instanceCount = 0;
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1);
        const m = new THREE.Mesh(g, mat);
        m.receiveShadow = true;
        m.visible = false;
        this.group.add(m);
        this.disposables.push(g);
        return m;
      };
      const slot = { grass: mk(blades, n, gm), flowers: mk(petals, nf, fm), key: '' };
      this.slots.push(slot);
      this.free.push(slot);
    }
  }

  private tuftGeometry(blades: number): THREE.BufferGeometry {
    const rnd = seededRandom(5);
    const pos: number[] = [], nor: number[] = [], idx: number[] = [];
    for (let b = 0; b < blades; b++) {
      const a = rnd() * 6.283, r = 0.02 + rnd() * 0.17, ox = Math.cos(a) * r, oz = Math.sin(a) * r;
      const face = rnd() * 6.283, fx = Math.cos(face), fz = Math.sin(face);
      const w = 0.008 + rnd() * 0.009, lean = 0.12 + rnd() * 0.34, tall = 0.6 + rnd() * 0.4;
      const base = pos.length / 3;
      for (const [t, k] of [[0, 1], [0.45, 0.85], [0.8, 0.5]]) {
        const bend = lean * t * t;
        for (const s of [-1, 1]) {
          pos.push(ox + fx * w * k * s - fz * bend, t * tall, oz + fz * w * k * s + fx * bend);
          nor.push(-fz + fx * s * 0.5, 0.4, fx + fz * s * 0.5);
        }
      }
      pos.push(ox - fz * lean, tall, oz + fx * lean);
      nor.push(-fz, 0.6, fx);
      idx.push(base, base + 1, base + 2, base + 1, base + 3, base + 2, base + 2, base + 3, base + 4, base + 3, base + 5, base + 4, base + 4, base + 5, base + 6);
    }
    return geometry(pos, nor, idx);
  }

  /** Five petals on a stem, tilted to the sky. */
  private flowerGeometry(): THREE.BufferGeometry {
    const pos: number[] = [], idx: number[] = [], part: number[] = [];
    pos.push(-0.006, 0, 0, 0.006, 0, 0, -0.004, 0.96, 0, 0.004, 0.96, 0);
    part.push(0, 0, 0, 0);
    idx.push(0, 1, 2, 1, 3, 2);
    for (let p = 0; p < 6; p++) {
      const a = (p / 6) * 6.283, b = pos.length / 3;
      const pt = (ang: number, r: number, y: number): void => { pos.push(Math.cos(ang) * r, y, Math.sin(ang) * r); };
      pt(a, 0.008, 0.965); pt(a - 0.42, 0.05, 0.985); pt(a, 0.072, 1.0); pt(a + 0.42, 0.05, 0.985);
      part.push(1, 1, 1, 1);
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    const c = pos.length / 3;
    for (let p = 0; p < 5; p++) { const a = (p / 5) * 6.283; pos.push(Math.cos(a) * 0.017, 0.99, Math.sin(a) * 0.017); part.push(2); }
    idx.push(c, c + 1, c + 2, c, c + 2, c + 3, c, c + 3, c + 4);
    const g = geometry(pos, pos.map((_, i) => (i % 3 === 1 ? 1 : 0)), idx);
    g.setAttribute('aPetal', new THREE.Float32BufferAttribute(part, 1));
    return g;
  }

  private plant(slot: Slot, cx: number, cz: number): void {
    const { field, look } = this;
    const rnd = seededRandom((cx * 73856093) ^ (cz * 19349663));
    const fill = (mesh: THREE.Mesh, flower: boolean): void => {
      const g = mesh.geometry as THREE.InstancedBufferGeometry;
      const ip = g.attributes.iPos as THREE.InstancedBufferAttribute, iv = g.attributes.iVar as THREE.InstancedBufferAttribute;
      const pa = ip.array as Float32Array, va = iv.array as Float32Array;
      let n = 0, lo = Infinity, hi = -Infinity;
      for (let i = 0; i < ip.count; i++) {
        const x = (cx + rnd()) * CELL, z = (cz + rnd()) * CELL, r1 = rnd(), r2 = rnd(), r3 = rnd(), r4 = rnd();
        field.nearRoad(x, z, this.hit);
        const road = this.hit.dist;
        if (road < 4.7 + r1 * 1.1) continue;
        const patch = valueNoise(x / 21 + 7, z / 21) * 0.62 + valueNoise(x / 5.5, z / 5.5 + 3) * 0.38;
        if (flower ? patch < 1.05 - look.bloom || road > 48 : patch + r2 * 0.5 < 0.36) continue;
        const y = field.height(x, z);
        if (y - field.waterY < 1.3 + r3) continue;
        const flat = field.flatness(x, z, 2.5);
        if (flat < 0.72 + r4 * 0.1) continue;
        const tall = look.height * (0.55 + 0.75 * patch) * (0.7 + 0.6 * r3) * smoothstep(4.2, 9, road + 1.5);
        pa.set([x, y - 0.03, z, flower ? tall * 1.12 + 0.08 : tall], n * 4);
        va.set([r1 * 6.283, r2, flower ? hueOf(x, z, r4) : r4, flower ? 0.85 + r3 * 0.5 : 0.8 + r1 * 0.7], n * 4);
        lo = Math.min(lo, y);
        hi = Math.max(hi, y);
        n++;
      }
      g.instanceCount = n;
      mesh.visible = n > 0;
      if (n > 0) {
        ip.needsUpdate = iv.needsUpdate = true;
        g.boundingSphere!.center.set((cx + 0.5) * CELL, (lo + hi) / 2, (cz + 0.5) * CELL);
        g.boundingSphere!.radius = CELL * 0.75 + (hi - lo) / 2 + 1;
      }
    };
    fill(slot.grass, false);
    fill(slot.flowers, true);
  }

  /** @param budget cells planted per frame when much is missing; by default few enough that riding never hitches. */
  update(focus: THREE.Vector3, budget = 6): void {
    const cx = Math.floor(focus.x / CELL), cz = Math.floor(focus.z / CELL), r = Math.ceil(REACH / CELL);
    for (const [key, slot] of this.live) {
      const [x, z] = key.split(':').map(Number);
      if (Math.abs(x - cx) > r || Math.abs(z - cz) > r) {
        this.live.delete(key);
        slot.grass.visible = slot.flowers.visible = false;
        this.free.push(slot);
      }
    }
    const want: Array<[number, number, number]> = [];
    for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
      const d = Math.hypot(dx, dz);
      if (d <= r + 0.5 && !this.live.has(`${cx + dx}:${cz + dz}`)) want.push([d, cx + dx, cz + dz]);
    }
    want.sort((a, b) => a[0] - b[0]);
    // On the move only the far edge is missing, where grass is still tiny: one cell at a time.
    const now = want.length < 14 ? 1 : budget;
    for (const [, x, z] of want.slice(0, now)) {
      const slot = this.free.pop();
      if (!slot) break;
      this.plant(slot, x, z);
      this.live.set(`${x}:${z}`, slot);
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}

function hueOf(x: number, z: number, r: number): number {
  // Flowers keep company with their own kind.
  return Math.min(0.999, Math.max(0, valueNoise(x / 11 + 50, z / 11) * 1.5 - 0.25 + (r - 0.5) * 0.25));
}

function geometry(pos: number[], nor: number[], idx: number[]): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setIndex(idx);
  return g;
}
