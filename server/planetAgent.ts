// Prompt -> Planet: one Claude call turns a sentence into the next PlanetSpec.
// Runs only inside the Vite dev server (see vite.config.ts), so the API credentials never reach the page.
// Credentials: `ant auth login`, or ANTHROPIC_API_KEY in the environment of `pnpm dev`.
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { REGION_BIOMES, type PlanetSpec, type RegionEdit } from '../src/core/planetSpec';

const MODEL = 'claude-opus-5-5';

// ---------------------------------------------------------------------------------------------
// Output schema. Optional spec fields are nullable here (null = absent); numeric ranges are not
// expressible in structured outputs, so they are clamped after parsing (sanitize below).
// ---------------------------------------------------------------------------------------------
const Vec3 = z.array(z.number()).describe('[x, y, z] direction from the planet centre; need not be normalised');
const Placed = z.object({ dir: Vec3, radius: z.number(), height: z.number() });
const Area = z.object({ dir: Vec3, radius: z.number() });
const SpecSchema = z.object({
  seed: z.number(),
  radius: z.number().describe('sea-level radius in metres'),
  terrain: z.object({ seaDepth: z.number(), relief: z.number(), seaLevel: z.number() }),
  continents: z.union([
    z.object({ kind: z.literal('blobs'), blobs: z.array(z.object({ dir: Vec3, radius: z.number().describe('angular radius, radians') })) }),
    z.object({ kind: z.literal('random'), count: z.number(), minRadius: z.number(), maxRadius: z.number() }),
  ]),
  features: z.object({
    spawn: z.object({ dir: Vec3 }),
    village: Placed.nullable(),
    windmill: Placed.nullable(),
    lighthouse: Placed.nullable(),
    forest: Area.nullable(),
    hills: Area.nullable(),
  }),
  climate: z.object({ temperature: z.number(), moisture: z.number() }).nullable(),
  regions: z.array(
    z.object({
      label: z.string(),
      dir: Vec3,
      radius: z.number(),
      raise: z.number().nullable(),
      flatten: z.number().nullable(),
      biome: z.enum(REGION_BIOMES as unknown as [string, ...string[]]).nullable(),
    }),
  ),
});
export const ResultSchema = z.object({
  action: z.enum(['apply', 'undo', 'none']).describe('apply = spec is the next planet; undo = revert the last change; none = change nothing (answer in summary)'),
  summary: z.string().describe("One or two sentences for the player, in the player's language: what changed and where."),
  spec: SpecSchema.nullable().describe('The complete next PlanetSpec when action is apply, else null'),
});
type WireSpec = z.infer<typeof SpecSchema>;

export interface PlanetRequest {
  prompt: string;
  spec: PlanetSpec;
  /** Earlier turns, oldest first: what the player asked and what was done. */
  history: { prompt: string; summary: string }[];
  /** Where the player stands and a point ~25 m ahead of them (unit directions). */
  player?: { dir: [number, number, number]; ahead: [number, number, number] };
}
export interface PlanetResponse {
  action: 'apply' | 'undo' | 'none';
  summary: string;
  spec: PlanetSpec | null;
}

