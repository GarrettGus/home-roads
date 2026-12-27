import * as THREE from 'three';
import { CineUniforms, cinematize, renderQuad } from './glsl';
import { TerrainField, seededRandom, smoothstep, valueNoise } from './field';

export interface TreeKind {
  name: string;
  height: number;
  radius: number;
  leaf: string;
  bark: string;
  branches: THREE.BufferGeometry;
  leaves: THREE.BufferGeometry;
}

interface PackedPart { verts: number; tris: number; pos: number; nor: number; uv: number; idx: number }

/** Reads trees.bin (see scripts/build-cinematic-trees.mjs), pausing after each tree; see inSlices(). */
export function* decodeTrees(bytes: Uint8Array): Generator<void, TreeKind[]> {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const headLen = new DataView(buf).getUint32(0, true);
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, headLen))) as Array<
    Omit<TreeKind, 'branches' | 'leaves'> & { q: number; branches: PackedPart; leaves: PackedPart }
  >;
  const base = 4 + headLen;
  const kinds: TreeKind[] = [];
  for (const m of meta) {
    const part = (p: PackedPart, leafy: boolean): THREE.BufferGeometry => {
      const q = new Int16Array(buf, base + p.pos, p.verts * 3), n8 = new Int8Array(buf, base + p.nor, p.verts * 4);
      const pos = new Float32Array(p.verts * 3), nor = new Float32Array(p.verts * 3);
      for (let i = 0; i < p.verts; i++) {
        for (let k = 0; k < 3; k++) {
          pos[i * 3 + k] = q[i * 3 + k] * m.q;
          nor[i * 3 + k] = n8[i * 4 + k] / 127;
        }
      }
      if (leafy) puffNormals(pos, nor, m.height);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(buf, base + p.uv, p.verts * 2), 2));
      g.setIndex(new THREE.BufferAttribute(new Uint16Array(buf, base + p.idx, p.tris * 3), 1));
      return g;
    };
    kinds.push({ name: m.name, height: m.height, radius: m.radius, leaf: m.leaf, bark: m.bark, branches: part(m.branches, false), leaves: part(m.leaves, true) });
    yield;
  }
  return kinds;
}

/** Leaf cards lit by their own facing look like confetti; lit as one soft crown they look like a tree. */
function puffNormals(pos: Float32Array, nor: Float32Array, height: number): void {
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.length; i += 3) {
    const y = pos[i + 1];
    v.set(pos[i], (y - height * 0.45) * 0.55, pos[i + 2]).normalize();
    v.x += nor[i] * 0.35;
    v.y += nor[i + 1] * 0.35 + 0.25;
    v.z += nor[i + 2] * 0.35;
    v.normalize();
    nor[i] = v.x; nor[i + 1] = v.y; nor[i + 2] = v.z;
  }
}

/* ----------------------------- scattering ---------------------------- */

export interface TreeSpot { x: number; y: number; z: number; s: number; rot: number; kind: number; tint: number }

export interface ForestRule {
  /** Returns the tree kind to plant here, or -1 for none. */
  pick(ctx: { x: number; y: number; z: number; flat: number; road: number; land: number; patch: number; rnd: () => number }): number;
  /** Fraction of forest at this spot that turns gold. */
  gold(kind: number): boolean;
}

