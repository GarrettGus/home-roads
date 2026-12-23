import { beforeAll, describe, expect, it } from 'vitest';
import { buildPresetRoutes } from '../src/data/presets';
import { CINEMATIC_DATA } from '../src/data/cinematic';
import { TerrainField, decodeHeights } from '../src/world/cinematic/field';
import { gunzip } from '../src/world/cinematic/assets';

const BINS = import.meta.glob('../src/data/cinematic/*.height.bin', { query: '?inline', import: 'default', eager: true }) as Record<string, string>;

const routes = buildPresetRoutes().filter((r) => r.cinematic);

describe.each(routes.map((r) => [r.name, r] as const))('Cinematic world: %s', (_name, route) => {
  const id = route.cinematic!;
  const data = CINEMATIC_DATA[id];
  let field: TerrainField;
  beforeAll(async () => {
    const bytes = await gunzip(await fetch(BINS[`../src/data/cinematic/${id}.height.bin`]));
    field = new TerrainField(data, decodeHeights(bytes, data.grid), route);
  });
  const base = route.points[0].ele;

  it('is a rideable length with road-like gradients', () => {
    expect(route.lengthM).toBeGreaterThan(7000);
    expect(route.lengthM).toBeLessThan(12000);
    for (const p of route.points) expect(Math.abs(p.grade)).toBeLessThan(0.1);
  });

  it('keeps the road on the ground, above water, and carried by a bridge elsewhere', () => {
    let bridge = 0;
    route.points.forEach((p, i) => {
      const road = p.ele - base;
      expect(road).toBeGreaterThan(field.waterY + 1);
      if (p.isBridge) bridge++;
      // The joint itself belongs to the bridge deck.
      else if (!route.points[i - 1]?.isBridge) expect(Math.abs(field.height(p.x, p.z) - road)).toBeLessThan(0.6);
    });
    expect(bridge).toBeGreaterThan(50);
  });

  it('never lets the hillside cover the carriageway', () => {
    for (let i = 1; i < route.points.length - 1; i++) {
      const p = route.points[i], a = route.points[i - 1], b = route.points[i + 1];
      const l = Math.hypot(b.x - a.x, b.z - a.z);
      for (const side of [-3.5, 3.5]) {
        const y = field.height(p.x - ((b.z - a.z) / l) * side, p.z + ((b.x - a.x) / l) * side);
        expect(y).toBeLessThan(p.ele - base + 0.6);
      }
    }
  });

  it('rejects a damaged terrain file', () => {
    expect(() => decodeHeights(new Uint8Array(10), data.grid)).toThrow(/damaged/);
  });
});
