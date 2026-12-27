import * as THREE from 'three';
import { TerrainField, clamp, smoothstep } from './field';
import { CineUniforms, cinematize, renderQuad } from './glsl';

const CELLS = 32;
const SIDE = CELLS + 1;

export interface TileData {
  position: Float32Array;
  normal: Int8Array;
  edge: Uint8Array;
  center: [number, number, number];
  radius: number;
  distance: number;
}

/**
 * Terrain as tiles whose detail depends on distance to the road, not the camera:
 * the rider never leaves the road, so the mesh can be built once and never pops.
 */
export function planTiles(field: TerrainField): Array<{ x: number; z: number; size: number }> {
  const out: Array<{ x: number; z: number; size: number }> = [];
  const maxD: Record<number, number> = { 160: 34, 320: 210, 640: 1000, 1280: 2600 };
  const split = (x: number, z: number, size: number): void => {
    const half = size / 2;
    const d = field.roadDistance(x + half, z + half) - half * 1.42;
    if (size > 80 && d < (maxD[size] ?? Infinity)) {
      for (const [dx, dz] of [[0, 0], [half, 0], [0, half], [half, half]]) split(x + dx, z + dz, half);
    } else out.push({ x, z, size });
  };
  // Whole kilometres of mirrored land past the edge keep the horizon closed.
  const big = 2560, pad = 5120;
  const x0 = Math.floor((field.minX - pad) / big) * big, z0 = Math.floor((field.minZ - pad) / big) * big;
  for (let z = z0; z < field.minZ + field.size + pad; z += big) {
    for (let x = x0; x < field.minX + field.size + pad; x += big) split(x, z, big);
  }
  return out;
}

export function buildTile(field: TerrainField, t: { x: number; z: number; size: number }): TileData | null {
  const step = t.size / CELLS, w = SIDE + 2;
  const h = new Float32Array(w * w), e = new Float32Array(w * w);
  let lo = Infinity, hi = -Infinity;
  for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) {
    const y = field.height(t.x + (i - 1) * step, t.z + (j - 1) * step);
    h[j * w + i] = y;
    e[j * w + i] = field.lastRoadEdge;
    lo = Math.min(lo, y);
    hi = Math.max(hi, y);
  }
  if (hi < field.waterY - 14) return null; // nothing to see through deep water
  const verts = SIDE * SIDE + SIDE * 4;
  const position = new Float32Array(verts * 3), normal = new Int8Array(verts * 4), edge = new Uint8Array(verts);
  const cx = t.x + t.size / 2, cz = t.z + t.size / 2, cy = (lo + hi) / 2;
  const put = (k: number, i: number, j: number, drop: number): void => {
    const o = (j + 1) * w + i + 1;
    position[k * 3] = t.x + i * step - cx;
    position[k * 3 + 1] = h[o] - drop - cy;
    position[k * 3 + 2] = t.z + j * step - cz;
    const nx = h[o - 1] - h[o + 1], nz = h[o - w] - h[o + w], ny = 2 * step;
    const l = 127 / Math.hypot(nx, ny, nz);
    normal[k * 4] = nx * l;
    normal[k * 4 + 1] = ny * l;
    normal[k * 4 + 2] = nz * l;
    edge[k] = e[o] * 255;
  };
  for (let j = 0; j < SIDE; j++) for (let i = 0; i < SIDE; i++) put(j * SIDE + i, i, j, 0);
  // Skirts hide the hairline cracks between tiles of different detail.
  const drop = step * 1.6;
  for (let i = 0; i < SIDE; i++) {
    put(SIDE * SIDE + i, i, 0, drop);
    put(SIDE * SIDE + SIDE + i, i, CELLS, drop);
    put(SIDE * SIDE + SIDE * 2 + i, 0, i, drop);
    put(SIDE * SIDE + SIDE * 3 + i, CELLS, i, drop);
  }
  return {
    position, normal, edge,
    center: [cx, cy, cz],
    radius: Math.hypot(t.size * 0.71, (hi - lo) / 2 + drop),
    distance: Math.max(0, field.roadDistance(cx, cz) - t.size * 0.71),
  };
}

