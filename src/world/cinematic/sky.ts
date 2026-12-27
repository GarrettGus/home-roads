import * as THREE from 'three';
import { TimeOfDayPreset, WeatherPreset } from '../../types';
import { createCloudNoise } from './noise';
import { CineUniforms, GLSL_EQUIRECT, renderQuad } from './glsl';

export interface SkyLook {
  /** Degrees above the horizon. */
  sunElevation: number;
  /** Compass bearing of the sun: 0 north, 90 east, 180 south, 270 west. */
  sunAzimuth: number;
  /** Haze in the air: 1 is crisp mountain air. */
  turbidity: number;
  cloudCover: number;
  cloudBase: number;
  cirrus: number;
  /** Scales sunlight and scattering; under 1 only for moonlight. */
  power: number;
  exposure: number;
  tint?: [number, number, number];
}

const ATMOSPHERE = /* glsl */ `
#define PI 3.14159265
const float RE = 6371e3;
const float RA = 6451e3;
const vec3 BR = vec3(5.5e-6, 13.0e-6, 24.0e-6);
const vec3 BO = vec3(0.65e-6, 1.88e-6, 0.085e-6);
uniform float uTurb;
vec2 rsi(vec3 o, vec3 d, float r) {
  float b = dot(o, d), c = dot(o, o) - r * r, h = b * b - c;
  if (h < 0.0) return vec2(1e9, -1e9);
  h = sqrt(h);
  return vec2(-b - h, -b + h);
}
/** Rayleigh, Mie and ozone optical depth from a point to space. */
vec3 depthToSpace(vec3 o, vec3 d) {
  float len = rsi(o, d, RA).y, st = len / 10.0;
  vec3 od = vec3(0.0);
  for (int i = 0; i < 10; i++) {
    float h = max(0.0, length(o + d * (float(i) + 0.5) * st) - RE);
    od += vec3(exp(-h / 8000.0), exp(-h / 1200.0), max(0.0, 1.0 - abs(h - 25000.0) / 15000.0)) * st;
  }
  return od;
}
vec3 extinct(vec3 od) { return exp(-(BR * od.x + vec3(3.9e-6 * uTurb) * 1.1 * od.y + BO * od.z)); }
vec3 scatterSky(vec3 dir, vec3 sun, float power) {
  vec3 o = vec3(0.0, RE + 400.0, 0.0);
  float bm = 3.9e-6 * uTurb;
  float tEnd = rsi(o, dir, RA).y;
  vec2 g = rsi(o, dir, RE);
  if (g.x > 0.0) tEnd = min(tEnd, g.x);
  float mu = dot(dir, sun), gg = 0.76;
  float pr = 3.0 / (16.0 * PI) * (1.0 + mu * mu);
  float pm = 3.0 / (8.0 * PI) * ((1.0 - gg * gg) * (1.0 + mu * mu)) / ((2.0 + gg * gg) * pow(1.0 + gg * gg - 2.0 * gg * mu, 1.5));
  vec3 od = vec3(0.0), sumR = vec3(0.0), sumM = vec3(0.0);
  float prev = 0.0;
  const int N = 28;
  for (int i = 0; i < N; i++) {
    float t1 = tEnd * pow((float(i) + 1.0) / float(N), 2.0);
    float st = t1 - prev;
    vec3 p = o + dir * (prev + st * 0.5);
    prev = t1;
    float h = max(0.0, length(p) - RE);
    float hr = exp(-h / 8000.0) * st, hm = exp(-h / 1200.0) * st;
    od += vec3(hr, hm, max(0.0, 1.0 - abs(h - 25000.0) / 15000.0) * st) * 0.5;
    vec2 e = rsi(p, sun, RE);
    float shade = e.x > 0.0 && e.y > 0.0 ? 0.0 : 1.0;
    vec3 T = extinct(od);
    vec3 a = extinct(od + depthToSpace(p, sun)) * shade;
    // Light that has already bounced once around the sky keeps twilight from going black.
    vec3 ms = T * extinct(depthToSpace(p, normalize(sun + vec3(0.0, 0.55, 0.0)))) * 0.032;
    sumR += (a * pr + ms) * hr;
    sumM += (a * pm + ms * 0.6) * hm;
    od += vec3(hr, hm, max(0.0, 1.0 - abs(h - 25000.0) / 15000.0) * st) * 0.5;
  }
  return power * (sumR * BR + sumM * bm);
}`;