/** Plants a forest that is dense beside the road and thins to a pattern in the distance. */
export function* scatterTrees(field: TerrainField, rule: ForestRule, seed: number): Generator<number, TreeSpot[]> {
  const rnd = seededRandom(seed);
  const spots: TreeSpot[] = [];
  const hit = { dist: 0, y: 0, index: 0 };
  const block = 128;
  const x0 = field.minX + 60, z0 = field.minZ + 60, x1 = field.minX + field.size - 60, z1 = field.minZ + field.size - 60;
  const rows = Math.ceil((z1 - z0) / block);
  for (let r = 0; r < rows; r++) {
    for (let bx = x0; bx < x1; bx += block) {
      const bz = z0 + r * block;
      const d = field.roadDistance(bx + block / 2, bz + block / 2) - block * 0.7;
      if (d > 3400) continue;
      const step = d < 140 ? 6.2 : d < 480 ? 9.5 : d < 1300 ? 15 : 24;
      const grow = d < 480 ? 1 : d < 1300 ? 1.16 : 1.4;
      for (let z = bz; z < bz + block; z += step) for (let x = bx; x < bx + block; x += step) {
        const px = x + (rnd() - 0.5) * step * 1.25, pz = z + (rnd() - 0.5) * step * 1.25;
        const rough = field.raw(px, pz);
        const land = rough - field.waterY;
        if (land < 0.9) continue;
        const flat = field.flatness(px, pz, 5);
        if (flat < 0.62) continue;
        field.nearRoad(px, pz, hit);
        const patch = valueNoise(px / 230, pz / 230) * 0.6 + valueNoise(px / 74 + 31, pz / 74) * 0.4;
        const kind = rule.pick({ x: px, y: rough, z: pz, flat, road: hit.dist, land, patch, rnd });
        if (kind < 0) continue;
        spots.push({ x: px, y: field.height(px, pz) - 0.12, z: pz, s: (0.68 + rnd() * 0.62) * grow, rot: rnd() * 6.283, kind, tint: rnd() });
      }
    }
    if (r % 8 === 7) yield r / rows;
  }
  return spots;
}

const FOREST_N = 512;

/** Where the forest is, as texture pixels: darkens the floor and colours far slopes. */
export function forestPixels(field: TerrainField, spots: TreeSpot[], rule: ForestRule): Uint8Array<ArrayBuffer> {
  const n = FOREST_N, wood = new Float32Array(n * n), gold = new Float32Array(n * n);
  const k = n / field.size;
  for (const s of spots) {
    const u = (s.x - field.minX) * k - 0.5, v = (s.z - field.minZ) * k - 0.5;
    const i = Math.floor(u), j = Math.floor(v);
    const area = s.s * s.s * (field.roadDistance(s.x, s.z) > 1300 ? 9 : 1.6);
    for (let dj = 0; dj < 2; dj++) for (let di = 0; di < 2; di++) {
      const w = (di ? u - i : 1 - u + i) * (dj ? v - j : 1 - v + j) * area;
      const o = (j + dj) * n + i + di;
      if (o < 0 || o >= n * n) continue;
      wood[o] += w;
      if (rule.gold(s.kind)) gold[o] += w;
    }
  }
  const data = new Uint8Array(n * n * 2);
  for (let i = 0; i < n * n; i++) {
    data[i * 2] = 255 * (1 - Math.exp(-wood[i] * 0.17));
    data[i * 2 + 1] = wood[i] > 0 ? (255 * gold[i]) / wood[i] : 0;
  }
  return data;
}
export function createForestTexture(data: Uint8Array<ArrayBuffer>): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, FOREST_N, FOREST_N, THREE.RGFormat);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/* ----------------------------- rendering ----------------------------- */

const VIEWS = 8;
/** Atlas pixels per tree and view. */
const CELL_PX = 320;
const WIND = /* glsl */ `
vec3 cineWind(vec3 wp, float amt) {
  float g = 0.55 + 0.45 * sin(uTime * 0.5 + wp.x * 0.011 + wp.z * 0.007);
  return vec3(sin(uTime * 1.3 + wp.x * 0.09 + wp.z * 0.05), 0.0, cos(uTime * 1.1 + wp.z * 0.08)) * amt * g;
}`;