const SYSTEM = `You reshape a small walkable planet from the player's words. The planet is plain data, a PlanetSpec, and the game rebuilds the world from whatever spec you return.

PlanetSpec, field by field:
- seed: integer; changes all the terrain noise and random continents. Keep it unless asked for a new or different world.
- radius: sea-level radius in metres. 60 is the default; 20..120 is sensible (the player is 1.7 m tall).
- terrain.relief: multiplies hill height on land (1 default, 0.3 nearly flat, 2.5 rugged). terrain.seaDepth: depth of the open sea (7 default). terrain.seaLevel: raises (+) or lowers (-) the sea in metres (floods or drains the coasts; -3 exposes a lot of seabed, +2 drowns beaches).
- continents: {kind:'blobs', blobs:[{dir, radius}]} hand-placed land (radius is an ANGLE in radians: 0.2 an island, 0.6 a continent, 1.2 half the world), or {kind:'random', count, minRadius, maxRadius} scattered from the seed. Land is also raised under every placed feature when random.
- features: where the village (11 cottages around a square), windmill, lighthouse, pine forest and rolling hills are; null removes one (it is neither shaped nor built). spawn.dir is where the player appears. Sizes are metres: village radius ~21.6 height ~2.2; windmill radius ~18 height ~8.5; lighthouse radius ~8.1 height ~5 (put it on a coast); forest radius ~31; hills radius ~45. Buildings keep their real size, so on a small planet keep few features.
- climate: null = temperate (the hand-made look). {temperature, moisture} each in -1..1. temperature -1 frozen (snow down to the shore), -0.4 snowy uplands and polar caps, 0 temperate, 0.5 warm and drier, 1 scorching. moisture -1 desert dry, 0 normal, 0.6+ boggy lowlands. Climate repaints the whole planet; it does not move land.
- regions: local edits applied in order, each {label, dir, radius (metres along the surface), raise (metres, + mountain / - basin, null = none), flatten (target height in metres above sea level, null = none), biome (null = keep)}. biome is one of: ${REGION_BIOMES.join(', ')}. 'meadow' clears snow/dry/wet/forest back to grass; 'forest' grows pines; 'desert' dry ochre ground; 'snow'; 'tundra' patchy snow on dry ground; 'swamp' bog with puddles in lowland; 'rock' bare stone. Typical: a mountain raise 6..14 radius 15..30; a lake raise -6 radius 12..20 (below sea level fills with sea water); an island = raise 4..6 in the sea; a plateau = flatten 5.
  A region changes ONLY what its fields say, inside its radius. Give each a short descriptive label in the player's language.

Directions: every dir is [x, y, z] from the planet centre (any length). +y is north. To move d metres from direction u along the surface, rotate u by d / radius radians. Use the named places and the player's position you are given; "here" means the player's position, "there / ahead / in front" means the ahead point.

Rules:
- Change only what the player asked for. For a local request, append one region (or edit the one they refer to by label) and copy everything else exactly. For a planet-wide request, change climate / terrain fields. For "a new planet / create a world ...", design a whole new spec (new seed, continents, features, climate, regions as the description implies).
- "undo", "cancel that", "go back", "скасуй", "поверни як було" and the like mean action "undo" (spec null). Requests that are not about the planet, or impossible ones, get action "none" with a short reply.
- Return the COMPLETE spec when action is "apply". Keep gridN out of it (the game picks it).
- summary: one or two plain sentences in the player's language saying what you changed and where (name the place).`;