const HAZE_FRAG = /* glsl */ `
varying vec2 vUv;
uniform vec3 uSun, uTint;
uniform float uPower;
${ATMOSPHERE}
void main() {
  float az = (vUv.x - 0.5) * 2.0 * PI, el = max(0.002, (vUv.y - 0.5) * PI);
  vec3 d = vec3(cos(az) * cos(el), sin(el), sin(az) * cos(el));
  gl_FragColor = vec4(scatterSky(d, uSun, uPower) * uTint, 1.0);
}`;

const SKY_FRAG = /* glsl */ `
precision highp sampler3D;
varying vec2 vUv;
uniform vec3 uSun, uSunE, uTint;
uniform float uPower, uCover, uBase, uCirrus;
uniform sampler3D uCloudTex;
uniform sampler2D uNoiseTex, uHaze;
${GLSL_EQUIRECT}
${ATMOSPHERE}
/** Interleaved gradient noise: averages out over any 3x3 block, which the dome shader then takes. */
float hash1(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
// Tilted off-axis, or the tiling detail lines up along the ray and slices the clouds into sheets.
const mat3 SKEW = mat3(0.36, 0.48, -0.8, -0.8, 0.6, 0.0, 0.48, 0.64, 0.6);
float cloudDensity(vec3 p, float hf, float fine) {
  // Big weather cells gather the clouds into groups with blue between them.
  float cells = texture2D(uNoiseTex, p.xz / 62000.0 + 0.13).b;
  float shape = texture(uCloudTex, SKEW * p / 7000.0).r;
  float profile = smoothstep(0.0, 0.14, hf) * (1.0 - smoothstep(0.35, 1.0, hf));
  float cov = uCover + (cells - 0.5) * 0.62;
  float d = shape * (0.6 + 0.4 * profile) - (1.0 - cov);
  d = d * profile;
  if (d <= 0.0) return 0.0;
  if (fine > 0.0) {
    float e = texture(uCloudTex, SKEW * p / 1530.0).g * 0.65 + texture(uCloudTex, p.zxy * SKEW / 610.0).g * 0.35;
    d -= mix(0.085, (1.0 - e) * 0.17, fine) * (1.0 - 0.45 * hf);
  }
  return clamp(d * 5.0, 0.0, 1.0);
}
float hg(float m, float g) { return (1.0 - g * g) / (4.0 * PI * pow(1.0 + g * g - 2.0 * g * m, 1.5)); }
void main() {
  float az = (vUv.x - 0.5) * 2.0 * PI, el = vUv.y * vUv.y * PI * 0.5;
  vec3 dir = vec3(cos(az) * cos(el), sin(el), sin(az) * cos(el));
  vec3 sd = normalize(vec3(dir.x, max(dir.y, 0.002), dir.z));
  vec3 col = scatterSky(sd, uSun, uPower) * uTint;
  float veil = 0.0;
  if (dir.y > 0.004) {
    float mu = dot(dir, uSun);
    // Cirrus: stretched ice streaks, high enough to stay lit longest.
    vec2 q = dir.xz / (dir.y + 0.07) * 0.11;
    vec2 w = vec2(q.x * 0.8 + q.y * 0.6, q.y * 0.8 - q.x * 0.6);
    float warp = texture2D(uNoiseTex, w * 0.35).b - 0.5;
    float s1 = texture2D(uNoiseTex, vec2(w.x * 0.35, w.y * 1.9) + warp * 0.3).b;
    float s2 = texture2D(uNoiseTex, vec2(w.x * 1.1, w.y * 5.2) + warp * 0.5).b;
    float ci = smoothstep(0.42, 0.95, s1 * 0.72 + s2 * 0.42) * smoothstep(0.35, 0.62, texture2D(uNoiseTex, w * 0.21 + 0.4).b);
    ci *= uCirrus * smoothstep(0.02, 0.16, dir.y);
    vec3 ciCol = uSunE * (0.045 + 0.32 * hg(mu, 0.62)) + texture2D(uHaze, vec2(vUv.x, 0.72)).rgb * 0.9;
    col = mix(col, ciCol, ci * 0.8);
    veil = ci * 0.45;

    // Cumulus, marched through a slab on a curved earth.
    vec3 o = vec3(0.0, RE + 200.0, 0.0);
    float thick = 1500.0;
    float t0 = rsi(o, dir, RE + uBase).y, t1 = rsi(o, dir, RE + uBase + thick).y;
    if (uCover > 0.01 && t0 < 90000.0) {
      const int STEPS = 56;
      float st = min((t1 - t0) / float(STEPS), 420.0);
      float t = t0 + st * hash1(gl_FragCoord.xy);
      float T = 1.0;
      vec3 acc = vec3(0.0);
      float ph = mix(hg(mu, 0.7), hg(mu, -0.18), 0.4);
      vec3 amb = texture2D(uHaze, vec2(vUv.x, 0.8)).rgb * 0.75 + texture2D(uHaze, vec2(vUv.x, 0.53)).rgb * 0.25;
      float depth = 0.0, wsum = 0.0;
      for (int i = 0; i < STEPS; i++) {
        vec3 p = o + dir * t;
        float hf = (length(p) - RE - uBase) / thick;
        vec3 wp = vec3(p.x, p.y - RE, p.z);
        float d = cloudDensity(wp, hf, exp(-t / 30000.0) + 0.01);
        if (d > 0.002) {
          float od = 0.0, ls = 70.0;
          vec3 lp = wp;
          for (int k = 0; k < 5; k++) {
            lp += uSun * ls;
            od += cloudDensity(lp, (lp.y - uBase) / thick, k < 2 ? 0.6 : 0.0) * ls;
            ls *= 1.7;
          }
          float sig = 0.021;
          // Two exponentials: the slow one stands in for multiple scattering.
          float beer = max(exp(-od * sig), 0.42 * exp(-od * sig * 0.16));
          float powder = 1.0 - 0.72 * exp(-d * st * sig * 2.4);
          vec3 S = uSunE * beer * powder * (ph * 3.4 + 0.2) + amb * (0.75 + 0.75 * hf);
          float a = 1.0 - exp(-d * sig * st);
          acc += T * a * S;
          depth += t * T * a;
          wsum += T * a;
          T *= 1.0 - a;
          if (T < 0.015) break;
        }
        t += st;
        if (t > t1) break;
      }
      if (wsum > 0.0) {
        float far = 1.0 - exp(-(depth / wsum) / 42000.0);
        float al = (1.0 - T) * (1.0 - far * 0.85) * smoothstep(0.004, 0.05, dir.y);
        col = mix(col, mix(acc / max(1e-3, 1.0 - T), col, far * 0.6), al);
        veil = max(veil, al);
      }
    }
  }
  gl_FragColor = vec4(col, 1.0 - veil);
}`;

