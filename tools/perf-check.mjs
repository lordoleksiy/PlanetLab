// What one frame costs on the GPU, split by system: the measurement behind docs/bench/render-audit.md.
// Read-only: it wraps renderer methods inside the page and never changes the app's code.
//
//   node tools/perf-check.mjs                      1920x1080, 10 timed frames per row
//   node tools/perf-check.mjs --size 3840x2160     4K (= a 1080p screen at devicePixelRatio 2)
//   node tools/perf-check.mjs --reps 20 --out shots/perf.json
//
// Per view (orbit, meadow from the ground, forest from the ground):
//   gpu        median GPU time of a whole frame (EXT_disjoint_timer_query_webgl2), ms
//   grass, forest, clouds, ...  what that part costs: median of (frame - the same frame with it hidden
//              by layer mask), the two timed back to back so GPU clock drift cancels out
//   shadowUpdate  re-rendering the shadow map (vs. reusing last frame's)
//   post       post's MSAA target, bloom and aerial perspective (vs. rendering straight to the canvas)
//   wall       render + 1-pixel readPixels, wall clock (CPU + GPU + sync), ms
//   calls      real draw calls of the frame, all passes (renderer.info with autoReset off;
//              __tp.info() shows only the last pass, the post quad)
//   update     CPU time of every system's update(), ms
//   draws      per object and pass: calls, instances, index count per instance
//
// The RTX 3060 laptop is noisy (+-1 ms, and the GPU clock varies): compare two runs before believing
// a difference under ~1 ms. Takes about a minute.
import fs from 'node:fs';
import { openApp } from './browser.mjs';

const arg = (k, d) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const [W, H] = arg('--size', '1920x1080').split('x').map(Number);
const REPS = Number(arg('--reps', 10));
const OUT = arg('--out', null);

const { page, close, checkErrors } = await openApp({ width: W, height: H });

