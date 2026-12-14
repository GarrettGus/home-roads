/** Direction change above which a road ribbon bevels instead of using one miter. */
export const ROAD_BEVEL_TURN_RAD = (60 * Math.PI) / 180;

export interface RibbonVertex {
  x: number;
  z: number;
}

export interface RibbonSection {
  pointIndex: number;
  /** Cross-track offset direction. Length is 1 on a straight, and the miter scale (clamped) on a bend. */
  rx: number;
  rz: number;
}

function perp(dx: number, dz: number): { rx: number; rz: number } {
  const len = Math.hypot(dx, dz) || 1;
  return { rx: -dz / len, rz: dx / len };
}

function turnRad(ax: number, az: number, bx: number, bz: number): number {
  const al = Math.hypot(ax, az) || 1;
  const bl = Math.hypot(bx, bz) || 1;
  const dot = Math.max(-1, Math.min(1, (ax * bx + az * bz) / (al * bl)));
  return Math.acos(dot);
}

/**
 * Cross-sections for a road ribbon. Turns sharper than 60° get two sections
 * (a bevel) so the left and right edges cannot fold over each other. Gentler
 * turns use a miter whose scale is clamped to that same 60° limit.
 */
export function buildRibbonSections(points: RibbonVertex[]): RibbonSection[] {
  const sections: RibbonSection[] = [];
  if (points.length < 2) return sections;

  const maxMiter = 1 / Math.cos(ROAD_BEVEL_TURN_RAD / 2);

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(points.length - 1, i + 1)];
    const inDx = p.x - prev.x;
    const inDz = p.z - prev.z;
    const outDx = next.x - p.x;
    const outDz = next.z - p.z;
    const inLen = Math.hypot(inDx, inDz);
    const outLen = Math.hypot(outDx, outDz);

    const push = (rx: number, rz: number) => {
      sections.push({ pointIndex: i, rx, rz });
    };

    if (i === 0 || i === points.length - 1 || inLen < 0.05 || outLen < 0.05) {
      const dirx = i === 0 ? outDx : inDx;
      const dirz = i === 0 ? outDz : inDz;
      const n = perp(dirx, dirz);
      push(n.rx, n.rz);
      continue;
    }

    const turn = turnRad(inDx, inDz, outDx, outDz);
    const nIn = perp(inDx, inDz);
    const nOut = perp(outDx, outDz);

    if (turn > ROAD_BEVEL_TURN_RAD) {
      push(nIn.rx, nIn.rz);
      push(nOut.rx, nOut.rz);
      continue;
    }

    let mx = nIn.rx + nOut.rx;
    let mz = nIn.rz + nOut.rz;
    const ml = Math.hypot(mx, mz);
    if (ml < 1e-4) {
      push(nOut.rx, nOut.rz);
      continue;
    }
    mx /= ml;
    mz /= ml;
    const align = Math.max(1 / maxMiter, mx * nIn.rx + mz * nIn.rz);
    const scale = 1 / align;
    push(mx * scale, mz * scale);
  }

  return sections;
}
