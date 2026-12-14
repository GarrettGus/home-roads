# Home Roads — Indoor Cycling

A local-first 3D indoor cycling web app that turns your Peloton ESP32 bridge's power and cadence into virtual speed across real OpenStreetMap worlds with Esri World Imagery aerial photography and AWS Terrain Tiles (USGS 3DEP) — with Garmin FIT export, Friel LTHR zones, weekly check-ins, and Kid Mode, with no subscription or backend required.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FGarrettGus%2Fhome-roads)

## Features

- **Real OpenStreetMap + Satellite + 3DEP 3D Worlds**: Pre-baked real OSM corridor packs for **Saint Anthony 8-Mile Commute**, **Saint Anthony Park & School Loop**, **Boston Charles River & Back Bay**, **Manasquan Coastal Loop**, and **Oregon Cascade Ski Road**, plus live Overpass API + local `.pmtiles` + `.gpx`/`.fit` import and an interactive OSM map route drawer.
- **Photorealistic PBR Rendering (three.js)**: 2048×2048 Esri World Imagery draped onto AWS Terrarium 3D elevation, PBR normal-mapped asphalt, regional building facades with pitched/flat roofs, real OSM cross-streets, animated Fresnel GLSL water, physical sky dome with drifting clouds, multi-tier trees, and seasonal weather (Summer Clear, Golden October, Minnesota January Snow).
- **Spec-Verified Physics & Read-Only Bridge Strategy**: Solves $\eta \cdot P = \frac{1}{2}\rho C_d A v^3 + mg(C_{rr}\cos\theta + \sin\theta)v + mv\frac{dv}{dt}$ with inertia, downhill coasting, 50–150% hill difficulty scaling, read-only shift cues, and a 1 Hz Learned Resistance-to-Watts table.
- **Web Bluetooth + Built-In Simulator**: Connects to FTMS Indoor Bike Data (`0x1826` / `0x2AD2`), Cycling Power fallback (`0x1818` / `0x2A63`), Heart Rate (`0x180D` / `0x2A37`, e.g. Garmin Forerunner 955 broadcast), and Device Information (`0x180A` / `0x2A26`). Includes a 500 ms desk simulator for testing without hardware.
- **Workouts, Friel LTHR Zones & Garmin FIT Export**: Free Ride, Aerobic Z2, Sweet Spot, 20-Min FTP Test, Ramp Test, custom JSON workouts, Weekly Check-In with week-over-week deltas, and 1 Hz binary `.fit` export via `@garmin/fitsdk` (plus `.gpx` and Strava upload with a Double-Recording Guard).
- **Kid Mode & Family Profiles**: Local IndexedDB profiles (Garrett, Brynn, Little Sibling + custom profiles), oversized kid-friendly HUD, destination progress bar, badges, streaks, 3D Ghost Rider (including Dad's Ghost with handicap), and an obvious **STOP RIDE** button.

## Local Development

```bash
npm install
npm test
npm run dev
```

## Attribution

- Map data: [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (ODbL 1.0)
- Aerial imagery: Esri World Imagery (Maxar / Earthstar Geographics / USGS)
- Terrain elevation: [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (USGS 3DEP / SRTM / Mapzen Joerd)
