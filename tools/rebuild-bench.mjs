// What a world rebuild costs, in the real app on the GPU: the baseline every phase of
// docs/implementation-plan.md is measured against (section 8).
//
//   node tools/rebuild-bench.mjs                    5 reps of every edit in tools/lib/edits.mjs
//   node tools/rebuild-bench.mjs --reps 5 --only raiseSmall,climateOnly
//   node tools/rebuild-bench.mjs --out shots/bench.json
//   node tools/rebuild-bench.mjs --quick --only raiseSmall,climateOnly    a targeted run, a few minutes
//
// The full run (every edit, 5 reps, reference rows) takes 15+ minutes: run it only when a phase needs its
// numbers. --quick skips the reference rows and the per-layer scratch builds and defaults to 3 reps; the
// cold row, apply, frames, programs, built and remounted are still measured. --no-reference and
// --no-layers do one of the two. An existing --out file is never overwritten (a timestamp is added).
//
// Per edit (from -> to; `from` is built first, untimed):
//   apply    __tp.setPlanet(to) wall clock (ms)
//   frame1   the first frame after it, including program compiles (render + 1-pixel readPixels)
//   frame2   the second frame
//   total    apply + frame1: what the player waits for
//   programs shader programs whose cache key did not exist before the swap
//   min      the fastest rep's apply; slow = reps whose apply is over 1.4 x min. On the RTX 3060 laptop
//            reps are bimodal (~2.9 s or ~5 s, in runs of several reps): a machine state (CPU clock), not
//            the code. Compare medians only when slow is 0-1; otherwise compare min.
//   layers   ms per generation layer, building `to` again from scratch (World.generate, no scene):
//            grid (height grid + texture), terrain, ocean, village, grass, forest
//   built    layers the edit itself rebuilt (the rest were carried from the live world)
//   remounted  systems the commit mounted again (presenters) or re-created (adapted plain systems)
//   commit   the commit step alone (mounts, swap, runtime notification), ms
// Medians over the reps. Also measured once, on the fresh page after the idle precompile (__tp.idle):
// default -> covers, the first planet with covers ("first covers prompt, cold"), and the reference rows of docs/incremental-edits.md, which the
// output compares with the numbers measured there (±15%).
import fs from 'node:fs';
import path from 'node:path';
import { openApp, ROOT } from './browser.mjs';
import { EDITS, editSpecs } from './lib/edits.mjs';
import { EXAMPLES } from './lib/specs.mjs';

const args = process.argv.slice(2);
const arg = (name, def) => (args.includes(name) ? args[args.indexOf(name) + 1] : def);
const QUICK = args.includes('--quick');
const REFERENCE = !QUICK && !args.includes('--no-reference');
const LAYER_BUILDS = !QUICK && !args.includes('--no-layers');
const REPS = Number(arg('--reps', QUICK ? 3 : 5));
const only = arg('--only', null)?.split(',') ?? null;
/** Keep earlier results: an existing output file gets a timestamped sibling instead of being overwritten. */
const OUT = (() => {
  const out = path.resolve(ROOT, arg('--out', 'shots/rebuild-bench.json'));
  if (!fs.existsSync(out)) return out;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return out.replace(/(\.json)?$/, `-${stamp}.json`);
})();

/** docs/incremental-edits.md sections 1.1 / 1.2 (ms), measured at 52e3b87 on the same machine. */
const RESEARCH = {
  swap: { coversToDefault: 3270, coversToCoversPlus: 3175 },
  layers: {
    default: { grid: 283, terrain: 590, village: 99, grass: 1313, forest: 842 },
    covers: { grid: 329, terrain: 678, village: 102, grass: 989, forest: 991 },
    coversPlus: { grid: 336, terrain: 806, village: 108, grass: 1000, forest: 1091 },
  },
};
/** Columns of the per-part table, in build order. */
const LAYERS = ['grid', 'terrain', 'ocean', 'village', 'grass', 'forest'];

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
/** Medians of the numeric fields; other fields (built / remounted lists) from the first row. */
const medianOf = (rows) => Object.fromEntries(Object.keys(rows[0]).map((k) => [k, typeof rows[0][k] === 'number' ? Math.round(median(rows.map((r) => r[k]))) : rows[0][k]]));