/** The panorama covers the upper half only, with most rows spent near the horizon where the detail is. */
const GLSL_PANO = `vec2 panoUv(vec3 d) { return vec2(atan(d.z, d.x) * 0.15915494 + 0.5, sqrt(asin(clamp(d.y, 0.0, 1.0)) * 0.63661977)); }`;

const DOME_FRAG = /* glsl */ `
varying vec3 vDir;
uniform sampler2D uSky;
uniform vec3 uSunDir, uDisc;
uniform float uNight, uTime;
${GLSL_PANO}
float h13(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
void main() {
  vec3 d = normalize(vDir);
  vec2 uv = panoUv(vec3(d.x, max(d.y, 0.003), d.z)), px = 1.0 / vec2(textureSize(uSky, 0));
  vec4 s = vec4(0.0);
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) s += textureLod(uSky, uv + vec2(i, j) * px, 0.0);
  s /= 9.0;
  vec3 col = s.rgb;
  float mu = dot(d, uSunDir);
  float clear = smoothstep(0.35, 1.0, s.a);
  float disc = smoothstep(0.99997, 0.999985, mu);
  col += uDisc * disc * clear;
  if (uNight > 0.0 && d.y > 0.0) {
    float cs = 210.0;
    vec3 g = floor(d * cs), f = fract(d * cs) - 0.5;
    float r = h13(g);
    float mag = pow(h13(g + 7.0), 7.0);
    float star = step(0.93, r) * smoothstep(0.32, 0.0, length(f)) * (0.05 + 1.5 * mag);
    star *= 0.75 + 0.25 * sin(uTime * (2.0 + 4.0 * r) + r * 90.0);
    vec3 tint = mix(vec3(0.7, 0.82, 1.0), vec3(1.0, 0.86, 0.68), h13(g + 3.0));
    col += tint * star * uNight * clear * smoothstep(0.0, 0.25, d.y) * 0.16;
  }
  gl_FragColor = vec4(col, 1.0);
}`;

