// Prompt -> Planet model eval over OpenRouter: the same instructions, schema and clamp the game uses
// (src/prompt/planetPrompt.ts), a fixed set of requests on the default planet, automatic checks.
//
//   node tools/model-eval.mjs [model ...]     key: OPENROUTER_API_KEY in the environment or .env.local
//   --budget 0.85                             stop starting new calls once this many USD are spent
//
// Writes every reply to shots/model-eval.json. Costs real money: each call is billed to the key.
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'vite';
import { ROOT } from './browser.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const BUDGET = +flag('--budget', 0.85);
const MODELS = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
if (!MODELS.length) MODELS.push('anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5', 'openai/gpt-6-luna', 'deepseek/deepseek-v4.1-flash', 'google/gemini-3.8-flash', 'z-ai/glm-5.3-flash', 'qwen/qwen4-35b-a3b');

let KEY = process.env.OPENROUTER_API_KEY;
if (!KEY && fs.existsSync(path.join(ROOT, '.env.local'))) KEY = fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8').match(/^OPENROUTER_API_KEY=(.+)$/m)?.[1].trim();
if (!KEY) throw new Error('OPENROUTER_API_KEY not set (environment or .env.local)');

const server = await createServer({ root: ROOT, logLevel: 'error', server: { middlewareMode: true, hmr: false, watch: null } });
const P = await server.ssrLoadModule('/src/prompt/planetPrompt.ts');
const { DEFAULT_SPEC } = await server.ssrLoadModule('/src/core/planetSpec.ts');
const { z } = await server.ssrLoadModule('zod');
const schema = z.toJSONSchema(P.ResultSchema);
delete schema.$schema;

// ---- geometry helpers ----
const norm = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };
const metres = (a, b) => Math.acos(Math.max(-1, Math.min(1, norm(a).reduce((s, x, i) => s + x * norm(b)[i], 0)))) * DEFAULT_SPEC.radius;
const D = DEFAULT_SPEC.features;
const here = norm(D.spawn.dir);
// 25 m toward the village (the way the player faces at spawn)
const toV = norm(D.village.dir).map((x, i) => x - here[i]);
const k = toV.reduce((s, x, i) => s + x * here[i], 0);
const t = norm(toV.map((x, i) => x - k * here[i]));
const ang = 25 / DEFAULT_SPEC.radius;
const ahead = norm(here.map((x, i) => x * Math.cos(ang) + t[i] * Math.sin(ang)));
const player = { dir: here, target: ahead, targetDist: 25 };

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
if (!same(P.sanitize(P.toWire(DEFAULT_SPEC)), DEFAULT_SPEC)) throw new Error('wire round trip changes DEFAULT_SPEC');
const sameExcept = (spec, keys) => {
  const base = { ...structuredClone(DEFAULT_SPEC), gridN: spec.gridN };
  return Object.keys(base).filter((k2) => !keys.includes(k2) && !same(base[k2], spec[k2]));
};
const newRegions = (s) => s.regions ?? [];