const app = await openApp({ query: 'shot=1' });
const { page } = app;

// in-page helpers: the swap with its first frames, and the per-layer build
await page.evaluate(() => {
  const tp = window.__tp;
  const ctx = tp.ctx;
  const gl = ctx.renderer.getContext();
  const px = new Uint8Array(4);
  const view = () => {
    tp.setTime(3);
    tp.setSunAngle(0.95);
    const d = ctx.planet.spawn;
    tp.setGroundView(d.x, d.y, d.z, 1.7, 0, 2);
  };
  /** One frame, waited for on the GPU. */
  const frame = () => {
    const t = performance.now();
    tp.render();
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return performance.now() - t;
  };
  const keys = () => new Set((ctx.renderer.info.programs ?? []).map((p) => p.cacheKey));
  window.__bench = {
    async swap(spec) {
      const before = keys();
      let t = performance.now();
      await tp.setPlanet(spec);
      const apply = performance.now() - t;
      view();
      const frame1 = frame();
      const frame2 = frame();
      const programs = [...keys()].filter((k) => !before.has(k)).length;
      const c = tp.lastCommit;
      return {
        apply, frame1, frame2, total: apply + frame1, programs, commit: c.commitMs,
        built: c.layers.filter((l) => l.action === 'build').map((l) => l.id), remounted: c.remounted,
      };
    },
    /** Build `spec` again from scratch, layer by layer, without a scene; the live world is untouched. */
    async layers(spec) {
      const { World } = await import('/src/core/world.ts');
      const { layerMs } = await import('/tools/lib/world-arrays.mjs');
      const w = World.generate(spec);
      w.planet.dispose();
      return layerMs(w);
    },
  };
  view();
  frame(); // the boot compile (~7.5 s) is not a rebuild cost
});
// the idle work after boot (the covers terrain variant precompiled) is done before anything is timed
await page.evaluate(() => window.__tp.idle);

const base = await page.evaluate(() => window.__tp.defaultSpec());
const spec = (make) => make(structuredClone(base));
const swap = (s) => page.evaluate((s) => window.__bench.swap(s), s);
const layers = (s) => page.evaluate((s) => window.__bench.layers(s), s);
const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v) : v]));

const result = { date: new Date().toISOString(), reps: REPS, gpu: null, cold: null, reference: {}, edits: {} };
result.gpu = await page.evaluate(() => {
  const gl = document.createElement('canvas').getContext('webgl2');
  const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
  return dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'unknown';
});

// the first covers planet on this page: compiles the covers shader variants
result.cold = round(await swap(spec(EXAMPLES.covers)));
console.log(`[cold] default -> covers ${JSON.stringify(result.cold)}`);

// reference rows (docs/incremental-edits.md 1.1 / 1.2): skipped by --quick / --no-reference
const coversPlus = (d) => {
  const s = EXAMPLES.covers(d);
  return { ...s, regions: [...s.regions, { label: 'mesa', dir: [0.42, 0.12, 0.9], radius: 12, flatten: 3.5, biome: 'rock' }] };
};
const refSpecs = { default: spec((d) => d), covers: spec(EXAMPLES.covers), coversPlus: spec(coversPlus) };
if (REFERENCE) {
  const rows = { coversToDefault: [], coversToCoversPlus: [] };
  const lay = { default: [], covers: [], coversPlus: [] };
  // one untimed pass first: the cold run leaves the JIT half warm and the heap full of the boot world
  for (const k of Object.keys(lay)) await layers(refSpecs[k]);
  await swap(refSpecs.covers);
  await swap(refSpecs.coversPlus);
  for (let r = 0; r < REPS; r++) {
    await swap(refSpecs.covers);
    rows.coversToDefault.push(await swap(refSpecs.default));
    await swap(refSpecs.covers);
    rows.coversToCoversPlus.push(await swap(refSpecs.coversPlus));
    for (const k of Object.keys(lay)) lay[k].push(await layers(refSpecs[k]));
  }
  result.reference.swap = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, medianOf(v)]));
  result.reference.layers = Object.fromEntries(Object.entries(lay).map(([k, v]) => [k, medianOf(v)]));
  result.reference.raw = { swap: rows, layers: lay };
}
if (REFERENCE) console.log(`[reference] ${JSON.stringify(result.reference.swap)}`);

