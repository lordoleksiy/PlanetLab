import * as THREE from 'three';
import { MAX_GLOWS, planetUniforms } from './lighting';
import type { Planet } from './planet';
import type { WorldQuery } from './query';

export type Mode = 'play' | 'shot' | 'cinematic';

export interface System {
  /** Called once per frame before rendering. Read ctx.time / ctx.dt / ctx.sunDir. */
  update?(ctx: Ctx): void;
  resize?(w: number, h: number): void;
  /** Remove everything the system added (scene objects, GPU resources, listeners). */
  dispose?(): void;
}

/**
 * A system that shows generated data (docs/implementation-plan.md, section 3.3). It owns its THREE objects
 * and materials and never generates anything itself: `mount` gets the outputs of the layers named in
 * `inputs` (core/layers.ts) and is called again, on the same presenter, whenever one of them was rebuilt.
 * A remount builds the new objects before it lets go of the old ones and keeps its materials, so the
 * shader programs stay referenced and an edit compiles nothing.
 *
 * A plain System module (default export `(ctx) => System`) is adapted by main.ts: it is created again on
 * every edit that reaches its module's `inputs` (default: any change of the planet).
 */
export interface Presenter<In = Record<string, unknown>> extends System {
  readonly inputs: readonly string[];
  mount(ctx: Ctx, data: In): void;
  /** Compile shader variants a later edit may switch to, while the game idles after boot (optional). */
  precompile?(ctx: Ctx): Promise<void>;
}

export const isPresenter = (s: System): s is Presenter => typeof (s as Presenter).mount === 'function' && Array.isArray((s as Presenter).inputs);

export interface Post {
  /** Where the scene itself is drawn (programs depend on the target: tone mapping, colour space). */
  readonly target: THREE.WebGLRenderTarget | null;
  /** Render the frame (replaces renderer.render(scene, camera)). */
  render(ctx: Ctx): void;
  /** w,h in CSS pixels; pixelRatio is the renderer's. */
  resize(w: number, h: number, pixelRatio: number): void;
}

export interface Ctx {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  canvas: HTMLCanvasElement;
  /** The planet being shown (the live World's). Replaced at every commit; same object as world.planet. */
  planet: Planet;
  /** The only read API for runtime code (the player): planet, generated colliders, commit notifications. */
  world: WorldQuery;
  /** The one real light: a shadow-casting DirectionalLight that follows ctx.sunDir. White; colour comes from the planet shader. */
  sun: THREE.DirectionalLight;
  /** World time in seconds. Drives ALL animation, so a frame is a pure function of (time, sunDir, camera). */
  time: number;
  /** Seconds since the previous frame (fixed 1/60 during capture). */
  dt: number;
  /** Unit vector toward the sun. Written by the day/night clock or by the cinematic. Treat as read-only. */
  sunDir: THREE.Vector3;
  /**
   * play      = interactive, the player system owns the camera.
   * shot      = a tool drives camera/time through window.__tp (no input, no UI).
   * cinematic = src/cinematic.ts drives camera + sun (no input, no UI).
   */
  mode: Mode;
  /** Same objects as planetUniforms (uTime, uSunDir, glows). */
  uniforms: typeof planetUniforms;
  /** Add a warm night-time light pool on nearby surfaces (max 12). Returns its slot. */
  registerGlow(position: THREE.Vector3, radius: number, color: THREE.ColorRepresentation, intensity?: number): number;
  /** Free every glow slot (the village presenter, before it registers its own again). */
  clearGlows(): void;
  /** The render target the scene is drawn into (post's), or null for the canvas. Set by main.ts. */
  sceneTarget: THREE.WebGLRenderTarget | null;
  /**
   * Compile the shader programs `object` needs against the live scene's lights and the scene target, without
   * adding it to the scene (KHR_parallel_shader_compile where available). Resolves when they are ready.
   */
  precompile(object: THREE.Object3D): Promise<void>;
  /** Systems by file name (e.g. ctx.systems.player), filled in as they load. For tools and the cinematic, never for generation. */
  systems: Record<string, System>;
}

/** Direction of the sun for a day-cycle angle (radians). The sun circles the planet's tilted equator. */
export function sunDirFromAngle(angle: number, out = new THREE.Vector3()): THREE.Vector3 {
  return out.set(Math.sin(angle), 0.18 * Math.cos(angle + 0.6), Math.cos(angle)).normalize();
}