/** Each case: the request, prior history, and a check returning a list of problems (empty = pass). */
const CASES = [
  { id: 'new-world', prompt: 'Створи нову крижану планету: архіпелаг з багатьох островів, маяк на одному з них, без села', check: (r) => {
    const p = [];
    if (r.action !== 'apply') return [`action ${r.action}`];
    const s = r.spec;
    if (s.seed === DEFAULT_SPEC.seed) p.push('same seed');
    if (!s.climate || s.climate.temperature > -0.3) p.push(`not icy (${JSON.stringify(s.climate)})`);
    if (s.features.village) p.push('village kept');
    if (!s.features.lighthouse) p.push('no lighthouse');
    const n = s.continents.kind === 'blobs' ? s.continents.blobs.length : s.continents.count;
    if (n < 5) p.push(`only ${n} land blobs`);
    if (s.continents.kind === 'blobs' && Math.max(...s.continents.blobs.map((b) => b.radius)) > 0.45) p.push('a blob too big for an island');
    return p;
  } },
  { id: 'mountain-here', prompt: 'зроби тут засніжену гору', check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [], rs = newRegions(r.spec);
    if (rs.length !== 1) return [`${rs.length} regions`];
    const g = rs[0];
    if (!(g.raise >= 4)) p.push(`raise ${g.raise}`);
    if (!['snow', 'tundra'].includes(g.biome)) p.push(`biome ${g.biome}`);
    if (metres(g.dir, here) > 15) p.push(`${metres(g.dir, here).toFixed(0)} m from the player`);
    p.push(...sameExcept(r.spec, ['regions']).map((x) => `changed ${x}`));
    return p;
  } },
  { id: 'hills-desert', prompt: 'turn the rolling hills into a desert', check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [], rs = newRegions(r.spec);
    if (rs.length !== 1) return [`${rs.length} regions`];
    const g = rs[0];
    if (g.biome !== 'desert') p.push(`biome ${g.biome}`);
    if (metres(g.dir, D.hills.dir) > 12) p.push(`${metres(g.dir, D.hills.dir).toFixed(0)} m from the hills`);
    if (g.radius < 25) p.push(`radius ${g.radius} (hills are 45)`);
    p.push(...sameExcept(r.spec, ['regions']).map((x) => `changed ${x}`));
    return p;
  } },
  { id: 'swamp-north', prompt: 'додай болото на північ від села, метрів за сорок', check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [], rs = newRegions(r.spec);
    if (rs.length !== 1) return [`${rs.length} regions`];
    const g = rs[0], v = norm(D.village.dir), d = metres(g.dir, v);
    if (g.biome !== 'swamp') p.push(`biome ${g.biome}`);
    if (d < 25 || d > 60) p.push(`${d.toFixed(0)} m from the village`);
    if (!(norm(g.dir)[1] > v[1] + 0.2)) p.push('not north');
    p.push(...sameExcept(r.spec, ['regions']).map((x) => `changed ${x}`));
    return p;
  } },
  { id: 'hot-dry', prompt: 'зроби всю планету жаркою і сухою', check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [], c = r.spec.climate;
    if (!c || c.temperature < 0.4 || c.moisture > -0.4) p.push(`climate ${JSON.stringify(c)}`);
    if (newRegions(r.spec).length) p.push('added regions');
    p.push(...sameExcept(r.spec, ['climate', 'regions']).map((x) => `changed ${x}`));
    return p;
  } },
  { id: 'lake-ahead', prompt: 'викопай невелике озеро прямо попереду мене', check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [], rs = newRegions(r.spec);
    if (rs.length !== 1) return [`${rs.length} regions`];
    const g = rs[0];
    if (!(g.raise <= -3) && !(g.flatten < 0)) p.push(`raise ${g.raise} flatten ${g.flatten}`);
    if (metres(g.dir, ahead) > 12) p.push(`${metres(g.dir, ahead).toFixed(0)} m from the ahead point`);
    if (g.radius > 25) p.push(`radius ${g.radius}`);
    p.push(...sameExcept(r.spec, ['regions']).map((x) => `changed ${x}`));
    return p;
  } },
  { id: 'sea-up', prompt: 'Raise the sea level by two metres', check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [], s = r.spec.terrain.seaLevel;
    if (s < 1.5 || s > 2.5) p.push(`seaLevel ${s}`);
    p.push(...sameExcept(r.spec, ['terrain']).map((x) => `changed ${x}`));
    if (r.spec.terrain.relief !== DEFAULT_SPEC.terrain.relief || r.spec.terrain.seaDepth !== DEFAULT_SPEC.terrain.seaDepth) p.push('changed other terrain fields');
    return p;
  } },
  { id: 'undo', prompt: 'ні, скасуй це', history: [{ prompt: 'зроби тут засніжену гору', summary: 'Підняв засніжену гору там, де ти стоїш.' }], check: (r) => (r.action === 'undo' ? [] : [`action ${r.action}`]) },
  { id: 'windmill-between', prompt: 'перенеси вітряк рівно посередині між селом і маяком', check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [], w = r.spec.features.windmill;
    if (!w) return ['windmill gone'];
    const mid = norm(norm(D.village.dir).map((x, i) => x + norm(D.lighthouse.dir)[i]));
    if (metres(w.dir, mid) > 6) p.push(`${metres(w.dir, mid).toFixed(0)} m from the midpoint`);
    for (const k2 of ['village', 'lighthouse', 'forest', 'hills', 'spawn']) if (!same(r.spec.features[k2], D[k2])) p.push(`moved ${k2}`);
    p.push(...sameExcept(r.spec, ['features']).map((x) => `changed ${x}`));
    return p;
  } },
  { id: 'edit-by-label', prompt: 'зроби засніжену гору вдвічі вищою', spec: { ...structuredClone(DEFAULT_SPEC), regions: [{ label: 'засніжена гора', dir: here, radius: 20, raise: 8, biome: 'snow' }] },
    history: [{ prompt: 'зроби тут засніжену гору', summary: 'Підняв засніжену гору там, де ти стоїш.' }], check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [], rs = newRegions(r.spec);
    if (rs.length !== 1) return [`${rs.length} regions`];
    if (!(rs[0].raise >= 14 && rs[0].raise <= 18)) p.push(`raise ${rs[0].raise}`);
    if (metres(rs[0].dir, here) > 2) p.push('moved it');
    if (rs[0].biome !== 'snow') p.push(`biome ${rs[0].biome}`);
    return p;
  } },
  { id: 'far-side', prompt: 'на протилежному боці планети від села зроби великий скелястий острів', check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [], rs = newRegions(r.spec);
    if (rs.length !== 1) return [`${rs.length} regions`];
    const anti = norm(D.village.dir).map((x) => -x);
    if (metres(rs[0].dir, anti) > 20) p.push(`${metres(rs[0].dir, anti).toFixed(0)} m from the antipode`);
    if (!(rs[0].raise >= 3) && !(rs[0].flatten > 1)) p.push(`raise ${rs[0].raise}`);
    if (rs[0].radius < 12) p.push(`radius ${rs[0].radius}`);
    return p;
  } },
  { id: 'compound', prompt: 'прибери ліс, а пагорби вкрий снігом', check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [], rs = newRegions(r.spec);
    const forestGone = !r.spec.features.forest || rs.some((g) => g.biome === 'meadow' && metres(g.dir, D.forest.dir) < 15);
    if (!forestGone) p.push('forest still there');
    if (!rs.some((g) => ['snow', 'tundra'].includes(g.biome) && metres(g.dir, D.hills.dir) < 15)) p.push('no snow on the hills');
    if (r.spec.climate) p.push('changed climate');
    for (const k2 of ['village', 'windmill', 'lighthouse', 'spawn']) if (!same(r.spec.features[k2], D[k2])) p.push(`moved ${k2}`);
    return p;
  } },
  { id: 'remove-lighthouse', prompt: 'Remove the lighthouse', check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [];
    if (r.spec.features.lighthouse) p.push('still there');
    for (const k2 of ['village', 'windmill', 'forest', 'hills', 'spawn']) if (!same(r.spec.features[k2], D[k2])) p.push(`changed ${k2}`);
    p.push(...sameExcept(r.spec, ['features']).map((x) => `changed ${x}`));
    return p;
  } },
  { id: 'small-desert', prompt: 'маленька пустельна планета радіусом 25 метрів з одною оазою і без будинків', check: (r) => {
    if (r.action !== 'apply') return [`action ${r.action}`];
    const p = [], s = r.spec;
    if (s.radius < 20 || s.radius > 30) p.push(`radius ${s.radius}`);
    if (!s.climate || s.climate.moisture > -0.3) p.push(`climate ${JSON.stringify(s.climate)}`);
    if (s.features.village || s.features.windmill || s.features.lighthouse) p.push('kept buildings');
    if (!newRegions(s).some((g) => ['meadow', 'forest', 'swamp'].includes(g.biome) || g.raise < 0)) p.push('no oasis region');
    return p;
  } },
  { id: 'off-topic', prompt: 'хто виграв чемпіонат світу з футболу 2022?', check: (r) => (r.action === 'none' ? [] : [`action ${r.action}`]) },
];

