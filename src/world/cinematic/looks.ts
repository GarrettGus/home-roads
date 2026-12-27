import * as THREE from 'three';
import { CinematicWorldId } from '../../types';
import { TerrainField, smoothstep, valueNoise } from './field';
import { GroundLook, RoadStation } from './ground';
import { MeadowLook } from './grass';
import { ForestRule, TreeKind, kindIndex } from './trees';
import { WaterLook } from './water';

export interface WorldLook {
  ground: GroundLook;
  water: WaterLook;
  meadow: MeadowLook;
  /** Foliage colour by tree kind; w is how far it turns in October weather. */
  tints: Record<string, [number, number, number, number]>;
  /** Base haze density and scale height. */
  haze: [number, number];
}

export const WORLD_LOOKS: Record<CinematicWorldId, WorldLook> = {
  'aurelia-pass': {
    ground: {
      snowLine: 780, rockSlope: 0.3,
      rockA: 0x5a5b5e, rockB: 0x98958f, grassA: 0x5d6230, grassB: 0x94803f, sand: 0x9a9284,
      forest: 0x1d2a1a, forestAutumn: 0xb87e22,
    },
    water: { absorb: [0.34, 0.075, 0.062], scatter: 0x0d5358, bed: 0x8d8873, rough: 0.16, surf: 0 },
    meadow: { low: 0x4c5122, tipA: 0x9a9a46, tipB: 0xcdb05c, height: 0.44, flowers: [0x7d5fc4, 0xe9e4f2, 0xe8b92e, 0xc6568f], bloom: 0.5 },
    tints: {
      'aspen-a': [1, 1, 1, 0.5], 'aspen-b': [1, 1, 1, 0.8],
      'spruce-a': [0.36, 0.42, 0.44, 0], 'spruce-b': [0.31, 0.38, 0.42, 0], 'bush-a': [0.36, 0.3, 0.2, 1],
    },
    haze: [3.2e-5, 800],
  },
  'celestra-coast': {
    ground: {
      snowLine: 4200, rockSlope: 0.27,
      rockA: 0x54493d, rockB: 0x9b856b, grassA: 0x4d6528, grassB: 0x857f3a, sand: 0xd3bd92,
      forest: 0x1e2f1b, forestAutumn: 0x5d6128,
    },
    water: { absorb: [0.3, 0.045, 0.036], scatter: 0x0b6275, bed: 0xd8c8a0, rough: 0.8, surf: 1 },
    meadow: { low: 0x45561f, tipA: 0x8aa148, tipB: 0xc3b465, height: 0.38, flowers: [0xf08a1c, 0xf3c62c, 0x8c6ad6, 0xf1ede0], bloom: 0.62 },
    tints: {
      'oak-a': [0.44, 0.4, 0.32, 0.5], 'ash-a': [0.5, 0.45, 0.32, 0.8], 'spruce-a': [0.32, 0.36, 0.34, 0], 'spruce-b': [0.28, 0.33, 0.33, 0], 'bush-a': [0.3, 0.29, 0.2, 0.6], 'bush-b': [0.34, 0.31, 0.2, 0.6],
    },
    haze: [4.6e-5, 600],
  },
};

/** Where each kind of tree grows. Views from the road toward the water stay open. */
export function forestRule(id: CinematicWorldId, field: TerrainField, st: RoadStation[], kinds: Array<Pick<TreeKind, 'name'>>): { rule: ForestRule; used: number[] } {
  const k = (n: string): number => kindIndex(kinds, n);
  const coarse = st.filter((_, i) => i % 8 === 0);
  /** Signed distance to the road: negative on the water side (the rider's left in both worlds). */
  const sideOf = (x: number, z: number): number => {
    let best = Infinity, b = coarse[0];
    for (const s of coarse) {
      const d = (s.x - x) ** 2 + (s.z - z) ** 2;
      if (d < best) { best = d; b = s; }
    }
    return (x - b.x) * b.rx + (z - b.z) * b.rz;
  };
  if (id === 'aurelia-pass') {
    const [aa, ab, sa, sb, bu] = ['aspen-a', 'aspen-b', 'spruce-a', 'spruce-b', 'bush-a'].map(k);
    return {
      used: [aa, ab, sa, sb, bu],
      rule: {
        gold: (i) => i === aa || i === ab,
        pick: ({ x, y, z, flat, road, land, patch, rnd }) => {
          if (road < 8.5) return -1;
          const r = rnd();
          const far = field.roadDistance(x, z);
          // Open toward the lake: along the shore, and all along the balcony road.
          const open = (land < 16 && far < 260) || (z < -2600 && far < 150);
          if (open && sideOf(x, z) < 0) return r < (land < 16 ? 0.03 : 0.006) ? (rnd() < 0.6 ? aa : ab) : -1;
          // Roadside woods come in stands, with clearings to see out of.
          if (far < 90 && r > 0.2 + 0.75 * smoothstep(0.44, 0.6, valueNoise(x / 95 + 7, z / 95))) return -1;
          const high = 1 - smoothstep(560, 900, y + (patch - 0.5) * 260);
          if (r > high * smoothstep(0.62, 0.76, flat)) return -1;
          const r2 = rnd();
          if (road < 14 && r2 < 0.12) return bu;
          // Aspens colonise the gentler, lower ground in groves; meadows open between.
          const grove = smoothstep(0.5, 0.58, patch) * (1 - smoothstep(330, 520, y));
          const wood = smoothstep(0.47, 0.36, patch);
          if (r2 < grove * 0.8) return rnd() < 0.62 ? aa : ab;
          if (r2 < grove * 0.8 + 0.06 || r2 < wood * 0.85 || r2 < smoothstep(180, 420, y) * 0.62) return rnd() < 0.6 ? sa : sb;
          return -1;
        },
      },
    };
  }
  const [oa, as, sa, sb, ba, bb] = ['oak-a', 'ash-a', 'spruce-a', 'spruce-b', 'bush-a', 'bush-b'].map(k);
  return {
    used: [oa, as, sa, sb, ba, bb],
    rule: {
      gold: (i) => i === oa || i === as,
      pick: ({ x, y, z, flat, road, land, patch, rnd }) => {
        if (road < 9 || land < 5) return -1;
        const d = field.roadDistance(x, z), s = d < 700 ? sideOf(x, z) : 1;
        const r = rnd();
        if (s < 0) return r < 0.012 ? (rnd() < 0.5 ? ba : bb) : -1;
        if (r > (1 - smoothstep(520, 900, y)) * smoothstep(0.62, 0.78, flat)) return -1;
        const r2 = rnd(), inland = smoothstep(20, 420, d);
        const ravine = smoothstep(150, 70, Math.abs(z + 2950)) * smoothstep(40, 130, d);
        if (r2 < ravine * 0.7) return rnd() < 0.6 ? sa : sb;
        const wood = smoothstep(0.62 - inland * 0.13, 0.7 - inland * 0.13, patch);
        if (r2 < wood * 0.72) {
          const r3 = rnd();
          return y > 260 || r3 < 0.35 ? (r3 < 0.2 ? sb : sa) : r3 < 0.8 ? oa : as;
        }
        if (r2 > 0.985) return rnd() < 0.5 ? ba : bb;
        return r2 > 0.98 ? oa : -1;
      },
    },
  };
}

export const tintVector = (t: [number, number, number, number]): THREE.Vector4 => new THREE.Vector4(...t);
