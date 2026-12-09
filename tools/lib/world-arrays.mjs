// The generated world arrays of one PlanetSpec, collected the same way in Node and in Chromium.
// world-check.mjs imports this file in Node (src modules through vite's SSR loader) and in the app page
// (src modules through vite's dev server), so both environments run this exact code on the same specs.
//
//   const { arrays, ms } = await worldArrays(load, spec);   // load(id): '/src/...' -> module
//   const specs = checkSpecs(DEFAULT_SPEC);                  // the specs world-check covers, by name
//
// `arrays` maps a stable key to the typed array the game uploads (or, for colliders, its Float64Array
// form). Hashing is left to the caller (node:crypto / crypto.subtle).
import * as THREE from 'three';
import { EXAMPLES } from './specs.mjs';

/** DEFAULT + the planet-check examples, in a fixed order. */
export function checkSpecs(DEFAULT_SPEC) {
  const specs = { default: structuredClone(DEFAULT_SPEC) };
  for (const [name, make] of Object.entries(EXAMPLES)) specs[name] = make(structuredClone(DEFAULT_SPEC));
  return specs;
}

/** Colliders as a Float64Array of x, y, z, r (they are JS numbers in the game). */
const colliderArray = (list) => Float64Array.from(list.flatMap((c) => [c.x, c.y, c.z, c.r]));

export async function worldArrays(load, spec) {
  const { Planet } = await load('/src/core/planet.ts');
  const { buildTerrainArrays } = await load('/src/systems/terrain.ts');
  const { buildOceanGeometry } = await load('/src/systems/ocean.ts');
  const { place } = await load('/src/systems/grass.ts');
  const { placeAll } = await load('/src/systems/forest.ts');
  const { default: createVillage } = await load('/src/systems/village.ts');

  const out = {};
  const ms = {};
  const time = (key, fn) => {
    const t = performance.now();
    const r = fn();
    ms[key] = Math.round(performance.now() - t);
    return r;
  };
  const planet = time('planet', () => new Planet(spec));
  out['grid.heights'] = planet.grid.heights;

  const t = time('terrain', () => buildTerrainArrays(planet));
  out['terrain.position'] = t.pos;
  out['terrain.normal'] = t.nrm;
  out['terrain.aBiome'] = t.biome;
  out['terrain.aExtra'] = t.extra;
  if (t.cover) out['terrain.aCover'] = t.cover;
  out['terrain.index'] = t.idx;
  out['terrain.casterIndex'] = t.cidx.slice(0, t.nc);

  const ocean = time('ocean', () => buildOceanGeometry(planet));
  out['ocean.index'] = ocean.index.array;
  ocean.dispose();

  const g = time('grass', () => place(planet));
  out['grass.hero.pos'] = g.hero.pos.subarray(0, g.hero.count * 4);
  out['grass.hero.bio'] = g.hero.bio.subarray(0, g.hero.count * 4);
  out['grass.carpet.pos'] = g.carpet.pos.subarray(0, g.carpet.count * 4);
  out['grass.carpet.bio'] = g.carpet.bio.subarray(0, g.carpet.count * 4);
  out['grass.flowers.pos'] = g.flowers.pos.subarray(0, g.flowers.count * 4);
  out['grass.flowers.data'] = g.flowers.data.subarray(0, g.flowers.count * 4);

  // the village on a context that has only what createVillage touches while building
  const scene = new THREE.Scene();
  const village = time('village', () => createVillage({ planet, scene, registerGlow: () => 0 }));
  const colliders = village.getColliders();
  out['village.colliders'] = colliderArray(colliders);
  let m = 0;
  scene.traverse((o) => {
    if (!o.isMesh) return;
    const key = `village.mesh${m++}${o.name ? `(${o.name})` : ''}`;
    for (const [name, a] of Object.entries(o.geometry.attributes)) out[`${key}.${name}`] = a.array;
    if (o.geometry.index) out[`${key}.index`] = o.geometry.index.array;
  });

  // forest: same colliders as in the game (createForest takes a copy of the village's list)
  const f = time('forest', () => placeAll(planet, colliders.slice()));
  const mx = new THREE.Matrix4();
  const forestSets = { ...Object.fromEntries(f.trees.map((l, i) => [`pines${i}`, l])), bushes: f.bushes, rocks: f.rocks };
  for (const [name, list] of Object.entries(forestSets)) {
    const mat = new Float32Array(list.length * 16);
    const col = new Float32Array(list.length * 3);
    list.forEach((it, i) => {
      mx.compose(it.pos, it.quat, it.scale).toArray(mat, i * 16);
      it.color.toArray(col, i * 3);
    });
    out[`forest.${name}.matrix`] = mat;
    out[`forest.${name}.color`] = col;
  }

  // copy what is about to be disposed or reused, then free the world
  const arrays = Object.fromEntries(Object.entries(out).map(([k, a]) => [k, a.slice()]));
  village.dispose();
  planet.dispose();
  return { arrays, ms };
}

/**
 * Compare hash entries ({ key: { sha256, n, type } }) with the golden ones, per spec.
 * Returns the report lines and the number of differences (missing specs count as one).
 */
export function compareHashes(result, golden) {
  const lines = [];
  let changed = 0;
  for (const [name, arrays] of Object.entries(result)) {
    const want = golden[name];
    if (!want) {
      lines.push(`[${name}] not in the golden file`);
      changed++;
      continue;
    }
    const keys = new Set([...Object.keys(want), ...Object.keys(arrays)]);
    const diffs = [];
    for (const k of keys) {
      const a = arrays[k], b = want[k];
      if (!a) diffs.push(`${k}: missing (golden n=${b.n})`);
      else if (!b) diffs.push(`${k}: new (n=${a.n})`);
      else if (a.sha256 !== b.sha256 || a.n !== b.n || a.type !== b.type)
        diffs.push(`${k}: ${b.type}[${b.n}] ${b.sha256.slice(0, 12)} -> ${a.type}[${a.n}] ${a.sha256.slice(0, 12)}`);
    }
    changed += diffs.length;
    lines.push(`[${name}] ${diffs.length ? `${diffs.length} CHANGED` : `all ${keys.size} identical`}`);
    for (const d of diffs) lines.push(`  ${d}`);
  }
  return { lines, changed };
}