/** Foliage colour by season, shared by the 3D trees and their impostors. */
const FOLIAGE = /* glsl */ `
uniform vec4 uLeafTint[8];
vec3 cineLeaf(vec3 c, float kind, float tint, vec3 n) {
  vec4 t = uLeafTint[int(kind + 0.5)];
  c *= t.rgb * mix(0.78, 1.24, tint);
  // t.a > 0: this tree turns in autumn, each one at its own pace.
  float l = dot(c, vec3(0.3, 0.6, 0.1));
  vec3 turned = mix(vec3(1.5, 0.62, 0.09), vec3(1.35, 0.26, 0.07), fract(tint * 7.3)) * l * 1.5;
  c = mix(c, turned, t.a * uAutumn * smoothstep(0.1, 0.5, tint + 0.35));
  return mix(c, vec3(0.8, 0.85, 0.92), uSnow * smoothstep(0.1, 0.75, n.y) * 0.82);
}`;

const LEAF_LIGHT = /* glsl */ `
  {
    vec3 cv = normalize(cameraPosition - vCineWP);
    float back = pow(max(0.0, dot(-cv, uSunDir)), 3.0);
    float wrap = max(0.0, 0.5 - 0.5 * dot(leafN, uSunDir));
    // Sunlight coming through the leaf: brighter and warmer than sunlight bouncing off it.
    reflectedLight.directDiffuse += cineDirect * diffuseColor.rgb * vec3(1.15, 1.05, 0.6) * (0.1 * wrap + 0.42 * back) * leafy;
  }`;

/** Trees cast shadows as flat cards through their trunks; look up shadow from in front of our own. */
const PAST_SELF = `
#ifdef USE_SHADOWMAP
  worldPosition.xyz += uSunDir * 5.5;
#endif`;

export class CinematicForest {
  readonly group = new THREE.Group();
  private atlas: THREE.WebGLRenderTarget;
  private atlasN: THREE.WebGLRenderTarget;
  private cells = new Map<string, TreeSpot[]>();
  private near: Array<{ branches: THREE.InstancedMesh; leaves: THREE.InstancedMesh } | null> = [];
  /** The trees close enough for a 3D model, by kind. */
  private close: Array<Array<{ s: TreeSpot; m: THREE.Matrix4; ball: THREE.Sphere; seen: boolean }>> = [];
  /** A sphere around each kind of tree at its own size. */
  private balls: THREE.Sphere[] = [];
  private view = new THREE.Frustum();
  private lastX = Infinity;
  private lastZ = Infinity;
  private disposables: Array<{ dispose(): void }> = [];
  private readonly nearCap = 40;

  constructor(
    private renderer: THREE.WebGLRenderer,
    private u: CineUniforms,
    private kinds: TreeKind[],
    private tints: THREE.Vector4[],
    private tex: Record<string, THREE.Texture>,
    private spots: TreeSpot[],
    /** Which kinds this world uses, in atlas-row order. */
    private used: number[]
  ) {
    const make = (): THREE.WebGLRenderTarget =>
      new THREE.WebGLRenderTarget(CELL_PX * VIEWS, CELL_PX * used.length, {
        generateMipmaps: true,
        minFilter: THREE.LinearMipmapLinearFilter,
        magFilter: THREE.LinearFilter,
        anisotropy: 4,
        depthBuffer: false,
      });
    this.atlas = make();
    this.atlasN = make();
  }

  /** Everything slow, with pauses; see inSlices(). */
  *build(): Generator<void, void> {
    const { tex, spots, used, tints } = this;
    yield* this.bakeAtlas();
    const leafTint = { value: Array.from({ length: 8 }, (_, i) => tints[used[i] ?? 0] ?? new THREE.Vector4(1, 1, 1, 0)) };
    yield* this.buildImpostors(spots, leafTint);
    this.buildNear(tex, leafTint);
    yield;
    let n = 0;
    for (const s of spots) {
      if (++n % 4000 === 0) yield;
      const key = `${Math.floor(s.x / 48)}:${Math.floor(s.z / 48)}`;
      const list = this.cells.get(key);
      if (list) list.push(s);
      else this.cells.set(key, [s]);
    }
  }

