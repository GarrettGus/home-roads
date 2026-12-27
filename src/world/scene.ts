import * as THREE from 'three';
import earcut from 'earcut';
import {
  BakedBuilding,
  CameraMode,
  Route,
  TimeOfDayPreset,
  WeatherPreset,
  WorldBake,
} from '../types';
import { sampleRouteAtDistance } from '../engine/routeProcessor';
import { buildRibbonSections } from './roadRibbon';
import { preparedCinematicWorld, prepareCinematicWorld } from './cinematic/assets';
import { CinematicWorld } from './cinematic/world';
import { FramePacer } from './framePacer';

interface BuildingChunk {
  mesh: THREE.Mesh;
  center: THREE.Vector3;
}

export class HomeRoadsWorldRenderer {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private worldGroup = new THREE.Group();

  private sunLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private ambientLight: THREE.AmbientLight;

  // Dynamic sky, water & seasonal handles
  private skyDome: THREE.Mesh;
  private skyUniforms: {
    uTopColor: { value: THREE.Color };
    uHorizonColor: { value: THREE.Color };
    uSunColor: { value: THREE.Color };
    uSunDir: { value: THREE.Vector3 };
    uTime: { value: number };
    uCloudCover: { value: number };
  };
  private waterUniforms: {
    uTime: { value: number };
    uDeepColor: { value: THREE.Color };
    uShallowColor: { value: THREE.Color };
    uSkyColor: { value: THREE.Color };
    uSunDir: { value: THREE.Vector3 };
  };

  private terrainMesh: THREE.Mesh | null = null;
  private hasSatelliteTerrain = false;
  private pineTiers: THREE.InstancedMesh[] = [];
  private decCrowns: THREE.InstancedMesh[] = [];
  private snowPoints: THREE.Points | null = null;
  private lampGlowInst: THREE.InstancedMesh | null = null;
  private buildingChunks: BuildingChunk[] = [];

  // Rider & Ghost avatars
  private riderGroup = new THREE.Group();
  private riderWheels: THREE.Object3D[] = [];
  private riderCrank: THREE.Object3D | null = null;
  private ghostGroup = new THREE.Group();

  /** Set while an invented route is loaded; it then does all the drawing. */
  private cinematic: CinematicWorld | null = null;
  /** The invented route being put together, if any. A new object each time, so old attempts know they are over. */
  private opening: { route: Route } | null = null;
  private openingNote = document.createElement('div');
  private riderColor = '#e88c30';

  private currentRoute: Route | null = null;
  private currentBake: WorldBake | null = null;
  private weather: WeatherPreset = 'clear';
  private timeOfDay: TimeOfDayPreset = 'golden';
  private cameraMode: CameraMode = 'chase';

  private baseEle = 250;
  private crankAngle = 0;
  private wheelAngle = 0;
  private elapsedShaderSec = 0;
  private smoothedCamPos = new THREE.Vector3(0, 6, -10);
  private smoothedCamTarget = new THREE.Vector3(0, 2, 10);
  private camInitialized = false;

  // Preview fly-through state
  private flyThroughActive = false;
  private flyThroughDist = 0;

  // Performance tracking
  private lastFrameTs = performance.now();
  private fpsAccum = 0;
  private fpsFrames = 0;
  public currentFps = 60;
  private pacer = new FramePacer();
  private wakeOnReturn = (): void => this.pacer.wake();

  // High-res PBR textures
  private facadeTextures: Record<BakedBuilding['kind'], THREE.CanvasTexture>;
  private facadeBumpTex: THREE.CanvasTexture;
  private roadDiffuseTex: THREE.CanvasTexture;
  private roadNormalTex: THREE.CanvasTexture;
  private resizeObserver: ResizeObserver;

  constructor(container: HTMLElement) {
    this.container = container;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(container.clientWidth || 1280, container.clientHeight || 720);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    container.innerHTML = '';
    container.appendChild(this.renderer.domElement);
    this.openingNote.style.cssText = 'position:absolute;inset:0;display:none;place-items:center;background:#10181c;color:#e9e4d8;font-weight:600';
    this.openingNote.setAttribute('role', 'status');
    container.appendChild(this.openingNote);
    // Everything painted on the GPU (tree pictures, sky) is gone after this; three.js only brings back what came from files.
    this.renderer.domElement.addEventListener('webglcontextrestored', () => {
      const route = this.cinematic?.route ?? this.opening?.route;
      if (!route) return;
      this.closeCinematicWorld();
      void this.loadCinematicWorld(route);
    });

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0xc7d7e6, 0.00105);

    this.camera = new THREE.PerspectiveCamera(
      58,
      (container.clientWidth || 1280) / Math.max(1, container.clientHeight || 720),
      0.2,
      2400
    );

    // Physical Sky Dome Shader (Rayleigh horizon + sun halo + drifting clouds)
    this.skyUniforms = {
      uTopColor: { value: new THREE.Color(0x2a66b0) },
      uHorizonColor: { value: new THREE.Color(0xdcc3a6) },
      uSunColor: { value: new THREE.Color(0xffe1b0) },
      uSunDir: { value: new THREE.Vector3(-0.6, 0.35, 0.5).normalize() },
      uTime: { value: 0 },
      uCloudCover: { value: 0.48 },
    };
    this.skyDome = this.createSkyDome();
    this.scene.add(this.skyDome);

    this.waterUniforms = {
      uTime: { value: 0 },
      uDeepColor: { value: new THREE.Color(0x1d7eae) },
      uShallowColor: { value: new THREE.Color(0x8ed4ef) },
      uSkyColor: { value: new THREE.Color(0xd5eef8) },
      uSunDir: { value: new THREE.Vector3(-0.6, 0.35, 0.5).normalize() },
    };

    // Lighting rig
    this.hemiLight = new THREE.HemisphereLight(0xdceeff, 0x4b5d44, 0.9);
    this.scene.add(this.hemiLight);

    this.ambientLight = new THREE.AmbientLight(0xffffff, 0.22);
    this.scene.add(this.ambientLight);

    this.sunLight = new THREE.DirectionalLight(0xfff1d6, 2.05);
    this.sunLight.position.set(160, 220, 120);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.bias = -0.0005;
    this.sunLight.shadow.camera.near = 20;
    this.sunLight.shadow.camera.far = 520;
    const d = 150;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    // Generate rich PBR textures per architectural class & road asphalt
    this.facadeTextures = {
      house: this.createFacadeTexture('house'),
      brownstone: this.createFacadeTexture('brownstone'),
      commercial: this.createFacadeTexture('commercial'),
      lodge: this.createFacadeTexture('lodge'),
      civic: this.createFacadeTexture('civic'),
    };
    this.facadeBumpTex = this.createFacadeBumpTexture();
    const roadTex = this.createPbrRoadTextures();
    this.roadDiffuseTex = roadTex.diffuse;
    this.roadNormalTex = roadTex.normal;

    this.scene.add(this.worldGroup);
    this.buildRiderAvatar('#e88c30');
    this.buildGhostAvatar();
    this.scene.add(this.riderGroup);
    this.scene.add(this.ghostGroup);
    this.ghostGroup.visible = false;

