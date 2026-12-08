// Golden hashes of every generated world array, in plain Node (no GPU, no browser).
//
//   node tools/world-check.mjs            build DEFAULT + the planet-check examples, compare every array's
//                                         sha256 with tools/golden/world-hashes.json; exit 1 on any change
//   node tools/world-check.mjs --update   write the current hashes to tools/golden/world-hashes.json
//   node tools/world-check.mjs --only default,covers   just these specs
//
// The arrays are the ones the systems upload: grid heights; terrain attributes and indices; ocean index;
// grass hero / carpet / flower instances; forest instance matrices and colours; village geometry and
// colliders. They come from the same builders the systems call (grass place(), forest placeAll(),
// buildTerrainArrays(), buildOceanGeometry(), createVillage() on a scene-only context), so a hash change
// here is an output change in the game.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { ROOT } from './lib/root.mjs';
import { withSrc } from './lib/ssr.mjs';
import { EXAMPLES } from './lib/specs.mjs';

const GOLDEN = path.join(ROOT, 'tools', 'golden', 'world-hashes.json');
const args = process.argv.slice(2);
const update = args.includes('--update');
const onlyArg = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;

// the systems read ?debug / ?only from location.search and publish stats on window
globalThis.location ??= { search: '' };
globalThis.window ??= globalThis;

const sha = (a) => crypto.createHash('sha256').update(Buffer.from(a.buffer, a.byteOffset, a.byteLength)).digest('hex');
/** One entry: hash + element count + type, so a diff shows what kind of change it was. */
const entry = (a) => ({ sha256: sha(a), n: a.length, type: a.constructor.name });

/** Colliders as a Float64Array of x, y, z, r (they are JS numbers in the game). */
const colliderArray = (list) => Float64Array.from(list.flatMap((c) => [c.x, c.y, c.z, c.r]));

async function worldArrays(load, spec) {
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
  out['grid.heights'] = entry(planet.grid.heights);

  const t = time('terrain', () => buildTerrainArrays(planet));
  out['terrain.position'] = entry(t.pos);
  out['terrain.normal'] = entry(t.nrm);
  out['terrain.aBiome'] = entry(t.biome);
  out['terrain.aExtra'] = entry(t.extra);
  if (t.cover) out['terrain.aCover'] = entry(t.cover);
  out['terrain.index'] = entry(t.idx);
  out['terrain.casterIndex'] = entry(t.cidx.slice(0, t.nc));

  const ocean = time('ocean', () => buildOceanGeometry(planet));
  out['ocean.index'] = entry(ocean.index.array);
  ocean.dispose();

  const g = time('grass', () => place(planet));
  out['grass.hero.pos'] = entry(g.hero.pos.subarray(0, g.hero.count * 4));
  out['grass.hero.bio'] = entry(g.hero.bio.subarray(0, g.hero.count * 4));
  out['grass.carpet.pos'] = entry(g.carpet.pos.subarray(0, g.carpet.count * 4));
  out['grass.carpet.bio'] = entry(g.carpet.bio.subarray(0, g.carpet.count * 4));
  out['grass.flowers.pos'] = entry(g.flowers.pos.subarray(0, g.flowers.count * 4));
  out['grass.flowers.data'] = entry(g.flowers.data.subarray(0, g.flowers.count * 4));

  // the village on a context that has only what createVillage touches while building
  const scene = new THREE.Scene();
  const village = time('village', () =>
    createVillage({ planet, scene, registerGlow: () => 0 }),
  );
  const colliders = village.getColliders();
  out['village.colliders'] = entry(colliderArray(colliders));
  let m = 0;
  scene.traverse((o) => {
    if (!o.isMesh) return;
    const key = `village.mesh${m++}${o.name ? `(${o.name})` : ''}`;
    for (const [name, a] of Object.entries(o.geometry.attributes)) out[`${key}.${name}`] = entry(a.array);
    if (o.geometry.index) out[`${key}.index`] = entry(o.geometry.index.array);
  });
  village.dispose();

  // forest: same colliders as in the game (createForest takes a copy of the village's list)
  const f = time('forest', () => placeAll(planet, colliders.slice()));
  const instances = (list) => {
    const mat = new Float32Array(list.length * 16);
    const col = new Float32Array(list.length * 3);
    const mx = new THREE.Matrix4();
    list.forEach((it, i) => {
      mx.compose(it.pos, it.quat, it.scale).toArray(mat, i * 16);
      it.color.toArray(col, i * 3);
    });
    return { mat, col };
  };
  const forestSets = { ...Object.fromEntries(f.trees.map((l, i) => [`pines${i}`, l])), bushes: f.bushes, rocks: f.rocks };
  for (const [name, list] of Object.entries(forestSets)) {
    const { mat, col } = instances(list);
    out[`forest.${name}.matrix`] = entry(mat);
    out[`forest.${name}.color`] = entry(col);
  }

  planet.dispose();
  return { arrays: out, ms };
}

const result = {};
await withSrc(async (load) => {
  const { DEFAULT_SPEC } = await load('/src/core/planetSpec.ts');
  const specs = { default: structuredClone(DEFAULT_SPEC) };
  for (const [name, make] of Object.entries(EXAMPLES)) specs[name] = make(structuredClone(DEFAULT_SPEC));
  for (const [name, spec] of Object.entries(specs)) {
    if (onlyArg && !onlyArg.includes(name)) continue;
    const { arrays, ms } = await worldArrays(load, spec);
    result[name] = arrays;
    console.log(`[${name}] ${Object.keys(arrays).length} arrays, ms ${JSON.stringify(ms)}`);
  }
});

if (update) {
  const prev = fs.existsSync(GOLDEN) ? JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) : {};
  const next = { ...prev.specs, ...result };
  fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
  fs.writeFileSync(GOLDEN, `${JSON.stringify({ generators: 'legacy-1', specs: next }, null, 1)}\n`);
  console.log(`wrote ${path.relative(ROOT, GOLDEN)} (${Object.keys(next).length} specs)`);
  process.exit(0);
}

if (!fs.existsSync(GOLDEN)) {
  console.log(`no ${path.relative(ROOT, GOLDEN)}: run with --update first`);
  process.exit(1);
}
const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')).specs;
let changed = 0;
for (const [name, arrays] of Object.entries(result)) {
  const want = golden[name];
  if (!want) {
    console.log(`[${name}] not in the golden file`);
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
  console.log(`[${name}] ${diffs.length ? `${diffs.length} CHANGED` : `all ${keys.size} identical`}`);
  for (const d of diffs) console.log(`  ${d}`);
}
process.exit(changed ? 1 : 0);
