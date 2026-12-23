#!/usr/bin/env node
/**
 * Packs the tree meshes used by the cinematic worlds into src/data/cinematic/trees.bin.
 * The generator is a build-time tool only, so it is not a dependency of the app:
 *
 *   npm install --no-save @dgreenheck/ez-tree@1.1.0
 *   node scripts/build-cinematic-trees.mjs
 *
 * ez-tree is MIT licensed (c) Daniel Greenheck. Leaf and bark photos in
 * src/data/cinematic/tex come from the same package; see CREDITS.md there.
 */
import { gzipSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const img = () => ({ addEventListener() {}, removeEventListener() {}, set src(_) {} });
globalThis.document = { createElementNS: img, createElement: img };
globalThis.window ??= globalThis;

const lib = process.env.EZ_TREE ? pathToFileURL(process.env.EZ_TREE).href : '@dgreenheck/ez-tree';
const { Tree } = await import(lib);
const OUT = join(dirname(fileURLToPath(import.meta.url)), '../src/data/cinematic/trees.bin');

/** name, preset, target height (m), leaf photo, bark photo, option tweaks, width scale */
const SPECIES = [
  ['aspen-a', 'Aspen Medium', 17, 'aspen', 'birch', (o) => { o.branch.children[0] = 13; o.branch.start[1] = 0.42; o.leaves.count = 13; o.leaves.size = 3.1; }],
  ['aspen-b', 'Aspen Medium', 14, 'aspen', 'birch', (o) => { o.seed = 4211; o.branch.children[0] = 12; o.branch.start[1] = 0.34; o.leaves.count = 14; o.leaves.size = 3.3; }],
  ['spruce-a', 'Pine Medium', 21, 'pine', 'pine', (o) => { o.branch.children[0] = 92; o.branch.start[1] = 0.1; o.leaves.count = 13; o.leaves.size = 3.3; o.branch.segments[1] = 3; o.branch.sections[1] = 4; }, 0.6],
  ['spruce-b', 'Pine Medium', 16, 'pine', 'pine', (o) => { o.seed = 991; o.branch.children[0] = 78; o.branch.start[1] = 0.06; o.leaves.count = 13; o.leaves.size = 3.6; o.branch.segments[1] = 3; o.branch.sections[1] = 4; }, 0.58],
  ['oak-a', 'Oak Medium', 11, 'oak', 'oak', (o) => { o.leaves.size *= 1.25; }],
  ['ash-a', 'Ash Medium', 10, 'ash', 'oak', (o) => { o.leaves.size *= 1.3; }],
  ['bush-a', 'Bush 1', 2.6, 'ash', 'oak', (o) => { o.leaves.size *= 1.3; }],
  ['bush-b', 'Bush 2', 2.1, 'oak', 'oak', (o) => { o.leaves.size *= 1.3; }],
];

const chunks = [], meta = [];
let offset = 0;
const push = (arr) => {
  const b = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
  const pad = (4 - (b.length % 4)) % 4;
  chunks.push(b, Buffer.alloc(pad));
  const at = offset;
  offset += b.length + pad;
  return at;
};

for (const [name, preset, height, leaf, bark, tweak, slim = 1] of SPECIES) {
  const t = new Tree();
  t.loadPreset(preset);
  tweak(t.options);
  t.generate();
  let top = 0, rad = 0;
  const parts = [t.branchesMesh.geometry, t.leavesMesh.geometry];
  for (const g of parts) {
    const p = g.attributes.position;
    for (let i = 0; i < p.count; i++) {
      top = Math.max(top, p.getY(i));
      rad = Math.max(rad, Math.hypot(p.getX(i), p.getZ(i)));
    }
  }
  for (const g of parts) g.scale(slim, 1, slim);
  rad *= slim;
  const k = height / top;
  const q = Math.max(height, rad * k) / 32000;
  const pack = (g) => {
    const p = g.attributes.position, n = g.attributes.normal, u = g.attributes.uv;
    const pos = new Int16Array(p.count * 3), nor = new Int8Array(p.count * 4), uv = new Float32Array(p.count * 2);
    for (let i = 0; i < p.count; i++) {
      pos.set([p.getX(i), Math.max(-0.4 / k, p.getY(i)), p.getZ(i)].map((v) => Math.round((v * k) / q)), i * 3);
      nor.set([n.getX(i), n.getY(i), n.getZ(i)].map((v) => Math.round(v * 127)), i * 4);
      uv.set([u.getX(i), u.getY(i)], i * 2);
    }
    const idx = Uint16Array.from(g.index.array);
    return { verts: p.count, tris: idx.length / 3, pos: push(pos), nor: push(nor), uv: push(uv), idx: push(idx) };
  };
  const m = { name, height, radius: +(rad * k).toFixed(2), q, leaf, bark, branches: pack(parts[0]), leaves: pack(parts[1]) };
  meta.push(m);
  console.log(name, `h ${height} r ${m.radius}`, `tris ${m.branches.tris}+${m.leaves.tris}`);
}
const head = Buffer.from(JSON.stringify(meta));
const padded = Buffer.concat([head, Buffer.alloc((4 - (head.length % 4)) % 4, 32)]);
const len = Buffer.alloc(4);
len.writeUInt32LE(padded.length);
const out = gzipSync(Buffer.concat([len, padded, ...chunks]), { level: 9 });
writeFileSync(OUT, out);
console.log(`trees.bin ${(out.length / 1e6).toFixed(2)} MB`);
