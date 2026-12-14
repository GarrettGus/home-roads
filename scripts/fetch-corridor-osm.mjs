import fs from 'node:fs';
import path from 'node:path';

/**
 * Fetches real OpenStreetMap buildings, water, woods, roads, and landmarks using
 * Overpass `around:<radius>` corridor queries split evenly along each route polyline
 * so EVERY segment (start, middle, end) has real buildings lining the road.
 */

const ROUTES = [
  {
    id: 'st-anthony-commute',
    radiusM: 170,
    maxBuildingsPerChunk: 320,
    pts: [
      [45.0245, -93.2185], [45.0210, -93.2245], [45.0175, -93.2315], [45.0145, -93.2390],
      [45.0128, -93.2470], [45.0110, -93.2545], [45.0068, -93.2580], [45.0015, -93.2575],
      [44.9960, -93.2562], [44.9905, -93.2548], [44.9862, -93.2538], [44.9830, -93.2535],
      [44.9806, -93.2544], [44.9785, -93.2558], [44.9765, -93.2588], [44.9752, -93.2645],
      [44.9768, -93.2712], [44.9802, -93.2762], [44.9852, -93.2765], [44.9905, -93.2738],
      [44.9958, -93.2695], [45.0015, -93.2660], [45.0075, -93.2625], [45.0135, -93.2575],
      [45.0185, -93.2495], [45.0220, -93.2385], [45.0242, -93.2275], [45.0245, -93.2185],
    ],
  },
  {
    id: 'st-anthony-kid-loop',
    radiusM: 190,
    maxBuildingsPerChunk: 420,
    pts: [
      [45.0242, -93.2188], [45.0268, -93.2185], [45.0298, -93.2202], [45.0322, -93.2238],
      [45.0328, -93.2286], [45.0308, -93.2320], [45.0285, -93.2326], [45.0258, -93.2305],
      [45.0235, -93.2268], [45.0232, -93.2225], [45.0242, -93.2188],
    ],
  },
  {
    id: 'boston-charles-backbay',
    radiusM: 170,
    maxBuildingsPerChunk: 360,
    pts: [
      [42.3519, -71.0765], [42.3502, -71.0848], [42.3490, -71.0912], [42.3522, -71.0928],
      [42.3558, -71.0922], [42.3584, -71.0918], [42.3612, -71.0835], [42.3638, -71.0745],
      [42.3662, -71.0668], [42.3612, -71.0695], [42.3580, -71.0725], [42.3552, -71.0748],
      [42.3519, -71.0765],
    ],
  },
  {
    id: 'manasquan-coastal-loop',
    radiusM: 170,
    maxBuildingsPerChunk: 360,
    pts: [
      [40.1188, -74.0348], [40.1135, -74.0354], [40.1072, -74.0365], [40.1068, -74.0432],
      [40.1092, -74.0498], [40.1140, -74.0532], [40.1195, -74.0518], [40.1245, -74.0472],
      [40.1275, -74.0405], [40.1248, -74.0342], [40.1188, -74.0348],
    ],
  },
];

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
