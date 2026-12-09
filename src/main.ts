import * as THREE from 'three';
import { isNoChange } from './core/change';
import { createContext, fitToPlanet, isPresenter, sunDirFromAngle, syncEnvironment, type Ctx, type Mode, type Post, type Presenter, type System } from './core/context';
import { generatedColliders } from './core/layers';
import { Planet, tangentFrame } from './core/planet';
import { DEFAULT_SPEC, migrateSpec, type PlanetSpec } from './core/planetSpec';
import { LiveWorld } from './core/query';
import { World } from './core/world';
import type { ForestPlacement } from './systems/forest';
import type { VillageLayout } from './systems/village';
import { setAtmosphereRadius } from './sky/atmosphere';
import { mountPromptPanel, PromptPlanet } from './ui/promptPanel';
import type { PlayerSystem } from './systems/player';

// ---------------------------------------------------------------------------------------------
// URL parameters
//   (none)          play the game
//   ?cinematic=1    watch the fly-in in real time
//   ?shot=1         tool mode: nothing runs until window.__tp is told to render (see tools/shot.mjs)
//   ?only=a,b       load only these systems (file names in src/systems, without .ts)
//   ?nopost=1       skip post-processing
//   ?debug=1        log the GPU adapter
// ---------------------------------------------------------------------------------------------
const params = new URLSearchParams(location.search);
const mode: Mode = params.has('shot') ? 'shot' : params.has('cinematic') ? 'cinematic' : 'play';
const only = params.get('only')?.split(',').filter(Boolean);

/** Length of a full day in seconds of play. */
const DAY_LENGTH = 300;
/** Sun angle at time 0: late golden afternoon over the village. */
const SUN_START = 0.95;

const errors: string[] = [];
const fail = (msg: string) => {
  errors.push(msg);
  console.error('[tiny-planet]', msg);
};
window.addEventListener('error', (e) => fail(`error: ${e.message}`));
window.addEventListener('unhandledrejection', (e) => fail(`rejection: ${e.reason?.stack ?? e.reason}`));

// The page credit is for players only; keep it out of tool screenshots and the cinematic.
if (mode !== 'play') document.getElementById('credit')?.remove();

const canvas = document.getElementById('game') as HTMLCanvasElement;
/** The runtime's view of the live world (core/query.ts). Starts on the default planet; the boot commit swaps in the generated one. */
const live = new LiveWorld(new Planet(migrateSpec(DEFAULT_SPEC)));
const ctx = createContext(canvas, mode, live);
setAtmosphereRadius(ctx.planet.radius);
ctx.renderer.debug.onShaderError = (gl, program, vs, fs) => {
  const log = (s: WebGLShader) => gl.getShaderInfoLog(s) || '';
  fail(`shader error: ${gl.getProgramInfoLog(program)}\nVS: ${log(vs)}\nFS: ${log(fs)}`);
};

/**
 * A loaded system.
 *   presenter  mounted with its input layers' outputs at every commit that rebuilt one of them
 *   adapter    a plain System, created again at every commit that changed one of its module's `inputs`
 *   keep       a runtime system (`export const persistent = true`): created once, follows ctx.world itself
 */
interface Entry {
  name: string;
  order: number;
  kind: 'presenter' | 'adapter' | 'keep';
  inputs: readonly string[];
  sys: System;
  create: (ctx: Ctx) => System | Promise<System>;
}
const systems: Entry[] = [];
let post: Post | null = null;
let cinematic: { DURATION: number; applyCinematic(t: number, ctx: Ctx): void } | null = null;
/** The live world: the last committed one (null until the boot commit). */
let world: World | null = null;

function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const pr = mode === 'play' ? Math.min(window.devicePixelRatio, 2) : 1;
  ctx.renderer.setPixelRatio(pr);
  ctx.renderer.setSize(w, h, false);
  ctx.camera.aspect = w / h;
  ctx.camera.updateProjectionMatrix();
  post?.resize(w, h, pr);
  for (const s of systems) s.sys.resize?.(w, h);
}

function frame(dt: number) {
  ctx.dt = dt;
  syncEnvironment(ctx);
  for (const s of systems) s.sys.update?.(ctx);
  if (post) post.render(ctx);
  else ctx.renderer.render(ctx.scene, ctx.camera);
}