export function createContext(canvas: HTMLCanvasElement, mode: Mode, world: WorldQuery): Ctx {
  const planet = world.planet;
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: mode !== 'play', // lets tools read the canvas back
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = true;
  // three r18x removed PCFSoftShadowMap and switches to PCF at the first shadow render; say PCF up front, or
  // programs compiled before that frame (the idle precompile) carry a different shadow type in their key
  renderer.shadowMap.type = THREE.PCFShadowMap;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x05070d);

  const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.15, 3000);
  camera.position.set(0, 40, 190);
  camera.lookAt(0, 0, 0);

  const sun = new THREE.DirectionalLight(0xffffff, 2.7);
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.06;
  sun.shadow.radius = 2.5;
  scene.add(sun);
  scene.add(sun.target);

  let glowCount = 0;
  const ctx: Ctx = {
    renderer,
    scene,
    camera,
    canvas,
    planet,
    world,
    sun,
    time: 0,
    dt: 1 / 60,
    sunDir: planetUniforms.uSunDir.value,
    mode,
    uniforms: planetUniforms,
    systems: {},
    registerGlow(position, radius, color, intensity = 1) {
      if (glowCount >= MAX_GLOWS) {
        console.warn('[tiny-planet] out of glow slots');
        return -1;
      }
      const i = glowCount++;
      planetUniforms.uGlowPos.value[i].set(position.x, position.y, position.z, radius);
      planetUniforms.uGlowCol.value[i].set(color).multiplyScalar(intensity);
      return i;
    },
    sceneTarget: null,
    precompile(object) {
      const prev = renderer.getRenderTarget();
      renderer.setRenderTarget(ctx.sceneTarget); // compile() reads the current target's tone mapping / colour space
      const ready = renderer.compileAsync(object, camera, scene);
      renderer.setRenderTarget(prev);
      return ready.then(() => undefined);
    },
    clearGlows() {
      glowCount = 0;
      for (const p of planetUniforms.uGlowPos.value) p.set(0, 0, 0, 0);
      for (const c of planetUniforms.uGlowCol.value) c.setRGB(0, 0, 0);
    },
  };
  fitToPlanet(ctx);
  return ctx;
}

/** Distance of the shadow-casting sun from the planet centre. */
const sunDistance = (planet: Planet) => planet.radius + 160;

/** Size the camera's far plane and the sun's shadow frustum to ctx.planet. Call after the planet changes. */
export function fitToPlanet(ctx: Ctx): void {
  const R = ctx.planet.radius;
  ctx.camera.far = 3000 * (R / 60);
  ctx.camera.updateProjectionMatrix();
  // laterally: the planet plus its highest ground; in depth: from the sun through the whole planet
  const ext = R + Math.max(14, ctx.planet.grid.maxHeight + 4);
  const sc = ctx.sun.shadow.camera;
  sc.left = -ext;
  sc.right = ext;
  sc.top = ext;
  sc.bottom = -ext;
  sc.near = 10;
  sc.far = 2 * sunDistance(ctx.planet) - 20;
  sc.updateProjectionMatrix();
}

/** Push ctx.time / ctx.sunDir into the uniforms and the shadow light. Call once per frame before systems update. */
export function syncEnvironment(ctx: Ctx): void {
  ctx.uniforms.uTime.value = ctx.time;
  ctx.sunDir.normalize();
  ctx.sun.position.copy(ctx.sunDir).multiplyScalar(sunDistance(ctx.planet));
  ctx.sun.target.position.set(0, 0, 0);
  ctx.sun.target.updateMatrixWorld();
}

/**
 * Take objects out of the scene and free their geometries, materials (incl. custom depth materials) and
 * instance buffers. Textures are not touched: whoever created a texture disposes it.
 */
export function disposeObjects(...objects: THREE.Object3D[]): void {
  for (const root of objects) {
    root.removeFromParent();
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
      const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : [];
      for (const mat of [...mats, m.customDepthMaterial, m.customDistanceMaterial]) mat?.dispose();
      if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose();
    });
  }
}

/**
 * Take objects out of the scene and free their geometries (and instance buffers), but not their materials:
 * for presenters that keep their materials across remounts.
 */
export function releaseObjects(...objects: THREE.Object3D[]): void {
  for (const root of objects) {
    root.removeFromParent();
    root.traverse((o) => {
      (o as THREE.Mesh).geometry?.dispose();
      if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose();
    });
  }
}