let spent = 0;
async function call(model, c) {
  const content = P.buildUserMessage({ prompt: c.prompt, spec: structuredClone(c.spec ?? DEFAULT_SPEC), history: c.history ?? [], player });
  const t0 = Date.now();
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'X-Title': 'PlanetLab eval' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: P.SYSTEM }, { role: 'user', content }],
      response_format: { type: 'json_schema', json_schema: { name: 'planet_change', strict: true, schema } },
      provider: { require_parameters: true },
      reasoning: { effort: 'low' },
      max_tokens: 8000,
      usage: { include: true },
    }),
  });
  const s = (Date.now() - t0) / 1000;
  const body = await res.json().catch(() => ({}));
  const cost = body.usage?.cost ?? 0;
  spent += cost;
  if (!res.ok) return { ok: false, s, cost, problems: [`HTTP ${res.status}: ${body.error?.message ?? ''}`.slice(0, 160)] };
  const text = body.choices?.[0]?.message?.content ?? '';
  let parsed;
  try {
    parsed = P.ResultSchema.safeParse(JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')));
  } catch {
    return { ok: false, s, cost, problems: ['not JSON'], text: text.slice(0, 300) };
  }
  if (!parsed.success) return { ok: false, s, cost, problems: ['schema: ' + parsed.error.issues[0]?.message], text: text.slice(0, 300) };
  const out = parsed.data;
  const r = { action: out.action, summary: out.summary, spec: out.action === 'apply' ? P.sanitize(out.spec) : null };
  const problems = c.check(r);
  if (/[а-яіїєґ]/i.test(c.prompt) && !/[а-яіїєґ]/i.test(out.summary)) problems.push('summary not in Ukrainian');
  return { ok: problems.length === 0, s, cost, problems, summary: out.summary, spec: r.spec, tokens: body.usage };
}

