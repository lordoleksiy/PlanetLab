// Phase 1 checks: spec versioning, diffSpecs / ChangeSet, keyed randomness. Node only, no GPU, ~seconds.
//
//   node tools/spec-check.mjs
//
// 1. the diff table: every spec field maps to the expected ChangeSet; region append / remove / modify /
//    reorder give the expected caps; label-only and version-only changes are no change;
// 2. symmetry: diffSpecs(a, b) and diffSpecs(b, a) cover the same domains (undo is the reverse diff);
// 3. the domains are exact upper bounds: outside `height`, heightAtXYZ is the same IEEE value in both
//    planets; outside `biome` + `cover`, every biomeAt weight is. Sampled at random and just outside every
//    cap rim, where a too-small bound would show first (the 1.15 * a biome jitter bound included);
// 4. migrateSpec is idempotent, never touches generators, refuses what it cannot build, and is
//    output-neutral (the grid of a v1 spec and of its migration are byte-equal; the golden hashes in
//    world-check cover the rest);
// 5. sanitize(toWire(s)) with the generators carried equals s;
// 6. hash32 matches MurmurHash3 x86_32 reference vectors, and keyedRng's first draws are frozen.
// Exit 1 on any failure.
import crypto from 'node:crypto';
import { withSrc } from './lib/ssr.mjs';
import { EXAMPLES } from './lib/specs.mjs';
import { EDITS, editSpecs } from './lib/edits.mjs';

