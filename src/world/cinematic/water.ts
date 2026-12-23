import * as THREE from 'three';
import { CineUniforms, GLSL_CINE } from './glsl';

export interface WaterLook {
  /** Light lost per metre, by colour. Small blue/green values give turquoise shallows. */
  absorb: [number, number, number];
  scatter: number;
  bed: number;
  /** 0 is a mirror, 1 is open sea. */
  rough: number;
  surf: number;
}

/** Lake or sea: planar reflection over depth-coloured water, with glitter and shoreline foam. */
export class CinematicWater {
  readonly mesh: THREE.Mesh;
  private rt: THREE.WebGLRenderTarget;
  private mirror = new THREE.PerspectiveCamera();
  private mat: THREE.ShaderMaterial;
  private matrix = new THREE.Matrix4();

  constructor(private u: CineUniforms, look: WaterLook, private y: number, waves: THREE.Texture) {
    this.rt = new THREE.WebGLRenderTarget(512, 512, { type: THREE.HalfFloatType, samples: 0 });
    this.mat = new THREE.ShaderMaterial({
      transparent: true,
      fog: false,
      toneMapped: false,
      uniforms: {
        ...u,
        uMirror: { value: this.rt.texture },
        uMirrorMat: { value: this.matrix },
        uWaves: { value: waves },
        uAbsorb: { value: new THREE.Vector3(...look.absorb) },
        uScatter: { value: new THREE.Color(look.scatter) },
        uBed: { value: new THREE.Color(look.bed) },
        uRough: { value: look.rough },
        uSurf: { value: look.surf },
      },
      vertexShader: `
        varying vec3 vWP;
        varying vec4 vMir;
        uniform mat4 uMirrorMat;
        void main() {
          vWP = (modelMatrix * vec4(position, 1.0)).xyz;
          vMir = uMirrorMat * vec4(vWP, 1.0);
          gl_Position = projectionMatrix * viewMatrix * vec4(vWP, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vWP;
        varying vec4 vMir;
        uniform sampler2D uMirror, uWaves;
        uniform vec3 uAbsorb, uScatter, uBed;
        uniform float uRough, uSurf;
        ${GLSL_CINE}
        vec2 slope(vec2 p, float s, vec2 v) { return (texture2D(uWaves, p / s + v * uTime / s).rg * 2.0 - 1.0); }
        void main() {
          vec2 uv = cineUv(vWP.xz);
          bool inside = all(greaterThan(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0)));
          float depth = inside ? uWorld.w - texture2D(uHeightTex, uv).r : 60.0;
          if (inside && depth < -1.5) discard;
          vec3 V = cameraPosition - vWP;
          float dist = length(V);
          V /= dist;

          // Wind cat's-paws: patches of ripple between patches of glass.
          float gust = smoothstep(0.3, 0.75, texture2D(uNoiseTex, vWP.xz / 900.0 + uTime * 0.0015).b);
          float calm = mix(0.25, 1.0, gust);
          vec2 s = slope(vWP.xz, 9.0, vec2(0.5, 0.22)) * 0.5 + slope(vWP.zx, 23.0, vec2(-0.6, 0.5)) * 0.6
                 + slope(vWP.xz * mat2(0.8, 0.6, -0.6, 0.8), 71.0, vec2(1.3, 0.4)) * 0.7;
          float swell = uRough * smoothstep(0.0, 6.0, depth);
          s = s * mix(0.02, 0.105, uRough) * calm;
          s += (slope(vWP.xz * mat2(0.6, -0.8, 0.8, 0.6), 260.0, vec2(3.4, 0.5))) * 0.07 * swell;
          vec3 N = normalize(vec3(-s.x, 1.0, -s.y));
          float far = smoothstep(150.0, 4000.0, dist);

          float nv = max(0.02, dot(vec3(N.x * 0.5, N.y, N.z * 0.5), V));
          float F = 0.02 + 0.98 * pow(1.0 - nv, 5.0);
          F *= mix(1.0, 0.72, far * uRough);

          // Ripples smear reflections toward the viewer far more than sideways.
          vec2 vd = normalize(V.xz + 1e-5);
          vec2 push = vec2(dot(N.xz, vec2(-vd.y, vd.x)) * 0.35, dot(N.xz, vd) * 0.95);
          vec2 m = vMir.xy / vMir.w + push * (0.3 + 0.7 / (1.0 + dist * 0.01));
          vec3 refl = texture2D(uMirror, clamp(m, 0.002, 0.998)).rgb;

          // Light down to the bed and back, with ripples bending the view.
          float dv = max(0.0, depth + (N.x + N.z) * 0.8 * min(1.0, depth));
          vec3 Vr = refract(-V, N, 0.75);
          float path = dv * (1.0 / max(0.3, uSunDir.y * 0.6 + 0.4) + 1.0 / max(0.35, -Vr.y));
          vec3 T = exp(-uAbsorb * path);
          float sunV = cineSun(vWP + vec3(0.0, 1.0, 0.0));
          vec3 sunE = uSunCol * sunV * max(0.0, uSunDir.y);
          vec3 E = sunE * 0.318 + uAmbUp * 0.95;
          vec2 cp = vWP.xz + Vr.xz * dv;
          float c1 = texture2D(uWaves, cp / 7.0 + uTime * 0.021).b, c2 = texture2D(uWaves, cp.yx / 9.3 - uTime * 0.017).b;
          float caustic = pow(1.0 - abs(c1 - c2) * 1.8, 7.0) * exp(-dv * 0.35) * 1.4;
          float rock = texture2D(uNoiseTex, cp / 61.0).b;
          vec3 bed = uBed * mix(0.5, 1.12, smoothstep(0.35, 0.6, rock)) * (1.0 + caustic * sunV);
          vec3 body = bed * E * T + uScatter * E * (1.0 - T);
          vec3 col = mix(body, refl, F);

          // Sun path: sharp up close, a long shimmering road at distance.
          vec3 H = normalize(uSunDir + V);
          float nh = max(0.0, dot(N, H));
          float a = mix(0.045, 0.16, max(uRough * 0.7, far)) ;
          float a2 = a * a, q = nh * nh * (a2 - 1.0) + 1.0;
          float D = a2 / (3.14159 * q * q);
          float Fh = 0.02 + 0.98 * pow(1.0 - max(0.0, dot(H, V)), 5.0);
          vec3 spec = uSunCol * sunV * D * Fh / (4.0 * max(0.12, nv)) * 0.6;
          float sparkle = 0.45 + 1.4 * smoothstep(0.55, 0.8, texture2D(uWaves, vWP.xz / 3.7 + uTime * 0.06).b);
          col += min(spec * mix(sparkle, 1.0, far), vec3(140.0));

          // Surf: bands of foam that ride in and fray on the shore.
          if (uSurf > 0.0 && depth < 7.0) {
            float fn = texture2D(uNoiseTex, vWP.xz / 23.0 + uTime * 0.006).b, fr = texture2D(uNoiseTex, vWP.xz / 6.5 - uTime * 0.01).a;
            float ph = depth * 1.35 + uTime * 0.42 + fn * 4.2;
            float band = pow(0.5 + 0.5 * sin(ph), 7.0) * exp(-depth * 0.85);
            float lip = 1.0 - smoothstep(0.0, 0.55 + 0.35 * sin(uTime * 0.42 + fn * 6.0), depth);
            float foam = clamp((band * 1.5 + lip) * smoothstep(0.34, 0.78, fr + band * 0.25) , 0.0, 1.0) * uSurf;
            col = mix(col, vec3(0.88) * E, foam);
          }
          float alpha = smoothstep(-0.05, 0.4, depth);
          gl_FragColor = vec4(cineFog(col, vWP), alpha);
        }`,
    });
    const g = new THREE.PlaneGeometry(90000, 90000, 60, 60);
    g.rotateX(-Math.PI / 2);
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.position.y = y;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
  }

