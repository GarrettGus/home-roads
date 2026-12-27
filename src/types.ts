export type Units = 'imperial' | 'metric';

export type CdAPreset = 'aero' | 'hoods' | 'upright' | 'kid';

export const CDA_PRESET_VALUES: Record<CdAPreset, { label: string; cda: number }> = {
  aero: { label: 'Aero / Drops (0.28 m²)', cda: 0.28 },
  hoods: { label: 'Upright on Hoods (0.35 m²)', cda: 0.35 },
  upright: { label: 'Relaxed Upright (0.42 m²)', cda: 0.42 },
  kid: { label: 'Kid Bike (0.32 m²)', cda: 0.32 },
};

export interface PowerZoneBand {
  zone: number;
  name: string;
  minPct: number;
  maxPct: number; // Infinity for top band
  color: string;
}

export interface HRZoneBand {
  zone: string;
  name: string;
  minPct: number;
  maxPct: number;
  minBpm: number;
  maxBpm: number;
  color: string;
}

export interface FtpHistoryEntry {
  date: string; // ISO timestamp or YYYY-MM-DD
  ftpW: number;
}

export interface Profile {
  id: string;
  name: string;
  riderMassKg: number;
  bikeMassKg: number;
  cdaPreset: CdAPreset;
  crr: number;
  ftpW: number;
  lthrBpm: number;
  kidMode: boolean;
  units: Units;
  avatarColor: string;
  powerZones?: PowerZoneBand[];
  requireParentStart?: boolean;
  /** Optional chronological log of FTP changes for longitudinal progression charts. */
  ftpHistory?: FtpHistoryEntry[];
}

export interface RoutePoint {
  lat: number;
  lon: number;
  ele: number;        // meters (smoothed)
  distM: number;      // cumulative distance in meters
  grade: number;      // fractional grade (e.g. 0.04 for 4%), smoothed over ~50m
  x: number;          // local East (m) from route origin
  z: number;          // local South (m) from route origin (Three.js +Z = South, +X = East)
  isBridge?: boolean;
  isTunnel?: boolean;
}

export type CinematicWorldId = 'aurelia-pass' | 'celestra-coast';

export interface Route {
  id: string;
  name: string;
  region: string;
  description: string;
  source: 'preset' | 'gpx' | 'fit' | 'drawn';
  points: RoutePoint[];
  lengthM: number;
  ascentM: number;
  originLat: number;
  originLon: number;
  kidFriendly?: boolean;
  finishLandmark?: string;
  theme?: 'midwest' | 'boston' | 'coastal' | 'alpine';
  /** Set on invented routes: they have their own hand-made world instead of a map bake. */
  cinematic?: CinematicWorldId;
  createdAt: string;
}

export interface BakedBuilding {
  // Local ENU polygon ring: [x0, z0, x1, z1, ...]
  footprint: number[];
  baseY: number;
  height: number;
  roofColor: string;
  wallColor: string;
  kind: 'house' | 'brownstone' | 'commercial' | 'lodge' | 'civic';
  roofShape?: 'flat' | 'gabled';
  name?: string;
}

export interface BakedWater {
  polygon: number[]; // [x0, z0, x1, z1, ...]
  elevationY: number;
  name?: string;
}

export interface BakedCrossRoad {
  points: number[]; // [x0, y0, z0, x1, y1, z1, ...]
  width: number;
  kind: string;
  name?: string;
}

export interface BakedLandmark {
  x: number;
  y: number;
  z: number;
  name: string;
}

export interface BakedTree {
  x: number;
  y: number;
  z: number;
  scale: number;
  kind: 'deciduous' | 'pine';
}

export interface BakedLamp {
  x: number;
  y: number;
  z: number;
  rotationY: number;
}

export interface BakedTerrainGrid {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  cols: number;
  rows: number;
  heights: number[]; // length cols * rows
  satelliteDataUrl?: string; // Stitched Esri World Imagery aerial photo draped onto terrain
}

export interface BakeSourceAttribution {
  name: string;
  license: string;
  url: string;
  fetchedAt: string;
}

/** The separately downloaded parts of a world. */
export type MapPart = 'relief' | 'photo' | 'streets';