export class CinematicSky {
  readonly dome: THREE.Mesh;
  readonly sunDir = new THREE.Vector3(0, 1, 0);
  /** Sunlight reaching the ground, before mountains and clouds. */
  readonly sunLight = new THREE.Color();
  readonly ambientUp = new THREE.Color();
  readonly ambientDown = new THREE.Color();
  envMap: THREE.Texture | null = null;

  private skyRT: THREE.WebGLRenderTarget;
  private flatRT: THREE.WebGLRenderTarget;
  private hazeRT: THREE.WebGLRenderTarget;
  private avgRT: THREE.WebGLRenderTarget;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private cloudTex = createCloudNoise();
  private pmrem: THREE.PMREMGenerator;
  private domeMat: THREE.ShaderMaterial;

  constructor(private renderer: THREE.WebGLRenderer, private u: CineUniforms, skyWidth: number) {
    const opts = { type: THREE.HalfFloatType, depthBuffer: false, wrapS: THREE.RepeatWrapping } as const;
    this.skyRT = new THREE.WebGLRenderTarget(skyWidth, skyWidth / 4, { ...opts, minFilter: THREE.LinearFilter });
    this.flatRT = new THREE.WebGLRenderTarget(512, 256, { ...opts, minFilter: THREE.LinearFilter });
    this.hazeRT = new THREE.WebGLRenderTarget(192, 96, { ...opts, minFilter: THREE.LinearFilter });
    this.avgRT = new THREE.WebGLRenderTarget(32, 16, { type: THREE.FloatType, depthBuffer: false });
    this.flatRT.texture.mapping = THREE.EquirectangularReflectionMapping;
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.domeMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      toneMapped: false,
      fog: false,
      uniforms: {
        uSky: { value: this.skyRT.texture },
        uSunDir: u.uSunDir,
        uDisc: { value: new THREE.Color() },
        uNight: u.uNight,
        uTime: u.uTime,
      },
      vertexShader: `varying vec3 vDir;
        void main() {
          vDir = position;
          vec4 p = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
          gl_Position = p.xyww;
        }`,
      fragmentShader: DOME_FRAG,
    });
    this.dome = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), this.domeMat);
    this.dome.frustumCulled = false;
    this.dome.renderOrder = -10;
  }

  bake(look: SkyLook): void {
    this.paint(look);
    const px = this.averages();
    this.renderer.readRenderTargetPixels(this.avgRT, 0, 0, 32, 16, px);
    this.useAmbient(px);
    this.reflect();
  }

  /** The same, but the page stays free while the graphics hardware works through the clouds. */
  async bakeSoon(look: SkyLook): Promise<void> {
    this.paint(look);
    const px = this.averages();
    await this.renderer.readRenderTargetPixelsAsync(this.avgRT, 0, 0, 32, 16, px);
    this.useAmbient(px);
    this.reflect();
  }

  private paint(look: SkyLook): void {
    const el = THREE.MathUtils.degToRad(look.sunElevation), az = THREE.MathUtils.degToRad(look.sunAzimuth);
    this.sunDir.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)).normalize();
    this.u.uSunDir.value.copy(this.sunDir);
    const power = 22 * look.power;
    const tint = new THREE.Color(...(look.tint ?? [1, 1, 1]));
    sunTransmittance(this.sunDir, look.turbidity, this.sunLight).multiply(tint).multiplyScalar(power);

    const common = {
      uSun: { value: this.sunDir },
      uPower: { value: power },
      uTurb: { value: look.turbidity },
      uTint: { value: tint },
    };
    renderQuad(this.renderer, this.hazeRT, HAZE_FRAG, common);
    // High clouds see a redder, brighter sun than the valley does.
    const aloft = sunTransmittance(this.sunDir, look.turbidity * 0.45, new THREE.Color()).multiply(tint).multiplyScalar(power);
    renderQuad(
      this.renderer,
      this.skyRT,
      SKY_FRAG,
      {
        ...common,
        uSunE: { value: aloft },
        uCover: { value: look.cloudCover },
        uBase: { value: look.cloudBase },
        uCirrus: { value: look.cirrus },
        uCloudTex: { value: this.cloudTex },
        uNoiseTex: this.u.uNoiseTex,
        uHaze: { value: this.hazeRT.texture },
      },
      16
    );
    renderQuad(
      this.renderer,
      this.flatRT,
      `varying vec2 vUv; uniform sampler2D uSky;
       void main() {
         vec3 s = vec3(0.0);
         for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
           vec2 q = vUv + (vec2(i, j) - 1.5) / vec2(2048.0, 1024.0);
           s += min(vec3(60.0), textureLod(uSky, vec2(q.x, sqrt(max(0.0, q.y * 2.0 - 1.0))), 0.0).rgb);
         }
         gl_FragColor = vec4(s / 16.0, 1.0);
       }`,
      { uSky: { value: this.skyRT.texture } }
    );
    this.u.uSkyHaze.value = this.hazeRT.texture;
    (this.domeMat.uniforms.uDisc.value as THREE.Color).copy(this.sunLight).multiplyScalar(look.power < 0.5 ? 60 : 46);

  }

  private reflect(): void {
    this.envRT?.dispose();
    this.envRT = this.pmrem.fromEquirectangular(this.flatRT.texture);
    this.envMap = this.envRT.texture;
  }

  /** Shrinks the sky to 32 x 16 pixels; returns the array to read them into. */
  private averages(): Float32Array {
    renderQuad(
      this.renderer,
      this.avgRT,
      `varying vec2 vUv; uniform sampler2D uSky;
       void main() {
         vec3 s = vec3(0.0);
         for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++)
           s += min(vec3(40.0), textureLod(uSky, vec2(vUv.x, 0.5 + vUv.y * 0.5) + (vec2(i, j) - 1.5) / vec2(128.0, 128.0), 0.0).rgb);
         gl_FragColor = vec4(s / 16.0, 1.0);
       }`,
      { uSky: { value: this.flatRT.texture } }
    );
    return new Float32Array(32 * 16 * 4);
  }

  /** Average sky radiance, so ground and foliage are filled by the sky that is actually there. */
  private useAmbient(px: Float32Array): void {
    const w = 32, h = 16;
    let r = 0, g = 0, b = 0, sum = 0;
    for (let y = 0; y < h; y++) {
      const e = ((y + 0.5) / h) * (Math.PI / 2), k = Math.cos(e) * (0.35 + 0.65 * Math.sin(e));
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        r += px[i] * k; g += px[i + 1] * k; b += px[i + 2] * k;
        sum += k;
      }
    }
    // A camera sees a little further into shade than a single bounce would light it.
    this.ambientUp.setRGB(r / sum, g / sum, b / sum).multiplyScalar(1.25);
    this.u.uAmbUp.value.copy(this.ambientUp);
    const ground = Math.max(0, this.sunDir.y) / Math.PI;
    this.ambientDown.copy(this.sunLight).multiplyScalar(ground).add(this.ambientUp).multiply(new THREE.Color(0.24, 0.22, 0.14));
  }


  dispose(): void {
    this.skyRT.dispose();
    this.flatRT.dispose();
    this.hazeRT.dispose();
    this.avgRT.dispose();
    this.envRT?.dispose();
    this.pmrem.dispose();
    this.cloudTex.dispose();
    this.dome.geometry.dispose();
    this.domeMat.dispose();
  }
}

