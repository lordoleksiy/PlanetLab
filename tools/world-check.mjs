// Golden hashes of every generated world array: no GPU needed.
//
//   node tools/world-check.mjs            build DEFAULT + the planet-check examples in Node, compare every
//                                         array's sha256 with tools/golden/world-hashes.json; exit 1 on any
//                                         change
//   node tools/world-check.mjs --browser  the same builds and the same comparison, run inside the app page in
//                                         headless Chromium (tools/browser.mjs): Node and Chromium must
//                                         produce the same bytes
//   node tools/world-check.mjs --update   write the current (Node) hashes to tools/golden/world-hashes.json
//   node tools/world-check.mjs --only default,covers   just these specs
//
// The arrays are the ones the systems upload: grid heights; terrain attributes and indices; ocean index;
// grass hero / carpet / flower instances; forest instance matrices and colours; village geometry and
// colliders. They come from the same builders the systems call (grass place(), forest placeAll(),
// buildTerrainArrays(), buildOceanGeometry(), createVillage() on a scene-only context), collected by
// tools/lib/world-arrays.mjs in both environments, so a hash change here is an output change in the game.
// Never --update to make a difference go away: find out first which change caused it.
//
// The golden hashes belong to one JS engine: Node 20.19 (V8 11.3), the version CI pins. V8's Math.exp,
// tan, pow, sin, cos, acos, log... differ in the last bit between V8 versions (3-24% of inputs between
// Node 20 and Chromium 158; sqrt and hypot agree), and the generators use them. Most of it disappears in
// the float32 outputs, not all: in Chromium 158 one DEFAULT grid sample (of 252 150) is 2e-4 off, so
// --browser reports grid.heights and the terrain arrays built from it (docs/phase0-audit.md).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib/root.mjs';
import { withSrc } from './lib/ssr.mjs';
import { checkSpecs, compareHashes, worldArrays } from './lib/world-arrays.mjs';

const GOLDEN = path.join(ROOT, 'tools', 'golden', 'world-hashes.json');
const args = process.argv.slice(2);
const update = args.includes('--update');
const browser = args.includes('--browser');
const onlyArg = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
if (update && browser) {
  console.log('--update writes the Node hashes only; it cannot be combined with --browser');
  process.exit(1);
}

const sha = (a) => crypto.createHash('sha256').update(Buffer.from(a.buffer, a.byteOffset, a.byteLength)).digest('hex');
/** One entry: hash + element count + type, so a diff shows what kind of change it was. */
const entry = (a) => ({ sha256: sha(a), n: a.length, type: a.constructor.name });

const result = {};
let app = null;
console.log(`node ${process.versions.node}, v8 ${process.versions.v8}`);
if (browser) {
  // inside the app page: src modules from vite's dev server, hashes from crypto.subtle
  const { openApp } = await import('./browser.mjs');
  app = await openApp({ query: 'shot=1' });
  const { page } = app;
  console.log(`chromium: ${await page.evaluate(() => navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0])}`);
  const names = await page.evaluate(async () => {
    const { checkSpecs } = await import('/tools/lib/world-arrays.mjs');
    const { DEFAULT_SPEC } = await import('/src/core/planetSpec.ts');
    return Object.keys(checkSpecs(DEFAULT_SPEC));
  });
  for (const name of names) {
    if (onlyArg && !onlyArg.includes(name)) continue;
    const { arrays, ms } = await page.evaluate(async (name) => {
      const { checkSpecs, worldArrays } = await import('/tools/lib/world-arrays.mjs');
      const { DEFAULT_SPEC } = await import('/src/core/planetSpec.ts');
      const spec = checkSpecs(DEFAULT_SPEC)[name];
      const { arrays, ms } = await worldArrays((id) => import(id), spec);
      const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
      const out = {};
      for (const [k, a] of Object.entries(arrays)) {
        const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
        out[k] = { sha256: hex(await crypto.subtle.digest('SHA-256', bytes)), n: a.length, type: a.constructor.name };
      }
      return { arrays: out, ms };
    }, name);
    result[name] = arrays;
    console.log(`[${name}] chromium: ${Object.keys(arrays).length} arrays, ms ${JSON.stringify(ms)}`);
  }
  await app.checkErrors();
} else {
  // the systems read ?debug / ?only from location.search and publish stats on window
  globalThis.location ??= { search: '' };
  globalThis.window ??= globalThis;
  await withSrc(async (load) => {
    const { DEFAULT_SPEC } = await load('/src/core/planetSpec.ts');
    for (const [name, spec] of Object.entries(checkSpecs(DEFAULT_SPEC))) {
      if (onlyArg && !onlyArg.includes(name)) continue;
      const { arrays, ms } = await worldArrays(load, spec);
      result[name] = Object.fromEntries(Object.entries(arrays).map(([k, a]) => [k, entry(a)]));
      console.log(`[${name}] node: ${Object.keys(arrays).length} arrays, ms ${JSON.stringify(ms)}`);
    }
  });
}

const finish = (code) => (app ? app.close(code) : process.exit(code));

if (update) {
  const prev = fs.existsSync(GOLDEN) ? JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) : {};
  const next = { ...prev.specs, ...result };
  fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
  fs.writeFileSync(GOLDEN, `${JSON.stringify({ generators: 'legacy-1', specs: next }, null, 1)}\n`);
  console.log(`wrote ${path.relative(ROOT, GOLDEN)} (${Object.keys(next).length} specs)`);
  await finish(0);
}

if (!fs.existsSync(GOLDEN)) {
  console.log(`no ${path.relative(ROOT, GOLDEN)}: run with --update first`);
  await finish(1);
}
const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')).specs;
const { lines, changed } = compareHashes(result, golden);
console.log(lines.join('\n'));
console.log(`${browser ? 'chromium' : 'node'}: ${changed ? `${changed} difference(s) from the golden hashes` : 'identical to the golden hashes'}`);
if (changed && browser)
  console.log('known cause for grid.heights / terrain.* differences: V8 Math differs between engine versions (see the header of this file)');
await finish(changed ? 1 : 0);
