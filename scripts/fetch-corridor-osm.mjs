import fs from 'node:fs';
import path from 'node:path';

/**
 * Fetches real OpenStreetMap buildings, water, woods, roads, and landmarks using
 * Overpass `around:<radius>` corridor queries split evenly along each route polyline
 * so EVERY segment (start, middle, end) has real buildings lining the road.
 */

// Waypoints come from the same file the app builds its preset routes from.
const PRESET_WAYPOINTS = JSON.parse(
  fs.readFileSync(path.resolve('src/data/preset-waypoints.json'), 'utf8')
);

const ROUTE_SETTINGS = [
  { id: 'st-anthony-commute', radiusM: 170, maxBuildingsPerChunk: 320 },
  { id: 'st-anthony-kid-loop', radiusM: 190, maxBuildingsPerChunk: 420 },
  { id: 'boston-charles-backbay', radiusM: 170, maxBuildingsPerChunk: 360 },
  { id: 'manasquan-coastal-loop', radiusM: 170, maxBuildingsPerChunk: 360 },
];

const ROUTES = ROUTE_SETTINGS.map((r) => ({
  ...r,
  pts: PRESET_WAYPOINTS[r.id].waypoints.map((w) => [w.lat, w.lon]),
}));

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

async function queryOverpass(query) {
  for (const url of ENDPOINTS) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'HomeRoadsApp/0.3 (personal indoor cycling)',
          },
          body: `data=${encodeURIComponent(query)}`,
        });
        if (resp.ok) return await resp.json();
        console.warn(`  ${url} HTTP ${resp.status} (attempt ${attempt + 1})`);
      } catch (e) {
        console.warn(`  ${url} err: ${e.message}`);
      }
      await new Promise((r) => setTimeout(r, 1800 * (attempt + 1)));
    }
  }
  return null;
}

function roundCoords(geom, maxPts = 14) {
  const s = geom.length > maxPts ? Math.ceil(geom.length / maxPts) : 1;
  const out = [];
  for (let i = 0; i < geom.length; i += s) {
    out.push([Number(geom[i].lat.toFixed(5)), Number(geom[i].lon.toFixed(5))]);
  }
  return out;
}

function parseHeight(tags, routeId) {
  const hm = parseFloat(String(tags.height || ''));
  if (Number.isFinite(hm) && hm > 2) return Math.min(85, Math.max(3.5, hm));
  const lv = parseFloat(String(tags['building:levels'] || ''));
  if (Number.isFinite(lv) && lv > 0) return Math.min(85, lv * 3.4);
  const k = tags.building;
  if (k === 'commercial' || k === 'office' || k === 'retail') return 12.5;
  if (k === 'apartments' || k === 'terrace') return routeId.includes('boston') ? 15.0 : 12.0;
  if (k === 'garage' || k === 'shed') return 3.6;
  if (routeId.includes('boston')) return 13.5;
  return 7.4;
}

async function fetchRouteCorridor(route) {
  const existingPath = path.resolve('src/data/osm-packs', `${route.id}.json`);
  const existing = fs.existsSync(existingPath)
    ? JSON.parse(fs.readFileSync(existingPath, 'utf8'))
    : { buildings: [], water: [], woods: [], roads: [], trees: [], landmarks: [] };

  // Split polyline into 4 overlapping segments so every part of the route gets even coverage!
  const numChunks = route.pts.length > 16 ? 5 : 3;
  const chunkSize = Math.ceil(route.pts.length / numChunks);
  const seenBuildingIds = new Set();
  const seenRoadIds = new Set();
  const allBuildings = [];
  const allRoads = [];

  for (let c = 0; c < numChunks; c++) {
    const slice = route.pts.slice(Math.max(0, c * chunkSize - 1), Math.min(route.pts.length, (c + 1) * chunkSize + 1));
    if (slice.length < 2) continue;
    const coordStr = slice.map(([lat, lon]) => `${lat.toFixed(5)},${lon.toFixed(5)}`).join(',');
    const q = `[out:json][timeout:20];(
      way["building"](around:${route.radiusM},${coordStr});
      way["highway"~"^(primary|secondary|tertiary|residential|cycleway)$"](around:140,${coordStr});
    );out body geom qt ${route.maxBuildingsPerChunk + 90};`;

    console.log(`Fetching ${route.id} chunk ${c + 1}/${numChunks} (${slice.length} pts)...`);
    const data = await queryOverpass(q);
    if (!data?.elements) continue;

    let addedB = 0;
    for (const el of data.elements) {
      if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) continue;
      const tags = el.tags || {};
      if (tags.building && el.geometry.length >= 3 && !seenBuildingIds.has(el.id) && addedB < route.maxBuildingsPerChunk) {
        seenBuildingIds.add(el.id);
        addedB++;
        allBuildings.push({
          c: roundCoords(el.geometry, 12),
          h: Number(parseHeight(tags, route.id).toFixed(1)),
          k: tags.building || 'yes',
          col: tags['building:colour'] || null,
          mat: tags['building:material'] || null,
          roof: tags['roof:shape'] || null,
          name: tags.name || null,
        });
      } else if (tags.highway && !seenRoadIds.has(el.id) && allRoads.length < 360) {
        seenRoadIds.add(el.id);
        allRoads.push({
          c: roundCoords(el.geometry, 18),
          hw: tags.highway,
          name: tags.name || null,
          bridge: tags.bridge === 'yes',
        });
      }
    }
    console.log(`  Chunk ${c + 1}: +${addedB} real buildings`);
    await new Promise((r) => setTimeout(r, 1200));
  }

  // Merge newly fetched corridor-aligned buildings with existing water/woods/trees/landmarks
  const pack = {
    ...existing,
    routeId: route.id,
    fetchedAt: new Date().toISOString(),
    source: 'OpenStreetMap Overpass API Corridor Extract (ODbL 1.0)',
    buildings: allBuildings.length > 0 ? allBuildings : existing.buildings,
    roads: allRoads.length > 0 ? allRoads : existing.roads,
  };
  pack.counts = {
    buildings: pack.buildings.length,
    water: (pack.water || []).length,
    woods: (pack.woods || []).length,
    roads: pack.roads.length,
    trees: (pack.trees || []).length,
    landmarks: (pack.landmarks || []).length,
  };

  fs.writeFileSync(existingPath, JSON.stringify(pack));

  // Verify coverage around Start, Midpoint, and 75% along route!
  const checkPoints = [
    ['Start', route.pts[0]],
    ['25%', route.pts[Math.floor(route.pts.length * 0.25)]],
    ['50%', route.pts[Math.floor(route.pts.length * 0.5)]],
    ['75%', route.pts[Math.floor(route.pts.length * 0.75)]],
  ];
  const cov = checkPoints.map(([lbl, [lat, lon]]) => {
    const cnt = pack.buildings.filter((b) => Math.abs(b.c[0][0] - lat) < 0.003 && Math.abs(b.c[0][1] - lon) < 0.004).length;
    return `${lbl}:${cnt}`;
  }).join(' | ');
  console.log(`DONE ${route.id} (${Math.round(fs.statSync(existingPath).size / 1024)} KB) total=${pack.buildings.length} -> ${cov}`);
}

async function main() {
  for (const r of ROUTES) {
    await fetchRouteCorridor(r);
  }
}

main();
