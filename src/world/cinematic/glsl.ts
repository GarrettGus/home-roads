import * as THREE from 'three';

/** Uniform objects shared by every material in a cinematic world. */
export function createCineUniforms() {
  return {
    uTime: { value: 0 },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunCol: { value: new THREE.Color(1, 1, 1) },
    uAmbUp: { value: new THREE.Color(0.3, 0.4, 0.6) },
    uSkyHaze: { value: null as THREE.Texture | null },
    uSunBlock: { value: null as THREE.Texture | null },
    uHeightTex: { value: null as THREE.Texture | null },
    uNormalTex: { value: null as THREE.Texture | null },
    uForestTex: { value: null as THREE.Texture | null },
    uNoiseTex: { value: null as THREE.Texture | null },
    /** minX, minZ, 1/size, water height */
    uWorld: { value: new THREE.Vector4() },
    /** haze density, haze scale height, mist density, mist scale height */
    uHaze: { value: new THREE.Vector4(5e-5, 700, 0, 40) },
    uClipY: { value: -1e9 },
    uSnow: { value: 0 },
    uAutumn: { value: 0 },
    uFocus: { value: new THREE.Vector3() },
    uTreeSwap: { value: new THREE.Vector2(74, 78) },
    uNight: { value: 0 },
  };
}
export type CineUniforms = ReturnType<typeof createCineUniforms>;

export const GLSL_EQUIRECT = /* glsl */ `
vec2 cineDirUv(vec3 d) {
  return vec2(atan(d.z, d.x) * 0.15915494 + 0.5, asin(clamp(d.y, -1.0, 1.0)) * 0.31830989 + 0.5);
}`;

/** Atmosphere and large-scale lighting used by terrain, plants, buildings and water alike. */
export const GLSL_CINE = /* glsl */ `
uniform float uTime, uClipY, uSnow, uAutumn, uNight;
uniform vec3 uSunDir, uSunCol, uAmbUp, uFocus;
uniform vec4 uWorld, uHaze;
uniform vec2 uTreeSwap;
uniform sampler2D uSkyHaze, uSunBlock, uHeightTex, uNormalTex, uForestTex, uNoiseTex;
${GLSL_EQUIRECT}
vec2 cineUv(vec2 xz) { return (xz - uWorld.xy) * uWorld.z; }

/** Light left after the mountains have cut off the sun. R = height of the shadow surface. */
float cineSun(vec3 wp) {
  vec4 s = texture2D(uSunBlock, cineUv(wp.xz));
  return smoothstep(-5.0, 16.0, wp.y - s.r);
}
float cineSkyOpen(vec3 wp) {
  return texture2D(uSunBlock, cineUv(wp.xz)).g;
}
float hazePath(float rho, float H, float y0, float y1, float len) {
  float a = clamp((y0 - uWorld.w) / H, -1.0, 40.0), b = clamp((y1 - uWorld.w) / H, -1.0, 40.0);
  float d = b - a;
  float avg = abs(d) < 0.02 ? exp(-0.5 * (a + b)) : (exp(-a) - exp(-b)) / d;
  return rho * len * avg;
}
vec3 cineHazeColor(vec3 dir) {
  vec3 d = normalize(vec3(dir.x, max(dir.y, 0.018), dir.z));
  return texture2D(uSkyHaze, cineDirUv(d)).rgb;
}
/** Aerial perspective: distance turns blue, then takes the colour of the sky behind it. */
vec3 cineFog(vec3 col, vec3 wp) {
  vec3 v = wp - cameraPosition;
  float len = length(v);
  vec3 dir = v / max(len, 1e-3);
  float mie = hazePath(uHaze.x, uHaze.y, cameraPosition.y, wp.y, len) + hazePath(uHaze.z, uHaze.w, cameraPosition.y, wp.y, len);
  vec3 ext = vec3(6.0e-6, 13.0e-6, 25.0e-6) * len + mie;
  vec3 T = exp(-ext);
  vec3 ins = cineHazeColor(dir);
  // Haze in a mountain's shadow has no sun to scatter.
  float lit = mix(0.55, 1.0, cineSun(mix(cameraPosition, wp, 0.7)));
  return col * T + ins * lit * (1.0 - T);
}
float cineHash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
/** Stable per-pixel threshold for cross-fades. */
float cineDither(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
`;