// Systems: every file in src/systems default-exports `(ctx) => System | Promise<System>`, optionally with
// `export const order = n` (lower updates first; default 0), `export const persistent = true` (a runtime
// system, never rebuilt) and `export const inputs = [...]` (what an adapted plain system depends on:
// 'planet' = any change (default), 'radius'). A system that returns a Presenter declares its own inputs.
type SystemModule = { default: (ctx: Ctx) => System | Promise<System>; order?: number; persistent?: boolean; inputs?: string[] };
const systemMods = Object.entries(import.meta.glob('./systems/*.ts'))
  .map(([path, load]) => ({ name: path.slice('./systems/'.length, -3), load: load as () => Promise<SystemModule> }))
  .filter((m) => !only || only.includes(m.name));

/** Load every system module and create its system, in load order. Presenters are not mounted yet. */
async function createSystems() {
  const loaded = await Promise.all(
    systemMods.map(async (m) => {
      try {
        const mod = await m.load();
        const sys = (await mod.default(ctx)) ?? {};
        const kind = mod.persistent ? 'keep' : isPresenter(sys) ? 'presenter' : 'adapter';
        const inputs = kind === 'presenter' ? (sys as Presenter).inputs : mod.inputs ?? ['planet'];
        ctx.systems[m.name] = sys;
        return { name: m.name, order: mod.order ?? 0, kind, inputs, sys, create: mod.default } as Entry;
      } catch (e) {
        fail(`system "${m.name}" failed to load: ${(e as Error)?.stack ?? e}`);
        return null;
      }
    }),
  );
  for (const l of loaded) if (l) systems.push(l);
  systems.sort((a, b) => a.order - b.order);
}

/** The layers the loaded presenters show (World.generate adds their upstream). */
const wantedLayers = () => [...new Set(systems.filter((s) => s.kind === 'presenter').flatMap((s) => s.inputs))];

/** What the last commit did, for tools (rebuild-bench, equivalence in the page). */
export interface CommitInfo {
  /** Per layer: built or carried, why, ms. */
  layers: World['log'];
  /** Systems mounted (presenters) or created again (adapters). */
  remounted: string[];
  /** The commit step alone (mounts, swap, runtime notifications), ms. */
  commitMs: number;
  full: false | string;
}
let lastCommit: CommitInfo | null = null;

/**
 * Step 4 of the update lifecycle (docs/implementation-plan.md, section 3.5): make `next` the live world in
 * one go, between two frames. Presenters whose inputs were rebuilt mount the new data (building the new
 * objects before letting go of the old ones); adapted plain systems whose inputs changed are created again
 * before the old ones are disposed; the runtime hears about it last, through ctx.world.onCommit. Never
 * throws: a failing system is reported and the rest of the world still commits.
 */
function commit(next: World) {
  const t0 = performance.now();
  const prev = world;
  const rebuilt = next.rebuilt;
  const changed = (input: string) =>
    !prev ||
    (input === 'planet' ? !isNoChange(next.change) : input === 'radius' ? prev.planet.radius !== next.planet.radius : rebuilt.has(input));
  const guard = (name: string, what: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      fail(`system "${name}" failed to ${what}: ${(e as Error)?.stack ?? e}`);
    }
  };

  ctx.planet = next.planet;
  fitToPlanet(ctx);
  setAtmosphereRadius(next.planet.radius);
  const remounted: string[] = [];
  const replaced: System[] = [];
  for (const s of systems) {
    // keep: runtime, follows onCommit. Adapters were created against this spec just before the boot commit.
    if (s.kind === 'keep' || (s.kind === 'adapter' && !prev) || !s.inputs.some(changed)) continue;
    remounted.push(s.name);
    if (s.kind === 'presenter') {
      const data = Object.fromEntries(s.inputs.map((id) => [id, next.get(id)]));
      guard(s.name, 'mount', () => (s.sys as Presenter).mount(ctx, data));
      continue;
    }
    // adapter: build the new system, then let go of the old one (its programs stay referenced meanwhile)
    guard(s.name, 'rebuild', () => {
      const made = s.create(ctx);
      const swap = (sys: System) => {
        replaced.push(s.sys);
        s.sys = sys ?? {};
        ctx.systems[s.name] = s.sys;
        s.sys.resize?.(window.innerWidth, window.innerHeight);
      };
      if (made instanceof Promise) made.then(swap, (e) => fail(`system "${s.name}" failed to rebuild: ${e?.stack ?? e}`));
      else swap(made);
    });
  }
  for (const old of replaced) guard('(old)', 'dispose', () => old.dispose?.());

  world = next;
  const village = next.has('villageLayout') ? next.get<VillageLayout>('villageLayout') : null;
  const forest = next.has('forestPlacement') ? next.get<ForestPlacement>('forestPlacement') : null;
  const prevPlanet = live.planet;
  live.commit(next.planet, generatedColliders(village, forest), next.change);
  prevPlanet.dispose(next.planet);
  lastCommit = { layers: next.log, remounted, commitMs: performance.now() - t0, full: next.change.full };
}