let failures = 0;
const ok = (cond, what) => {
  if (!cond) failures++;
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${what}`);
};

await withSrc(async (load) => {
  const THREE = await load('three');
  const S = await load('/src/core/planetSpec.ts');
  const C = await load('/src/core/change.ts');
  const { Planet } = await load('/src/core/planet.ts');
  const { hash32, keyedRng, rng, LAYER_IDS } = await load('/src/core/noise.ts');
  const P = await load('/src/prompt/planetPrompt.ts');
  const D = () => structuredClone(S.DEFAULT_SPEC);
  const R = S.DEFAULT_SPEC.radius;

  // ---- helpers -------------------------------------------------------------------------------
  const capKey = (c) => `${c.dir.toArray().map((x) => x.toFixed(9)).join(',')}@${c.angle.toFixed(12)}`;
  const domKey = (d) => (d.all ? 'ALL' : d.caps.map(capKey).sort().join(' | ') || '-');
  const sameDomain = (a, b) => domKey(a) === domKey(b);
  const capsOf = (...caps) => C.normalize({ all: false, caps });
  const regionCap = (r, scale = 1) => C.capOf(r.dir, Math.min(Math.PI, (scale * r.radius) / R));
  const show = (c) => `full=${c.full} height=${domKey(c.height)} cover=${domKey(c.cover)} gen=[${c.generators}]`;

  // ---- 1. the diff table -----------------------------------------------------------------------
  console.log('\n1. diff table');
  const fullCases = {
    seed: (d) => ({ ...d, seed: 7 }),
    radius: (d) => ({ ...d, radius: 61 }),
    gridN: (d) => ({ ...d, gridN: 190 }),
    'terrain.seaDepth': (d) => ({ ...d, terrain: { ...d.terrain, seaDepth: 8 } }),
    'terrain.relief': (d) => ({ ...d, terrain: { ...d.terrain, relief: 1.2 } }),
    'terrain.seaLevel': (d) => ({ ...d, terrain: { ...d.terrain, seaLevel: 0.6 } }),
    'continents.blobs': (d) => ({ ...d, continents: { kind: 'blobs', blobs: d.continents.blobs.slice(1) } }),
    'continents.kind': (d) => ({ ...EXAMPLES.seed42(d), seed: d.seed }),
    'features.village': (d) => ({ ...d, features: { ...d.features, village: { ...d.features.village, height: 3 } } }),
    'features.spawn': (d) => ({ ...d, features: { ...d.features, spawn: { dir: [0, 0, 1] } } }),
    'features.lighthouse': (d) => EXAMPLES.noVillageLighthouse(d),
    overrides: (d) => ({ ...d, overrides: [{ felled: 3 }] }),
  };
  for (const [field, edit] of Object.entries(fullCases)) {
    const c = C.diffSpecs(D(), edit(D()));
    const reason = String(c.full);
    ok(c.full && reason.startsWith(field.split('.')[0]) && c.height.all && c.biome.all && c.cover.all, `${field} -> full ("${reason}")`);
  }

  const none = (name, a, b) => {
    const c = C.diffSpecs(a, b);
    ok(C.isNoChange(c), `${name} -> no change (${show(c)})`);
  };
  none('same spec', D(), D());
  none('version only', (({ version: _, ...s }) => s)(D()), D());
  none('label only', EXAMPLES.covers(D()), (() => {
    const s = EXAMPLES.covers(D());
    s.regions[1].label = 'dunes';
    return s;
  })());
  const reversed = (x) => (Array.isArray(x) ? x.map(reversed) : x && typeof x === 'object'
    ? Object.fromEntries(Object.entries(x).reverse().map(([k, y]) => [k, reversed(y)])) : x);
  none('key order only', EXAMPLES.covers(D()), reversed(EXAMPLES.covers(D())));

  {
    const c = C.diffSpecs(D(), { ...D(), generators: { placement: 'cell-2' } });
    ok(!c.full && C.isEmpty(c.height) && C.isEmpty(c.cover) && c.generators.join() === 'grassPlacement,forestCandidates,forestPlacement',
      `generators.placement legacy-1 -> cell-2: placement layers only (${show(c)})`);
    none('generators: absent vs explicit legacy-1', D(), { ...D(), generators: { placement: 'legacy-1' } });
  }

  // climate: biomes everywhere, heights nowhere
  for (const [name, a, b] of [
    ['climate added', D(), { ...D(), climate: { temperature: 0.4, moisture: -0.3 } }],
    ['climate changed', EXAMPLES.covers(D()), { ...EXAMPLES.covers(D()), climate: { temperature: 0.4, moisture: -0.3 } }],
    ['climate removed', EXAMPLES.covers(D()), (({ climate: _, ...s }) => s)(EXAMPLES.covers(D()))],
  ]) {
    const c = C.diffSpecs(a, b);
    ok(!c.full && C.isEmpty(c.height) && C.isEmpty(c.biome) && c.cover.all, `${name} -> cover all, no height (${show(c)})`);
  }

  // regions (on `covers`, which already has covers, so the covers path does not switch on or off)
  const cov = EXAMPLES.covers(D());
  const [peak, desert, lake] = cov.regions;
  const mesa = { label: 'mesa', dir: [0.42, 0.12, 0.9], radius: 12, flatten: 3.5, biome: 'rock' };
  const regionCases = [
    ['append flatten+rock', cov, { ...cov, regions: [...cov.regions, mesa] }, [regionCap(mesa)], [regionCap(mesa, 1.15)]],
    ['remove biome-only (middle)', cov, { ...cov, regions: [peak, lake] }, [], [regionCap(desert, 1.15)]],
    ['remove raise (last)', cov, { ...cov, regions: [peak, desert] }, [regionCap(lake)], []],
    ['modify raise, keep label', cov, { ...cov, regions: [{ ...peak, raise: 14 }, desert, lake] }, [regionCap(peak)], [regionCap(peak, 1.15)]],
    ['move a region', cov, { ...cov, regions: [{ ...lake, dir: [-0.25, -0.05, 0.97] }, desert, peak].reverse() },
      [regionCap(lake), regionCap({ ...lake, dir: [-0.25, -0.05, 0.97] })], []],
    ['reorder: lake to the front', cov, { ...cov, regions: [lake, peak, desert] }, [regionCap(lake)], []],
    ['raise 0 is no height', cov, { ...cov, regions: [...cov.regions, { label: 'x', dir: [1, 0, 0], radius: 5, raise: 0 }] }, [], []],
    ['region over the whole planet', cov, { ...cov, regions: [...cov.regions, { label: 'all', dir: [1, 0, 0], radius: 500, raise: 2 }] }, 'all', []],
  ];
  for (const [name, a, b, h, cv] of regionCases) {
    const c = C.diffSpecs(a, b);
    const wantH = h === 'all' ? C.allDomain() : capsOf(...h);
    const good = !c.full && sameDomain(c.height, wantH) && sameDomain(c.biome, C.dilate(wantH, C.NORMAL_EPS_M / R)) && sameDomain(c.cover, capsOf(...cv));
    ok(good, `region: ${name} (${show(c)})`);
  }
  {
    const c = C.diffSpecs(D(), { ...D(), regions: [{ label: 'knoll', dir: [0.45, 0.1, 0.89], radius: 12, raise: 3 }] });
    ok(!c.full && c.cover.all && c.height.caps.length === 1, `first region on a planet without covers -> cover all (covers path switches on) (${show(c)})`);
  }
  ok(Math.abs(C.domainFraction(capsOf(C.capOf([0, 0, 1], Math.PI / 2))) - 0.5) < 1e-12, 'domainFraction: hemisphere = 0.5');
  ok(C.domainFraction(capsOf(C.capOf([0, 0, 1], 0.3), C.capOf([0, 0, 1], 0.2))) === (1 - Math.cos(0.3)) / 2, 'domainFraction: a contained cap is not counted twice');

  // the edit suite: kinds as declared in tools/lib/edits.mjs
  for (const e of EDITS) {
    const { from, to } = editSpecs(e, S.DEFAULT_SPEC);
    const c = C.diffSpecs(from, to);
    const kind = c.full ? 'full' : C.isEmpty(c.height) && c.cover.all ? 'climate' : 'region';
    ok(kind === e.kind || (e.kind === 'region' && !c.full), `suite ${e.name}: ${e.kind} (${show(c)}, ${(100 * C.domainFraction(C.union(c.biome, c.cover))).toFixed(1)}% of the sphere)`);
  }

  // ---- 2. symmetry -----------------------------------------------------------------------------
  console.log('\n2. symmetry');
  const pairs = [
    ...EDITS.map((e) => [e.name, ...Object.values(editSpecs(e, S.DEFAULT_SPEC))]),
    ...regionCases.map(([n, a, b]) => [n, a, b]),
  ];
  for (const [name, a, b] of pairs) {
    const x = C.diffSpecs(a, b), y = C.diffSpecs(b, a);
    ok(!!x.full === !!y.full && sameDomain(x.height, y.height) && sameDomain(x.biome, y.biome) && sameDomain(x.cover, y.cover) && x.generators.join() === y.generators.join(),
      `${name}: a->b covers what b->a covers`);
  }

  // ---- 3. the domains are exact upper bounds -------------------------------------------------------
  console.log('\n3. domains vs the real height and biome functions');
  const r = rng(99);
  const v = new THREE.Vector3();
  const randomDir = () => {
    const z = r() * 2 - 1, a = r() * Math.PI * 2, s = Math.sqrt(1 - z * z);
    return [s * Math.cos(a), z, s * Math.sin(a)];
  };
  /** Points just outside each cap's rim (and a few just inside), all around it. */
  const rimDirs = (caps) => {
    const out = [];
    for (const c of caps) {
      const { east, north } = (() => {
        const e = new THREE.Vector3(), n = new THREE.Vector3();
        const t = Math.abs(c.dir.y) < 0.99 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
        e.crossVectors(t, c.dir).normalize();
        n.crossVectors(c.dir, e);
        return { east: e, north: n };
      })();
      for (const f of [1 + 1e-9, 1.0005, 1.003, 1.02, 0.999]) {
        const ang = Math.min(Math.PI, c.angle * f);
        for (let k = 0; k < 256; k++) {
          const t = (k / 256) * Math.PI * 2;
          const d = c.dir.clone().multiplyScalar(Math.cos(ang))
            .addScaledVector(east, Math.sin(ang) * Math.cos(t)).addScaledVector(north, Math.sin(ang) * Math.sin(t));
          out.push(d.toArray());
        }
      }
    }
    return out;
  };
  const BIOME_KEYS = ['h', 'sand', 'forest', 'village', 'grass', 'rock', 'snow', 'dry', 'wet'];
  for (const [name, a, b] of pairs) {
    const c = C.diffSpecs(a, b);
    if (c.full) continue;
    const pa = new Planet(a), pb = new Planet(b);
    const biomeOrCover = C.union(c.biome, c.cover);
    const dirs = [...Array.from({ length: 4000 }, randomDir), ...rimDirs(c.height.caps), ...rimDirs(c.cover.caps), ...rimDirs(c.biome.caps)];
    let hOut = 0, hBad = 0, bOut = 0, bBad = 0, hChangedIn = 0;
    for (const d of dirs) {
      v.set(d[0], d[1], d[2]).normalize();
      const same = pa.heightAtXYZ(v.x, v.y, v.z) === pb.heightAtXYZ(v.x, v.y, v.z);
      if (!C.inDomain(c.height, v.x, v.y, v.z)) {
        hOut++;
        if (!same) hBad++;
      } else if (!same) hChangedIn++;
      if (!C.inDomain(biomeOrCover, v.x, v.y, v.z)) {
        bOut++;
        const ba = pa.biomeAt(v), bb = pb.biomeAt(v);
        if (BIOME_KEYS.some((k) => ba[k] !== bb[k])) bBad++;
      }
    }
    ok(hBad === 0 && bBad === 0, `${name}: outside the domains nothing differs (height ${hBad}/${hOut}, biome ${bBad}/${bOut}; height changed at ${hChangedIn} points inside)`);
  }

  // ---- 4. migrateSpec ------------------------------------------------------------------------
  console.log('\n4. migrateSpec');
  const v1 = (({ version: _, ...s }) => s)(D());
  const m1 = S.migrateSpec(v1);
  ok(m1.version === 2 && C.deepEqual({ ...m1, version: undefined }, v1) && !('generators' in m1), 'v1 -> v2 writes version 2 and nothing else');
  ok(JSON.stringify(m1) === JSON.stringify(D()), 'v1 DEFAULT migrates to exactly DEFAULT_SPEC (JSON, key order included)');
  ok(m1 !== v1 && v1.version === undefined, 'migrateSpec does not mutate its input');
  const specs = [D(), v1, ...Object.values(EXAMPLES).map((f) => f(D())), { ...D(), generators: { placement: 'legacy-1' } }];
  ok(specs.every((s) => C.deepEqual(S.migrateSpec(S.migrateSpec(s)), S.migrateSpec(s))), 'idempotent on DEFAULT, v1 and every example');
  ok(specs.every((s) => C.deepEqual(S.migrateSpec(s).generators, s.generators)), 'never adds, drops or changes generators');
  const throws = (f) => { try { f(); return false; } catch { return true; } };
  ok(throws(() => S.migrateSpec({ ...D(), version: 3 })), 'refuses version 3');
  ok(throws(() => S.migrateSpec(null)) && throws(() => S.migrateSpec([])), 'refuses non-objects');
  ok(throws(() => S.migrateSpec({ ...D(), generators: { placement: 'cell-2' } })), 'refuses cell-2 until it is implemented (no silent legacy build)');
  ok(throws(() => S.migrateSpec({ ...D(), generators: { water: 'x-1' } })), 'refuses an unknown generator');
  {
    const sha = (a) => crypto.createHash('sha256').update(Buffer.from(a.buffer, a.byteOffset, a.byteLength)).digest('hex');
    const g1 = sha(new Planet(v1).grid.heights), g2 = sha(new Planet(S.migrateSpec(v1)).grid.heights);
    ok(g1 === g2 && g1.startsWith('3b4673d9173e'), `output-neutral: v1 and migrated DEFAULT grids are byte-equal (${g1.slice(0, 12)})`);
  }
  {
    const up = S.upgradeGenerators(D());
    ok(up.generators.placement === 'cell-2' && S.onLatestGenerators(up) && !S.onLatestGenerators(D()) && D().generators === undefined, 'upgradeGenerators moves to LATEST and does not mutate');
    ok(S.resolveGenerators(D()).placement === 'legacy-1', 'absent generators resolve to legacy-1');
  }

  // ---- 5. the wire round trip with carried generators ----------------------------------------------
  console.log('\n5. sanitize(toWire(s)) + carried generators');
  for (const [name, s] of [['DEFAULT', D()], ...Object.entries(EXAMPLES).map(([n, f]) => [n, f(D())])]) {
    for (const gen of [undefined, { placement: 'legacy-1' }, { placement: 'cell-2' }]) {
      const spec = gen ? { ...s, generators: gen } : s;
      const back = S.carryGenerators(spec, P.sanitize(P.toWire(spec)));
      ok(C.deepEqual(back, spec), `${name}, generators ${JSON.stringify(gen ?? null)}`);
    }
  }
  ok(!('generators' in P.toWire({ ...D(), generators: { placement: 'cell-2' } })), 'the model never sees generators');
  ok(!('generators' in S.carryGenerators(D(), { ...D(), generators: { placement: 'cell-2' } })), 'carry from a spec without generators removes them');

  // ---- 6. hash32 / keyedRng ------------------------------------------------------------------------
  console.log('\n6. hash32 and keyedRng');
  // MurmurHash3_x86_32 reference vectors (seed 0) over little-endian 32-bit words
  ok(hash32() === 0, 'hash32() = murmur3("") = 0');
  ok(hash32(0) === 0x2362f9de, 'hash32(0) = murmur3(00 00 00 00) = 0x2362f9de');
  ok(hash32(0x87654321) === 0xf55b516b, 'hash32(0x87654321) = murmur3(21 43 65 87) = 0xf55b516b');
  ok(hash32(-1) === hash32(0xffffffff), 'negative and unsigned forms of the same int agree');
  const first = (g) => [g(), g(), g()].map((x) => Math.round(x * 2 ** 32));
  const frozen = { 'keyedRng(1337, grass, 0, 0)': [first(keyedRng(1337, LAYER_IDS.grassPlacement, 0, 0)), [1005329709, 2470080115, 337857471]] };
  for (const [k, [got, want]] of Object.entries(frozen)) ok(got.join() === want.join(), `${k} first draws frozen (${got.join(', ')})`);
  ok(first(keyedRng(1, 1, 5)).join() !== first(keyedRng(1, 2, 5)).join() && first(keyedRng(1, 1, 5)).join() !== first(keyedRng(1, 1, 6)).join(), 'layers and keys give different streams');
});

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall spec checks passed');
process.exit(failures ? 1 : 0);
