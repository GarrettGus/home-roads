import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { batchStatic, mergeChildren } from '../src/world/cinematic/batch';
import { CinematicRider } from '../src/world/cinematic/rider';
import { CinematicForest, TreeSpot } from '../src/world/cinematic/trees';

const finish = <S, T>(g: Generator<S, T>): T => {
  for (;;) {
    const s = g.next();
    if (s.done) return s.value;
  }
};

/** Every corner of every triangle, in world space, in an order that does not depend on grouping. */
function corners(root: THREE.Object3D): string[] {
  root.updateMatrixWorld(true);
  const out: string[] = [], v = new THREE.Vector3(), m = new THREE.Matrix4();
  const add = (g: THREE.BufferGeometry, start: number, count: number, mx: THREE.Matrix4): void => {
    for (let i = start; i < start + count; i++) {
      v.fromBufferAttribute(g.attributes.position, g.index ? g.index.getX(i) : i).applyMatrix4(mx);
      out.push([v.x, v.y, v.z].map((x) => Math.round(x * 100) / 100 + 0).join());
    }
  };
  root.traverse((o) => {
    const b = o as THREE.BatchedMesh, g = (o as THREE.Mesh).geometry;
    if (b.isBatchedMesh) for (let i = 0; i < b.instanceCount; i++) {
      const r = b.getGeometryRangeAt(b.getGeometryIdAt(i))!;
      b.getMatrixAt(i, m);
      add(g, r.start, r.count, m.premultiply(b.matrixWorld));
    } else if ((o as THREE.Mesh).isMesh) add(g, 0, (g.index ?? g.attributes.position).count, o.matrixWorld);
  });
  return out.sort();
}

describe('Drawing the still world in few calls', () => {
  const build = () => {
    const scene = new THREE.Scene(), stone = new THREE.MeshLambertMaterial(), glass = new THREE.MeshLambertMaterial({ transparent: true });
    const box = new THREE.BoxGeometry(1, 2, 3), ball = new THREE.SphereGeometry(1, 8, 6);
    for (let i = 0; i < 6; i++) {
      const house = new THREE.Group(), wall = new THREE.Mesh(i % 2 ? box : ball, stone);
      house.position.set(i * 16, i, -i * 8);
      house.rotation.y = i;
      wall.position.x = 2;
      wall.scale.setScalar(1 + i / 5);
      wall.castShadow = i !== 5;
      house.add(wall);
      scene.add(house);
    }
    const balloon = new THREE.Group(), basket = new THREE.Mesh(box, stone), pane = new THREE.Mesh(box, glass), mirrored = new THREE.Mesh(box, stone);
    balloon.add(basket);
    mirrored.scale.x = -1;
    scene.add(balloon, pane, mirrored);
    return { scene, balloon, basket, pane, mirrored };
  };

  it('keeps every triangle where it was', () => {
    const w = build(), before = corners(w.scene);
    const made = finish(batchStatic(w.scene, [w.balloon]));
    expect(made).toHaveLength(1);
    expect(made[0].instanceCount).toBe(5); // the sixth casts no shadow
    expect(made[0].castShadow).toBe(true);
    expect(corners(w.scene)).toEqual(before);
  });

  it('leaves moving, see-through and mirrored pieces alone', () => {
    const w = build();
    finish(batchStatic(w.scene, [w.balloon]));
    expect(w.basket.parent).toBe(w.balloon);
    expect(w.pane.parent).toBe(w.scene);
    expect(w.mirrored.parent).toBe(w.scene);
  });

  it('never outgrows a 16-bit index', () => {
    const scene = new THREE.Scene(), mat = new THREE.MeshBasicMaterial();
    for (let i = 0; i < 5; i++) scene.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1, 149, 199), mat)); // 30,000 vertices each
    const made = finish(batchStatic(scene, []));
    expect(made.map((b) => b.instanceCount)).toEqual([2, 2]);
    for (const b of made) expect(b.geometry.index!.array).toBeInstanceOf(Uint16Array);
    expect(scene.children).toHaveLength(3);
  });
});

describe('Merged riders', () => {
  it('joins look-alikes but not the loose ones', () => {
    const g = new THREE.Group(), mat = new THREE.MeshBasicMaterial(), geo = new THREE.BoxGeometry();
    const all = [0, 1, 2, 3].map((x) => { const m = new THREE.Mesh(geo, mat); m.position.x = x; g.add(m); return m; });
    const before = corners(g);
    mergeChildren(g, [all[3]]);
    expect(g.children).toHaveLength(2);
    expect(g.children).toContain(all[3]);
    expect(corners(g)).toEqual(before);
  });

  it('draws the rider in few calls and still pedals', () => {
    const r = new CinematicRider('#e88c30', (m) => m);
    let calls = 0;
    r.group.traverse((o) => { if ((o as THREE.Mesh).isMesh) calls++; });
    expect(calls).toBeLessThan(40);
    const up = corners(r.group);
    r.pose(1.2, 0.4);
    expect(corners(r.group)).not.toEqual(up);
    r.pose(0, 0);
    expect(corners(r.group)).toEqual(up);
  });
});

describe('Nearby trees', () => {
  it('draws only those the camera can see', () => {
    const kind = { name: 'pine', bark: 'b', leaf: 'l', height: 12, radius: 3, branches: new THREE.CylinderGeometry(1, 1, 12).translate(0, 6, 0), leaves: new THREE.SphereGeometry(3).translate(0, 9, 0) };
    const u = { uTreeSwap: { value: new THREE.Vector2(74, 78) }, uSunDir: { value: new THREE.Vector3() } };
    const spots: TreeSpot[] = [[0, -30], [5, -40], [0, 30]].map(([x, z], i) => ({ x, y: 0, z, s: 1, rot: i, kind: 0, tint: 0.25 * (i + 1) }));
    const f = new CinematicForest(null as never, u as never, [kind] as never, [new THREE.Vector4()], {}, spots, [0]) as any;
    f.buildNear({}, { value: [] });
    for (const s of spots) {
      const key = `${Math.floor(s.x / 48)}:${Math.floor(s.z / 48)}`;
      f.cells.set(key, [...(f.cells.get(key) ?? []), s]);
    }
    const cam = new THREE.PerspectiveCamera(50, 1.7, 0.6, 1000), look = (z: number): void => {
      cam.position.set(0, 2, 0);
      cam.lookAt(0, 2, z);
      cam.updateMatrixWorld();
      f.update(cam);
    };
    const { branches, leaves } = f.near[0];
    look(-1);
    expect([branches.count, leaves.count]).toEqual([2, 2]);
    expect([leaves.instanceMatrix.array[3], leaves.instanceMatrix.array[19]]).toEqual([0.25, 0.5]);
    look(1);
    expect(leaves.count).toBe(1);
    expect(leaves.instanceMatrix.array[3]).toBe(0.75);
    expect(branches.instanceMatrix.array[3]).toBe(0);
    const version = leaves.instanceMatrix.version;
    look(1);
    expect(leaves.instanceMatrix.version).toBe(version); // nothing changed, nothing sent
  });
});