function tileIndex(): THREE.BufferAttribute {
  const idx: number[] = [];
  for (let j = 0; j < CELLS; j++) for (let i = 0; i < CELLS; i++) {
    const a = j * SIDE + i, b = a + 1, c = a + SIDE, d = c + 1;
    // Alternate the diagonal so ridges don't show a grain.
    if ((i + j) & 1) idx.push(a, c, b, b, c, d);
    else idx.push(a, c, d, a, d, b);
  }
  const base = SIDE * SIDE;
  for (let i = 0; i < CELLS; i++) {
    const n = [i, base + i, 0], s = [CELLS * SIDE + i, base + SIDE + i], w = [i * SIDE, base + SIDE * 2 + i], e = [i * SIDE + CELLS, base + SIDE * 3 + i];
    idx.push(n[0], n[0] + 1, n[1], n[0] + 1, n[1] + 1, n[1]);
    idx.push(s[0], s[1], s[0] + 1, s[0] + 1, s[1], s[1] + 1);
    idx.push(w[0], w[1], w[0] + SIDE, w[0] + SIDE, w[1], w[1] + 1);
    idx.push(e[0], e[0] + SIDE, e[1], e[0] + SIDE, e[1] + 1, e[1]);
  }
  return new THREE.BufferAttribute(new Uint16Array(idx), 1);
}

/** The height grid and its slopes as texture pixels. */
export function fieldPixels(field: TerrainField): { half: Uint16Array<ArrayBuffer>; nor: Uint8Array<ArrayBuffer> } {
  const { n, h, cell } = field;
  const half = new Uint16Array(n * n), nor = new Uint8Array(n * n * 2);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const k = j * n + i;
    half[k] = THREE.DataUtils.toHalfFloat(h[k]);
    const dx = (h[j * n + Math.max(0, i - 1)] - h[j * n + Math.min(n - 1, i + 1)]) / (2 * cell);
    const dz = (h[Math.max(0, j - 1) * n + i] - h[Math.min(n - 1, j + 1) * n + i]) / (2 * cell);
    const l = 1 / Math.sqrt(1 + dx * dx + dz * dz);
    nor[k * 2] = Math.round(127.5 + 127.5 * dx * l);
    nor[k * 2 + 1] = Math.round(127.5 + 127.5 * dz * l);
  }
  return { half, nor };
}

/** Uploads the height grid and its slopes, for the sun-occlusion, water and terrain shaders. */
export function createFieldTextures(n: number, { half, nor }: ReturnType<typeof fieldPixels>): { height: THREE.DataTexture; normal: THREE.DataTexture } {
  const height = new THREE.DataTexture(half, n, n, THREE.RedFormat, THREE.HalfFloatType);
  height.minFilter = height.magFilter = THREE.LinearFilter;
  height.needsUpdate = true;
  const normal = new THREE.DataTexture(nor, n, n, THREE.RGFormat);
  normal.minFilter = THREE.LinearMipmapLinearFilter;
  normal.magFilter = THREE.LinearFilter;
  normal.generateMipmaps = true;
  normal.anisotropy = 8;
  normal.unpackAlignment = 1;
  normal.needsUpdate = true;
  return { height, normal };
}

/**
 * For every spot on the map: how high you would have to stand to see the sun past
 * the mountains (R), and how much of the sky is open (G). One texture gives the
 * long evening shadows, the valley haze and the sun on treetops alike.
 */
export function createSunBlockTarget(): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(768, 768, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
}
export function renderSunBlock(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget, field: TerrainField, height: THREE.Texture, sun: THREE.Vector3): void {
  renderQuad(
    renderer,
    target,
    /* glsl */ `
    varying vec2 vUv;
    uniform sampler2D uH;
    uniform vec3 uSun;
    uniform float uSize, uWater;
    float H(vec2 uv) { return max(uWater, textureLod(uH, clamp(uv, 0.0, 1.0), 0.0).r); }
    void main() {
      float len = max(1e-3, length(uSun.xz)), slope = uSun.y / len;
      vec2 d = uSun.xz / len;
      float top = -1e4, t = 18.0;
      for (int i = 0; i < 150; i++) {
        top = max(top, H(vUv + d * t / uSize) - t * slope);
        t += 7.0 + t * 0.022;
        if (t > 9000.0) break;
      }
      float h0 = H(vUv), open = 0.0;
      for (int a = 0; a < 12; a++) {
        float an = float(a) * 0.5236;
        vec2 dir = vec2(cos(an), sin(an));
        float m = 0.0, r = 14.0;
        for (int k = 0; k < 8; k++) {
          m = max(m, (H(vUv + dir * r / uSize) - h0) / r);
          r *= 1.75;
        }
        open += 1.0 - m / sqrt(1.0 + m * m);
      }
      gl_FragColor = vec4(top, open / 12.0, 0.0, 1.0);
    }`,
    { uH: { value: height }, uSun: { value: sun }, uSize: { value: field.size }, uWater: { value: field.waterY } },
    4
  );
}