export interface WorldBake {
  routeId: string;
  bakeVersion: number;
  mode: 'live-osm' | 'pmtiles' | 'curated-offline';
  bbox: { south: number; west: number; north: number; east: number };
  corridorM: number;
  sources: BakeSourceAttribution[];
  bakedAt: string;
  sizeBytes: number;
  terrain: BakedTerrainGrid;
  buildings: BakedBuilding[];
  water: BakedWater[];
  crossRoads?: BakedCrossRoad[];
  landmarks?: BakedLandmark[];
  trees: BakedTree[];
  lamps: BakedLamp[];
  realOsmCount?: {
    buildings: number;
    water: number;
    roads: number;
    trees: number;
    landmarks: number;
    hasSatellite: boolean;
    hasTerrarium: boolean;
  };
  /** Set when a map download failed: the world is usable now and completed on a later visit. */
  partial?: { missing: MapPart[]; tries: number; retryAt: string };
}

export interface RideSample {
  t: number;          // seconds since ride start (paused time excluded)
  power: number;      // W
  cadence: number;    // rpm
  hr: number | null;  // bpm
  resistance: number | null; // %
  speedMps: number;   // m/s (virtual physics speed)
  distanceM: number;  // m
  lat: number;
  lon: number;
  elevationM: number;
  gradePct: number;
  /** Optional active structured workout step index at this sample (for accurate post-skip splits). */
  workoutStepIdx?: number;
  /** Optional effective (bias-scaled) workout target watts at this sample. */
  workoutTargetW?: number;
}

export interface Ride {
  id: string;
  profileId: string;
  routeId: string;
  routeName: string;
  startTime: string;  // ISO
  durationSec: number;
  distanceM: number;
  ascentM: number;
  avgPowerW: number;
  maxPowerW: number;
  avgCadenceRpm: number;
  avgHrBpm: number | null;
  avgSpeedMps: number;
  workoutId: string | null;
  workoutName: string | null;
  difficultyPct: number;
  samples: RideSample[];
  exportedTo: {
    fit?: string;
    strava?: string;
    intervalsIcu?: string;
  };
  hrZoneSeconds: Record<string, number>;
  powerZoneSeconds: Record<number, number>;
  /** Live-integrated mechanical work in kJ (optional for backward compatibility with older stored rides). */
  totalOutputKj?: number;
  /** Best rolling output in kJ for standard durations in minutes (10, 15, 20, 30, 45, 60). */
  bestDurationKj?: Record<number, number>;
  /** True when Loop Route was enabled during this ride. */
  loopRoute?: boolean;
  /** Elapsed active seconds at completion of Lap 1 (single-lap split for looped rides). */
  firstLapDurationSec?: number;
  /** Structured workout adherence score (% of active step seconds within target zone or ±10% watts). */
  workoutAdherencePct?: number;
  /** Seconds spent within target power zone / ±10% watts during a structured workout. */
  workoutInZoneSec?: number;
  /** Total active structured workout seconds evaluated for adherence. */
  workoutTargetSec?: number;
  /** Snapshot of structured workout steps executed (supports stacked & edited workouts in post-ride splits). */
  workoutSteps?: WorkoutStep[];
  /** Final/active workout intensity bias % if adjusted from 100%. */
  workoutBiasPct?: number;
  /** Ordered names of classes when ridden as a Workout Stack. */
  stackedWorkoutNames?: string[];
  /** Profile FTP (W) recorded at the time of this ride (for longitudinal FTP & TSS trends). */
  ftpW?: number;
  /** Persisted Normalized Power (W) for fast summary analytics. */
  normalizedPowerW?: number;
  /** Persisted Training Stress Score (TSS) for fast multi-week trend charts. */
  tss?: number;
  /** Optional Power Zone training program slot associated with this ride. */
  programContext?: ProgramRideContext;
}

export interface ProgramRideContext {
  programId: string;
  slotId: string;
}

export interface ProgramSlotCompletion {
  completedAt: string; // ISO timestamp
  rideId?: string;
  outputKj?: number;
  adherencePct?: number;
}