  setSize(w: number, h: number): void {
    this.rt.setSize(Math.max(2, Math.round(w)), Math.max(2, Math.round(h)));
  }

  /** Renders the world upside down from below the surface. Only layer 2 objects appear. */
  renderMirror(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera): void {
    const pos = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
    const m = this.mirror;
    m.position.set(pos.x, 2 * this.y - pos.y, pos.z);
    m.up.set(-up.x, up.y, -up.z);
    m.lookAt(pos.x + fwd.x, 2 * this.y - (pos.y + fwd.y), pos.z + fwd.z);
    m.updateMatrixWorld();
    m.projectionMatrix.copy(camera.projectionMatrix);
    m.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    m.layers.set(2);
    this.matrix
      .set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
      .multiply(m.projectionMatrix)
      .multiply(m.matrixWorldInverse);

    const auto = renderer.shadowMap.autoUpdate;
    renderer.shadowMap.autoUpdate = false;
    this.mesh.visible = false;
    this.u.uClipY.value = this.y - 0.4;
    renderer.setRenderTarget(this.rt);
    renderer.clear();
    renderer.render(scene, m);
    renderer.setRenderTarget(null);
    this.u.uClipY.value = -1e9;
    this.mesh.visible = true;
    renderer.shadowMap.autoUpdate = auto;
  }

  dispose(): void {
    this.rt.dispose();
    this.mat.dispose();
    this.mesh.geometry.dispose();
  }
}