export interface GroundLook {
  /** Height (scene units) where permanent snow starts. */
  snowLine: number;
  rockA: number;
  rockB: number;
  grassA: number;
  grassB: number;
  sand: number;
  forest: number;
  forestAutumn: number;
  /** Slope (1 - normal.y) where soil gives way to rock. */
  rockSlope: number;
}

const lin = (hex: number): THREE.Color => new THREE.Color().setHex(hex);

export function createGroundMaterial(u: CineUniforms, look: GroundLook, tex: Record<'grass' | 'dirt' | 'rock', THREE.Texture>, edge: boolean): THREE.MeshLambertMaterial {
  const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
  return cinematize(mat, u, {
    key: `ground${edge ? '-edge' : ''}`,
    uniforms: {
      uGrassTex: { value: tex.grass },
      uDirtTex: { value: tex.dirt },
      uRockTex: { value: tex.rock },
      uSnowLine: { value: look.snowLine },
      uRockSlope: { value: look.rockSlope },
      uRockA: { value: lin(look.rockA) },
      uRockB: { value: lin(look.rockB) },
      uGrassA: { value: lin(look.grassA) },
      uGrassB: { value: lin(look.grassB) },
      uSand: { value: lin(look.sand) },
      uForest: { value: lin(look.forest) },
      uForestAutumn: { value: lin(look.forestAutumn) },
    },
    vertexHead: `${edge ? 'attribute float aEdge;' : ''} varying float vEdge; varying vec3 vWN;`,
    vertexNormal: edge
      ? 'vEdge = aEdge; vWN = objectNormal;'
      : `vEdge = 0.0;
         #ifdef USE_INSTANCING
           vWN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * objectNormal);
         #elif defined(USE_BATCHING)
           vWN = normalize(mat3(modelMatrix) * mat3(batchingMatrix) * objectNormal);
         #else
           vWN = normalize(mat3(modelMatrix) * objectNormal);
         #endif`,
    fragmentHead: /* glsl */ `
      varying float vEdge;
      varying vec3 vWN;
      uniform sampler2D uGrassTex, uDirtTex, uRockTex;
      uniform float uSnowLine, uRockSlope;
      uniform vec3 uRockA, uRockB, uGrassA, uGrassB, uSand, uForest, uForestAutumn;
      vec3 gN;
      vec4 tri(sampler2D t, vec3 p, vec3 w) {
        vec4 r = vec4(0.0);
        if (w.x > 0.02) r += texture2D(t, p.zy) * w.x;
        if (w.y > 0.02) r += texture2D(t, p.xz) * w.y;
        if (w.z > 0.02) r += texture2D(t, p.xy) * w.z;
        return r;
      }
      /** Turns 2D surface slopes on each projection plane into a push on the normal. */
      vec3 triBump(sampler2D t, vec3 p, vec3 w) {
        vec3 r = vec3(0.0);
        if (w.x > 0.02) { vec2 s = texture2D(t, p.zy).rg * 2.0 - 1.0; r += vec3(0.0, s.y, s.x) * w.x; }
        if (w.y > 0.02) { vec2 s = texture2D(t, p.xz).rg * 2.0 - 1.0; r += vec3(s.x, 0.0, s.y) * w.y; }
        if (w.z > 0.02) { vec2 s = texture2D(t, p.xy).rg * 2.0 - 1.0; r += vec3(s.x, s.y, 0.0) * w.z; }
        return r;
      }`,
    color: /* glsl */ `
      {
        vec3 p = vCineWP;
        float camD = length(p - cameraPosition);
        vec2 wuv = cineUv(p.xz);
        vec3 N = normalize(vWN);
        ${edge ? `
        if (all(greaterThan(wuv, vec2(0.0))) && all(lessThan(wuv, vec2(1.0)))) {
          vec2 g = texture2D(uNormalTex, wuv).rg * 2.0 - 1.0;
          vec3 mN = vec3(g.x, sqrt(max(0.02, 1.0 - dot(g, g))), g.y);
          // ...except where the road was cut or banked, which the map does not know about.
          N = normalize(mix(N, mN, smoothstep(60.0, 260.0, camD) * (1.0 - vEdge) * smoothstep(0.34, 0.12, abs(N.y - mN.y))));
        }` : ''}
        vec3 w = pow(abs(N), vec3(5.0));
        w /= w.x + w.y + w.z;
        float slope = 1.0 - N.y;
        float n0 = texture2D(uNoiseTex, p.xz / 1900.0).b;
        float n1 = texture2D(uNoiseTex, p.xz / 420.0 + 0.3).b;
        float n2 = texture2D(uNoiseTex, p.xz / 83.0).b;
        float n3 = texture2D(uNoiseTex, p.xz / 13.0).b;
        float nearT = 1.0 - smoothstep(30.0, 190.0, camD);
        float land = p.y - uWorld.w;

        float rock = smoothstep(uRockSlope, uRockSlope + 0.14, slope + (n2 - 0.5) * 0.17 + (n3 - 0.5) * 0.1);
        // Rock: bands of beds, stained streaks, crackle at every scale.
        vec4 r1 = tri(uNoiseTex, p / vec3(150.0, 210.0, 150.0), w);
        vec4 r2 = tri(uNoiseTex, p / vec3(31.0, 44.0, 31.0), w);
        vec3 bump = triBump(uNoiseTex, p / vec3(240.0, 300.0, 240.0), w) * 0.55 + triBump(uNoiseTex, p / vec3(58.0, 80.0, 58.0), w) * 0.6;
        float bed = texture2D(uNoiseTex, vec2(p.y / 130.0 + n1 * 0.9 + n2 * 0.25, 0.37)).b;
        vec3 rockC = mix(uRockA, uRockB, smoothstep(0.25, 0.8, bed * 0.55 + r1.b * 0.55));
        // Cracks and water stains run down the face, not across it.
        float run = texture2D(uNoiseTex, vec2(dot(p.xz, vec2(0.7, 0.7)) / 26.0, p.y / 150.0)).a * 0.5 + texture2D(uNoiseTex, vec2(dot(p.xz, vec2(-0.7, 0.7)) / 19.0, p.y / 120.0)).a * 0.5;
        rockC *= (0.55 + 0.5 * r2.b + 0.35 * r1.a * r2.a) * mix(1.0, 0.62 + 0.8 * run, 1.0 - w.y);
        vec3 rockT = vec3(1.0);
        if (rock > 0.01 && camD < 420.0) {
          float k = 1.0 - smoothstep(160.0, 420.0, camD);
          // Three sizes of fracture, none a multiple of another, so nothing visibly repeats.
          vec4 a1 = tri(uRockTex, p / 37.0, w), a2 = tri(uRockTex, p.zyx / 13.7 + 0.31, w.zyx);
          vec4 a3 = nearT > 0.0 ? tri(uRockTex, p / 3.9, w) : vec4(0.5, 0.5, 0.55, 1.0);
          float tone = (0.45 + a1.b) * (0.45 + a2.b) * mix(1.0, 0.45 + a3.b, nearT) * mix(0.42, 1.0, a1.a) * mix(0.55, 1.0, a2.a) * mix(1.0, mix(0.65, 1.0, a3.a), nearT);
          rockC *= mix(1.0, tone * 1.12, k);
          bump = mix(bump, bump * 0.5 + triBump(uRockTex, p / 37.0, w) * 1.1 + triBump(uRockTex, p.zyx / 13.7 + 0.31, w.zyx).zyx * 0.9 + triBump(uRockTex, p / 3.9, w) * 0.7 * nearT, k);
        }

        // Meadow
        vec3 gtx = texture2D(uGrassTex, p.xz / 3.1).rgb;
        vec3 gtx2 = texture2D(uGrassTex, p.zx / 17.0).rgb;
        float gl = dot(gtx, vec3(0.3, 0.6, 0.1)) * 12.0;
        float gl2 = dot(gtx2, vec3(0.3, 0.6, 0.1)) * 12.0;
        vec3 grassC = mix(uGrassA, uGrassB, smoothstep(0.28, 0.72, n0 * 0.35 + n1 * 0.4 + n2 * 0.3));
        grassC *= mix(1.0, clamp(0.35 + 0.65 * gl, 0.55, 1.45), nearT) * clamp(gl2, 0.65, 1.35) * (0.78 + 0.45 * n3);
        vec3 dirtT = texture2D(uDirtTex, p.xz / 2.6).rgb;
        vec3 dirtC = dirtT * vec3(2.3, 2.3, 2.2) * (0.75 + 0.5 * n3);
        float bare = smoothstep(0.52, 0.8, n2 * 0.55 + n3 * 0.35 + slope * 0.9);
        vec3 soil = mix(grassC, mix(dirtC, grassC, 0.35), bare * 0.75);

        // Forest seen from afar is a colour of its own, not grass with trees on.
        float wood = texture2D(uForestTex, wuv).r;
        float gold = texture2D(uForestTex, wuv).g;
        vec3 canopy = mix(uForest, uForestAutumn, gold * smoothstep(0.25, 0.7, n2 * 0.6 + n3 * 0.5));
        soil = mix(soil, canopy * (0.55 + 0.8 * n3) , wood * mix(0.6, 0.93, smoothstep(200.0, 900.0, camD)));

        // Scree and gravel aprons
        float scree = smoothstep(uRockSlope - 0.17, uRockSlope, slope + (n3 - 0.5) * 0.12) * (1.0 - rock);
        soil = mix(soil, mix(rockC * 0.95, dirtC, 0.4), scree * 0.62 * (1.0 - wood * 0.7));

        vec3 c = mix(soil, rockC, rock);

        // Shoreline: pale sand or shingle, darker where it is wet.
        float beach = (1.0 - smoothstep(0.7, 3.4, land + (n3 - 0.5) * 1.6)) * (1.0 - smoothstep(0.1, 0.3, slope));
        c = mix(c, uSand * (0.75 + 0.5 * n3) * (0.8 + 1.5 * dot(dirtT, vec3(0.33))), beach);
        float wet = 1.0 - smoothstep(0.05, 0.75, land);
        c *= mix(1.0, 0.45, wet);

        // Verge
        float verge = smoothstep(0.7, 0.98, vEdge + (n3 - 0.5) * 0.5);
        c = mix(c, vec3(0.2, 0.18, 0.145) * (0.35 + 6.5 * dot(dirtT, vec3(0.33))) * (0.65 + 0.6 * n3), verge * 0.85);

        // Snow lies on ledges, not on walls, and thins out downhill.
        float alt = p.y + (n1 - 0.5) * 260.0 + (n2 - 0.5) * 110.0;
        float line = mix(uSnowLine, -1000.0, uSnow);
        float hold = smoothstep(0.58, 0.34, slope + (r2.a - 0.4) * 0.22 + (n3 - 0.5) * 0.1);
        float snow = smoothstep(line - 130.0, line + 240.0, alt) * hold;
        snow = max(snow, uSnow * hold * smoothstep(0.35, 1.2, land) * (1.0 - verge * 0.55));
        snow = smoothstep(0.32, 0.62, snow);
        c = mix(c, vec3(0.86, 0.9, 0.96) * (0.93 + 0.1 * n3), snow);

        float bumpK = mix(0.16 + 0.12 * nearT, 1.0, rock) * mix(1.0, 0.24, snow) * mix(0.45, 1.0, smoothstep(0.0, 0.2, slope));
        vec3 fine = vec3(0.0);
        if (nearT > 0.0) {
          vec2 s = texture2D(uNoiseTex, p.xz / 5.2).rg * 2.0 - 1.0;
          fine = vec3(s.x, 0.0, s.y) * nearT * 0.35 * (1.0 - snow * 0.6);
        }
        gN = normalize(N + bump * bumpK + fine);
        cineAO *= 1.0 - 0.4 * wood * (1.0 - smoothstep(0.0, 500.0, camD));
        cineAO *= mix(1.0, 0.55 + 0.6 * r2.b, rock);
        diffuseColor.rgb = max(c, vec3(0.004));
      }`,
    normal: 'normal = normalize((viewMatrix * vec4(gN, 0.0)).xyz);',
    // Dry grass and snow glow when lit from behind.
    light: 'reflectedLight.directDiffuse += cineDirect * diffuseColor.rgb * 0.05 * pow(max(0.0, dot(normalize(vCineWP - cameraPosition), uSunDir)), 3.0);',
  });
}

