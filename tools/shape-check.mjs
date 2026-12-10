// Phase A checks: region shapes and the carve / terrace operations. Node only, no GPU, ~seconds.
//
//   node tools/shape-check.mjs
//
// 1. sanitize(toWire(s)) == s for specs with every shape, and sanitize clamps bad shapes (too few
//    points -> circle, points beyond the extent limit dropped);
// 2. the domains are exact upper bounds for shaped regions: outside `height`, heightAtXYZ is the same IEEE
//    value as without the region; outside `biome` + `cover`, every biomeAt weight is. Sampled at random
//    and in a band just outside each cap rim;
// 3. each shape does what it says: a carved polyline is under water along its points, a raised ring
//    peaks on the ring and not at the centre, a raised polygon lifts its inside and not its outside,
//    terraces give flat steps, edge noise moves the edge;
// 4. a plain circle with raise / flatten / biome stays on the original code (no `shaped` path).
// Exit 1 on any failure.
import { withSrc } from './lib/ssr.mjs';

let failures = 0;
const ok = (cond, what) => {
  if (!cond) failures++;
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${what}`);
};

await withSrc(async (load) => {
  const THREE = await load('three');
  const S = await load('/src/core/planetSpec.ts');
  const C = await load('/src/core/change.ts');
  const SH = await load('/src/core/shapes.ts');
  const { Planet } = await load('/src/core/planet.ts');
  const P = await load('/src/prompt/planetPrompt.ts');
  const { rng } = await load('/src/core/noise.ts');
  const D = () => structuredClone(S.DEFAULT_SPEC);
  const R = S.DEFAULT_SPEC.radius;
  const V = (a) => new THREE.Vector3(...a).normalize();
  const here = [0.05, -0.1, 1];
  const hills = S.DEFAULT_SPEC.features.hills.dir;

  const REGIONS = {
    river: { label: 'river', dir: here, radius: 1, shape: 'polyline', points: [[0, 0], [8, 6], [14, 15], [13, 26]], width: 5, edge: 0.3, carve: 1.5 },
    ridge: { label: 'ridge', dir: hills, radius: 1, shape: 'polyline', points: [[-20, -4], [-6, 2], [6, -1], [20, 6]], width: 14, edge: 0.5, raise: 9, biome: 'rock' },
    rim: { label: 'crater rim', dir: here, radius: 13, shape: 'ring', width: 9, edge: 0.4, raise: 5, biome: 'rock' },
    lake: { label: 'crater lake', dir: here, radius: 10, carve: 3 },
    mesa: { label: 'mesa', dir: hills, radius: 1, shape: 'polygon', points: [[-12, -10], [14, -8], [10, 12], [-8, 9]], width: 3, raise: 6, biome: 'desert' },
    steps: { label: 'terraces', dir: here, radius: 20, raise: 8, terrace: 1.5 },
    ragged: { label: 'ragged', dir: hills, radius: 18, edge: 1, biome: 'snow' },
  };
  // radius of polyline / polygon as sanitize writes it
  for (const r of Object.values(REGIONS)) if (r.points) r.radius = +Math.max(1, ...r.points.map((p) => Math.hypot(p[0], p[1]))).toFixed(1);
  const withRegions = (...rs) => ({ ...D(), regions: rs.map((r) => structuredClone(r)) });

  // ---- 1. wire round trip and clamps ---------------------------------------------------------
  {
    const s = withRegions(...Object.values(REGIONS));
    const back = P.sanitize(P.toWire(s));
    ok(JSON.stringify(back) === JSON.stringify(s), 'sanitize(toWire(s)) == s with every shape');
    const w = P.toWire(D());
    const base = { label: 'x', shape: 'polyline', dir: here, radius: 5, points: [[0, 0]], width: 4, edgeNoise: 0, raise: 2, flatten: false, flattenTo: 0, carve: 0, terrace: 0, biome: 'keep' };
    w.regions = [base, { ...base, shape: 'polygon', points: [[0, 0], [5, 0], [999, 999], [0, 5]] }, { ...base, shape: 'hexagon', points: [] }];
    const rs = P.sanitize(w).regions;
    ok(rs[0].shape === undefined && rs[0].points === undefined, 'a polyline with one point becomes a circle');
    const far = rs[1].points?.[2] ?? [0, 0];
    ok(rs[1].shape === 'polygon' && rs[1].points.length === 4 && Math.hypot(...far) <= SH.MAX_SHAPE_EXTENT * R + 0.01 && Math.abs(far[0] - far[1]) < 0.01, 'a polygon point beyond the extent limit is pulled in to it');
    ok(rs[2].shape === undefined, 'an unknown shape becomes a circle');
    ok(SH.isShaped(REGIONS.rim) && !SH.isShaped({ label: 'k', dir: here, radius: 9, raise: 3, flatten: 2, biome: 'snow' }), 'plain circles stay on the original path');
  }

  // ---- 2. domains are upper bounds -----------------------------------------------------------
  {
    const r = rng(99);
    const randomDir = () => {
      const z = r() * 2 - 1, a = r() * Math.PI * 2, s = Math.sqrt(1 - z * z);
      return new THREE.Vector3(s * Math.cos(a), z, s * Math.sin(a));
    };
    const biomeKeys = ['h', 'sand', 'forest', 'village', 'grass', 'rock', 'snow', 'dry', 'wet'];
    // the base already has covers, so adding a region does not switch the covers path on
    const base = { ...D(), regions: [{ label: 'far', dir: [0, -1, -0.2], radius: 4, biome: 'meadow' }] };
    const pb = new Planet(base);
    for (const [name, reg] of Object.entries(REGIONS)) {
      const next = { ...base, regions: [...base.regions, structuredClone(reg)] };
      const pn = new Planet(next);
      const cs = C.diffSpecs(base, next);
      const cover = C.union(cs.biome, cs.cover);
      // samples: random, plus a band just outside each cap rim
      const dirs = Array.from({ length: 3000 }, randomDir);
      for (const cap of [...cs.height.caps, ...cover.caps]) {
        const { east, north } = (await load('/src/core/planet.ts')).tangentFrame(cap.dir);
        for (let i = 0; i < 400; i++) {
          const t = r() * Math.PI * 2, a = cap.angle * (1 + 0.002 + r() * 0.08);
          const dir = cap.dir.clone().multiplyScalar(Math.cos(a)).addScaledVector(east.clone().multiplyScalar(Math.cos(t)).addScaledVector(north, Math.sin(t)), Math.sin(a));
          dirs.push(dir.normalize());
        }
      }
      let badH = 0, badB = 0, changedH = 0;
      for (const d of dirs) {
        const hb = pb.heightAtXYZ(d.x, d.y, d.z), hn = pn.heightAtXYZ(d.x, d.y, d.z);
        if (hb !== hn) {
          changedH++;
          if (!C.inDomain(cs.height, d.x, d.y, d.z)) badH++;
        }
        if (!C.inDomain(cover, d.x, d.y, d.z)) {
          const bb = pb.biomeAt(d), bn = pn.biomeAt(d);
          if (biomeKeys.some((k) => bb[k] !== bn[k])) badB++;
        }
      }
      ok(badH === 0 && badB === 0, `${name}: no change outside the domains (${changedH} height changes inside, ${dirs.length} samples)`);
    }
  }

  // ---- 3. each shape does what it says -------------------------------------------------------
  {
    const at = (planet, dirArr, e, n) => planet.heightAt(SH.offsetOnSphere(V(dirArr), e, n, R));
    const bare = new Planet(D());

    const river = new Planet(withRegions(REGIONS.river));
    const along = [[0, 0], [4, 3], [11, 10.5], [13.5, 20], [13, 26]].map(([e, n]) => at(river, here, e, n));
    ok(along.every((h) => h < -0.5), `the carved river is under water along its points (${along.map((h) => h.toFixed(2)).join(', ')})`);
    const beside = at(river, here, -12, 10), besideBare = at(bare, here, -12, 10);
    ok(beside === besideBare, 'ground 12 m beside the river is untouched');

    const rim = new Planet(withRegions({ ...REGIONS.rim, edge: 0 }));
    const onRing = [0, 1, 2, 3].map((i) => at(rim, here, 13 * Math.cos(i * 1.6), 13 * Math.sin(i * 1.6)) - at(bare, here, 13 * Math.cos(i * 1.6), 13 * Math.sin(i * 1.6)));
    const centre = at(rim, here, 0, 0) - at(bare, here, 0, 0);
    ok(onRing.every((d) => d > 3) && Math.abs(centre) < 1e-9, `a raised ring lifts the band (+${onRing.map((d) => d.toFixed(1)).join(', +')}) and not the centre (${centre.toFixed(2)})`);

    const both = new Planet(withRegions(REGIONS.rim, REGIONS.lake));
    ok(at(both, here, 0, 0) < -2.5 && at(both, here, 0, 0) > -3.5, `the crater lake is ~3 m deep (${at(both, here, 0, 0).toFixed(2)})`);

    const mesa = new Planet(withRegions({ ...REGIONS.mesa, biome: undefined }));
    const inside = at(mesa, hills, 0, 0) - at(bare, hills, 0, 0);
    const outside = at(mesa, hills, 25, 0) - at(bare, hills, 25, 0);
    ok(inside > 4 && outside === 0, `a raised polygon lifts its inside (+${inside.toFixed(1)}) and not 25 m out (${outside})`);

    const steps = new Planet(withRegions(REGIONS.steps));
    const hs = Array.from({ length: 41 }, (_, i) => at(steps, here, 0, -6 + i * 0.3));
    const flat = hs.slice(1).filter((h, i) => Math.abs(h - hs[i]) < 0.02).length;
    const levels = new Set(hs.map((h) => Math.round(h / 1.5))).size;
    ok(flat >= 20 && levels >= 3, `terraces: ${flat} of 40 steps flat, ${levels} levels`);

    const smooth = new Planet(withRegions({ ...REGIONS.ragged, edge: 0 })), ragged = new Planet(withRegions(REGIONS.ragged));
    let differ = 0;
    for (let i = 0; i < 64; i++) {
      const d = SH.offsetOnSphere(V(hills), 15 * Math.cos(i / 10), 15 * Math.sin(i / 10), R);
      if (smooth.biomeAt(d).snow !== ragged.biomeAt(d).snow) differ++;
    }
    ok(differ > 16, `edge noise moves the edge (${differ} of 64 rim samples differ)`);
  }
});

console.log(failures ? `\n${failures} shape check(s) FAILED` : '\nall shape checks passed');
process.exit(failures ? 1 : 0);
