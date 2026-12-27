import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/** What a mesh must share with its neighbours to be drawn together with them. */
function kindOf(m: THREE.Mesh): string {
  const g = m.geometry;
  const attributes = Object.entries(g.attributes).map(([k, a]) => `${k}${a.itemSize}${a.normalized}${a.array.constructor.name}`);
  return [(m.material as THREE.Material).uuid, m.castShadow, m.receiveShadow, m.layers.mask, m.renderOrder, !!g.index, ...attributes.sort()].join();
}

function group<K, V>(items: Iterable<V>, key: (v: V) => K): Map<K, V[]> {
  const out = new Map<K, V[]>();
  for (const v of items) {
    const k = key(v), l = out.get(k);
    if (l) l.push(v);
    else out.set(k, [v]);
  }
  return out;
}

function forget(this: { array: THREE.TypedArray }): void {
  this.array = new (this.array.constructor as new (n: number) => THREE.TypedArray)(0); // three.js still asks for its type
}

const REGION_M = 1500;
/** The most vertices a 16-bit index can reach. */
const MAX_VERTICES = 65535;

/**
 * Draws everything that never moves with a few calls instead of thousands. Pieces that are
 * out of view are still left out one by one, so the graphics hardware gets no extra work.
 * The originals leave the scene; their geometry stays the caller's to dispose.
 * Pauses between batches; see inSlices().
 * @param moving objects that are animated later, with all their children
 */
export function* batchStatic(scene: THREE.Scene, moving: Iterable<THREE.Object3D>): Generator<void, THREE.BatchedMesh[]> {
  scene.updateMatrixWorld(true);
  const skip = new Set(moving), still: THREE.Mesh[] = [], made: THREE.BatchedMesh[] = [];
  const collect = (o: THREE.Object3D): void => {
    if (skip.has(o) || !o.visible) return;
    const m = o as THREE.Mesh, mat = m.material as THREE.Material;
    // Mirrored pieces would come out inside out, see-through ones need their own place in the order.
    if (m.isMesh && !(m as THREE.InstancedMesh).isInstancedMesh && m.frustumCulled && !Array.isArray(mat) && !mat.transparent && !m.customDepthMaterial && m.matrixWorld.determinant() > 0) still.push(m);
    for (const c of o.children) collect(c);
  };
  collect(scene);
  yield;
  for (const alike of group(still, kindOf).values()) {
    const region = (m: THREE.Mesh): number => Math.floor(m.matrixWorld.elements[12] / REGION_M) * 1000 + Math.floor(m.matrixWorld.elements[14] / REGION_M);
    // Neighbours share a batch, so whole batches drop out of view too.
    alike.sort((p, q) => region(p) - region(q));
    const lists: THREE.Mesh[][] = [];
    let room = 0;
    for (const m of alike) {
      const n = m.geometry.attributes.position.count;
      if (n > room) {
        lists.push([]);
        room = MAX_VERTICES;
      }
      lists[lists.length - 1].push(m);
      room -= n;
    }
    for (const list of lists) {
      if (list.length < 2) continue;
      const shapes = [...new Set(list.map((m) => m.geometry))], first = list[0];
      const vertices = shapes.reduce((n, g) => n + g.attributes.position.count, 0), indices = shapes.reduce((n, g) => n + (g.index?.count ?? 0), 0);
      const b = new THREE.BatchedMesh(list.length, vertices, indices, first.material as THREE.Material);
      const ids = new Map(shapes.map((g) => [g, b.addGeometry(g)]));
      for (const m of list) {
        b.setMatrixAt(b.addInstance(ids.get(m.geometry)!), m.matrixWorld);
        m.removeFromParent();
      }
      b.castShadow = first.castShadow;
      b.receiveShadow = first.receiveShadow;
      b.layers.mask = first.layers.mask;
      b.renderOrder = first.renderOrder;
      b.computeBoundingSphere(); // now, not in the first frame
      b.matrixAutoUpdate = false;
      // Once the graphics hardware has its copy, ours is dead weight. After a graphics reset the world is built anew.
      for (const a of [b.geometry.index, ...Object.values(b.geometry.attributes)] as Array<THREE.BufferAttribute | null>) a?.onUpload(forget);
      scene.add(b);
      made.push(b);
      yield;
    }
  }
  return made;
}

/** Joins the direct children of `parent` that look alike. Not for children that move on their own: name those in `loose`. */
export function mergeChildren(parent: THREE.Object3D, loose: THREE.Object3D[] = []): void {
  const meshes = parent.children.filter((o): o is THREE.Mesh => (o as THREE.Mesh).isMesh && !o.children.length && !loose.includes(o));
  for (const list of group(meshes, kindOf).values()) {
    if (list.length < 2) continue;
    const parts = list.map((m) => {
      m.updateMatrix();
      return m.geometry.clone().applyMatrix4(m.matrix);
    });
    const all = new THREE.Mesh(mergeGeometries(parts), list[0].material);
    all.castShadow = list[0].castShadow;
    all.receiveShadow = list[0].receiveShadow;
    all.layers.mask = list[0].layers.mask;
    all.renderOrder = list[0].renderOrder;
    parent.remove(...list);
    parent.add(all);
  }
}