export function createTerrainMeshes(tiles: TileData[], mat: THREE.Material): THREE.Group {
  const group = new THREE.Group();
  const index = tileIndex();
  for (const t of tiles) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(t.position, 3));
    // 4 bytes per vertex keeps the attribute aligned; the shader reads xyz.
    g.setAttribute('normal', new THREE.BufferAttribute(t.normal, 4, true));
    g.setAttribute('aEdge', new THREE.BufferAttribute(t.edge, 1, true));
    g.setIndex(index);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), t.radius);
    const m = new THREE.Mesh(g, mat);
    m.position.set(...t.center);
    m.matrixAutoUpdate = false;
    m.updateMatrix();
    m.receiveShadow = t.distance < 160;
    m.layers.enable(2);
    group.add(m);
  }
  return group;
}

/* ------------------------------- road ------------------------------- */

/** Asphalt across 7.6 m x 15.2 m of road: aggregate, tyre polish, patches, cracks, paint. */
export interface AsphaltTextures { map: THREE.CanvasTexture; normal: THREE.DataTexture; rough: THREE.CanvasTexture }

/** Pauses between short stretches of work; see inSlices(). */
export function* paintAsphalt(anisotropy: number): Generator<void, AsphaltTextures> {
  const W = 1024, H = 2048;
  let seed = 9;
  const rnd = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const canvas = (): [HTMLCanvasElement, CanvasRenderingContext2D] => {
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    return [c, c.getContext('2d')!];
  };
  const [mc, m] = canvas();
  const [rc, r] = canvas();
  m.fillStyle = '#55555a';
  m.fillRect(0, 0, W, H);
  r.fillStyle = '#d8d8d8';
  r.fillRect(0, 0, W, H);
  for (let i = 0; i < 46; i++) {
    const x = rnd() * W, y = rnd() * H, s = 90 + rnd() * 260;
    for (const oy of [-H, 0, H]) {
      const g = m.createRadialGradient(x, y + oy, 0, x, y + oy, s);
      g.addColorStop(0, i % 2 ? 'rgba(30,30,34,0.16)' : 'rgba(140,136,128,0.13)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      m.fillStyle = g;
      m.fillRect(x - s, y + oy - s, s * 2, s * 2);
    }
  }
  yield;
  for (const cx of [0.17, 0.35, 0.65, 0.83]) {
    const g = m.createLinearGradient(cx * W - 62, 0, cx * W + 62, 0);
    g.addColorStop(0, 'rgba(20,20,24,0)');
    g.addColorStop(0.5, 'rgba(20,20,24,0.3)');
    g.addColorStop(1, 'rgba(20,20,24,0)');
    m.fillStyle = g;
    m.fillRect(cx * W - 62, 0, 124, H);
    const q = r.createLinearGradient(cx * W - 62, 0, cx * W + 62, 0);
    q.addColorStop(0, 'rgba(120,120,120,0)');
    q.addColorStop(0.5, 'rgba(120,120,120,0.5)');
    q.addColorStop(1, 'rgba(120,120,120,0)');
    r.fillStyle = q;
    r.fillRect(cx * W - 62, 0, 124, H);
  }
  const wander = (x: number, y: number, len: number, dir: number, wide: number): void => {
    m.beginPath();
    m.moveTo(x, y);
    for (let i = 0; i < len; i++) {
      dir += (rnd() - 0.5) * 0.7;
      x += Math.cos(dir) * 9;
      y += Math.sin(dir) * 9;
      m.lineTo(x, y);
    }
    m.lineWidth = wide;
    m.stroke();
  };
  m.strokeStyle = 'rgba(16,15,16,0.62)';
  for (let i = 0; i < 7; i++) wander(rnd() * W, 200 + rnd() * (H - 700), 26 + rnd() * 34, 1.57 + (rnd() - 0.5), 1.4 + rnd() * 1.3);
  const paint = (x: number, y: number, w: number, h: number): void => {
    m.fillStyle = 'rgba(226,224,214,0.86)';
    m.fillRect(x, y, w, h);
    r.fillStyle = 'rgba(150,150,150,0.8)';
    r.fillRect(x, y, w, h);
    m.fillStyle = 'rgba(70,70,74,0.55)';
    for (let i = 0; i < (w * h) / 60; i++) m.fillRect(x + rnd() * w, y + rnd() * h, 1 + rnd() * 3, 1 + rnd() * 5);
  };
  yield;
  paint(44, 0, 17, H);
  yield;
  paint(W - 61, 0, 17, H);
  yield;
  paint(W / 2 - 8, 120, 16, H * 0.28);
  paint(W / 2 - 8, 120 + H / 2, 16, H * 0.28);
  yield;
  const img = m.getImageData(0, 0, W, H);
  for (let i = 0; i < W * H; i++) {
    if (i % (W * 32) === 0) yield;
    const v = (rnd() + rnd() - 1) * 34 + (rnd() > 0.965 ? 34 : 0);
    img.data[i * 4] += v;
    img.data[i * 4 + 1] += v * 0.98;
    img.data[i * 4 + 2] += v * 0.95;
  }
  m.putImageData(img, 0, 0);
  yield;

  const map = new THREE.CanvasTexture(mc);
  map.colorSpace = THREE.SRGBColorSpace;
  const rough = new THREE.CanvasTexture(rc);
  const n = 256, hgt = new Float32Array(n * n), nd = new Uint8Array(n * n * 4);
  for (let i = 0; i < n * n; i++) hgt[i] = rnd() ** 2;
  yield;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const a = hgt[y * n + ((x + 1) % n)] - hgt[y * n + ((x + n - 1) % n)], b = hgt[((y + 1) % n) * n + x] - hgt[((y + n - 1) % n) * n + x];
    const o = (y * n + x) * 4;
    nd[o] = 127.5 - a * 60;
    nd[o + 1] = 127.5 - b * 60;
    nd[o + 2] = 240;
    nd[o + 3] = 255;
  }
  const normal = new THREE.DataTexture(nd, n, n);
  for (const t of [map, rough, normal]) {
    t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = anisotropy;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = true;
    t.needsUpdate = true;
  }
  normal.wrapS = THREE.RepeatWrapping;
  normal.repeat.set(6, 12);
  return { map, rough, normal };
}