for (const edit of EDITS) {
  if (only && !only.includes(edit.name)) continue;
  const { from, to } = editSpecs(edit, base);
  const swaps = [], lays = [];
  for (let r = 0; r < REPS; r++) {
    await swap(from);
    swaps.push(await swap(to));
    if (LAYER_BUILDS) lays.push(await layers(to));
  }
  const min = Math.round(Math.min(...swaps.map((x) => x.apply)));
  const slow = swaps.filter((x) => x.apply > 1.4 * min).length;
  result.edits[edit.name] = { kind: edit.kind, ...medianOf(swaps), min, slow, layers: lays.length ? medianOf(lays) : {}, raw: { swaps, layers: lays } };
  const { raw: _raw, ...shown } = result.edits[edit.name];
  console.log(`[${edit.name}] ${JSON.stringify(shown)}`);
}

// end on the default planet and check the page is still healthy
await swap(refSpecs.default);
await app.checkErrors();

// ---- report ----
const s = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`);
const lines = [];
lines.push(`GPU: ${result.gpu}; ${REPS} reps, medians.`, '');
lines.push(`Cold, first covers planet on the page: apply ${s(result.cold.apply)} + first frame ${s(result.cold.frame1)} (${result.cold.programs} new programs).`, '');
lines.push(`| edit | kind | apply | min | slow | commit | frame 1 | frame 2 | total | new programs | built | remounted | ${LAYERS.join(' | ')} |`);
lines.push(`|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|${LAYERS.map(() => '---:').join('|')}|`);
for (const [name, e] of Object.entries(result.edits))
  lines.push(`| ${name} | ${e.kind} | ${e.apply} | ${e.min} | ${e.slow}/${REPS} | ${e.commit} | ${e.frame1} | ${e.frame2} | ${e.total} | ${e.programs} | ${e.built.join(', ')} | ${e.remounted.join(', ')} | ${LAYERS.map((k) => e.layers[k] ?? '-').join(' | ')} |`);
if (REFERENCE) lines.push('', 'Against docs/incremental-edits.md (±15%):', '');
let off = 0;
const cmp = (label, now, then) => {
  const d = (now - then) / then;
  const ok = Math.abs(d) <= 0.15;
  if (!ok) off++;
  lines.push(`- ${label}: ${now} ms vs ${then} ms (${d >= 0 ? '+' : ''}${(d * 100).toFixed(0)}%)${ok ? '' : ' OUTSIDE ±15%'}`);
};
if (REFERENCE) for (const [k, then] of Object.entries(RESEARCH.swap)) cmp(`setPlanet ${k}`, result.reference.swap[k].apply, then);
if (REFERENCE) for (const [spec, parts] of Object.entries(RESEARCH.layers))
  for (const [k, then] of Object.entries(parts)) cmp(`${spec} ${k}`, result.reference.layers[spec][k], then);
const report = lines.join('\n');
console.log(`\n${report}`);
result.report = report;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, `${JSON.stringify(result, null, 1)}\n`);
console.log(`\nwrote ${path.relative(ROOT, OUT)}${off ? ` (${off} reference numbers outside ±15%)` : ''}`);
await app.close(0);