export interface CinePatch {
  /** Unique per shader variant; materials with the same key share a program. */
  key: string;
  uniforms?: Record<string, THREE.IUniform>;
  vertexHead?: string;
  /** Runs after begin_vertex: may change `transformed`. */
  vertexBody?: string;
  /** Runs after beginnormal_vertex: may change `objectNormal`. */
  vertexNormal?: string;
  fragmentHead?: string;
  /** Runs after map_fragment: may change `diffuseColor`. */
  color?: string;
  /** Runs after normal_fragment_maps: may change `normal` (view space). */
  normal?: string;
  /** Extra light, after the standard lighting. `cineDirect` is shadowed sunlight. */
  light?: string;
}

/** Gives a stock three.js material the cinematic sun occlusion, sky occlusion and haze. */
export function cinematize<T extends THREE.Material>(mat: T, u: CineUniforms, patch: CinePatch): T {
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u, patch.uniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vCineWP;\n${patch.vertexHead ?? ''}`)
      .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>\n${patch.vertexNormal ?? ''}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${patch.vertexBody ?? ''}`)
      .replace(
        '#include <project_vertex>',
        `vec4 cineWP = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          cineWP = instanceMatrix * cineWP;
        #endif
        #ifdef USE_BATCHING
          cineWP = batchingMatrix * cineWP;
        #endif
        vCineWP = (modelMatrix * cineWP).xyz;
        #include <project_vertex>`
      );
    const sunLit = THREE.ShaderChunk.lights_fragment_begin.replace(
      'getDirectionalLightInfo( directionalLight, directLight );',
      `getDirectionalLightInfo( directionalLight, directLight );
      directLight.color *= cineSunVis;`
    ).replace(
      /RE_Direct\( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight \);(?![\s\S]*RE_Direct\( directLight)/,
      `cineDirect = directLight.color;
      RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );`
    );
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>\nvarying vec3 vCineWP;\n${GLSL_CINE}\nfloat cineAO = 1.0;\nfloat cineRough = 1.0;\n${patch.fragmentHead ?? ''}`
      )
      .replace('#include <map_fragment>', `if (vCineWP.y < uClipY) discard;\n#include <map_fragment>\n${patch.color ?? ''}`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor *= cineRough;')
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n${patch.normal ?? ''}`)
      .replace('#include <lights_fragment_begin>', `float cineSunVis = cineSun(vCineWP);\nvec3 cineDirect = vec3(0.0);\n${sunLit}`)
      .replace(
        '#include <lights_fragment_end>',
        `#ifdef STANDARD
          irradiance = vec3(0.0); // these materials take their fill from the sky's environment map
        #endif
        #include <lights_fragment_end>
        float cineOpen = cineAO * mix(0.35, 1.0, cineSkyOpen(vCineWP));
        reflectedLight.indirectDiffuse *= cineOpen;
        reflectedLight.indirectSpecular *= cineOpen;
        ${patch.light ?? ''}`
      )
      .replace('#include <fog_fragment>', 'gl_FragColor.rgb = cineFog(gl_FragColor.rgb, vCineWP);');
  };
  mat.customProgramCacheKey = () => `cine:${patch.key}`;
  return mat;
}

/** Runs a full-screen fragment shader into a render target. */
export function renderQuad(
  renderer: THREE.WebGLRenderer,
  target: THREE.WebGLRenderTarget | null,
  fragmentShader: string,
  uniforms: Record<string, THREE.IUniform>,
  bands = 1
): void {
  const mat = new THREE.ShaderMaterial({
    uniforms,
    fragmentShader,
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    blending: THREE.NoBlending,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(quad);
  const cam = new THREE.Camera();
  const prev = renderer.getRenderTarget();
  const prevAuto = renderer.autoClear;
  renderer.autoClear = false;
  renderer.setRenderTarget(target);
  if (target && bands > 1) {
    // Split long shaders into strips so no single draw trips the GPU watchdog.
    target.scissorTest = true;
    for (let i = 0; i < bands; i++) {
      const y0 = Math.floor((target.height * i) / bands), y1 = Math.floor((target.height * (i + 1)) / bands);
      target.scissor.set(0, y0, target.width, y1 - y0);
      renderer.setRenderTarget(target);
      renderer.render(scene, cam);
    }
    target.scissorTest = false;
    target.scissor.set(0, 0, target.width, target.height);
  } else {
    renderer.render(scene, cam);
  }
  renderer.setRenderTarget(prev);
  renderer.autoClear = prevAuto;
  quad.geometry.dispose();
  mat.dispose();
}