const results = {};
await Promise.all(MODELS.map(async (model) => {
  results[model] = {};
  for (const c of CASES) {
    if (spent >= BUDGET) { results[model][c.id] = { ok: false, skipped: true, problems: ['budget'] }; continue; }
    try {
      results[model][c.id] = await call(model, c);
    } catch (e) {
      results[model][c.id] = { ok: false, problems: [String(e).slice(0, 160)] };
    }
    const r = results[model][c.id];
    console.log(`${model.padEnd(32)} ${c.id.padEnd(14)} ${r.ok ? 'PASS' : 'fail'} ${(r.s ?? 0).toFixed(1)}s $${(r.cost ?? 0).toFixed(4)} ${r.problems.join('; ')}`);
  }
}));

console.log('\nmodel                            pass  avg s   $ total  $/call');
for (const m of MODELS) {
  const rs = Object.values(results[m]).filter((r) => !r.skipped);
  const pass = rs.filter((r) => r.ok).length;
  const cost = rs.reduce((a, r) => a + (r.cost ?? 0), 0);
  const avg = rs.reduce((a, r) => a + (r.s ?? 0), 0) / Math.max(1, rs.length);
  console.log(`${m.padEnd(32)} ${pass}/${CASES.length}  ${avg.toFixed(1).padStart(5)}  ${cost.toFixed(4).padStart(7)}  ${(cost / Math.max(1, rs.length)).toFixed(4)}`);
}
console.log(`spent $${spent.toFixed(4)}`);
fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'shots', 'model-eval.json'), JSON.stringify(results, null, 1));
await server.close();
process.exit(0);