/** Clamp everything the schema cannot bound, and turn nulls back into absent fields. */
function sanitize(w: WireSpec): PlanetSpec {
  const cl = (x: number, a: number, b: number) => (Number.isFinite(x) ? Math.min(b, Math.max(a, x)) : a);
  const v3 = (v: number[]): [number, number, number] => {
    const [x = 0, y = 0, z = 1] = v;
    return Math.hypot(x, y, z) > 1e-6 ? [x, y, z] : [0, 0, 1];
  };
  const R = cl(w.radius, 8, 150);
  const f = w.features;
  const placed = (p: { dir: number[]; radius: number; height: number } | null, maxR: number) =>
    p ? { dir: v3(p.dir), radius: cl(p.radius, 2, maxR), height: cl(p.height, 0, 20) } : undefined;
  const area = (p: { dir: number[]; radius: number } | null) => (p ? { dir: v3(p.dir), radius: cl(p.radius, 3, R * 2) } : undefined);
  const c = w.continents;
  const continents: PlanetSpec['continents'] =
    c.kind === 'blobs'
      ? { kind: 'blobs', blobs: c.blobs.slice(0, 32).map((b) => ({ dir: v3(b.dir), radius: cl(b.radius, 0.03, 1.6) })) }
      : { kind: 'random', count: Math.round(cl(c.count, 0, 24)), minRadius: cl(c.minRadius, 0.03, 1.2), maxRadius: cl(Math.max(c.maxRadius, c.minRadius), 0.03, 1.6) };
  const regions: RegionEdit[] = w.regions.slice(0, 32).map((r) => {
    const out: RegionEdit = { label: String(r.label).slice(0, 60), dir: v3(r.dir), radius: cl(r.radius, 1, R * Math.PI) };
    if (r.raise != null && r.raise !== 0) out.raise = cl(r.raise, -20, 25);
    if (r.flatten != null) out.flatten = cl(r.flatten, -10, 20);
    if (r.biome != null) out.biome = r.biome as RegionEdit['biome'];
    return out;
  });
  const spec: PlanetSpec = {
    seed: Math.round(cl(w.seed, -2147483648, 2147483647)),
    radius: R,
    terrain: { seaDepth: cl(w.terrain.seaDepth, 0.5, 25), relief: cl(w.terrain.relief, 0, 4), seaLevel: cl(w.terrain.seaLevel, -10, 10) },
    continents,
    features: {
      spawn: { dir: v3(f.spawn.dir) },
      village: placed(f.village, 40),
      windmill: placed(f.windmill, 30),
      lighthouse: placed(f.lighthouse, 15),
      forest: area(f.forest),
      hills: area(f.hills),
    },
    // ~0.5 m cells at any radius, like the default (192 at R = 60), even, within what bakes in seconds
    gridN: Math.max(48, Math.min(384, 2 * Math.round((3.2 * R) / 2))),
  };
  for (const k of Object.keys(spec.features) as (keyof PlanetSpec['features'])[]) if (spec.features[k] === undefined) delete spec.features[k];
  if (w.climate) spec.climate = { temperature: cl(w.climate.temperature, -1, 1), moisture: cl(w.climate.moisture, -1, 1) };
  if (regions.length) spec.regions = regions;
  return spec;
}

let client: Anthropic | null = null;

export async function planetAgent(req: PlanetRequest): Promise<PlanetResponse> {
  client ??= new Anthropic();
  const s = req.spec;
  const f = s.features;
  const places = Object.entries({ village: f.village, windmill: f.windmill, lighthouse: f.lighthouse, forest: f.forest, hills: f.hills, spawn: f.spawn })
    .filter(([, p]) => p)
    .map(([k, p]) => `- ${k}: dir ${JSON.stringify(p!.dir)}`)
    .concat((s.regions ?? []).map((r) => `- region "${r.label}": dir ${JSON.stringify(r.dir)}, radius ${r.radius} m`));
  const { gridN: _g, ...specForModel } = s;
  const context = [
    `Current PlanetSpec:\n${JSON.stringify(specForModel)}`,
    `Named places:\n${places.join('\n') || '(none)'}`,
    req.player ? `Player stands at dir ${JSON.stringify(req.player.dir.map((x) => +x.toFixed(4)))}; the point ~25 m ahead of them is dir ${JSON.stringify(req.player.ahead.map((x) => +x.toFixed(4)))}.` : 'Player position unknown (title screen).',
    req.history.length ? `Earlier in this session:\n${req.history.slice(-8).map((h) => `- "${h.prompt}" -> ${h.summary}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');

  const response = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: betaZodOutputFormat(ResultSchema) },
    system: SYSTEM,
    messages: [{ role: 'user', content: `${context}\n\nPlayer says: ${req.prompt}` }],
  });
  if (response.stop_reason === 'refusal') return { action: 'none', summary: 'Claude declined this request.', spec: null };
  if (response.stop_reason === 'max_tokens') throw new Error('the reply was cut off (max_tokens)');
  const out = response.parsed_output;
  if (!out) throw new Error('the reply did not match the schema');
  if (out.action === 'apply' && !out.spec) return { action: 'none', summary: out.summary, spec: null };
  return { action: out.action, summary: out.summary, spec: out.action === 'apply' && out.spec ? sanitize(out.spec) : null };
}
