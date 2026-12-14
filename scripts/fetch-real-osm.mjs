import fs from 'node:fs';
import path from 'node:path';

/**
 * Fetches real OpenStreetMap building footprints, secondary roads, water bodies,
 * woods/parks, and named landmarks around each curated Home Roads route corridor
 * and stores compact pre-baked OSM corridor packs in src/data/osm-packs/<routeId>.json,
 * where the app loads them from. Run scripts/fetch-corridor-osm.mjs afterwards: it
 * merges route-aligned buildings and roads into these packs.
 */

const ROUTE_CORRIDORS = [
  {
    id: 'st-anthony-commute',
    name: 'Saint Anthony 8-Mile Commute',
    // Centered on St. Anthony Pkwy -> Mississippi River / Stone Arch Bridge corridor
    bbox: { south: 44.974, west: -93.268, north: 45.026, east: -93.215 },
    samplePoints: [
      [45.0245, -93.2185], [45.0175, -93.2315], [45.0110, -93.2545],
      [44.9960, -93.2562], [44.9806, -93.2544], [44.9768, -93.2712],
    ],
  },
  {
    id: 'st-anthony-kid-loop',
    name: 'Saint Anthony Park & School Loop',
    bbox: { south: 45.021, west: -93.236, north: 45.036, east: -93.214 },
  },
  {
    id: 'boston-charles-backbay',
    name: 'Boston Charles River & Back Bay',
    bbox: { south: 42.346, west: -71.097, north: 42.369, east: -71.063 },
  },
  {
    id: 'manasquan-coastal-loop',
    name: 'Manasquan Coastal Loop',
    bbox: { south: 40.104, west: -74.057, north: 40.130, east: -74.031 },
  },
  {
    id: 'oregon-cascade-ski',
    name: 'Oregon Cascade Ski Road',
    bbox: { south: 45.298, west: -121.750, north: 45.356, east: -121.702 },
  },
];

// The app imports packs from src/data/osm-packs (see src/world/baker.ts); writing
// to public/osm-packs left every refresh unused.
const OUT_DIR = path.resolve('src/data/osm-packs');
fs.mkdirSync(OUT_DIR, { recursive: true });

async function queryOverpass(bbox, retries = 2) {
  const b = `${bbox.south.toFixed(4)},${bbox.west.toFixed(4)},${bbox.north.toFixed(4)},${bbox.east.toFixed(4)}`;
  const query = `[out:json][timeout:25];
(
  way["building"](${b});
  way["natural"="water"](${b});
  way["waterway"="riverbank"](${b});
  way["natural"="wood"](${b});
  way["landuse"="forest"](${b});
  way["leisure"="park"](${b});
  way["highway"~"^(primary|secondary|tertiary|residential|cycleway|path)$"](${b});
  node["natural"="tree"](${b});
  node["name"]["amenity"](${b});
  node["name"]["tourism"](${b});
  node["name"]["leisure"="park"](${b});
);
out body geom qt 2600;`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const resp = await fetch('https://overpass-api.de/api/interpreter', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'HomeRoadsApp/0.2 (personal cycling app)',
        },
        body: `data=${encodeURIComponent(query)}`,
      });
      if (resp.ok) {
        return await resp.json();
      }
      console.warn(`Overpass HTTP ${resp.status}, retry ${attempt + 1}...`);
    } catch (err) {
      console.warn(`Overpass error: ${err.message}, retry ${attempt + 1}...`);
    }
    await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)));
  }
  return null;
}

function roundCoords(geom, maxPts = 24) {
  if (!Array.isArray(geom) || geom.length < 2) return [];
  const stride = geom.length > maxPts ? Math.ceil(geom.length / maxPts) : 1;
  const out = [];
  for (let i = 0; i < geom.length; i += stride) {
    out.push([Number(geom[i].lat.toFixed(5)), Number(geom[i].lon.toFixed(5))]);
  }
  const last = geom[geom.length - 1];
  const lastPair = [Number(last.lat.toFixed(5)), Number(last.lon.toFixed(5))];
  if (out.length === 0 || out[out.length - 1][0] !== lastPair[0] || out[out.length - 1][1] !== lastPair[1]) {
    out.push(lastPair);
  }
  return out;
}