  private frameOf(kind: TreeKind): { w: number; h: number } {
    const h = kind.height * 1.04;
    return { w: Math.max(h * 0.5, kind.radius * 1.04) * 2, h };
  }

  /** Photographs each tree from eight sides into an albedo atlas and a normal atlas. */
  private *bakeAtlas(): Generator<void, void> {
    const { renderer, tex } = this, cell = CELL_PX;
    const scene = new THREE.Scene();
    const cam = new THREE.OrthographicCamera();
    const frag = (what: string, leaf: boolean) => `
      varying vec2 vUv; varying vec3 vN; uniform sampler2D map;
      void main() {
        vec4 c = texture2D(map, vUv);
        ${leaf ? 'if (c.a < 0.4) discard;' : ''}
        ${what}
      }`;
    const mat = (map: THREE.Texture, leaf: boolean, normal: boolean): THREE.ShaderMaterial =>
      new THREE.ShaderMaterial({
        side: THREE.DoubleSide,
        toneMapped: false,
        uniforms: { map: { value: map } },
        vertexShader: 'varying vec2 vUv; varying vec3 vN; void main() { vUv = uv; vN = normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
        // Square root spreads the dark greens over more of the 8 bits.
        fragmentShader: frag(normal ? `gl_FragColor = vec4(normalize(vN) * 0.5 + 0.5, ${leaf ? '1.0' : '0.5'});` : 'gl_FragColor = vec4(sqrt(c.rgb), 1.0);', leaf),
      });
    // Smoothed one row at a time: a multisampled buffer for the whole atlas would hold 150 MB for as long as the world lives.
    const strip = new THREE.WebGLRenderTarget(cell * VIEWS, cell, { samples: 4, generateMipmaps: false });
    const clear = new THREE.Color();
    try {
      for (const [target, normal] of [[this.atlas, false], [this.atlasN, true]] as const) {
        for (const [row, ki] of this.used.entries()) {
          const k = this.kinds[ki], f = this.frameOf(k);
          const bm = mat(tex[`bark-${k.bark}-color`], false, normal), lm = mat(tex[`leaf-${k.leaf}`], true, normal);
          const a = new THREE.Mesh(k.branches, bm), b = new THREE.Mesh(k.leaves, lm);
          scene.add(a, b);
          Object.assign(cam, { left: -f.w / 2, right: f.w / 2, bottom: 0, top: f.h, near: 0.1, far: 200 });
          cam.updateProjectionMatrix();
          // Others may draw during a pause, so the renderer is handed back as found.
          const auto = renderer.autoClear, alpha = renderer.getClearAlpha();
          renderer.getClearColor(clear);
          renderer.autoClear = false;
          renderer.setClearColor(0x000000, 0);
          strip.viewport.set(0, 0, strip.width, strip.height);
          renderer.setRenderTarget(strip);
          renderer.clear();
          for (let v = 0; v < VIEWS; v++) {
            const an = (v / VIEWS) * Math.PI * 2;
            cam.position.set(Math.cos(an) * 80, 0, Math.sin(an) * 80);
            cam.lookAt(0, 0, 0);
            strip.viewport.set(v * cell, 0, cell, cell);
            renderer.setRenderTarget(strip);
            renderer.render(scene, cam);
          }
          // Smaller sizes are made once, when the last row is in.
          target.texture.generateMipmaps = row === this.used.length - 1;
          // Not copyTextureToTexture(): in this version of three.js it stops working once the GPU has been reset.
          target.viewport.set(0, row * cell, target.width, cell);
          renderQuad(renderer, target, 'uniform sampler2D uFrom; uniform int uUp; void main() { gl_FragColor = texelFetch(uFrom, ivec2(gl_FragCoord.xy) - ivec2(0, uUp), 0); }', { uFrom: { value: strip.texture }, uUp: { value: row * cell } });
          target.viewport.set(0, 0, target.width, target.height);
          renderer.setRenderTarget(null);
          renderer.setClearColor(clear, alpha);
          renderer.autoClear = auto;
          scene.remove(a, b);
          bm.dispose();
          lm.dispose();
          yield;
        }
      }
    } finally {
      strip.dispose();
    }
  }