/**
 * Apply a spec: validate and generate the next world from the live one (only the layers the edit reaches
 * are built; this may throw, and then the live world is untouched), then commit it. Calls are queued
 * behind boot and behind each other, so overlapping calls run one after the other.
 */
let planetQueue: Promise<void> | null = null;
function applySpec(spec: PlanetSpec): Promise<void> {
  const run = async () => {
    commit(World.generate(spec, { prev: world, layers: wantedLayers() }));
  };
  return (planetQueue = (planetQueue ?? tp.ready).then(run, run));
}

/** Compile, while idle after boot, the shader variants a later edit may need (the first covers prompt). */
async function precompileVariants() {
  await new Promise((r) => setTimeout(r, 0));
  for (const s of systems) {
    if (s.kind !== 'presenter' || !(s.sys as Presenter).precompile) continue;
    try {
      await (s.sys as Presenter).precompile!(ctx);
    } catch (e) {
      fail(`system "${s.name}" failed to precompile: ${(e as Error)?.stack ?? e}`);
    }
  }
}

async function boot() {
  await createSystems();
  commit(World.generate(DEFAULT_SPEC, { layers: wantedLayers() }));

  if (!params.has('nopost')) {
    const postMods = import.meta.glob('./render/post.ts');
    const load = postMods['./render/post.ts'];
    if (load) {
      try {
        post = ((await load()) as { createPost(ctx: Ctx): Post }).createPost(ctx);
        ctx.sceneTarget = post.target;
      } catch (e) {
        fail(`post failed to load: ${(e as Error)?.stack ?? e}`);
      }
    }
  }
  const cineMods = import.meta.glob('./cinematic.ts');
  if (cineMods['./cinematic.ts']) {
    try {
      cinematic = (await cineMods['./cinematic.ts']()) as typeof cinematic;
    } catch (e) {
      fail(`cinematic failed to load: ${(e as Error)?.stack ?? e}`);
    }
  }

  resize();
  window.addEventListener('resize', resize);

  if (params.has('debug')) {
    const gl = ctx.renderer.getContext();
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    console.log('[gpu]', dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'unknown');
  }

  sunDirFromAngle(SUN_START, ctx.sunDir);

  if (mode === 'shot') return; // tools drive everything through __tp

  const clock = new THREE.Clock();
  ctx.renderer.setAnimationLoop(() => {
    const dt = Math.min(clock.getDelta(), 0.05);
    ctx.time += dt;
    if (mode === 'cinematic' && cinematic) cinematic.applyCinematic(ctx.time % cinematic.DURATION, ctx);
    else sunDirFromAngle(SUN_START + (ctx.time / DAY_LENGTH) * Math.PI * 2, ctx.sunDir);
    frame(dt);
  });
}

