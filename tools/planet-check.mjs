// PlanetSpec checks: determinism of the default planet, other specs, and rebuild leaks.
//
//   node tools/planet-check.mjs            node part only (no GPU): default heights hash + bake times
//   node tools/planet-check.mjs --gpu      also in the browser: build every example spec, screenshot it,
//                                          rebuild 10x and watch renderer.info.memory
//
// Screenshots go to shots/planet-<name>-<n>.png.
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { withSrc } from './lib/ssr.mjs';

/** sha256 of the DEFAULT_SPEC height grid as baked before PlanetSpec existed (commit 060f57c). */
const DEFAULT_HEIGHTS_SHA256 = '3b4673d9173eebf375fd191092a33a56dd8a534eeb88d9b4a7e6ad7c379f08b6';

/** Example specs, each a patch on top of DEFAULT_SPEC. */
const EXAMPLES = {
  seed42: (d) => ({ ...d, seed: 42, continents: { kind: 'random', count: 8, minRadius: 0.15, maxRadius: 0.5 } }),
  r40: (d) => ({ ...d, radius: 40, gridN: 128 }),
  r120: (d) => ({ ...d, radius: 120, gridN: 384 }),
  covers: (d) => ({
    ...d,
    climate: { temperature: -0.5, moisture: 0.4 },
    regions: [
      { label: 'peak', dir: [-0.82, 0.22, 0.52], radius: 26, raise: 11, biome: 'snow' },
      { label: 'desert', dir: [0.78, 0.32, 0.54], radius: 30, biome: 'desert' },
      { label: 'lake', dir: [-0.2, -0.05, 0.98], radius: 9, raise: -6 },
    ],
  }),
  noVillageLighthouse: (d) => {
    const { village: _v, lighthouse: _l, ...features } = d.features;
    return { ...d, features };
  },
};

const sha = (a) => crypto.createHash('sha256').update(Buffer.from(a.buffer, a.byteOffset, a.byteLength)).digest('hex');
const stats = (h) => {
  let min = Infinity, max = -Infinity, land = 0;
  for (const x of h) {
    if (x < min) min = x;
    if (x > max) max = x;
    if (x > 0) land++;
  }
  return { min: +min.toFixed(2), max: +max.toFixed(2), landPct: +((100 * land) / h.length).toFixed(1) };
};

let failed = false;
const specs = {};
await withSrc(async (load) => {
  const { Planet } = await load('/src/core/planet.ts');
  const { DEFAULT_SPEC } = await load('/src/core/planetSpec.ts');
  const p = new Planet(DEFAULT_SPEC);
  const hash = sha(p.grid.heights);
  const ok = hash === DEFAULT_HEIGHTS_SHA256;
  if (!ok) failed = true;
  console.log(`[default] heights ${ok ? 'bit-identical' : 'CHANGED'} (${hash.slice(0, 12)}), bake ${p.grid.ms.toFixed(0)} ms, ${JSON.stringify(stats(p.grid.heights))}`);
  for (const [name, make] of Object.entries(EXAMPLES)) {
    const spec = make(structuredClone(DEFAULT_SPEC));
    specs[name] = spec;
    const q = new Planet(spec);
    const g = q.grid;
    console.log(`[${name}] R=${spec.radius} gridN=${spec.gridN}: bake ${g.ms.toFixed(0)} ms (${g.heights.length} samples), ${JSON.stringify(stats(g.heights))}`);
  }
  specs.default = structuredClone(DEFAULT_SPEC);
});

if (process.argv.includes('--gpu')) {
  const { openApp, ROOT } = await import('./browser.mjs');
  const app = await openApp({ query: 'shot=1' });
  const { page } = app;
  const outDir = path.join(ROOT, 'shots');
  fs.mkdirSync(outDir, { recursive: true });
  const snap = async (name) => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    const file = path.join(outDir, `planet-${name}.png`);
    await page.locator('#game').screenshot({ path: file });
    return file;
  };
  // fixed time / sun; view 0: space, scaled with the radius; view 1: on the ground at the spawn point
  const render = (spec, i) =>
    page.evaluate(
      ({ spec, i }) => {
        const tp = window.__tp;
        const k = spec.radius / 60;
        tp.setTime(3);
        tp.setSunAngle(0.95);
        if (i === 0) tp.setCamera(0, 40 * k, 190 * k, 0, 0, 0);
        else {
          const [x, y, z] = spec.features.spawn.dir;
          tp.setGroundView(x, y, z, 1.7, 0, 2);
        }
        tp.render();
        tp.render();
        return tp.info();
      },
      { spec, i },
    );

  const mem = () => page.evaluate(() => window.__tp.info());
  await page.evaluate(() => window.__tp.render());
  const before = await mem();
  console.log(`[gpu] default after load: ${JSON.stringify(before)}`);

  for (const name of ['seed42', 'r40', 'r120', 'covers', 'noVillageLighthouse', 'default']) {
    const spec = specs[name];
    const t0 = Date.now();
    await page.evaluate((spec) => window.__tp.setPlanet(spec), spec);
    const ms = Date.now() - t0;
    const shots = [];
    let info;
    for (let i = 0; i < 2; i++) {
      info = await render(spec, i);
      shots.push(path.basename(await snap(`${name}-${i}`)));
    }
    const errs = await page.evaluate(() => window.__tp.errors.slice());
    if (errs.length) failed = true;
    console.log(`[gpu] ${name}: rebuilt in ${ms} ms, errors ${errs.length}, ${JSON.stringify(info)} -> ${shots.join(', ')}`);
    if (errs.length) console.log(errs.join('\n---\n'));
  }

  // leak check: 10 rebuilds alternating with another planet, ending on the default one
  const series = [];
  for (let i = 0; i < 10; i++) {
    const spec = i % 2 ? specs.default : i % 4 ? specs.covers : specs.seed42;
    await page.evaluate((spec) => window.__tp.setPlanet(spec), spec);
    await render(spec, 0);
    series.push(await mem());
  }
  const after = series[series.length - 1];
  const flat = after.geometries === before.geometries && after.textures === before.textures;
  if (!flat) failed = true;
  console.log(`[gpu] 10 rebuilds: geometries ${series.map((s) => s.geometries).join(' ')} | textures ${series.map((s) => s.textures).join(' ')} | programs ${series.map((s) => s.programs).join(' ')}`);
  console.log(`[gpu] memory back on default: ${flat ? 'flat' : 'LEAK'} (geometries ${before.geometries} -> ${after.geometries}, textures ${before.textures} -> ${after.textures})`);
  await app.checkErrors();
  await app.close(failed ? 1 : 0);
}
process.exit(failed ? 1 : 0);