    this.buildSnowSystem();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);

    // The browser may have dropped the last picture while the tab was hidden or the GPU was reset.
    document.addEventListener('visibilitychange', this.wakeOnReturn);
    this.renderer.domElement.addEventListener('webglcontextrestored', this.wakeOnReturn);
  }

  private createSkyDome(): THREE.Mesh {
    const geo = new THREE.SphereGeometry(1950, 32, 20);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: this.skyUniforms,
      vertexShader: `
        varying vec3 vWorldDir;
        void main() {
          vWorldDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uTopColor;
        uniform vec3 uHorizonColor;
        uniform vec3 uSunColor;
        uniform vec3 uSunDir;
        uniform float uTime;
        uniform float uCloudCover;
        varying vec3 vWorldDir;

        float hash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
        }
        float noise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
            mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }
        float fbm(vec2 p) {
          float v = 0.0;
          float a = 0.5;
          for (int i = 0; i < 4; i++) {
            v += a * noise(p);
            p *= 2.03;
            a *= 0.5;
          }
          return v;
        }

        void main() {
          vec3 dir = normalize(vWorldDir);
          float elev = max(0.0, dir.y);
          vec3 col = mix(uHorizonColor, uTopColor, pow(elev, 0.58));

          // Solar glow & disc
          float sunAmt = max(0.0, dot(dir, normalize(uSunDir)));
          col += uSunColor * pow(sunAmt, 10.0) * 0.38;
          col += uSunColor * smoothstep(0.9985, 0.9996, sunAmt) * 1.4;

          // Drifting soft cloud layer above horizon
          if (dir.y > 0.03) {
            vec2 uv = dir.xz / (dir.y + 0.18) * 1.35 + vec2(uTime * 0.008, uTime * 0.003);
            float c = fbm(uv);
            float cloudMask = smoothstep(0.56 - uCloudCover * 0.25, 0.82, c) * smoothstep(0.03, 0.22, dir.y);
            vec3 cloudCol = mix(uHorizonColor * 0.95 + vec3(0.12), vec3(1.0, 0.98, 0.95), 0.55 + sunAmt * 0.35);
            col = mix(col, cloudCol, cloudMask * 0.72);
          }

          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });
    return new THREE.Mesh(geo, mat);
  }

  public resize(): void {
    const w = this.container.clientWidth || window.innerWidth;
    const h = Math.max(1, this.container.clientHeight || window.innerHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.cinematic?.resize(w, h);
    this.pacer.wake(); // resizing blanks the canvas
  }

  private disposeObjectTree(root: THREE.Object3D, skipTextures?: Set<THREE.Texture>): void {
    const disposeMaterial = (m: THREE.Material) => {
      for (const value of Object.values(m)) {
        if (value instanceof THREE.Texture && (!skipTextures || !skipTextures.has(value))) {
          value.dispose();
        }
      }
      m.dispose();
    };
    root.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.Sprite || obj instanceof THREE.Points) {
        obj.geometry?.dispose();
        if (Array.isArray(obj.material)) obj.material.forEach(disposeMaterial);
        else if (obj.material) disposeMaterial(obj.material);
      }
    });
  }

  public setRiderColor(hex: string): void {
    this.riderColor = hex;
    this.cinematic?.setRiderColor(hex);
    this.scene.remove(this.riderGroup);
    this.disposeObjectTree(this.riderGroup);
    this.riderGroup = new THREE.Group();
    this.riderWheels = [];
    this.buildRiderAvatar(hex);
    this.scene.add(this.riderGroup);
    this.pacer.wake();
  }

  public setCameraMode(mode: CameraMode): void {
    this.cameraMode = mode;
    this.camInitialized = false;
    this.pacer.wake();
  }

  public setEnvironment(weather: WeatherPreset, timeOfDay: TimeOfDayPreset): void {
    this.weather = weather;
    this.timeOfDay = timeOfDay;
    this.applyAtmosphere();
    this.cinematic?.setEnvironment(weather, timeOfDay);
    this.pacer.wake();
  }

  public startFlyThrough(startDist = 0): void {
    this.flyThroughActive = true;
    this.flyThroughDist = startDist;
    this.camInitialized = false;
  }

  public stopFlyThrough(): void {
    this.flyThroughActive = false;
    this.camInitialized = false;
  }

  public loadWorld(route: Route, bake: WorldBake): void {
    this.currentRoute = route;
    this.currentBake = bake;
    this.baseEle = route.points[0]?.ele ?? 250;
    this.camInitialized = false;
    this.pacer.wake();

    // The last world stays in memory until another is opened, so riding it again is instant.
    if (route.cinematic && this.cinematic?.route === route) {
      this.cinematic.restart();
      this.resize();
      return;
    }
    if (this.opening?.route === route) return;

    // material.dispose() leaves its textures on the GPU. Free the per-world ones
    // (satellite photo, cloned bump map, sign canvases) but keep the shared set.
    const sharedTextures = new Set<THREE.Texture>([
      ...Object.values(this.facadeTextures),
      this.facadeBumpTex,
      this.roadDiffuseTex,
      this.roadNormalTex,
    ]);
    while (this.worldGroup.children.length > 0) {
      const child = this.worldGroup.children[0];
      this.worldGroup.remove(child);
      this.disposeObjectTree(child, sharedTextures);
    }
    this.closeCinematicWorld();
    this.buildingChunks = [];
    this.terrainMesh = null;
    this.hasSatelliteTerrain = false;
    this.pineTiers = [];
    this.decCrowns = [];
    this.lampGlowInst = null;

    if (route.cinematic) {
      this.riderGroup.visible = this.ghostGroup.visible = false;
      void this.loadCinematicWorld(route);
      return;
    }
    this.buildTerrainMesh(bake);
    this.buildCrossRoads(bake);
    this.buildRoadAndBridges(route);
    this.buildWaterPolygons(bake);
    this.buildExtrudedBuildings(bake);
    this.buildInstancedTrees(bake);
    this.buildInstancedLamps(bake);
    this.buildLandmarkSigns(bake);
    this.buildStartAndFinishArches(route);

    this.applyAtmosphere();
    this.updateRiderPosition(0, 0, 0, null);
  }

  private closeCinematicWorld(): void {
    this.opening = null;
    this.openingNote.style.display = 'none';
    this.cinematic?.dispose();
    this.cinematic = null;
  }

  /** Takes a few seconds, in short steps; the rest of the app works meanwhile. */
  private async loadCinematicWorld(route: Route): Promise<void> {
    const mine = (this.opening = { route }), live = (): boolean => this.opening === mine;
    this.openingNote.textContent = 'Waiting for the light…';
    this.openingNote.style.display = 'grid';
    let world: CinematicWorld | null = null;
    try {
      const assets = preparedCinematicWorld(route) ?? (await prepareCinematicWorld(route));
      if (!live()) return;
      world = new CinematicWorld(this.renderer, assets, route, this.riderColor);
      if (!(await world.open(() => [this.weather, this.timeOfDay], live))) return;
      this.cinematic = world;
      world = null;
      this.cinematic.setRiderColor(this.riderColor);
      this.cinematic.setEnvironment(this.weather, this.timeOfDay);
      this.resize();
      this.opening = null;
      this.openingNote.style.display = 'none';
      this.pacer.wake(); // a paused ride has nothing on the canvas yet
    } catch (err) {
      console.error('Could not load the cinematic world', err);
      if (!live()) return;
      this.opening = null; // choosing the route again tries again
      this.openingNote.textContent = 'This world could not be loaded. Go back and open it again.';
    } finally {
      world?.dispose();
    }
  }

  /**
   * High-resolution distinct PBR building facade textures per architectural style.
   */
  private createFacadeTexture(kind: BakedBuilding['kind']): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d')!;

    if (kind === 'brownstone') {
      // Boston red-brick masonry + limestone window lintels & sills
      ctx.fillStyle = '#e3d5cc';
      ctx.fillRect(0, 0, 256, 256);
      for (let y = 0; y < 256; y += 8) {
        ctx.fillStyle = y % 16 === 0 ? 'rgba(60,25,18,0.12)' : 'rgba(60,25,18,0.06)';
        ctx.fillRect(0, y, 256, 2);
        const shift = (y / 8) % 2 === 0 ? 0 : 12;
        for (let x = shift; x < 256; x += 24) {
          ctx.fillRect(x, y, 1.5, 8);
        }
      }
      for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 4; col++) {
          const wx = 14 + col * 60;
          const wy = 14 + row * 62;
          // Limestone header & sill
          ctx.fillStyle = '#ddd3c5';
          ctx.fillRect(wx - 4, wy - 6, 40, 6);
          ctx.fillRect(wx - 3, wy + 38, 38, 5);
          // Deep sash window glass
          ctx.fillStyle = (row * 5 + col) % 4 === 0 ? '#5c7285' : '#2c3d4f';
          ctx.fillRect(wx, wy, 32, 38);
          // Subtle glass reflection & mullions
          ctx.fillStyle = 'rgba(210,232,250,0.18)';
          ctx.fillRect(wx + 2, wy + 2, 13, 16);
          ctx.strokeStyle = '#efe9df';
          ctx.lineWidth = 2;
          ctx.strokeRect(wx, wy, 32, 38);
          ctx.beginPath();
          ctx.moveTo(wx, wy + 19); ctx.lineTo(wx + 32, wy + 19);
          ctx.moveTo(wx + 16, wy); ctx.lineTo(wx + 16, wy + 38);
          ctx.stroke();
        }
      }
    } else if (kind === 'commercial') {
      // Modern downtown glass curtain-wall + steel spandrels
      ctx.fillStyle = '#b9c4ce';
      ctx.fillRect(0, 0, 256, 256);
      for (let row = 0; row < 4; row++) {
        const y = row * 64;
        ctx.fillStyle = '#7c8792';
        ctx.fillRect(0, y, 256, 14);
        for (let col = 0; col < 6; col++) {
          const x = 4 + col * 42;
          const grad = ctx.createLinearGradient(x, y + 14, x + 36, y + 60);
          grad.addColorStop(0, '#5a7e9e');
          grad.addColorStop(0.5, '#3b5873');
          grad.addColorStop(1, '#263b4f');
          ctx.fillStyle = grad;
          ctx.fillRect(x, y + 15, 36, 46);
          ctx.strokeStyle = '#cad2da';
          ctx.lineWidth = 2;
          ctx.strokeRect(x, y + 15, 36, 46);
        }
      }
    } else if (kind === 'lodge') {
      // Oregon alpine timber planks + stone base + warm glowing cabin windows
      ctx.fillStyle = '#d4c3b2';
      ctx.fillRect(0, 0, 256, 256);
      for (let y = 0; y < 256; y += 12) {
        ctx.fillStyle = 'rgba(42,26,14,0.18)';
        ctx.fillRect(0, y, 256, 2);
      }
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 3; col++) {
          const wx = 20 + col * 80;
          const wy = 24 + row * 78;
          ctx.fillStyle = (row + col) % 2 === 0 ? '#d4a65a' : '#4a5c6c';
          ctx.fillRect(wx, wy, 44, 44);
          ctx.strokeStyle = '#473322';
          ctx.lineWidth = 4;
          ctx.strokeRect(wx, wy, 44, 44);
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(wx + 22, wy); ctx.lineTo(wx + 22, wy + 44);
          ctx.moveTo(wx, wy + 22); ctx.lineTo(wx + 44, wy + 22);
          ctx.stroke();
        }
      }
    } else {
      // Midwest Craftsman & Coastal clapboard siding + framed windows & shutters
      ctx.fillStyle = '#ece9e2';
      ctx.fillRect(0, 0, 256, 256);
      for (let y = 0; y < 256; y += 10) {
        ctx.fillStyle = 'rgba(0,0,0,0.08)';
        ctx.fillRect(0, y, 256, 1.5);
      }
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 4; col++) {
          const wx = 16 + col * 60;
          const wy = 20 + row * 80;
          // Shutters
          ctx.fillStyle = 'rgba(45,62,72,0.55)';
          ctx.fillRect(wx - 7, wy, 6, 42);
          ctx.fillRect(wx + 31, wy, 6, 42);
          // Window pane
          ctx.fillStyle = (row + col) % 3 === 0 ? '#5b768c' : '#32485c';
          ctx.fillRect(wx, wy, 30, 42);
          ctx.strokeStyle = '#f8f6f2';
          ctx.lineWidth = 3;
          ctx.strokeRect(wx, wy, 30, 42);
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(wx, wy + 21); ctx.lineTo(wx + 30, wy + 21);
          ctx.moveTo(wx + 15, wy); ctx.lineTo(wx + 15, wy + 42);
          ctx.stroke();
        }
      }
    }

    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 8;
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private createFacadeBumpTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#999999';
    ctx.fillRect(0, 0, 128, 128);
    for (let y = 0; y < 128; y += 8) {
      ctx.fillStyle = '#666666';
      ctx.fillRect(0, y, 128, 1);
    }
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    return tex;
  }

  /**
   * High-res PBR asphalt diffuse + normal map with subtle tire-track sheen,
   * aggregate micro-grain, crisp white fog lines, and double/dashed yellow centerlines.
   */
  private createPbrRoadTextures(): { diffuse: THREE.CanvasTexture; normal: THREE.CanvasTexture } {
    const size = 512;
    const dc = document.createElement('canvas');
    dc.width = size;
    dc.height = size;
    const ctx = dc.getContext('2d')!;

    // Base weathered asphalt
    ctx.fillStyle = '#383d45';
    ctx.fillRect(0, 0, size, size);

    // Subtle darker tire wear tracks in both lanes
    const drawTrack = (cx: number) => {
      const g = ctx.createLinearGradient(cx - 40, 0, cx + 40, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(0.5, 'rgba(18,20,24,0.22)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(cx - 40, 0, 80, size);
    };
    drawTrack(138);
    drawTrack(374);

    // Aggregate speckle & faint tar crack texture
    for (let i = 0; i < 9000; i++) {
      const x = Math.random() * size;
      const y = Math.random() * size;
      ctx.fillStyle = i % 3 === 0 ? 'rgba(255,255,255,0.055)' : 'rgba(0,0,0,0.08)';
      ctx.fillRect(x, y, 2, 2);
    }

    // Subtle paved shoulders on outer edges
    ctx.fillStyle = '#474c54';
    ctx.fillRect(0, 0, 26, size);
    ctx.fillRect(size - 26, 0, 26, size);

    // Crisp weathered white fog lines
    ctx.fillStyle = 'rgba(236, 239, 242, 0.88)';
    ctx.fillRect(28, 0, 10, size);
    ctx.fillRect(size - 38, 0, 10, size);

    // Warm yellow dashed center stripe
    ctx.fillStyle = '#e5b23a';
    ctx.fillRect(size / 2 - 5, 36, 10, 176);
    ctx.fillRect(size / 2 - 5, 292, 10, 176);

    const diffuse = new THREE.CanvasTexture(dc);
    diffuse.wrapS = THREE.ClampToEdgeWrapping;
    diffuse.wrapT = THREE.RepeatWrapping;
    diffuse.anisotropy = 16;
    diffuse.colorSpace = THREE.SRGBColorSpace;

    // Matching procedural asphalt micro-normal map
    const nc = document.createElement('canvas');
    nc.width = 256;
    nc.height = 256;
    const nctx = nc.getContext('2d')!;
    const img = nctx.createImageData(256, 256);
    for (let i = 0; i < 256 * 256; i++) {
      const nx = 128 + (Math.random() - 0.5) * 34;
      const ny = 128 + (Math.random() - 0.5) * 34;
      img.data[i * 4] = nx;
      img.data[i * 4 + 1] = ny;
      img.data[i * 4 + 2] = 248;
      img.data[i * 4 + 3] = 255;
    }
    nctx.putImageData(img, 0, 0);
    const normal = new THREE.CanvasTexture(nc);
    normal.wrapS = THREE.RepeatWrapping;
    normal.wrapT = THREE.RepeatWrapping;

    return { diffuse, normal };
  }

  /**
   * Builds 3D AWS Terrarium elevation terrain mesh and drapes real Esri World Imagery
   * aerial photography directly over it when available!
   */
  private buildTerrainMesh(bake: WorldBake): void {
    const g = bake.terrain;
    const width = g.maxX - g.minX;
    const depth = g.maxZ - g.minZ;
    const geom = new THREE.PlaneGeometry(width, depth, g.cols - 1, g.rows - 1);
    geom.rotateX(-Math.PI / 2);

    const pos = geom.attributes.position;
    for (let r = 0; r < g.rows; r++) {
      for (let c = 0; c < g.cols; c++) {
        const idx = r * g.cols + c;
        pos.setY(idx, g.heights[idx]);
      }
    }
    geom.translate((g.minX + g.maxX) / 2, 0, (g.minZ + g.maxZ) / 2);
    geom.computeVertexNormals();

    if (g.satelliteDataUrl) {
      this.hasSatelliteTerrain = true;
      const mat = this.satelliteMaterial(new THREE.TextureLoader().load(g.satelliteDataUrl));
      const mesh = new THREE.Mesh(geom, mat);
      mesh.receiveShadow = true;
      this.terrainMesh = mesh;
      this.worldGroup.add(mesh);
    } else {
      this.hasSatelliteTerrain = false;
      const colors = new Float32Array(pos.count * 3);
      geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      const mat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.94,
        metalness: 0.02,
      });
      const mesh = new THREE.Mesh(geom, mat);
      mesh.receiveShadow = true;
      this.terrainMesh = mesh;
      this.worldGroup.add(mesh);
      this.recolorTerrain();
    }
  }

  private satelliteMaterial(satTex: THREE.Texture): THREE.MeshStandardMaterial {
    satTex.colorSpace = THREE.SRGBColorSpace;
    satTex.anisotropy = 16;
    satTex.minFilter = THREE.LinearMipmapLinearFilter;

    const microBump = this.roadNormalTex.clone();
    microBump.needsUpdate = true;
    microBump.repeat.set(160, 160);

    return new THREE.MeshStandardMaterial({
      map: satTex,
      normalMap: microBump,
      normalScale: new THREE.Vector2(0.28, 0.28),
      color: new THREE.Color(0xffffff),
      roughness: 0.9,
      metalness: 0.02,
    });
  }

  /** Drapes the photo over a world opened before it arrived. Only colors change, never heights. */
  public async addLatePhoto(bake: WorldBake, url: string): Promise<void> {
    const img = new Image();
    img.src = url;
    await img.decode(); // decoded first, so the ground never turns black while it loads
    const mesh = this.terrainMesh;
    if (this.currentBake !== bake || !mesh || this.hasSatelliteTerrain) return;
    const satTex = new THREE.Texture(img);
    satTex.needsUpdate = true;
    (mesh.material as THREE.Material).dispose();
    mesh.material = this.satelliteMaterial(satTex);
    this.hasSatelliteTerrain = true;
    this.recolorTerrain();
    this.pacer.wake();
  }

  private recolorTerrain(): void {
    if (!this.terrainMesh) return;
    if (this.hasSatelliteTerrain) {
      const mat = this.terrainMesh.material as THREE.MeshStandardMaterial;
      if (this.weather === 'snow') {
        // Cool bright winter frost tint over satellite imagery
        mat.color.setRGB(1.18, 1.24, 1.32);
      } else if (this.weather === 'october') {
        mat.color.setRGB(1.08, 0.96, 0.84);
      } else {
        mat.color.setRGB(1.0, 1.0, 1.0);
      }
      return;
    }

    const geom = this.terrainMesh.geometry;
    const pos = geom.attributes.position;
    const norm = geom.attributes.normal;
    const col = geom.attributes.color;
    if (!col) return;
    const c = new THREE.Color();

    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      const slope = 1 - Math.abs(norm.getY(i));
      if (this.weather === 'snow') {
        c.setRGB(0.86 - slope * 0.2, 0.89 - slope * 0.18, 0.93 - slope * 0.14);
      } else if (this.weather === 'october') {
        c.setRGB(0.45 + slope * 0.12, 0.43 - slope * 0.06, 0.27);
      } else if (this.currentRoute?.theme === 'alpine') {
        const snowLine = y > 260 ? 0.35 : 0;
        c.setRGB(0.27 + slope * 0.18 + snowLine, 0.38 + slope * 0.12 + snowLine, 0.26 + slope * 0.12 + snowLine);
      } else {
        c.setRGB(0.32 + slope * 0.14, 0.48 - slope * 0.06, 0.29);
      }
      col.setXYZ(i, c.r, c.g, c.b);
    }
    col.needsUpdate = true;
  }

  /**
   * Renders real OpenStreetMap intersecting cross-streets & bike paths grounded to the 3D terrain.
   */
  private buildCrossRoads(bake: WorldBake): void {
    const roads = bake.crossRoads;
    if (!roads || roads.length === 0) return;

    const positions: number[] = [];
    const indices: number[] = [];

    for (const rd of roads) {
      const count = rd.points.length / 3;
      if (count < 2) continue;
      const hw = rd.width / 2;
      const startVert = positions.length / 3;

      for (let i = 0; i < count; i++) {
        const x = rd.points[i * 3];
        const y = rd.points[i * 3 + 1];
        const z = rd.points[i * 3 + 2];
        const prevIdx = Math.max(0, i - 1);
        const nextIdx = Math.min(count - 1, i + 1);
        const dx = rd.points[nextIdx * 3] - rd.points[prevIdx * 3];
        const dz = rd.points[nextIdx * 3 + 2] - rd.points[prevIdx * 3 + 2];
        const len = Math.hypot(dx, dz) || 1;
        const rx = -dz / len;
        const rz = dx / len;

        positions.push(x - rx * hw, y, z - rz * hw);
        positions.push(x + rx * hw, y, z + rz * hw);

        if (i > 0) {
          const base = startVert + (i - 1) * 2;
          indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
        }
      }
    }

    if (positions.length === 0) return;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setIndex(indices);
    geom.computeVertexNormals();

    const mat = new THREE.MeshStandardMaterial({
      color: 0x3b4048,
      roughness: 0.9,
      metalness: 0.04,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.receiveShadow = true;
    this.worldGroup.add(mesh);
  }

  private buildRoadAndBridges(route: Route): void {
    const pts = route.points;
    if (pts.length < 2) return;

    const roadHalfWidth = 3.8;
    const curbOuter = roadHalfWidth + (route.theme === 'boston' || route.theme === 'midwest' ? 1.4 : 1.0);
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];

    const curbPos: number[] = [];
    const curbIndices: number[] = [];
    const bridgeRailPos: number[] = [];
    const bridgeRailIndices: number[] = [];

    const sections = buildRibbonSections(pts);
    for (let i = 0; i < sections.length; i++) {
      const section = sections[i];
      const p = pts[section.pointIndex];
      const rx = section.rx;
      const rz = section.rz;

      const y = p.ele - this.baseEle + 0.16;
      positions.push(p.x - rx * roadHalfWidth, y, p.z - rz * roadHalfWidth);
      positions.push(p.x + rx * roadHalfWidth, y, p.z + rz * roadHalfWidth);
      const vCoord = p.distM / 18;
      uvs.push(0, vCoord, 1, vCoord);

      if (i > 0) {
        const prevSection = sections[i - 1];
        const prev = pts[prevSection.pointIndex];
        const prx = prevSection.rx;
        const prz = prevSection.rz;
        const base = (i - 1) * 2;
        indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);

        // Curbs/sidewalks (urban) or gravel/sand shoulders (alpine/coastal)
        const y0 = prev.ele - this.baseEle + 0.22;
        const y1 = p.ele - this.baseEle + 0.22;
        for (const side of [-1, 1]) {
          const cBase = curbPos.length / 3;
          curbPos.push(
            prev.x + prx * side * roadHalfWidth, y0, prev.z + prz * side * roadHalfWidth,
            prev.x + prx * side * curbOuter, y0 - 0.04, prev.z + prz * side * curbOuter,
            p.x + rx * side * roadHalfWidth, y1, p.z + rz * side * roadHalfWidth,
            p.x + rx * side * curbOuter, y1 - 0.04, p.z + rz * side * curbOuter
          );
          curbIndices.push(cBase, cBase + 1, cBase + 2, cBase + 1, cBase + 3, cBase + 2);
        }

        // Elevated bridge parapets & deck walls on bridge spans
        if (p.isBridge && prev.isBridge) {
          const by0 = prev.ele - this.baseEle;
          const by1 = p.ele - this.baseEle;
          for (const side of [-1, 1]) {
            const rBase = bridgeRailPos.length / 3;
            bridgeRailPos.push(
              prev.x + prx * side * (roadHalfWidth + 0.3), by0 - 0.8, prev.z + prz * side * (roadHalfWidth + 0.3),
              prev.x + prx * side * (roadHalfWidth + 0.3), by0 + 1.25, prev.z + prz * side * (roadHalfWidth + 0.3),
              p.x + rx * side * (roadHalfWidth + 0.3), by1 - 0.8, p.z + rz * side * (roadHalfWidth + 0.3),
              p.x + rx * side * (roadHalfWidth + 0.3), by1 + 1.25, p.z + rz * side * (roadHalfWidth + 0.3)
            );
            bridgeRailIndices.push(rBase, rBase + 1, rBase + 2, rBase + 1, rBase + 3, rBase + 2);
          }
        }
      }
    }

    const roadGeom = new THREE.BufferGeometry();
    roadGeom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    roadGeom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    roadGeom.setIndex(indices);
    roadGeom.computeVertexNormals();

    const roadMat = new THREE.MeshStandardMaterial({
      map: this.roadDiffuseTex,
      normalMap: this.roadNormalTex,
      normalScale: new THREE.Vector2(0.38, 0.38),
      roughness: 0.78,
      metalness: 0.06,
      polygonOffset: true,
      polygonOffsetFactor: -3,
    });
    const roadMesh = new THREE.Mesh(roadGeom, roadMat);
    roadMesh.receiveShadow = true;
    this.worldGroup.add(roadMesh);

    if (curbPos.length > 0) {
      const cg = new THREE.BufferGeometry();
      cg.setAttribute('position', new THREE.Float32BufferAttribute(curbPos, 3));
      cg.setIndex(curbIndices);
      cg.computeVertexNormals();
      const shoulderColor =
        route.theme === 'coastal' ? 0xd4c39c :
        route.theme === 'alpine' ? 0x6b675f :
        route.theme === 'boston' ? 0x9c9992 : 0xa6a9ad;
      const cm = new THREE.MeshStandardMaterial({
        color: shoulderColor,
        roughness: 0.92,
        side: THREE.DoubleSide,
      });
      const curbMesh = new THREE.Mesh(cg, cm);
      curbMesh.receiveShadow = true;
      this.worldGroup.add(curbMesh);
    }

    if (bridgeRailPos.length > 0) {
      const railGeom = new THREE.BufferGeometry();
      railGeom.setAttribute('position', new THREE.Float32BufferAttribute(bridgeRailPos, 3));
      railGeom.setIndex(bridgeRailIndices);
      railGeom.computeVertexNormals();
      const railMat = new THREE.MeshStandardMaterial({
        color: route.theme === 'boston' ? 0x9b9287 : 0xb8c1ca,
        roughness: 0.55,
        metalness: 0.35,
        side: THREE.DoubleSide,
      });
      const railMesh = new THREE.Mesh(railGeom, railMat);
      railMesh.castShadow = true;
      this.worldGroup.add(railMesh);
    }
  }

  /**
   * Renders real OSM river & lake polygons with an animated GLSL reflective water shader.
   */
  private buildWaterPolygons(bake: WorldBake): void {
    const waterMat = new THREE.ShaderMaterial({
      transparent: true,
      toneMapped: false,
      fog: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      uniforms: this.waterUniforms,
      vertexShader: `
        varying vec3 vWorldPos;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform vec3 uDeepColor;
        uniform vec3 uShallowColor;
        uniform vec3 uSkyColor;
        uniform vec3 uSunDir;
        varying vec3 vWorldPos;

        void main() {
          vec2 p = vWorldPos.xz * 0.08;
          float w1 = sin(p.x * 1.6 + uTime * 1.4) * cos(p.y * 1.2 - uTime * 0.9);
          float w2 = sin((p.x + p.y) * 2.2 - uTime * 1.8);
          float wave = w1 * 0.65 + w2 * 0.35;
          vec3 body = mix(uDeepColor, uShallowColor, 0.48 + wave * 0.16);
          vec3 N = normalize(vec3(w1 * 0.08, 1.0, w2 * 0.08));
          vec3 V = normalize(cameraPosition - vWorldPos);
          float fresnel = pow(1.0 - max(0.0, dot(N, V)), 2.2);
          vec3 col = mix(body, uSkyColor, clamp(fresnel, 0.0, 0.45));
          vec3 sunDir = normalize(uSunDir);
          vec3 H = normalize(sunDir + V);
          float spec = pow(max(0.0, dot(N, H)), 40.0);
          col += vec3(1.0, 0.98, 0.92) * spec * 0.75;
          gl_FragColor = vec4(col, 0.96);
        }
      `,
    });

    for (const w of bake.water) {
      if (w.polygon.length < 6) continue;
      const tris = earcut(w.polygon);
      if (tris.length === 0) continue;

      const verts: number[] = [];
      for (let i = 0; i < w.polygon.length; i += 2) {
        verts.push(w.polygon[i], w.elevationY, w.polygon[i + 1]);
      }
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      geom.setIndex(tris);
      geom.computeVertexNormals();
      const mesh = new THREE.Mesh(geom, waterMat);
      mesh.renderOrder = 2;
      this.worldGroup.add(mesh);
    }

    this.addBridgeWater(this.currentRoute, waterMat);
  }

  /**
   * OSM packs often store only small ponds, so a river the route crosses
   * shows up as dark satellite. Lay a wide sheet under each bridge span.
   */
  private addBridgeWater(route: Route | null, material: THREE.Material): void {
    if (!route) return;
    const pts = route.points;
    const halfWidth = 150;

    const flush = (from: number, to: number) => {
      if (to - from < 1) return;
      const slice = pts.slice(from, to + 1);
      const sections = buildRibbonSections(slice);
      const positions: number[] = [];
      const indices: number[] = [];
      for (let i = 0; i < sections.length; i++) {
        const section = sections[i];
        const p = slice[section.pointIndex];
        const y = p.ele - this.baseEle - 2.2;
        positions.push(
          p.x - section.rx * halfWidth, y, p.z - section.rz * halfWidth,
          p.x + section.rx * halfWidth, y, p.z + section.rz * halfWidth
        );
        if (i > 0) {
          const base = (i - 1) * 2;
          indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
        }
      }
      if (indices.length === 0) return;
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geom.setIndex(indices);
      const mesh = new THREE.Mesh(geom, material);
      mesh.renderOrder = 2;
      this.worldGroup.add(mesh);
    };

    let start = -1;
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].isBridge) {
        if (start < 0) start = i;
      } else if (start >= 0) {
        flush(Math.max(0, start - 1), Math.min(pts.length - 1, i));
        start = -1;
      }
    }
    if (start >= 0) flush(Math.max(0, start - 1), pts.length - 1);
  }

  /**
   * Extrudes real OSM building footprints grouped by architectural kind & spatial chunk,
   * supporting both pitched gabled roofs and flat commercial roofs with distinct PBR facades.
   */
  private buildExtrudedBuildings(bake: WorldBake): void {
    const chunkSize = 420;
    const chunkMap = new Map<
      string,
      {
        kind: BakedBuilding['kind'];
        positions: number[];
        normals: number[];
        uvs: number[];
        colors: number[];
        minX: number;
        maxX: number;
        minZ: number;
        maxZ: number;
      }
    >();

    const tmpColor = new THREE.Color();

    for (const b of bake.buildings) {
      const fp = b.footprint;
      if (fp.length < 6) continue;
      const nPts = fp.length / 2;
      let cx = 0, cz = 0;
      for (let i = 0; i < nPts; i++) {
        cx += fp[i * 2];
        cz += fp[i * 2 + 1];
      }
      cx /= nPts;
      cz /= nPts;

      const key = `${b.kind}:${Math.floor(cx / chunkSize)}:${Math.floor(cz / chunkSize)}`;
      let chunk = chunkMap.get(key);
      if (!chunk) {
        chunk = {
          kind: b.kind,
          positions: [],
          normals: [],
          uvs: [],
          colors: [],
          minX: cx,
          maxX: cx,
          minZ: cz,
          maxZ: cz,
        };
        chunkMap.set(key, chunk);
      }

      const y0 = b.baseY;
      const y1 = b.baseY + b.height;
      const wallCol = tmpColor.set(b.wallColor);
      const wr = wallCol.r, wg = wallCol.g, wb = wallCol.b;

      for (let i = 0; i < nPts; i++) {
        const j = (i + 1) % nPts;
        const x0 = fp[i * 2], z0 = fp[i * 2 + 1];
        const x1 = fp[j * 2], z1 = fp[j * 2 + 1];
        const dx = x1 - x0, dz = z1 - z0;
        const segLen = Math.hypot(dx, dz) || 1;
        const nx = dz / segLen, nz = -dx / segLen;

        chunk.positions.push(
          x0, y0, z0, x1, y0, z1, x1, y1, z1,
          x0, y0, z0, x1, y1, z1, x0, y1, z0
        );
        for (let k = 0; k < 6; k++) {
          chunk.normals.push(nx, 0, nz);
          chunk.colors.push(wr, wg, wb);
        }
        const uRep = Math.max(0.5, segLen / 9);
        const vRep = Math.max(0.5, b.height / 7.5);
        chunk.uvs.push(0, 0, uRep, 0, uRep, vRep, 0, 0, uRep, vRep, 0, vRep);
      }

      // Roof geometry: Pitched hip/gable peak for residential houses & alpine lodges, flat for commercial/brownstones
      const roofCol = tmpColor.set(b.roofColor);
      const rr = roofCol.r, rg = roofCol.g, rb = roofCol.b;
      if (b.roofShape === 'gabled' && nPts <= 10) {
        const peakY = y1 + Math.min(3.6, Math.max(1.5, b.height * 0.28));
        for (let i = 0; i < nPts; i++) {
          const j = (i + 1) % nPts;
          const x0 = fp[i * 2], z0 = fp[i * 2 + 1];
          const x1 = fp[j * 2], z1 = fp[j * 2 + 1];
          chunk.positions.push(x0, y1, z0, x1, y1, z1, cx, peakY, cz);
          chunk.normals.push(0, 0.85, 0.2, 0, 0.85, 0.2, 0, 1, 0);
          for (let k = 0; k < 3; k++) {
            chunk.colors.push(rr, rg, rb);
            chunk.uvs.push(0.02, 0.02);
          }
        }
      } else {
        const roofTris = earcut(fp);
        for (let t = 0; t < roofTris.length; t += 3) {
          const i0 = roofTris[t], i1 = roofTris[t + 1], i2 = roofTris[t + 2];
          chunk.positions.push(
            fp[i0 * 2], y1, fp[i0 * 2 + 1],
            fp[i2 * 2], y1, fp[i2 * 2 + 1],
            fp[i1 * 2], y1, fp[i1 * 2 + 1]
          );
          for (let k = 0; k < 3; k++) {
            chunk.normals.push(0, 1, 0);
            chunk.colors.push(rr, rg, rb);
            chunk.uvs.push(0.02, 0.02);
          }
        }
      }

      chunk.minX = Math.min(chunk.minX, cx);
      chunk.maxX = Math.max(chunk.maxX, cx);
      chunk.minZ = Math.min(chunk.minZ, cz);
      chunk.maxZ = Math.max(chunk.maxZ, cz);
    }

    for (const chunk of chunkMap.values()) {
      if (chunk.positions.length === 0) continue;
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(chunk.positions, 3));
      geom.setAttribute('normal', new THREE.Float32BufferAttribute(chunk.normals, 3));
      geom.setAttribute('uv', new THREE.Float32BufferAttribute(chunk.uvs, 2));
      geom.setAttribute('color', new THREE.Float32BufferAttribute(chunk.colors, 3));

      const mat = new THREE.MeshStandardMaterial({
        map: this.facadeTextures[chunk.kind],
        bumpMap: this.facadeBumpTex,
        bumpScale: 0.12,
        vertexColors: true,
        roughness: chunk.kind === 'commercial' ? 0.35 : 0.78,
        metalness: chunk.kind === 'commercial' ? 0.35 : 0.05,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geom, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.worldGroup.add(mesh);

      this.buildingChunks.push({
        mesh,
        center: new THREE.Vector3((chunk.minX + chunk.maxX) / 2, 0, (chunk.minZ + chunk.maxZ) / 2),
      });
    }
  }

  /**
   * Builds multi-tier realistic instanced evergreen pines & clustered-canopy deciduous trees.
   */
  private buildInstancedTrees(bake: WorldBake): void {
    const pines = bake.trees.filter((t) => t.kind === 'pine');
    const decs = bake.trees.filter((t) => t.kind === 'deciduous');
    const dummy = new THREE.Object3D();
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x4f3928, roughness: 0.96 });

    // Multi-tiered Douglas firs / spruces (3 stacked conical bough layers)
    if (pines.length > 0) {
      const trunkGeo = new THREE.CylinderGeometry(0.22, 0.38, 3.6, 7);
      const t1Geo = new THREE.ConeGeometry(2.7, 5.0, 8);
      const t2Geo = new THREE.ConeGeometry(2.1, 4.6, 8);
      const t3Geo = new THREE.ConeGeometry(1.4, 4.0, 8);
      const pineMat = new THREE.MeshStandardMaterial({ color: 0x224c34, roughness: 0.88 });

      const trunkInst = new THREE.InstancedMesh(trunkGeo, trunkMat, pines.length);
      const tier1 = new THREE.InstancedMesh(t1Geo, pineMat, pines.length);
      const tier2 = new THREE.InstancedMesh(t2Geo, pineMat.clone(), pines.length);
      const tier3 = new THREE.InstancedMesh(t3Geo, pineMat.clone(), pines.length);
      tier1.castShadow = true;
      tier2.castShadow = true;

      pines.forEach((t, i) => {
        const s = t.scale;
        dummy.rotation.set(0, (i * 1.7) % (Math.PI * 2), 0);
        dummy.scale.setScalar(s);

        dummy.position.set(t.x, t.y + 1.8 * s, t.z);
        dummy.updateMatrix();
        trunkInst.setMatrixAt(i, dummy.matrix);

        dummy.position.set(t.x, t.y + 4.4 * s, t.z);
        dummy.updateMatrix();
        tier1.setMatrixAt(i, dummy.matrix);

        dummy.position.set(t.x, t.y + 7.0 * s, t.z);
        dummy.updateMatrix();
        tier2.setMatrixAt(i, dummy.matrix);

        dummy.position.set(t.x, t.y + 9.4 * s, t.z);
        dummy.updateMatrix();
        tier3.setMatrixAt(i, dummy.matrix);
      });
      this.pineTiers = [tier1, tier2, tier3];
      this.worldGroup.add(trunkInst, tier1, tier2, tier3);
    }

    // Multi-clustered deciduous trees (trunk + 2 offset canopy clusters)
    if (decs.length > 0) {
      const trunkGeo = new THREE.CylinderGeometry(0.2, 0.34, 3.8, 7);
      const crownGeo = new THREE.IcosahedronGeometry(2.4, 1);
      const crownMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.86 });

      const trunkInst = new THREE.InstancedMesh(trunkGeo, trunkMat.clone(), decs.length);
      const c1 = new THREE.InstancedMesh(crownGeo, crownMat, decs.length);
      const c2 = new THREE.InstancedMesh(crownGeo, crownMat.clone(), decs.length);
      c1.castShadow = true;

      decs.forEach((t, i) => {
        const s = t.scale;
        const rot = (i * 2.3) % (Math.PI * 2);
        dummy.rotation.set(0, rot, 0);
        dummy.scale.setScalar(s);
        dummy.position.set(t.x, t.y + 1.9 * s, t.z);
        dummy.updateMatrix();
        trunkInst.setMatrixAt(i, dummy.matrix);

        dummy.position.set(t.x + Math.cos(rot) * 0.7 * s, t.y + 4.9 * s, t.z + Math.sin(rot) * 0.7 * s);
        dummy.scale.set(s * 1.15, s * 0.9, s * 1.05);
        dummy.updateMatrix();
        c1.setMatrixAt(i, dummy.matrix);

        dummy.position.set(t.x - Math.cos(rot) * 0.8 * s, t.y + 5.7 * s, t.z - Math.sin(rot) * 0.8 * s);
        dummy.scale.set(s * 0.92, s * 0.88, s * 0.95);
        dummy.updateMatrix();
        c2.setMatrixAt(i, dummy.matrix);
      });
      this.decCrowns = [c1, c2];
      this.worldGroup.add(trunkInst, c1, c2);
      this.recolorFoliage();
    }
  }

  private recolorFoliage(): void {
    const col = new THREE.Color();
    for (const tier of this.pineTiers) {
      const mat = tier.material as THREE.MeshStandardMaterial;
      mat.color.set(this.weather === 'snow' ? 0x6f8d89 : 0x224c34);
    }
    const autumn = [0xd46a28, 0xe09f24, 0xb83c2a, 0xc77d32, 0x8f6b32];
    const summer = [0x357041, 0x45804b, 0x2a5f36, 0x518849];
    const winter = [0xbac7d1, 0xcad5de, 0x9aa9b5];
    const set = this.weather === 'october' ? autumn : this.weather === 'snow' ? winter : summer;

    for (const crown of this.decCrowns) {
      for (let i = 0; i < crown.count; i++) {
        col.setHex(set[i % set.length]);
        crown.setColorAt(i, col);
      }
      if (crown.instanceColor) crown.instanceColor.needsUpdate = true;
    }
  }

  private buildInstancedLamps(bake: WorldBake): void {
    if (bake.lamps.length === 0) return;
    const poleGeo = new THREE.CylinderGeometry(0.08, 0.12, 5.4, 6);
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x2c333b, roughness: 0.6, metalness: 0.6 });
    const bulbGeo = new THREE.SphereGeometry(0.28, 8, 8);
    const bulbMat = new THREE.MeshBasicMaterial({ color: 0xffdf9e });

    const poleInst = new THREE.InstancedMesh(poleGeo, poleMat, bake.lamps.length);
    const bulbInst = new THREE.InstancedMesh(bulbGeo, bulbMat, bake.lamps.length);
    const dummy = new THREE.Object3D();

    bake.lamps.forEach((l, i) => {
      dummy.position.set(l.x, l.y + 2.7, l.z);
      dummy.rotation.set(0, l.rotationY, 0);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      poleInst.setMatrixAt(i, dummy.matrix);

      dummy.position.set(l.x, l.y + 5.5, l.z);
      dummy.updateMatrix();
      bulbInst.setMatrixAt(i, dummy.matrix);
    });
    this.lampGlowInst = bulbInst;
    this.worldGroup.add(poleInst, bulbInst);
  }

  /**
   * Renders roadside signs for real OpenStreetMap named landmarks (parks, bridges, lodges).
   */
  private buildLandmarkSigns(bake: WorldBake): void {
    const lms = bake.landmarks;
    if (!lms || lms.length === 0) return;

    for (const lm of lms) {
      const c = document.createElement('canvas');
      c.width = 512;
      c.height = 112;
      const ctx = c.getContext('2d')!;
      ctx.fillStyle = '#155c3c';
      ctx.strokeStyle = '#f4f1ea';
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.roundRect(6, 6, 500, 100, 16);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#f4f1ea';
      ctx.font = 'bold 34px Plus Jakarta Sans, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(lm.name.slice(0, 26), 256, 58);

      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      const mat = new THREE.SpriteMaterial({ map: tex, transparent: true });
      const sp = new THREE.Sprite(mat);
      sp.position.set(lm.x, lm.y + 8.5, lm.z);
      sp.scale.set(11.5, 2.5, 1);
      this.worldGroup.add(sp);
    }
  }

  private buildStartAndFinishArches(route: Route): void {
    const addArch = (ptIdx: number, colorHex: string, label: string) => {
      const p = route.points[ptIdx];
      const p2 = route.points[Math.min(route.points.length - 1, ptIdx + 2)];
      const angle = Math.atan2(p2.x - p.x, p2.z - p.z);
      const y = p.ele - this.baseEle;

      const arch = new THREE.Group();
      arch.position.set(p.x, y, p.z);
      arch.rotation.y = angle;

      const postMat = new THREE.MeshStandardMaterial({ color: colorHex, roughness: 0.4, metalness: 0.25 });
      const postGeo = new THREE.CylinderGeometry(0.18, 0.22, 5.6, 8);
      const left = new THREE.Mesh(postGeo, postMat);
      left.position.set(-4.4, 2.8, 0);
      const right = new THREE.Mesh(postGeo, postMat);
      right.position.set(4.4, 2.8, 0);

      // Labeled banner texture
      const c = document.createElement('canvas');
      c.width = 1024;
      c.height = 140;
      const ctx = c.getContext('2d')!;
      ctx.fillStyle = colorHex;
      ctx.fillRect(0, 0, 1024, 140);
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 6;
      ctx.strokeRect(8, 8, 1008, 124);
      ctx.fillStyle = '#ffffff';
      ctx.font = '800 36px Plus Jakarta Sans, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label.slice(0, 44), 512, 72);

      const bannerTex = new THREE.CanvasTexture(c);
      bannerTex.colorSpace = THREE.SRGBColorSpace;
      const sideMat = new THREE.MeshStandardMaterial({ color: colorHex, roughness: 0.4 });
      const faceMat = new THREE.MeshStandardMaterial({ map: bannerTex, roughness: 0.35 });
      const beam = new THREE.Mesh(new THREE.BoxGeometry(9.2, 1.05, 0.42), [
        sideMat, sideMat, sideMat, sideMat, faceMat, faceMat,
      ]);
      beam.position.set(0, 5.4, 0);

      arch.add(left, right, beam);
      this.worldGroup.add(arch);
    };

    if (route.points.length > 5) {
      addArch(2, '#1f8a58', `START · ${route.name.toUpperCase()}`);
      addArch(route.points.length - 3, '#d97724', `FINISH · ${(route.finishLandmark || route.name).toUpperCase()}`);
    }
  }

  private buildRiderAvatar(jerseyHex: string): void {
    // YXZ so heading (Y) is outer and grade pitch (X) tilts along the rider's forward axis.
    this.riderGroup.rotation.order = 'YXZ';
    const frameMat = new THREE.MeshStandardMaterial({ color: 0x1e252b, roughness: 0.35, metalness: 0.7 });
    const tireMat = new THREE.MeshStandardMaterial({ color: 0x16181c, roughness: 0.85 });
    const rimMat = new THREE.MeshStandardMaterial({ color: 0xd0d7de, roughness: 0.3, metalness: 0.8 });
    const jerseyMat = new THREE.MeshStandardMaterial({ color: jerseyHex, roughness: 0.65 });
    const shortMat = new THREE.MeshStandardMaterial({ color: 0x181c22, roughness: 0.8 });
    const skinMat = new THREE.MeshStandardMaterial({ color: 0xe3b492, roughness: 0.7 });
    const helmetMat = new THREE.MeshStandardMaterial({ color: 0xf4f1ea, roughness: 0.35 });

    const makeWheel = (zPos: number) => {
      const wheel = new THREE.Group();
      wheel.position.set(0, 0.36, zPos);
      const tire = new THREE.Mesh(new THREE.TorusGeometry(0.34, 0.045, 8, 22), tireMat);
      tire.rotation.y = Math.PI / 2;
      const rim = new THREE.Mesh(new THREE.TorusGeometry(0.28, 0.018, 6, 18), rimMat);
      rim.rotation.y = Math.PI / 2;
      const spoke = new THREE.Mesh(new THREE.BoxGeometry(0.015, 0.56, 0.02), rimMat);
      const spoke2 = new THREE.Mesh(new THREE.BoxGeometry(0.015, 0.02, 0.56), rimMat);
      wheel.add(tire, rim, spoke, spoke2);
      this.riderWheels.push(wheel);
      return wheel;
    };

    this.riderGroup.add(makeWheel(0.56), makeWheel(-0.56));

    const topTube = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.68, 6), frameMat);
    topTube.rotation.x = Math.PI / 2;
    topTube.position.set(0, 0.78, 0.02);
    const downTube = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.74, 6), frameMat);
    downTube.rotation.x = 0.78;
    downTube.position.set(0, 0.58, 0.14);
    const seatTube = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.65, 6), frameMat);
    seatTube.rotation.x = -0.25;
    seatTube.position.set(0, 0.62, -0.18);
    const bars = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.44, 6), frameMat);
    bars.rotation.z = Math.PI / 2;
    bars.position.set(0, 0.92, 0.42);
    const saddle = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.05, 0.28), shortMat);
    saddle.position.set(0, 0.96, -0.24);
    this.riderGroup.add(topTube, downTube, seatTube, bars, saddle);

    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.16, 0.36, 6, 10), jerseyMat);
    torso.position.set(0, 1.24, -0.02);
    torso.rotation.x = 0.68;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.125, 10, 10), skinMat);
    head.position.set(0, 1.54, 0.24);
    const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.14, 10, 8, 0, Math.PI * 2, 0, Math.PI * 0.58), helmetMat);
    helmet.position.set(0, 1.57, 0.23);

    for (const side of [-1, 1]) {
      const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.045, 0.46, 4, 6), jerseyMat);
      arm.position.set(side * 0.18, 1.14, 0.24);
      arm.rotation.x = -0.78;
      this.riderGroup.add(arm);
    }

    const crank = new THREE.Group();
    crank.position.set(0, 0.36, -0.05);
    for (const side of [-1, 1]) {
      const leg = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, 0.46, 4, 6), shortMat);
      leg.position.set(side * 0.12, side * 0.14 + 0.28, -0.06);
      crank.add(leg);
    }
    this.riderCrank = crank;

    this.riderGroup.add(torso, head, helmet, crank);
    this.riderGroup.traverse((o) => {
      if (o instanceof THREE.Mesh) o.castShadow = true;
    });
  }

  private buildGhostAvatar(): void {
    const ghostMat = new THREE.MeshStandardMaterial({
      color: 0x38bdf8,
      emissive: 0x0ea5e9,
      emissiveIntensity: 0.45,
      transparent: true,
      opacity: 0.48,
      roughness: 0.2,
    });
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.44, 6, 10), ghostMat);
    body.position.set(0, 1.24, 0);
    body.rotation.x = 0.65;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.135, 10, 10), ghostMat);
    head.position.set(0, 1.56, 0.24);
    const w1 = new THREE.Mesh(new THREE.TorusGeometry(0.34, 0.045, 6, 16), ghostMat);
    w1.rotation.y = Math.PI / 2;
    w1.position.set(0, 0.36, 0.56);
    const w2 = w1.clone();
    w2.position.set(0, 0.36, -0.56);
    this.ghostGroup.add(body, head, w1, w2);
  }

  private buildSnowSystem(): void {
    const count = 1100;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = (Math.random() - 0.5) * 90;
      positions[i * 3 + 1] = Math.random() * 40;
      positions[i * 3 + 2] = (Math.random() - 0.5) * 90;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({ color: 0xffffff, size: 0.32, transparent: true, opacity: 0.85 });
    this.snowPoints = new THREE.Points(geo, mat);
    this.snowPoints.visible = false;
    this.scene.add(this.snowPoints);
  }

  private applyAtmosphere(): void {
    const skyPalettes: Record<
      TimeOfDayPreset,
      { top: number; horizon: number; fog: number; sun: number; sunInt: number; hemiSky: number; sunPos: [number, number, number] }
    > = {
      morning: { top: 0x3b7ec2, horizon: 0xd9e8f5, fog: 0xc8deee, sun: 0xffe4b8, sunInt: 1.75, hemiSky: 0xcde6ff, sunPos: [180, 120, 100] },
      midday: { top: 0x2065b5, horizon: 0xbcd8ee, fog: 0xb7d5eb, sun: 0xffffff, sunInt: 2.1, hemiSky: 0xd9ecff, sunPos: [90, 260, 80] },
      golden: { top: 0x3c5f8a, horizon: 0xe3b189, fog: 0xdcb89a, sun: 0xffb86b, sunInt: 1.9, hemiSky: 0xffdfb8, sunPos: [-190, 82, 130] },
      dusk: { top: 0x1c2a44, horizon: 0x9c6158, fog: 0x525d73, sun: 0xff8d5c, sunInt: 1.0, hemiSky: 0x62779c, sunPos: [-200, 38, -110] },
      night: { top: 0x060b14, horizon: 0x162436, fog: 0x131f2e, sun: 0x7ba4d9, sunInt: 0.42, hemiSky: 0x263952, sunPos: [80, 140, -100] },
    };

    const p = skyPalettes[this.timeOfDay];
    const isSnow = this.weather === 'snow';
    const topHex = isSnow && this.timeOfDay !== 'night' ? 0x8ea4b8 : p.top;
    const horHex = isSnow && this.timeOfDay !== 'night' ? 0xd2dde6 : p.horizon;
    const fogHex = isSnow && this.timeOfDay !== 'night' ? 0xcfdbe6 : p.fog;

    this.skyUniforms.uTopColor.value.setHex(topHex);
    this.skyUniforms.uHorizonColor.value.setHex(horHex);
    this.skyUniforms.uSunColor.value.setHex(p.sun);
    this.skyUniforms.uSunDir.value.set(...p.sunPos).normalize();
    this.skyUniforms.uCloudCover.value = isSnow ? 0.92 : this.weather === 'october' ? 0.56 : 0.42;

    this.waterUniforms.uSkyColor.value.setHex(horHex);
    this.waterUniforms.uSunDir.value.copy(this.skyUniforms.uSunDir.value);
    this.waterUniforms.uDeepColor.value.setHex(this.timeOfDay === 'night' ? 0x1a5678 : 0x2188b8);
    this.waterUniforms.uShallowColor.value.setHex(this.timeOfDay === 'night' ? 0x2f7ea3 : 0x9ad7f0);

    this.scene.fog = new THREE.FogExp2(fogHex, isSnow ? 0.0022 : 0.00095);
    this.sunLight.color.setHex(p.sun);
    this.sunLight.intensity = isSnow ? p.sunInt * 0.72 : p.sunInt;
    this.sunLight.position.set(...p.sunPos);
    this.hemiLight.color.setHex(p.hemiSky);
    this.hemiLight.intensity = this.timeOfDay === 'night' ? 0.45 : 0.92;

    if (this.snowPoints) this.snowPoints.visible = isSnow;
    if (this.lampGlowInst) {
      this.lampGlowInst.visible = this.timeOfDay === 'dusk' || this.timeOfDay === 'night' || this.timeOfDay === 'golden';
    }

    this.recolorTerrain();
    this.recolorFoliage();
  }

  /** Call on every display frame. While `paused`, a scene at rest is redrawn only now and then. */
  public updateRiderPosition(
    distanceM: number,
    speedMps: number,
    cadenceRpm: number,
    ghostDistanceM: number | null,
    paused = false
  ): void {
    if (!this.currentRoute) return;

    const now = performance.now();
    const dt = Math.min(0.1, Math.max(0.001, (now - this.lastFrameTs) / 1000));
    this.lastFrameTs = now; // also on skipped frames, so waking up is never one long frame
    if (!this.pacer.shouldDraw(now, dt, paused)) return;
    this.elapsedShaderSec += dt;
    this.skyUniforms.uTime.value = this.elapsedShaderSec;
    this.waterUniforms.uTime.value = this.elapsedShaderSec;

    if (!this.pacer.idle) {
      this.fpsAccum += dt;
      this.fpsFrames++;
    }
    if (this.fpsAccum >= 0.5) {
      this.currentFps = Math.round(this.fpsFrames / this.fpsAccum);
      this.fpsAccum = 0;
      this.fpsFrames = 0;
    }

    if (this.currentRoute.cinematic) {
      if (this.flyThroughActive && this.cinematic) {
        this.flyThroughDist = (this.flyThroughDist + 34 * dt) % Math.max(100, this.currentRoute.lengthM);
      }
      this.cinematic?.update({
        dt,
        idle: this.pacer.idle,
        distanceM,
        speedMps,
        cadenceRpm,
        ghostDistanceM,
        cameraMode: this.cameraMode,
        flyDistanceM: this.flyThroughActive ? this.flyThroughDist : null,
      });
      return;
    }

    if (this.flyThroughActive) {
      this.flyThroughDist = (this.flyThroughDist + 65 * dt) % Math.max(100, this.currentRoute.lengthM);
      const sample = sampleRouteAtDistance(this.currentRoute, this.flyThroughDist);
      const ahead = sampleRouteAtDistance(this.currentRoute, this.flyThroughDist + 65);
      const y = sample.ele - this.baseEle;
      this.camera.position.set(
        sample.x - Math.sin(sample.headingRad) * 32 + Math.cos(sample.headingRad) * 14,
        y + 22,
        sample.z - Math.cos(sample.headingRad) * 32 - Math.sin(sample.headingRad) * 14
      );
      this.camera.lookAt(ahead.x, ahead.ele - this.baseEle + 4, ahead.z);
      this.skyDome.position.copy(this.camera.position);
      this.updateLodAndSnow(this.camera.position, dt);
      this.renderer.render(this.scene, this.camera);
      return;
    }

    const s = sampleRouteAtDistance(this.currentRoute, distanceM);
    const y = s.ele - this.baseEle + 0.16;
    const laneOffset = 1.3;
    const rx = -Math.cos(s.headingRad);
    const rz = Math.sin(s.headingRad);

    this.riderGroup.position.set(s.x + rx * laneOffset, y, s.z + rz * laneOffset);
    this.riderGroup.rotation.y = s.headingRad;
    this.riderGroup.rotation.x = -Math.atan(s.grade) * 0.7;

    this.wheelAngle += (speedMps / 0.34) * dt;
    for (const w of this.riderWheels) w.rotation.x = this.wheelAngle;
    if (this.riderCrank) {
      this.crankAngle += (cadenceRpm / 60) * Math.PI * 2 * dt;
      this.riderCrank.rotation.x = Math.sin(this.crankAngle) * 0.35;
    }

    if (ghostDistanceM != null && ghostDistanceM >= 0) {
      const gs = sampleRouteAtDistance(this.currentRoute, ghostDistanceM);
      const gy = gs.ele - this.baseEle + 0.16;
      const grx = -Math.cos(gs.headingRad);
      const grz = Math.sin(gs.headingRad);
      this.ghostGroup.visible = true;
      this.ghostGroup.position.set(gs.x - grx * 1.15, gy, gs.z - grz * 1.15);
      this.ghostGroup.rotation.y = gs.headingRad;
    } else {
      this.ghostGroup.visible = false;
    }

    const sunDir = this.skyUniforms.uSunDir.value;
    this.sunLight.target.position.copy(this.riderGroup.position);
    this.sunLight.position.set(
      this.riderGroup.position.x + sunDir.x * 220,
      this.riderGroup.position.y + Math.max(40, sunDir.y * 220),
      this.riderGroup.position.z + sunDir.z * 220
    );

    const fwdX = Math.sin(s.headingRad);
    const fwdZ = Math.cos(s.headingRad);
    const desiredPos = new THREE.Vector3();
    const desiredTarget = new THREE.Vector3();

    if (this.cameraMode === 'cockpit') {
      this.riderGroup.visible = false;
      desiredPos.set(this.riderGroup.position.x + fwdX * 0.4, y + 1.52, this.riderGroup.position.z + fwdZ * 0.4);
      desiredTarget.set(this.riderGroup.position.x + fwdX * 32, y + 1.5 + s.grade * 26, this.riderGroup.position.z + fwdZ * 32);
    } else if (this.cameraMode === 'scenic') {
      this.riderGroup.visible = true;
      desiredPos.set(this.riderGroup.position.x - fwdX * 16 + rx * 9, y + 9.5, this.riderGroup.position.z - fwdZ * 16 + rz * 9);
      desiredTarget.set(this.riderGroup.position.x + fwdX * 14, y + 1.8, this.riderGroup.position.z + fwdZ * 14);
    } else {
      this.riderGroup.visible = true;
      desiredPos.set(this.riderGroup.position.x - fwdX * 5.8, y + 2.85, this.riderGroup.position.z - fwdZ * 5.8);
      desiredTarget.set(this.riderGroup.position.x + fwdX * 18, y + 1.6 + s.grade * 10, this.riderGroup.position.z + fwdZ * 18);
    }

    if (!this.camInitialized) {
      this.smoothedCamPos.copy(desiredPos);
      this.smoothedCamTarget.copy(desiredTarget);
      this.camInitialized = true;
    } else {
      const lerpAlpha = 1 - Math.exp(-5.5 * dt);
      this.smoothedCamPos.lerp(desiredPos, lerpAlpha);
      this.smoothedCamTarget.lerp(desiredTarget, lerpAlpha);
    }

    this.camera.position.copy(this.smoothedCamPos);
    this.camera.lookAt(this.smoothedCamTarget);
    this.skyDome.position.copy(this.camera.position);

    this.updateLodAndSnow(this.riderGroup.position, dt);
    this.renderer.render(this.scene, this.camera);
  }

  private updateLodAndSnow(focus: THREE.Vector3, dt: number): void {
    const maxDistSq = 1500 * 1500;
    for (const chunk of this.buildingChunks) {
      const dx = chunk.center.x - focus.x;
      const dz = chunk.center.z - focus.z;
      chunk.mesh.visible = dx * dx + dz * dz < maxDistSq;
    }

    if (this.snowPoints && this.snowPoints.visible) {
      this.snowPoints.position.set(focus.x, focus.y, focus.z);
      const attr = this.snowPoints.geometry.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < attr.count; i++) {
        let py = attr.getY(i) - 5.2 * dt;
        let px = attr.getX(i) + Math.sin(i + py) * 0.7 * dt;
        if (py < -2) py = 36;
        if (px > 45) px = -45;
        else if (px < -45) px = 45;
        attr.setXY(i, px, py);
      }
      attr.needsUpdate = true;
    }
  }

  public dispose(): void {
    this.resizeObserver.disconnect();
    document.removeEventListener('visibilitychange', this.wakeOnReturn);
    this.closeCinematicWorld();
    this.disposeObjectTree(this.worldGroup);
    this.disposeObjectTree(this.riderGroup);
    this.disposeObjectTree(this.ghostGroup);
    this.disposeObjectTree(this.skyDome);
    if (this.snowPoints) this.disposeObjectTree(this.snowPoints);
    Object.values(this.facadeTextures).forEach((t) => t.dispose());
    this.facadeBumpTex.dispose();
    this.roadDiffuseTex.dispose();
    this.roadNormalTex.dispose();
    this.renderer.dispose();
  }
}