const res = await page.evaluate(async (REPS) => {
  const tp = window.__tp, ctx = tp.ctx, r = ctx.renderer, gl = r.getContext();
  const tq = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!tq) throw new Error('EXT_disjoint_timer_query_webgl2 is not available: no GPU times');
  r.info.autoReset = false;

  // per object / pass draw log
  let log = null;
  const rbd = r.renderBufferDirect.bind(r);
  r.renderBufferDirect = (camera, scene, geometry, material, object, group) => {
    if (log) {
      const pass = r.getRenderTarget() === ctx.sun.shadow.map ? 'shadow' : 'main';
      const k = `${pass}:${(object.name || object.type).replace(/-\d+$/, '')}`;
      const inst = geometry.isInstancedBufferGeometry ? geometry.instanceCount : object.isInstancedMesh ? object.count : 1;
      const e = (log[k] ??= { calls: 0, instances: 0, indices: geometry.index?.count ?? geometry.attributes.position?.count ?? 0 });
      e.calls++;
      e.instances += inst;
    }
    return rbd(camera, scene, geometry, material, object, group);
  };
  // CPU time of each system's update()
  const upd = {};
  for (const [n, s] of Object.entries(ctx.systems)) {
    if (!s.update) continue;
    const u = s.update.bind(s);
    s.update = (c) => {
      const t = performance.now();
      u(c);
      upd[n] = (upd[n] ?? 0) + performance.now() - t;
    };
  }

  const px = new Uint8Array(4);
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  async function gpu(fn) {
    for (;;) {
      const q = gl.createQuery();
      gl.beginQuery(tq.TIME_ELAPSED_EXT, q);
      fn();
      gl.endQuery(tq.TIME_ELAPSED_EXT);
      while (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) await new Promise((s) => setTimeout(s, 4));
      const ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
      gl.deleteQuery(q);
      if (!gl.getParameter(tq.GPU_DISJOINT_EXT)) return ms;
    }
  }
  const median = (a) => +[...a].sort((x, y) => x - y)[a.length >> 1].toFixed(2);
  let tick = 0;
  const frame = () => {
    tp.setTime(10 + tick++ / 60);
    tp.render();
  };
  const gpuMed = async (fn = frame) => {
    fn(); // grass chunk visibility is decided in update(): settle one frame first
    const a = [];
    for (let i = 0; i < REPS; i++) a.push(await gpu(fn));
    return median(a);
  };
  // Hide by layer mask, not .visible: grass update() rewrites its chunks' .visible every frame.
  const meshes = (re) => {
    const o = [];
    ctx.scene.traverse((x) => re.test(x.name) && x.traverse((m) => o.push(m)));
    return o;
  };
  /**
   * Cost of a thing = median over frames of (frame with it - frame without it), the two measured back
   * to back so GPU clock drift cancels out.
   */
  const paired = async (off, on) => {
    frame();
    const base = [], d = [];
    for (let i = 0; i < REPS; i++) {
      const a = await gpu(frame);
      off();
      const b = await gpu(frame);
      on();
      base.push(a);
      d.push(a - b);
    }
    return [median(base), median(d)];
  };
  const hideCost = (re) => {
    const o = meshes(re);
    const masks = o.map((m) => m.layers.mask);
    return paired(() => o.forEach((m) => (m.layers.mask = 0)), () => o.forEach((m, i) => (m.layers.mask = masks[i])));
  };
  const directFrame = () => {
    tp.setTime(10 + tick++ / 60);
    for (const s of Object.values(ctx.systems)) s.update?.(ctx);
    r.setRenderTarget(null);
    r.render(ctx.scene, ctx.camera);
  };

  // a pure meadow and a forest spot (Fibonacci sphere, first match)
  const p = ctx.planet, V = ctx.camera.position.constructor;
  let meadow = null, forest = null;
  for (let i = 0; i < 4000 && !(meadow && forest); i++) {
    const y = (i / 4000) * 2 - 1, s = Math.sqrt(1 - y * y);
    const d = new V(Math.sin(i * 2.4) * s, y, Math.cos(i * 2.4) * s);
    const b = p.biomeAt(d);
    if (!meadow && b.grass > 0.9 && b.village < 0.05 && b.forest < 0.05) meadow = d;
    if (!forest && b.forest > 0.6) forest = d;
  }
  const views = { orbit: () => tp.setCamera(0, 40, 190, 0, 0, 0) };
  if (meadow) views.meadow = () => tp.setGroundView(meadow.x, meadow.y, meadow.z, 1.7, 30, -5);
  if (forest) views.forest = () => tp.setGroundView(forest.x, forest.y, forest.z, 1.7, 30, 0);

  tp.setSunAngle(0.6); // daytime
  tp.setTime(10);
  // compile every program first, also the variants of a straight-to-canvas render (noPost)
  for (const v of Object.values(views)) for (let i = 0; i < 5; i++) { v(); tp.render(); directFrame(); }
  sync();

  const SYS = [
    ['grass', /^(grass|flowers)/], ['forest', /^forest$/], ['clouds', /^clouds$/], ['terrain', /^terrain/],
    ['ocean', /^ocean$/], ['village', /^village$/], ['sky', /^(sky|stars)$/],
  ];
  const out = { canvas: [ctx.canvas.width, ctx.canvas.height], R: p.radius, shadowMap: ctx.sun.shadow.mapSize.toArray(), views: {} };
  for (const [name, v] of Object.entries(views)) {
    v();
    const o = { gpu: await gpuMed() };
    for (const [sys, re] of SYS) o[sys] = (await hideCost(re))[1];
    o.shadowUpdate = (await paired(
      () => { r.shadowMap.autoUpdate = false; r.shadowMap.needsUpdate = false; },
      () => { r.shadowMap.autoUpdate = true; },
    ))[1];
    // post: the same frame without post's targets and passes
    {
      directFrame();
      const d = [];
      for (let i = 0; i < REPS; i++) d.push((await gpu(frame)) - (await gpu(directFrame)));
      o.post = median(d);
    }
    const wall = [];
    for (let i = 0; i < REPS; i++) {
      const t = performance.now();
      frame();
      sync();
      wall.push(performance.now() - t);
    }
    o.wall = median(wall);
    r.info.reset();
    log = {};
    for (const k in upd) delete upd[k];
    frame();
    sync();
    o.calls = r.info.render.calls;
    o.triangles = r.info.render.triangles;
    o.update = Object.fromEntries(Object.entries(upd).map(([k, ms]) => [k, +ms.toFixed(3)]));
    o.draws = log;
    log = null;
    out.views[name] = o;
  }
  return out;
}, REPS);
await checkErrors();

console.log(`canvas ${res.canvas.join('x')}, planet R ${res.R}, shadow map ${res.shadowMap.join('x')}, ${REPS} frames per row\n`);
const names = Object.keys(res.views);
const rows = Object.keys(res.views[names[0]]).filter((k) => typeof res.views[names[0]][k] === 'number');
console.log(['ms'.padEnd(18), ...names.map((n) => n.padStart(16))].join(''));
for (const k of rows) console.log([k.padEnd(18), ...names.map((n) => `${res.views[n][k]}`.padStart(16))].join(''));
console.log('\ngpu = the whole frame; every other ms row = what that part costs (paired difference)');
for (const n of names) {
  const v = res.views[n];
  console.log(`\n${n}: update() ms ${JSON.stringify(v.update)}`);
  for (const [k, d] of Object.entries(v.draws)) console.log(`  ${k.padEnd(34)} calls ${String(d.calls).padStart(3)}  instances ${String(d.instances).padStart(6)}  indices/inst ${d.indices}`);
}
if (OUT) {
  fs.writeFileSync(OUT, JSON.stringify(res, null, 1));
  console.log(`\nwrote ${OUT}`);
}
await close(0);