/** CPU twin of the shader's optical depth, for the directional light's colour. */
export function sunTransmittance(sun: THREE.Vector3, turbidity: number, out: THREE.Color): THREE.Color {
  const RE = 6371e3, RA = 6451e3, oy = RE + 400;
  const b = oy * sun.y;
  const len = -b + Math.sqrt(b * b - (oy * oy - RA * RA));
  const steps = 40, st = len / steps;
  let r = 0, m = 0, o = 0;
  for (let i = 0; i < steps; i++) {
    const t = (i + 0.5) * st;
    const h = Math.max(0, Math.sqrt(oy * oy + t * t + 2 * t * b) - RE);
    r += Math.exp(-h / 8000) * st;
    m += Math.exp(-h / 1200) * st;
    o += Math.max(0, 1 - Math.abs(h - 25000) / 15000) * st;
  }
  const bm = 3.9e-6 * turbidity * 1.1;
  const f = (br: number, bo: number) => Math.exp(-(br * r + bm * m + bo * o));
  return out.setRGB(f(5.5e-6, 0.65e-6), f(13e-6, 1.88e-6), f(24e-6, 0.085e-6));
}

type LookTable = Record<TimeOfDayPreset, SkyLook>;

/** Each world is lit from its own direction: the lake looks up at its peaks, the coast looks out to sea. */
export const SKY_LOOKS: Record<'aurelia-pass' | 'celestra-coast', LookTable> = {
  'aurelia-pass': {
    morning: { sunElevation: 13, sunAzimuth: 118, turbidity: 2.2, cloudCover: 0.35, cloudBase: 2900, cirrus: 0.55, power: 1, exposure: 0.62 },
    midday: { sunElevation: 41, sunAzimuth: 196, turbidity: 1.5, cloudCover: 0.38, cloudBase: 3000, cirrus: 0.4, power: 1, exposure: 0.28 },
    golden: { sunElevation: 8.5, sunAzimuth: 249, turbidity: 2.1, cloudCover: 0.37, cloudBase: 3000, cirrus: 0.8, power: 1, exposure: 0.7 },
    dusk: { sunElevation: 1.4, sunAzimuth: 262, turbidity: 2.6, cloudCover: 0.45, cloudBase: 3200, cirrus: 1, power: 1, exposure: 1.15 },
    night: { sunElevation: 34, sunAzimuth: 205, turbidity: 1.2, cloudCover: 0.34, cloudBase: 3000, cirrus: 0.4, power: 0.02, exposure: 4.2, tint: [0.62, 0.8, 1.15] },
  },
  'celestra-coast': {
    morning: { sunElevation: 17, sunAzimuth: 72, turbidity: 2.6, cloudCover: 0.36, cloudBase: 1500, cirrus: 0.5, power: 1, exposure: 0.56 },
    midday: { sunElevation: 52, sunAzimuth: 214, turbidity: 1.7, cloudCover: 0.37, cloudBase: 1500, cirrus: 0.4, power: 1, exposure: 0.24 },
    golden: { sunElevation: 6.5, sunAzimuth: 291, turbidity: 2.2, cloudCover: 0.37, cloudBase: 1700, cirrus: 0.8, power: 1, exposure: 0.66 },
    dusk: { sunElevation: 1.2, sunAzimuth: 296, turbidity: 3, cloudCover: 0.45, cloudBase: 1900, cirrus: 1, power: 1, exposure: 1.1 },
    night: { sunElevation: 30, sunAzimuth: 280, turbidity: 1.3, cloudCover: 0.36, cloudBase: 1600, cirrus: 0.4, power: 0.02, exposure: 4.2, tint: [0.62, 0.8, 1.15] },
  },
};

/** Weather bends the time-of-day look rather than replacing it. */
export function lookFor(world: keyof typeof SKY_LOOKS, weather: WeatherPreset, time: TimeOfDayPreset): SkyLook {
  const base = SKY_LOOKS[world][time];
  if (weather === 'snow') return { ...base, cloudCover: Math.min(0.62, base.cloudCover + 0.16), turbidity: base.turbidity + 0.8, exposure: base.exposure * 0.66 };
  if (weather === 'october') return { ...base, cloudCover: base.cloudCover + 0.06, cirrus: 1, turbidity: base.turbidity + 1.6 };
  return base;
}
