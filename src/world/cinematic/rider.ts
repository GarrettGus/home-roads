import * as THREE from 'three';
import { mergeChildren } from './batch';

type V3 = [number, number, number];

/** A road cyclist whose legs really pedal: hips and feet are placed, knees are solved. */
export class CinematicRider {
  readonly group = new THREE.Group();
  private wheels: THREE.Object3D[] = [];
  private crank = new THREE.Group();
  private legs: Array<{ hip: THREE.Vector3; thigh: THREE.Mesh; shin: THREE.Mesh; shoe: THREE.Object3D; side: number }> = [];
  private upper = new THREE.Group();
  private mats: THREE.Material[] = [];

  constructor(jersey: string, finish: (m: THREE.MeshStandardMaterial) => THREE.Material) {
    const mat = (color: THREE.ColorRepresentation, roughness: number, metalness = 0): THREE.Material => {
      const m = finish(new THREE.MeshStandardMaterial({ color, roughness, metalness }));
      this.mats.push(m);
      return m;
    };
    const main = new THREE.Color(jersey).lerp(new THREE.Color('#8a4a28'), 0.12);
    const carbon = mat(0x15171b, 0.28, 0.25), black = mat(0x0f1012, 0.62), rubber = mat(0x17181a, 0.82), steel = mat(0xb7bcc2, 0.24, 0.95);
    const cloth = mat(main, 0.78), clothDark = mat(main.clone().multiplyScalar(0.42), 0.8), skin = mat(0xb27a58, 0.55), white = mat(0xe8e6e0, 0.34), lens = mat(0x20242a, 0.1, 0.6);

    const tube = (a: V3, b: V3, r0: number, r1: number, m: THREE.Material, parent: THREE.Object3D = this.group, flat = 1): THREE.Mesh => {
      const va = new THREE.Vector3(...a), vb = new THREE.Vector3(...b);
      const g = new THREE.CylinderGeometry(r1, r0, va.distanceTo(vb), 14);
      g.scale(flat, 1, 1);
      const o = new THREE.Mesh(g, m);
      o.position.copy(va).lerp(vb, 0.5);
      o.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), vb.clone().sub(va).normalize());
      parent.add(o);
      return o;
    };
    const ball = (p: V3, r: number, m: THREE.Material, s: V3 = [1, 1, 1], parent: THREE.Object3D = this.group): THREE.Mesh => {
      const o = new THREE.Mesh(new THREE.SphereGeometry(r, 22, 16), m);
      o.position.set(...p);
      o.scale.set(...s);
      parent.add(o);
      return o;
    };

    // Wheels: +Z is forward.
    for (const z of [0.61, -0.4]) {
      const w = new THREE.Group();
      w.position.set(0, 0.34, z);
      const ring = (r: number, t: number, m: THREE.Material, sx = 1): void => {
        const o = new THREE.Mesh(new THREE.TorusGeometry(r, t, 10, 56).rotateY(Math.PI / 2), m);
        o.scale.x = sx;
        w.add(o);
      };
      ring(0.327, 0.0135, rubber);
      ring(0.303, 0.019, carbon, 0.62);
      const spokes: number[] = [];
      for (let i = 0; i < 24; i++) {
        const a = (i / 24) * 6.283, b = a + (i % 2 ? 0.35 : -0.35), h = i % 4 < 2 ? 0.03 : -0.03;
        spokes.push(h, Math.cos(b) * 0.02, Math.sin(b) * 0.02, 0, Math.cos(a) * 0.29, Math.sin(a) * 0.29);
      }
      const sg = new THREE.BufferGeometry();
      sg.setAttribute('position', new THREE.Float32BufferAttribute(spokes, 3));
      w.add(new THREE.LineSegments(sg, new THREE.LineBasicMaterial({ color: 0x3a3d42, transparent: true, opacity: 0.55 })));
      w.add(new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.09, 12).rotateZ(Math.PI / 2), steel));
      const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.003, 28).rotateZ(Math.PI / 2), steel);
      disc.position.x = 0.038;
      w.add(disc);
      this.wheels.push(w);
      this.group.add(w);
    }

    // Frame
    const bb: V3 = [0, 0.275, 0.02], seatTop: V3 = [0, 0.8, -0.15], headTop: V3 = [0, 0.86, 0.4], headLow: V3 = [0, 0.71, 0.445], rear: V3 = [0, 0.34, -0.4], front: V3 = [0, 0.34, 0.61];
    tube(bb, seatTop, 0.021, 0.018, carbon);
    tube([0, 0.77, -0.135], headTop, 0.017, 0.021, carbon);
    tube(bb, headLow, 0.029, 0.025, carbon);
    tube(headLow, headTop, 0.025, 0.022, carbon);
    for (const s of [-1, 1]) {
      tube([s * 0.03, 0.28, 0], [s * 0.05, rear[1], rear[2]], 0.011, 0.009, carbon);
      tube([s * 0.012, 0.72, -0.13], [s * 0.05, rear[1], rear[2]], 0.009, 0.008, carbon);
      tube([s * 0.03, 0.7, 0.45], [s * 0.05, front[1], front[2]], 0.016, 0.009, carbon);
    }
    tube(seatTop, [0, 0.955, -0.2], 0.0135, 0.0135, black);
    ball([0, 0.965, -0.23], 0.075, black, [0.85, 0.32, 1.1]);
    ball([0, 0.965, -0.1], 0.04, black, [0.55, 0.4, 2.2]);
    // Cockpit
    tube(headTop, [0, 0.885, 0.5], 0.017, 0.015, black);
    tube([-0.2, 0.89, 0.5], [0.2, 0.89, 0.5], 0.0135, 0.0135, black);
    for (const s of [-1, 1]) {
      const drop = new THREE.CatmullRomCurve3([[0.2, 0.89, 0.5], [0.205, 0.89, 0.58], [0.208, 0.85, 0.62], [0.21, 0.79, 0.59], [0.212, 0.765, 0.5]].map(([x, y, z]) => new THREE.Vector3(x * s, y, z)));
      this.group.add(new THREE.Mesh(new THREE.TubeGeometry(drop, 22, 0.0135, 8), black));
      ball([s * 0.205, 0.915, 0.605], 0.024, black, [0.75, 1.5, 1.2]);
      ball([s * 0.0, 0.62, -0.19], 0.036, black, [1, 1.8, 1]);
    }
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.014, 10, 8), new THREE.MeshBasicMaterial({ color: new THREE.Color(9, 0.35, 0.2) }));
    lamp.position.set(0, 0.86, -0.215);
    this.group.add(lamp);

    // Drivetrain
    this.crank.position.set(...bb);
    const ringG = new THREE.Mesh(new THREE.TorusGeometry(0.094, 0.006, 6, 44).rotateY(Math.PI / 2), steel);
    ringG.position.x = 0.052;
    this.crank.add(ringG);
    for (const s of [-1, 1]) {
      const y = s * 0.172;
      tube([s * 0.066, 0, 0], [s * 0.08, y, 0], 0.013, 0.01, carbon, this.crank);
      if (s > 0) for (let i = 0; i < 4; i++) { const a = i * 1.571; tube([0.054, 0, 0], [0.053, Math.cos(a) * 0.09, Math.sin(a) * 0.09], 0.009, 0.007, carbon, this.crank); }
    }
    this.group.add(this.crank);

    // Body, on its own group so it can breathe and sway
    const u = this.upper;
    this.group.add(u);
    const torso = new THREE.CatmullRomCurve3([[0, 0.98, -0.2], [0, 1.1, -0.14], [0, 1.25, 0.0], [0, 1.36, 0.15], [0, 1.39, 0.25]].map((p) => new THREE.Vector3(...(p as V3))));
    const rings = 26, seg = 30, tp: number[] = [], ti: number[] = [];
    for (let i = 0; i <= rings; i++) {
      const t = i / rings, c = torso.getPoint(t), dir = torso.getTangent(t), nrm = new THREE.Vector3(0, dir.z, -dir.y);
      const wide = 0.15 - 0.022 * Math.sin(t * 3.14) + 0.045 * t - (t > 0.86 ? (t - 0.86) * 0.62 : 0), deep = 0.115 + 0.012 * Math.sin(t * 3.14) - (t > 0.8 ? (t - 0.8) * 0.24 : 0);
      for (let k = 0; k <= seg; k++) {
        const a = (k / seg) * 6.283, ca = Math.cos(a), sa = Math.sin(a);
        const q = 1 + 0.02 * Math.sin(a * 3 + t * 9);
        tp.push(Math.sign(ca) * Math.abs(ca) ** 0.86 * wide * q, c.y + nrm.y * sa * deep * q, c.z + nrm.z * sa * deep * q);
        if (i < rings && k < seg) { const o = i * (seg + 1) + k; ti.push(o, o + seg + 1, o + 1, o + 1, o + seg + 1, o + seg + 2); }
      }
    }
    const tg = new THREE.BufferGeometry();
    tg.setAttribute('position', new THREE.Float32BufferAttribute(tp, 3));
    tg.setIndex(ti);
    tg.computeVertexNormals();
    const torsoMat = finish(new THREE.MeshStandardMaterial({ color: main, roughness: 0.78, side: THREE.DoubleSide }));
    this.mats.push(torsoMat);
    u.add(new THREE.Mesh(tg, torsoMat));
    ball([0, 0.99, -0.2], 0.148, black, [1.06, 0.74, 0.95], u);
    // Jersey pockets
    for (const x of [-0.075, 0, 0.075]) ball([x, 1.175, -0.185], 0.042, clothDark, [0.85, 0.95, 0.42], u);
    for (const s of [-1, 1]) {
      ball([s * 0.165, 1.365, 0.2], 0.066, cloth, [1, 0.95, 1.05], u);
      tube([s * 0.17, 1.36, 0.205], [s * 0.208, 1.2, 0.32], 0.056, 0.043, cloth, u);
      tube([s * 0.203, 1.215, 0.31], [s * 0.216, 1.115, 0.385], 0.038, 0.034, skin, u);
      ball([s * 0.216, 1.112, 0.388], 0.035, skin, [1, 1, 1], u);
      tube([s * 0.216, 1.112, 0.388], [s * 0.207, 0.955, 0.575], 0.034, 0.024, skin, u);
      ball([s * 0.207, 0.935, 0.595], 0.034, black, [0.85, 0.8, 1.45], u);
    }
    // Head
    tube([0, 1.385, 0.225], [0, 1.47, 0.29], 0.054, 0.05, skin, u);
    ball([0, 1.535, 0.325], 0.092, skin, [0.84, 1.08, 1], u);
    const helmet = ball([0, 1.575, 0.308], 0.112, white, [0.88, 0.78, 1.26], u);
    helmet.rotation.x = 0.12;
    for (const x of [-0.052, 0, 0.052]) { const v = ball([x, 1.622, 0.285], 0.05, black, [0.2, 0.75, 1.9], u); v.rotation.x = 0.1; }
    ball([0, 1.545, 0.392], 0.052, lens, [1.45, 0.55, 0.7], u);

    // Legs
    for (const s of [-1, 1]) {
      const limb = (r0: number, r1: number, m: THREE.Material): THREE.Mesh => {
        const o = new THREE.Mesh(limbGeometry(r0, r1), m);
        this.group.add(o);
        return o;
      };
      const shoe = new THREE.Group();
      ball([0, 0.012, 0.045], 0.046, white, [0.82, 0.72, 2.35], shoe);
      ball([0, 0.075, -0.035], 0.036, white, [0.9, 1.15, 1], shoe);
      shoe.add(new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.016, 0.07).translate(0, -0.032, 0.05), black));
      this.group.add(shoe);
      this.legs.push({ hip: new THREE.Vector3(s * 0.092, 0.975, -0.15), thigh: limb(0.092, 0.057, black), shin: limb(0.054, 0.032, skin), shoe, side: s });
    }
    this.group.traverse((o) => { if ((o as THREE.Mesh).isMesh) o.castShadow = o.receiveShadow = true; });
    lamp.castShadow = false;
    // Some 80 parts become a handful per joint.
    for (const o of [...this.wheels, this.crank, u, ...this.legs.map((l) => l.shoe)]) mergeChildren(o);
    mergeChildren(this.group, this.legs.flatMap((l) => [l.thigh, l.shin]));
    this.pose(0, 0);
  }

  /** @param crank crank angle, radians. */
  pose(crank: number, wheel: number): void {
    for (const w of this.wheels) w.rotation.x = wheel;
    this.crank.rotation.x = crank;
    const up = new THREE.Vector3(0, 1, 0), v = new THREE.Vector3();
    for (const l of this.legs) {
      const a = crank + (l.side > 0 ? 0 : Math.PI);
      const px = 0.275 + Math.cos(a) * 0.172, pz = 0.02 + Math.sin(a) * 0.172;
      const tilt = 0.22 + 0.2 * Math.sin(a + 0.4);
      l.shoe.position.set(l.side * 0.098, px + 0.05, pz - 0.045);
      l.shoe.rotation.x = tilt;
      const ankle = new THREE.Vector3(l.side * 0.096, px + 0.13, pz - 0.1);
      const A = 0.43, B = 0.43;
      v.subVectors(ankle, l.hip);
      const d = Math.min(A + B - 0.004, v.length()), dir = v.clone().normalize();
      const along = (A * A - B * B + d * d) / (2 * d), out = Math.sqrt(Math.max(0, A * A - along * along));
      const fwd = new THREE.Vector3(1, 0, 0).cross(dir).normalize();
      if (fwd.z < 0) fwd.negate();
      const knee = l.hip.clone().addScaledVector(dir, along).addScaledVector(fwd, out);
      for (const [m, p, q] of [[l.thigh, l.hip, knee], [l.shin, knee, ankle]] as const) {
        v.subVectors(q, p);
        m.position.copy(p);
        m.scale.set(1, v.length(), 1);
        m.quaternion.setFromUnitVectors(up, v.normalize());
      }
    }
    this.upper.rotation.z = Math.sin(crank) * 0.012;
    this.upper.position.y = Math.cos(crank * 2) * 0.0025;
  }

  dispose(): void {
    this.group.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
    for (const m of this.mats) m.dispose();
  }
}

/** Unit-length limb from the origin up +Y with a muscle bulge and rounded ends. */
function limbGeometry(r0: number, r1: number): THREE.BufferGeometry {
  const p: THREE.Vector2[] = [];
  for (let i = 0; i <= 18; i++) {
    const t = i / 18;
    const r = (r0 + (r1 - r0) * t) * (1 + 0.2 * Math.sin(Math.min(1, t * 1.5) * Math.PI) * (1 - t));
    const cap = t < 0.1 ? Math.sqrt(1 - ((0.1 - t) / 0.1) ** 2 * 0.8) : t > 0.93 ? Math.sqrt(1 - ((t - 0.93) / 0.07) ** 2 * 0.6) : 1;
    p.push(new THREE.Vector2(Math.max(0.001, r * cap), -0.06 + t * 1.09));
  }
  return new THREE.LatheGeometry(p, 18);
}