  private impostorPatch(key: string, leafTint: THREE.IUniform, shadow: boolean) {
    const size = { value: Array.from({ length: 8 }, (_, i) => {
      const f = this.used[i] === undefined ? { w: 1, h: 1 } : this.frameOf(this.kinds[this.used[i]]);
      return new THREE.Vector2(f.w, f.h);
    }) };
    return {
      key,
      uniforms: { uAtlas: { value: this.atlas.texture }, uAtlasN: { value: this.atlasN.texture }, uFrame: size, uLeafTint: leafTint, uRows: { value: this.used.length } },
      vertexHead: `
        attribute vec4 iPos; attribute vec4 iVar;
        uniform vec2 uFrame[8]; uniform float uRows; uniform vec3 uSunDir; uniform float uTime;
        varying vec2 vAt; varying vec4 vVar; varying float vRot; varying float vTreeD;
        ${WIND}`,
      vertexBody: `
        {
          vec3 toEye = ${shadow ? 'uSunDir' : 'cameraPosition - iPos.xyz'};
          vec2 e = normalize(toEye.xz + 1e-4);
          vec3 right = vec3(-e.y, 0.0, e.x) * -1.0;
          vec2 f = uFrame[int(iVar.y + 0.5)] * iPos.w;
          float tall = position.y;
          transformed = iPos.xyz + right * position.x * f.x + vec3(0.0, 1.0, 0.0) * (tall * f.y - 0.15);
          transformed += cineWind(iPos.xyz, 0.22 * tall * tall);
          float ang = atan(e.y, e.x) + iVar.x;
          float view = mod(floor(ang / 0.785398 + 0.5), 8.0);
          vAt = vec2((view + clamp(position.x + 0.5, 0.004, 0.996)) / 8.0, (iVar.y + clamp(tall, 0.003, 0.997)) / uRows);
          vVar = iVar;
          vRot = iVar.x;
          vTreeD = length(cameraPosition.xz - iPos.xz);
        }`,
    };
  }