export interface ProgramEnrollment {
  programId: string;
  enrolledAt: string; // ISO timestamp
  startingFtp: number;
  endingFtp?: number;
  completedSlots: Record<string, ProgramSlotCompletion>;
  active: boolean;
}

/** Everything about a ride except its 1 Hz recording. */
export type RideTotals = Omit<Ride, 'samples'>;

/** What the app keeps in memory for every ride; the samples stay in storage until one ride needs them. */
export type RideSummary = RideTotals & { sampleCount: number };

export interface WorkoutStep {
  label: string;
  durationSec: number;
  targetFtpPct: number;      // e.g. 0.75 for 75% FTP
  cadenceTarget?: number;    // optional rpm
  isFtpTestBlock?: boolean;
  /** Set when steps come from a stacked multi-class workout. */
  classTitle?: string;
  /** 0-based index of the source class in a stacked workout. */
  classIndex?: number;
  /** Total number of classes in a stacked workout. */
  classTotal?: number;
}

export type WorkoutCategory =
  | 'free'
  | 'pze'
  | 'pz'
  | 'pz-max'
  | 'hiit'
  | 'climb'
  | 'low-impact'
  | 'warmup-cooldown'
  | 'endurance'
  | 'intervals'
  | 'ftp-test'
  | 'kid'
  | 'custom';

export interface Workout {
  id: string;
  name: string;
  description: string;
  category: WorkoutCategory;
  steps: WorkoutStep[];
}

export interface ResistanceSample {
  resistancePct: number;
  cadenceRpm: number;
  powerW: number;
  timestamp: number;
}

export type WeatherPreset = 'clear' | 'october' | 'snow';
export type TimeOfDayPreset = 'morning' | 'midday' | 'golden' | 'dusk' | 'night';
export type CameraMode = 'chase' | 'cockpit' | 'scenic';

export interface GhostConfig {
  enabled: boolean;
  source: 'last-ride' | 'pr-ride' | 'dad-handicap';
  handicapPct: number; // e.g., 75% means ghost runs at 75% of Dad's power/speed
  sourceRideId?: string;
  label: string;
}

export interface BleTelemetry {
  powerW: number;
  cadenceRpm: number;
  resistancePct: number | null;
  hrBpm: number | null;
  bridgeConnected: boolean;
  bridgeSource: 'ftms' | 'cycling-power' | 'qz-ws' | 'simulator' | 'none';
  bridgeFirmware: string | null;
  hrConnected: boolean;
  hrSource: 'ble-hr' | 'qz-ws' | 'simulator' | 'none';
  lastPowerAt: number | null;
  lastCadenceAt: number | null;
  lastResistanceAt: number | null;
  lastHrAt: number | null;
  stale: boolean;
  reconnecting: boolean;
  hrReconnecting?: boolean;
}

export interface StravaLocalOAuthCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number;
}

export interface IntervalsIcuCredentials {
  athleteId: string;
  apiKey: string;
}

export interface AudioCueSettings {
  muted: boolean;
  volume: number;          // 0..1
  voiceEnabled: boolean;   // Web Speech API step announcements
  outOfZoneNudge: boolean; // Subtle audio nudge when sustained out of workout zone
}

export interface AppSettings {
  activeProfileId: string;
  garminStravaAutoSync: boolean;
  stravaAccessToken: string;
  stravaLocalOAuth?: StravaLocalOAuthCredentials;
  intervalsIcu?: IntervalsIcuCredentials;
  qzWebSocketUrl?: string;
  favoriteRouteIds?: string[];
  weather: WeatherPreset;
  timeOfDay: TimeOfDayPreset;
  cameraMode: CameraMode;
  difficultyPct: number;
  hudOnlyMode?: boolean;
  /** Minimalist scenic HUD mode during 3D rides (persisted preference). */
  hudScenicMode?: boolean;
  /** IDs of individually collapsed HUD panels (persisted preference). */
  hudCollapsedPanels?: string[];
  audioCues?: AudioCueSettings;
}

export interface BadgeDef {
  id: string;
  title: string;
  description: string;
  icon: string;
  check: (rides: RideTotals[], profile: Profile) => boolean;
}
