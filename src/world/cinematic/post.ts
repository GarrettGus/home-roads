import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { Pass, FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';

class ScenePass extends Pass {
  constructor(private scene: THREE.Scene, private camera: THREE.Camera) {
    super();
    this.needsSwap = false;
  }
  override render(renderer: THREE.WebGLRenderer, _w: THREE.WebGLRenderTarget, read: THREE.WebGLRenderTarget): void {
    renderer.setRenderTarget(read);
    renderer.clear();
    renderer.render(this.scene, this.camera);
  }
}

/** Film-style finish: exposure, filmic curve, warm/cool split tone, vignette and grain. */
class GradePass extends Pass {
  private quad: FullScreenQuad;
  readonly mat: THREE.ShaderMaterial;
  constructor() {
    super();
    this.mat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tDiffuse: { value: null },
        uExposure: { value: 1 },
        uTime: { value: 0 },
        uAspect: { value: 1.7 },
        uSat: { value: 1.12 },
        uWarm: { value: 0 },
      },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform sampler2D tDiffuse;
        uniform float uExposure, uTime, uAspect, uSat, uWarm;
        // ACES fit by Stephen Hill: highlights roll off and desaturate like film.
        const mat3 IN = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
        const mat3 OUT = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
        vec3 filmic(vec3 v) {
          v = IN * v;
          v = (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.4329510) + 0.238081);
          return clamp(OUT * v, 0.0, 1.0);
        }
        float n(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
        void main() {
          vec3 c = max(vec3(0.0), texture2D(tDiffuse, vUv).rgb) * uExposure;
          vec2 q = (vUv - 0.5) * vec2(mix(1.0, uAspect, 0.5), 1.0);
          c *= mix(1.0, 0.74, smoothstep(0.2, 1.1, dot(q, q) * 1.8));
          // Compress bright skies by brightness, not by channel, so a sunset glows orange instead of white.
          float hl = dot(c, vec3(0.2126, 0.7152, 0.0722));
          float over = max(0.0, hl - 0.6);
          c *= (min(hl, 0.6) + over / (1.0 + over / 1.7)) / max(hl, 1e-4);
          c *= mix(vec3(1.0), mix(vec3(0.97, 1.0, 1.06), vec3(1.13, 1.0, 0.8), smoothstep(0.02, 0.9, hl)), uWarm);
          c = filmic(c * 1.5);
          float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
          c = mix(vec3(l), c, uSat);
          c *= mix(vec3(0.965, 1.0, 1.045), vec3(1.025, 1.0, 0.965), smoothstep(0.05, 0.65, l));
          c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
          c += (n(vUv * 913.0 + fract(uTime)) - 0.5) * 0.013;
          gl_FragColor = vec4(c, 1.0);
        }`,
    });
    this.quad = new FullScreenQuad(this.mat);
  }
  override render(renderer: THREE.WebGLRenderer, _w: THREE.WebGLRenderTarget, read: THREE.WebGLRenderTarget): void {
    this.mat.uniforms.tDiffuse.value = read.texture;
    renderer.setRenderTarget(null);
    this.quad.render(renderer);
  }
  override dispose(): void {
    this.mat.dispose();
    this.quad.dispose();
  }
}

/** Bloom that works on exposed values, so its threshold means the same thing at noon and at midnight. */
class ExposedBloom extends UnrealBloomPass {
  exposure = 1;
  override render(r: THREE.WebGLRenderer, w: THREE.WebGLRenderTarget, rd: THREE.WebGLRenderTarget, dt: number, mask: boolean): void {
    this.threshold = 1.5 / this.exposure;
    (this.highPassUniforms as Record<string, THREE.IUniform>).smoothWidth.value = 1.2 / this.exposure;
    super.render(r, w, rd, dt, mask);
  }
}

export class CinematicPost {
  private composer: EffectComposer;
  private bloom: ExposedBloom;
  private grade = new GradePass();

  constructor(private renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, samples: number) {
    const size = renderer.getSize(new THREE.Vector2());
    const rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples });
    this.composer = new EffectComposer(renderer, rt);
    this.composer.addPass(new ScenePass(scene, camera));
    this.bloom = new ExposedBloom(size.clone(), 0.2, 0.75, 1);
    this.composer.addPass(this.bloom);
    this.composer.addPass(this.grade);
  }

  /** @param warm 0 neutral, 1 full sunset grade. */
  setLook(e: number, warm: number): void {
    this.grade.mat.uniforms.uExposure.value = e;
    this.grade.mat.uniforms.uWarm.value = warm;
    this.bloom.exposure = e;
  }

  setSize(w: number, h: number, pixelRatio: number): void {
    this.composer.setPixelRatio(pixelRatio);
    this.composer.setSize(w, h);
    this.grade.mat.uniforms.uAspect.value = w / Math.max(1, h);
  }

  render(time: number): void {
    this.grade.mat.uniforms.uTime.value = time % 10;
    this.composer.render(0.016);
    this.renderer.setRenderTarget(null);
  }

  dispose(): void {
    this.bloom.dispose();
    this.grade.dispose();
    this.composer.renderTarget1.dispose();
    this.composer.renderTarget2.dispose();
    this.composer.dispose();
  }
}