  private *buildImpostors(spots: TreeSpot[], leafTint: THREE.IUniform): Generator<void, void> {
    const quad = new THREE.PlaneGeometry(1, 1).translate(0, 0.5, 0);
    const mat = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, alphaToCoverage: true });
    const patch = this.impostorPatch('impostor', leafTint, false);
    cinematize(mat, this.u, {
      ...patch,
      fragmentHead: `
        uniform sampler2D uAtlas, uAtlasN;
        varying vec2 vAt; varying vec4 vVar; varying float vRot; varying float vTreeD;
        vec3 leafN; float leafy;
        ${FOLIAGE}`,
      color: `
        {
          vec4 a = texture2D(uAtlas, vAt);
          // Handing over to the 3D model close by, one dithered pixel at a time.
          float swap = smoothstep(uTreeSwap.x, uTreeSwap.y, vTreeD);
          if (swap < cineDither(gl_FragCoord.xy) + 0.001 && uClipY < -1e8) discard;
          float lod = clamp(vTreeD / 900.0, 0.0, 1.0);
          float cov = clamp((a.a - mix(0.42, 0.2, lod)) / max(fwidth(a.a), 0.12) + 0.5, 0.0, 1.0);
          if (cov < 0.02) discard;
          vec4 nn = texture2D(uAtlasN, vAt);
          vec3 al = a.rgb / max(a.a, 0.05);
          al *= al;
          leafN = normalize(nn.rgb / max(nn.a > 0.01 ? a.a : 1.0, 0.05) * 2.0 - 1.0);
          float c = cos(vRot), s = sin(vRot);
          leafN = normalize(vec3(c * leafN.x + s * leafN.z, leafN.y, -s * leafN.x + c * leafN.z));
          leafy = smoothstep(0.6, 0.95, nn.a / max(a.a, 0.05));
          diffuseColor.rgb = mix(al * 1.0, cineLeaf(al, vVar.y, vVar.z, leafN), leafy);
          diffuseColor.a = cov;
          float up = fract(vAt.y * ${this.used.length.toFixed(1)});
          cineAO = mix(0.45, 1.0, up) ;
        }`,
      normal: 'normal = normalize((viewMatrix * vec4(leafN, 0.0)).xyz);',
      light: LEAF_LIGHT,
    });
    const base = mat.onBeforeCompile;
    mat.onBeforeCompile = (sh, r) => {
      base.call(mat, sh, r);
      sh.vertexShader = sh.vertexShader.replace('#include <worldpos_vertex>', `#include <worldpos_vertex>\n${PAST_SELF}`);
    };
    // Trees cast shadows as cards turned to face the sun, so even far trees rake the road.
    const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
    const sp = this.impostorPatch('impostor-shadow', leafTint, true);
    depth.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, sp.uniforms, { uSunDir: this.u.uSunDir, uTime: this.u.uTime });
      sh.vertexShader = sh.vertexShader.replace('#include <common>', `#include <common>\n${sp.vertexHead}`).replace('#include <begin_vertex>', `#include <begin_vertex>\n${sp.vertexBody}`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform sampler2D uAtlas; varying vec2 vAt;')
        .replace('#include <map_fragment>', 'if (texture2D(uAtlas, vAt).a < 0.45) discard;');
    };
    depth.customProgramCacheKey = () => 'cine:impostor-shadow';
    this.disposables.push(quad, mat, depth);

    const row = new Map(this.used.map((k, i) => [k, i]));
    const chunk = 1260;
    const chunks = new Map<string, TreeSpot[]>();
    let n = 0;
    for (const s of spots) {
      if (++n % 4000 === 0) yield;
      const key = `${Math.floor(s.x / chunk)}:${Math.floor(s.z / chunk)}`;
      const l = chunks.get(key);
      if (l) l.push(s);
      else chunks.set(key, [s]);
    }
    for (const list of chunks.values()) {
      const pos = new Float32Array(list.length * 4), vary = new Float32Array(list.length * 4);
      const box = new THREE.Box3(), v = new THREE.Vector3();
      list.forEach((s, i) => {
        pos.set([s.x, s.y, s.z, s.s], i * 4);
        vary.set([s.rot, row.get(s.kind) ?? 0, s.tint, 0], i * 4);
        box.expandByPoint(v.set(s.x, s.y, s.z));
      });
      const g = new THREE.InstancedBufferGeometry();
      g.index = quad.index;
      g.setAttribute('position', quad.attributes.position);
      g.setAttribute('normal', quad.attributes.normal);
      g.setAttribute('uv', quad.attributes.uv);
      g.setAttribute('iPos', new THREE.InstancedBufferAttribute(pos, 4));
      g.setAttribute('iVar', new THREE.InstancedBufferAttribute(vary, 4));
      g.instanceCount = list.length;
      g.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
      g.boundingSphere.radius += 26;
      const m = new THREE.Mesh(g, mat);
      m.castShadow = true;
      m.receiveShadow = true;
      m.customDepthMaterial = depth;
      m.layers.enable(2);
      this.group.add(m);
      this.disposables.push(g);
      yield;
    }
  }

  private buildNear(tex: Record<string, THREE.Texture>, leafTint: THREE.IUniform): void {
    const swap = 'float sw = smoothstep(uTreeSwap.x, uTreeSwap.y, length(cameraPosition.xz - vTree.xz)); if (sw >= cineDither(gl_FragCoord.xy)) discard;';
    this.used.forEach((ki, row) => {
      const k = this.kinds[ki];
      const bark = cinematize(
        new THREE.MeshLambertMaterial({ map: tex[`bark-${k.bark}-color`], normalMap: tex[`bark-${k.bark}-normal`] }),
        this.u,
        {
          key: 'near-bark',
          vertexHead: `varying vec3 vTree; uniform float uTime; ${WIND}`,
          vertexBody: `vTree = instanceMatrix[3].xyz; { float t = position.y / 18.0; transformed += cineWind(vTree, 0.22 * t * t); }`,
          fragmentHead: 'varying vec3 vTree;',
          color: `${swap}\ncineAO = 0.6; diffuseColor.rgb *= 1.1;`,
        }
      );
      const leaf = cinematize(
        new THREE.MeshLambertMaterial({ map: tex[`leaf-${k.leaf}`], side: THREE.DoubleSide, alphaToCoverage: true }),
        this.u,
        {
          key: 'near-leaf',
          uniforms: { uLeafTint: leafTint, uKind: { value: row }, uTall: { value: k.height } },
          vertexHead: `varying vec3 vTree; varying vec3 vLN; varying float vTint; varying float vUp; uniform float uTall, uTime; ${WIND}`,
          vertexBody: `
            vTree = instanceMatrix[3].xyz;
            vTint = instanceMatrix[0].w;
            vUp = position.y / uTall;
            vLN = normalize(mat3(instanceMatrix[0].xyz, instanceMatrix[1].xyz, instanceMatrix[2].xyz) * normal);
            {
              vec3 wp = position + vTree;
              float t = vUp;
              transformed += cineWind(vTree, 0.22 * t * t);
              // Aspen leaves never quite hold still.
              transformed += vec3(sin(uTime * 5.1 + wp.x * 3.1 + uv.x * 4.0), cos(uTime * 4.3 + wp.z * 2.7 + uv.y * 3.0), sin(uTime * 4.7 + wp.y * 3.3)) * 0.028;
            }`,
          fragmentHead: `varying vec3 vTree; varying vec3 vLN; varying float vTint; varying float vUp; uniform float uKind; vec3 leafN; float leafy; ${FOLIAGE}`,
          color: `
            ${swap}
            {
              float cov = clamp((diffuseColor.a - 0.42) / max(fwidth(diffuseColor.a), 0.1) + 0.5, 0.0, 1.0);
              if (cov < 0.02) discard;
              leafN = normalize(vLN);
              leafy = 1.0;
              diffuseColor.rgb = cineLeaf(diffuseColor.rgb, uKind, vTint, leafN);
              diffuseColor.a = cov;
              cineAO = mix(0.45, 1.0, vUp);
            }`,
          normal: 'normal = normalize((viewMatrix * vec4(leafN, 0.0)).xyz);',
          light: LEAF_LIGHT,
        }
      );
      // The tint rides in the unused bottom row of the instance matrix; keep it out of the position maths.
      for (const m of [bark, leaf]) {
        const base = m.onBeforeCompile;
        m.onBeforeCompile = (sh, r) => {
          base.call(m, sh, r);
          sh.vertexShader = `mat4 cineInst(mat4 a) { return mat4(vec4(a[0].xyz, 0.0), a[1], a[2], a[3]); }\n${sh.vertexShader}`
            .replace('cineWP = instanceMatrix * cineWP;', 'cineWP = cineInst(instanceMatrix) * cineWP;')
            .replace('#include <project_vertex>', THREE.ShaderChunk.project_vertex.replace('instanceMatrix * mvPosition', 'cineInst(instanceMatrix) * mvPosition'))
            .replace('#include <worldpos_vertex>', `${THREE.ShaderChunk.worldpos_vertex.replace('instanceMatrix * worldPosition', 'cineInst(instanceMatrix) * worldPosition')}\n${PAST_SELF}`)
            .replace('#include <common>', '#include <common>\nuniform vec3 uSunDir;');
        };
      }
      const b = new THREE.InstancedMesh(k.branches, bark, this.nearCap), l = new THREE.InstancedMesh(k.leaves, leaf, this.nearCap);
      for (const m of [b, l]) {
        m.count = 0;
        m.frustumCulled = false;
        m.receiveShadow = true;
        this.group.add(m);
      }
      this.near[row] = { branches: b, leaves: l };
      const box = new THREE.Box3();
      for (const g of [k.branches, k.leaves]) box.expandByObject(new THREE.Mesh(g));
      this.balls[row] = box.getBoundingSphere(new THREE.Sphere());
      this.disposables.push(bark, leaf, b, l);
    });
  }

  /** Refreshes which trees are drawn as full 3D models. */
  update(camera: THREE.Camera): void {
    const moved = this.findClose(camera.position);
    this.view.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    this.near.forEach((n, row) => {
      if (!n) return;
      let changed = moved;
      for (const t of this.close[row] ?? []) {
        const seen = this.view.intersectsSphere(t.ball);
        if (seen !== t.seen) changed = true;
        t.seen = seen;
      }
      if (!changed) return;
      let count = 0;
      for (const t of this.close[row] ?? []) {
        if (!t.seen) continue;
        n.branches.setMatrixAt(count, t.m);
        n.leaves.setMatrixAt(count, t.m);
        n.leaves.instanceMatrix.array[count * 16 + 3] = t.s.tint;
        count++;
      }
      n.branches.count = n.leaves.count = count;
      n.branches.instanceMatrix.needsUpdate = n.leaves.instanceMatrix.needsUpdate = true;
    });
  }

  /** Lists the trees around a place anew once it has moved far enough; false if it has not. */
  private findClose(focus: THREE.Vector3): boolean {
    if (Math.hypot(focus.x - this.lastX, focus.z - this.lastZ) < 7) return false;
    this.lastX = focus.x;
    this.lastZ = focus.z;
    const reach = this.u.uTreeSwap.value.y + 16;
    const found: Array<{ s: TreeSpot; d: number }> = [];
    const c0 = Math.floor((focus.x - reach) / 48), c1 = Math.floor((focus.x + reach) / 48);
    const r0 = Math.floor((focus.z - reach) / 48), r1 = Math.floor((focus.z + reach) / 48);
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
      for (const s of this.cells.get(`${c}:${r}`) ?? []) {
        const d = Math.hypot(s.x - focus.x, s.z - focus.z);
        if (d < reach) found.push({ s, d });
      }
    }
    found.sort((a, b) => a.d - b.d);
    this.close = this.used.map(() => []);
    const q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), p = new THREE.Vector3(), sc = new THREE.Vector3();
    let full = Infinity;
    for (const { s, d } of found) {
      const row = this.used.indexOf(s.kind);
      const n = this.near[row];
      if (!n) continue;
      if (this.close[row].length >= this.nearCap) {
        full = Math.min(full, d);
        continue;
      }
      const m = new THREE.Matrix4().compose(p.set(s.x, s.y - 0.15, s.z), q.setFromAxisAngle(up, s.rot), sc.setScalar(s.s));
      const ball = this.balls[row].clone().applyMatrix4(m);
      ball.radius += 2; // wind
      this.close[row].push({ s, m, ball, seen: false });
    }
    // In thick forest the pool runs out early: pull the hand-over in so no tree goes missing.
    const far = Math.min(78, full - 9);
    this.u.uTreeSwap.value.set(Math.max(4, far - 4), Math.max(8, far));
    return true;
  }

  dispose(): void {
    this.atlas.dispose();
    this.atlasN.dispose();
    for (const d of this.disposables) d.dispose();
  }
}

/** Kinds by name, so worlds can be written without index arithmetic. */
export function kindIndex(kinds: Array<Pick<TreeKind, 'name'>>, name: string): number {
  const i = kinds.findIndex((k) => k.name === name);
  if (i < 0) throw new Error(`Unknown tree ${name}`);
  return i;
}
export { smoothstep };