function parseHeight(tags) {
  if (tags.height) {
    const m = parseFloat(String(tags.height));
    if (Number.isFinite(m) && m > 2) return Math.min(85, Math.max(3.5, m));
  }
  if (tags['building:levels']) {
    const lv = parseFloat(String(tags['building:levels']));
    if (Number.isFinite(lv) && lv > 0) return Math.min(85, lv * 3.4);
  }
  const b = tags.building;
  if (b === 'commercial' || b === 'office' || b === 'retail') return 12;
  if (b === 'apartments' || b === 'terrace') return 13.5;
  if (b === 'school' || b === 'university' || b === 'civic' || b === 'church') return 11;
  if (b === 'garage' || b === 'shed') return 3.6;
  return 7.2;
}

async function run() {
  for (const c of ROUTE_CORRIDORS) {
    console.log(`Fetching real OSM corridor for ${c.id}...`);
    const data = await queryOverpass(c.bbox);
    if (!data || !Array.isArray(data.elements)) {
      console.error(`Failed to fetch ${c.id}`);
      continue;
    }

    const buildings = [];
    const water = [];
    const woods = [];
    const roads = [];
    const trees = [];
    const landmarks = [];

    for (const el of data.elements) {
      const tags = el.tags || {};
      if (el.type === 'node') {
        if (tags.natural === 'tree' && trees.length < 400) {
          trees.push([Number(el.lat.toFixed(5)), Number(el.lon.toFixed(5))]);
        } else if (tags.name && landmarks.length < 30) {
          landmarks.push({
            lat: Number(el.lat.toFixed(5)),
            lon: Number(el.lon.toFixed(5)),
            name: String(tags.name).slice(0, 42),
          });
        }
        continue;
      }

      if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;

      if (tags.building && buildings.length < 950 && el.geometry.length >= 3) {
        const coords = roundCoords(el.geometry, 16);
        if (coords.length >= 3) {
          buildings.push({
            c: coords,
            h: Number(parseHeight(tags).toFixed(1)),
            k: tags.building || 'yes',
            col: tags['building:colour'] || null,
            mat: tags['building:material'] || null,
            roof: tags['roof:shape'] || null,
            name: tags.name || null,
          });
        }
      } else if ((tags.natural === 'water' || tags.waterway === 'riverbank') && water.length < 60 && el.geometry.length >= 3) {
        const coords = roundCoords(el.geometry, 40);
        if (coords.length >= 3) water.push({ c: coords, name: tags.name || null });
      } else if ((tags.natural === 'wood' || tags.landuse === 'forest' || tags.leisure === 'park') && woods.length < 80 && el.geometry.length >= 3) {
        const coords = roundCoords(el.geometry, 28);
        if (coords.length >= 3) woods.push({ c: coords, name: tags.name || null });
      } else if (tags.highway && roads.length < 320) {
        const coords = roundCoords(el.geometry, 24);
        if (coords.length >= 2) {
          roads.push({
            c: coords,
            hw: tags.highway,
            name: tags.name || null,
            bridge: tags.bridge === 'yes',
          });
        }
      }
    }

    const pack = {
      routeId: c.id,
      fetchedAt: new Date().toISOString(),
      source: 'OpenStreetMap Overpass API (ODbL 1.0)',
      bbox: c.bbox,
      counts: {
        buildings: buildings.length,
        water: water.length,
        woods: woods.length,
        roads: roads.length,
        trees: trees.length,
        landmarks: landmarks.length,
      },
      buildings,
      water,
      woods,
      roads,
      trees,
      landmarks,
    };

    const outPath = path.join(OUT_DIR, `${c.id}.json`);
    fs.writeFileSync(outPath, JSON.stringify(pack));
    const kb = Math.round(fs.statSync(outPath).size / 1024);
    console.log(`  Saved ${c.id}.json (${kb} KB):`, pack.counts);

    // Be polite to public Overpass API
    await new Promise((r) => setTimeout(r, 1500));
  }
}

run();
