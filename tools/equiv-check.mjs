// The equivalence check (docs/implementation-plan.md, section 7): a world generated from the previous one
// by an edit (World.generate(to, { prev })) has every array byte-equal to a world built from scratch for
// the same spec. Node only, no GPU, about a minute.
//
//   node tools/equiv-check.mjs                 every edit of tools/lib/edits.mjs, plus the chains below
//   node tools/equiv-check.mjs --only climateOnly,undo
//
// Per edit: build `from`, generate `to` from it, build `to` from scratch, compare every array of
// tools/lib/world-arrays.mjs, the trunk bases and the generated collider set. It also checks which layers
// the edit rebuilt against what phase 2 promises (a climate or biome-only edit keeps the height grid, the
// ocean and the village; a height edit rebuilds them), and that a failing generation leaves the live
// world's planet, grid and height texture as they were. Exit 1 on any failure.
import { withSrc } from './lib/ssr.mjs';
import { EXAMPLES } from './lib/specs.mjs';
import { EDITS, editSpecs } from './lib/edits.mjs';
import { arraysOf } from './lib/world-arrays.mjs';

const args = process.argv.slice(2);
const onlyArg = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;

let failures = 0;
const ok = (cond, what) => {
  if (!cond) failures++;
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${what}`);
};

// the systems read ?debug / ?only from location.search and publish stats on window
globalThis.location ??= { search: '' };
globalThis.window ??= globalThis;

const bytes = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);

await withSrc(async (load) => {
  const { World } = await load('/src/core/world.ts');
  const { generatedColliders } = await load('/src/core/layers.ts');
  const { DEFAULT_SPEC } = await load('/src/core/planetSpec.ts');
  const base = () => structuredClone(DEFAULT_SPEC);

  /** Every array of a world, plus trunk bases and the generated colliders (x, y, z, r, h). */
  const all = async (w) => {
    const out = await arraysOf(load, w);
    out['forest.trunks'] = w.get('forestPlacement').treePositions.slice();
    out['colliders.generated'] = Float64Array.from(
      generatedColliders(w.get('villageLayout'), w.get('forestPlacement')).flatMap((c) => [c.p.x, c.p.y, c.p.z, c.r, c.h]),
    );
    return out;
  };

  /** Compare the edited world with a scratch build of the same spec; returns the differing keys. */
  const compare = async (edited, scratch) => {
    const a = await all(edited), b = await all(scratch);
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    const diff = [];
    for (const k of keys) {
      if (!a[k] || !b[k]) diff.push(`${k}: only in ${a[k] ? 'edited' : 'scratch'}`);
      else if (a[k].constructor !== b[k].constructor || bytes(a[k]).compare(bytes(b[k])) !== 0) diff.push(k);
    }
    return { diff, n: keys.size };
  };

  const summary = (w) => {
    const built = w.log.filter((l) => l.action === 'build').map((l) => l.id);
    const carried = w.log.filter((l) => l.action === 'carry').map((l) => l.id);
    return { built, carried, text: `built [${built.join(', ')}] carried [${carried.join(', ')}]` };
  };

  /** What phase 2 promises for each edit kind (implementation plan, phase 2 acceptance). */
  const HEIGHT_LAYERS = ['heightGrid', 'ocean', 'villageLayout'];
  const expectLayers = (name, to, from, w) => {
    const { built, carried } = summary(w);
    const height = !w.change.full && (w.change.height.all || w.change.height.caps.length > 0);
    if (w.change.full) ok(carried.length === 0, `${name}: full edit (${w.change.full}) rebuilds every layer`);
    else if (height) ok(HEIGHT_LAYERS.every((id) => built.includes(id)), `${name}: height edit rebuilds ${HEIGHT_LAYERS.join(', ')}`);
    else ok(HEIGHT_LAYERS.every((id) => carried.includes(id)), `${name}: no height change, so ${HEIGHT_LAYERS.join(', ')} are carried`);
    if (carried.includes('heightGrid')) {
      ok(w.planet.grid === from.planet.grid && w.planet.heightTexture === from.planet.heightTexture, `${name}: carried grid and height texture are the live ones (shared)`);
    }
  };

  // ---- 1. the edit suite --------------------------------------------------------------------------
  for (const edit of EDITS) {
    if (onlyArg && !onlyArg.includes(edit.name)) continue;
    const { from, to } = editSpecs(edit, base());
    const w0 = World.generate(from);
    const w1 = World.generate(to, { prev: w0 });
    const wf = World.generate(to);
    const { diff, n } = await compare(w1, wf);
    console.log(`[${edit.name}] ${summary(w1).text}`);
    ok(diff.length === 0, `${edit.name}: edited == scratch, ${n - diff.length}/${n} arrays byte-equal${diff.length ? ` (differ: ${diff.join(', ')})` : ''}`);
    expectLayers(edit.name, to, w0, w1);
    for (const w of [w0, w1, wf]) w.planet.dispose();
  }

  // ---- 2. chains: undo, climate toggles, covers on and off, a full edit in the middle -------------
  const covers = (d) => EXAMPLES.covers(d);
  const mesa = { label: 'mesa', dir: [0.42, 0.12, 0.9], radius: 12, flatten: 3.5, biome: 'rock' };
  const steps = {
    default: (d) => d,
    covers,
    coversPlus: (d) => ({ ...covers(d), regions: [...covers(d).regions, mesa] }),
    climate: (d) => ({ ...d, climate: { temperature: 0.4, moisture: -0.3 } }),
    knoll: (d) => ({ ...d, regions: [{ label: 'knoll', dir: [0.45, 0.1, 0.89], radius: 12, raise: 3 }] }),
    seed7: (d) => ({ ...d, seed: 7 }),
  };
  const CHAINS = [
    ['default', 'covers', 'coversPlus', 'covers', 'default'],
    ['default', 'climate', 'default', 'climate', 'knoll', 'default'],
    ['covers', 'seed7', 'covers', 'coversPlus'],
  ];
  if (!onlyArg || onlyArg.includes('chains')) {
    for (const chain of CHAINS) {
      let w = World.generate(steps[chain[0]](base()));
      for (const name of chain.slice(1)) {
        const spec = steps[name](base());
        const next = World.generate(spec, { prev: w });
        const scratch = World.generate(spec);
        const { diff, n } = await compare(next, scratch);
        ok(diff.length === 0, `chain ${chain.join(' > ')}: step ${name}: ${n - diff.length}/${n} byte-equal (${summary(next).text})${diff.length ? ` differ: ${diff.join(', ')}` : ''}`);
        w.planet.dispose(next.planet);
        scratch.planet.dispose();
        w = next;
      }
      w.planet.dispose();
    }
  }

  // ---- 3. a failing generation leaves the live world alone ----------------------------------------
  if (!onlyArg || onlyArg.includes('failure')) {
    const live = World.generate(steps.climate(base()));
    const tex = live.planet.heightTexture;
    let freed = false;
    tex.addEventListener('dispose', () => (freed = true));
    const grid = live.planet.grid;
    let threw = false;
    try {
      // same heights (the grid is shared with the live planet), then a region the Planet refuses
      World.generate({ ...steps.climate(base()), regions: [{ label: 'bad', dir: [0, 0, 0], radius: 5, biome: 'snow' }] }, { prev: live });
    } catch {
      threw = true;
    }
    ok(threw, 'an invalid spec throws in generate');
    ok(!freed && live.planet.heightTexture === tex && live.planet.grid === grid, 'the live planet keeps its grid and height texture after a failed generate');
    // a generate that shares the grid and is then discarded must not free the live texture either
    const discarded = World.generate(steps.default(base()), { prev: live });
    ok(discarded.planet.heightTexture === tex, 'a climate-only edit shares the height texture');
    discarded.planet.dispose(live.planet);
    ok(!freed, 'disposing a discarded world (except the live one) keeps the shared texture');
    // the commit: the old live world goes, the new one keeps the texture until it goes too
    const committed = World.generate(steps.default(base()), { prev: live });
    live.planet.dispose(committed.planet);
    ok(!freed && committed.planet.heightTexture === tex, 'disposing the old world after the swap keeps the texture the new world holds');
    committed.planet.dispose();
    ok(freed, 'the last holder frees it');
  }
});

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall equivalence checks passed');
process.exit(failures ? 1 : 0);
