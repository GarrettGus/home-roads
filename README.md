# Home Roads — Indoor Cycling

A local-first 3D indoor cycling web app that turns your Peloton ESP32 bridge's power and cadence into virtual speed across real OpenStreetMap worlds with Esri World Imagery aerial photography and AWS Terrain Tiles (USGS 3DEP) — with Garmin FIT export, Friel LTHR zones, weekly check-ins, and Kid Mode, with no subscription or backend required.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FGarrettGus%2Fhome-roads)

## Features

- **Real OpenStreetMap + Satellite + 3DEP 3D Worlds**: Pre-baked real OSM corridor packs for **Saint Anthony 8-Mile Commute**, **Saint Anthony Park & School Loop**, **Boston Charles River & Back Bay**, **Manasquan Coastal Loop**, and **Oregon Cascade Ski Road**, plus live Overpass API + local `.pmtiles` + `.gpx`/`.fit` import and an interactive OSM map route drawer.
- **Photorealistic PBR Rendering (three.js)**: 2048×2048 Esri World Imagery draped onto AWS Terrarium 3D elevation, PBR normal-mapped asphalt, regional building facades with pitched/flat roofs, real OSM cross-streets, animated Fresnel GLSL water, physical sky dome with drifting clouds, multi-tier trees, and seasonal weather (Summer Clear, Golden October, Minnesota January Snow).
- **Two Imagined Cinematic Worlds**: **Aurelia Pass** (golden aspens, a mirror lake, a stone viaduct and a balcony road beneath snow peaks) and **Celestra Coast** (ocean cliffs, sea stacks, a great arch bridge and a lighthouse). They follow no real geography and use no map data: eroded terrain, forests, raymarched clouds, reflective water and an HDR film grade, lit for every time of day and season.
- **Spec-Verified Physics & Read-Only Bridge Strategy**: Solves $\eta \cdot P = \frac{1}{2}\rho C_d A v^3 + mg(C_{rr}\cos\theta + \sin\theta)v + mv\frac{dv}{dt}$ with inertia, downhill coasting, 50–150% hill difficulty scaling, read-only shift cues, and a 1 Hz Learned Resistance-to-Watts table.
- **Web Bluetooth + Built-In Simulator**: Connects to FTMS Indoor Bike Data (`0x1826` / `0x2AD2`), Cycling Power fallback (`0x1818` / `0x2A63`), Heart Rate (`0x180D` / `0x2A37`, e.g. Garmin Forerunner 955 broadcast), and Device Information (`0x180A` / `0x2A26`). Includes a 500 ms desk simulator for testing without hardware.
- **Workouts, Friel LTHR Zones & Garmin FIT Export**: Free Ride, Aerobic Z2, Sweet Spot, 20-Min FTP Test, Ramp Test, custom JSON workouts, Weekly Check-In with week-over-week deltas, and 1 Hz binary `.fit` export via `@garmin/fitsdk` (plus `.gpx` and Strava upload with a Double-Recording Guard). On Vercel, Connect with Strava uses OAuth and refreshes the 6-hour access token automatically.
- **Kid Mode & Family Profiles**: Local IndexedDB profiles (Garrett, Brynn, Little Sibling + custom profiles), oversized kid-friendly HUD, destination progress bar, badges, streaks, 3D Ghost Rider (including Dad's Ghost with handicap), and an obvious **STOP RIDE** button.

## Local Development

```bash
npm install
npm test
npm run dev
```

### Strava OAuth (Vercel)

Home Roads is a local-first Vite app. GitHub Pages is static-only, so that deploy still uses an optional personal access token (those tokens expire about every 6 hours). The Vercel deploy can run a real OAuth + refresh flow:

1. Create an API application at [https://www.strava.com/settings/api](https://www.strava.com/settings/api).
2. Set **Authorization Callback Domain** to your Vercel host (for local dev use `localhost`).
3. In the Vercel project, add:
   - `STRAVA_CLIENT_ID`
   - `STRAVA_CLIENT_SECRET`
   - Optional: `STRAVA_REDIRECT_URI` (defaults to `{origin}/api/strava/callback`)
4. Redeploy. In **Profiles & Fun → Sync Settings**, use **Connect with Strava**.

The client secret never ships to the browser. Refresh and access tokens are stored in HttpOnly cookies and renewed before upload. If OAuth is not configured, or a pasted personal token is rejected, the app shows a clear error instead of failing silently.

Copy `.env.example` to `.env` for local `npm run dev` (the Vite dev server serves `/api/strava/*`).

### Cinematic worlds

The terrain, road lines and tree meshes in `src/data/cinematic/` are generated. After changing a generator, rebuild with:

```bash
node scripts/build-cinematic-worlds.mjs aurelia-pass
node scripts/build-cinematic-worlds.mjs celestra-coast
```

`scripts/build-cinematic-trees.mjs` rebuilds the trees (see the notes at the top of the file). The renderer is in `src/world/cinematic/`. It lowers its own resolution to hold the frame rate, but these worlds want a real GPU.

## Attribution

- Map data: [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (ODbL 1.0)
- Aerial imagery: Esri World Imagery (Maxar / Earthstar Geographics / USGS)
- Terrain elevation: [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (USGS 3DEP / SRTM / Mapzen Joerd)
- Cinematic worlds: tree meshes and bark, leaf and ground textures from [ez-tree](https://github.com/dgreenheck/ez-tree) (MIT); see `src/data/cinematic/tex/CREDITS.md`