export interface RoadStation {
  x: number;
  y: number;
  z: number;
  /** Unit vector to the rider's right. */
  rx: number;
  rz: number;
  d: number;
  bridge: boolean;
}

/** The road line as evenly smooth stations with side vectors. */
export function roadStations(field: TerrainField): RoadStation[] {
  const { roadX, roadY, roadZ, roadBridge } = field;
  const out: RoadStation[] = [];
  let d = 0;
  const n = roadX.length;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
    const dx = roadX[b] - roadX[a], dz = roadZ[b] - roadZ[a], l = Math.hypot(dx, dz) || 1;
    if (i > 0) d += Math.hypot(roadX[i] - roadX[i - 1], roadZ[i] - roadZ[i - 1]);
    out.push({ x: roadX[i], y: roadY[i], z: roadZ[i], rx: -dz / l, rz: dx / l, d, bridge: roadBridge[i] === 1 });
  }
  return out;
}

export function createRoadMesh(st: RoadStation[], mat: THREE.Material, half = 3.8): THREE.Mesh {
  const lanes = [-1, -0.5, 0, 0.5, 1];
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  st.forEach((s, i) => {
    for (const l of lanes) {
      // A slight crown, as real roads have to shed water.
      pos.push(s.x + s.rx * l * half, s.y + 0.03 + 0.05 * (1 - l * l), s.z + s.rz * l * half);
      uv.push(l * 0.5 + 0.5, s.d / 15.2);
    }
    if (i > 0) for (let k = 0; k < lanes.length - 1; k++) {
      const a = (i - 1) * lanes.length + k, b = a + 1, c = a + lanes.length, e = c + 1;
      idx.push(a, b, c, b, e, c);
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  const mesh = new THREE.Mesh(g, mat);
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  return mesh;
}

export function treelineFade(y: number, line: number): number {
  return 1 - smoothstep(line - 140, line + 90, y);
}
export const inUnit = (v: number): number => clamp(v, 0, 1);