// ---------------------------------------------------------------------------------------------
// Tool API (screenshots + video capture). Everything is deterministic: a frame depends only on
// (time, sunDir, camera).
// ---------------------------------------------------------------------------------------------
const _e = new THREE.Vector3();
const _n = new THREE.Vector3();
const tp = {
  ctx,
  errors,
  ready: null as unknown as Promise<void>,
  get duration() {
    return cinematic?.DURATION ?? 0;
  },
  setTime(t: number) {
    ctx.time = t;
  },
  setSunAngle(a: number) {
    sunDirFromAngle(a, ctx.sunDir);
  },
  setSunDir(x: number, y: number, z: number) {
    ctx.sunDir.set(x, y, z).normalize();
  },
  /** Free camera: world position and look-at target. Up is the local "away from the planet". */
  setCamera(px: number, py: number, pz: number, tx: number, ty: number, tz: number, fov = 55) {
    const cam = ctx.camera;
    cam.position.set(px, py, pz);
    cam.up.copy(cam.position).normalize();
    const view = new THREE.Vector3(tx - px, ty - py, tz - pz).normalize();
    if (Math.abs(view.dot(cam.up)) > 0.995) cam.up.set(0, 1, 0);
    cam.lookAt(tx, ty, tz);
    cam.fov = fov;
    cam.updateProjectionMatrix();
  },
  /**
   * Stand on the planet: unit-ish direction (dx,dy,dz), eye `height` above the terrain (or the sea),
   * heading `yawDeg` clockwise from north, `pitchDeg` up (+) / down (-).
   */
  setGroundView(dx: number, dy: number, dz: number, height = 1.7, yawDeg = 0, pitchDeg = 0, fov = 55) {
    const dir = new THREE.Vector3(dx, dy, dz).normalize();
    const cam = ctx.camera;
    cam.position.copy(dir).multiplyScalar(ctx.planet.radius + Math.max(ctx.planet.heightAt(dir), 0) + height);
    tangentFrame(dir, _e, _n);
    const yaw = THREE.MathUtils.degToRad(yawDeg);
    const pitch = THREE.MathUtils.degToRad(pitchDeg);
    const fwd = _n.multiplyScalar(Math.cos(yaw)).addScaledVector(_e, Math.sin(yaw));
    const look = fwd.multiplyScalar(Math.cos(pitch)).addScaledVector(dir, Math.sin(pitch));
    cam.up.copy(dir);
    cam.lookAt(cam.position.clone().add(look));
    cam.fov = fov;
    cam.updateProjectionMatrix();
  },
  /** Render one frame with the current camera/time/sun. */
  render(dt = 1 / 60) {
    frame(dt);
  },
  /** Render cinematic frame at time t (seconds). Returns false if there is no cinematic. */
  cinematicFrame(t: number, dt = 1 / 60) {
    if (!cinematic) return false;
    ctx.time = t;
    cinematic.applyCinematic(t, ctx);
    frame(dt);
    return true;
  },
  /** A copy of the default planet's spec, to start your own from. */
  defaultSpec(): PlanetSpec {
    return structuredClone(DEFAULT_SPEC);
  },
  /** Apply a spec: generate the next world from the live one and commit it (see applySpec). Resolves once it is live. */
  setPlanet: applySpec,
  /** The live World (spec, planet, layer outputs). */
  get world() {
    return world;
  },
  /** What the last commit built, carried and remounted. */
  get lastCommit() {
    return lastCommit;
  },
  /** Resolves when the idle work after boot is done (shader variants precompiled). */
  idle: null as unknown as Promise<void>,
  /** Prompt -> Planet (dev server only): ask Claude to change the world, as the in-game panel does. */
  prompt: (text: string) => {
    promptPlanet.aim(); // "here" = whatever the camera's centre points at, as in the game
    return promptPlanet.submit(text);
  },
  /** Revert the last Prompt -> Planet change. */
  undo: () => promptPlanet.undo(),
  info() {
    const i = ctx.renderer.info;
    return { calls: i.render.calls, triangles: i.render.triangles, programs: i.programs?.length ?? 0, geometries: i.memory.geometries, textures: i.memory.textures };
  },
};
const promptPlanet = new PromptPlanet(ctx, applySpec);
tp.ready = boot().then(() => {
  if (mode === 'play') mountPromptPanel(promptPlanet, { chat: (on) => (ctx.systems.player as PlayerSystem | undefined)?.chat?.(on) });
});
tp.idle = tp.ready.then(precompileVariants);
(window as unknown as { __tp: typeof tp }).__tp = tp;
export type ToolApi = typeof tp;
