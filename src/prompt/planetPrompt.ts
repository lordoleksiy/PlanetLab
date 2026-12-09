// Prompt -> Planet, the model-independent half: the instructions, the reply schema, the user message
// built from the game state, and the clamp that turns a reply into a valid PlanetSpec. Shared by the
// dev-server Claude endpoint (server/planetAgent.ts), the in-browser OpenRouter client and tools.
import { z } from 'zod';
import { REGION_BIOMES, type PlanetSpec, type RegionEdit } from '../core/planetSpec';

// ---------------------------------------------------------------------------------------------
// Wire format: what the model reads and writes. A flat version of PlanetSpec with no unions and no
// optional fields (flags and lists instead), because structured-output grammars grow quickly with
// every nullable or union (Claude rejects the nested PlanetSpec as "compiled grammar too large").
// Numeric ranges are not expressible either; sanitize() clamps them.
// ---------------------------------------------------------------------------------------------
const FEATURE_KINDS = ['spawn', 'village', 'windmill', 'lighthouse', 'forest', 'hills'] as const;
const WIRE_BIOMES = ['keep', ...REGION_BIOMES] as [string, ...string[]];
// fresh schema objects each time, so the JSON schema inlines them instead of emitting $refs
const vec3 = () => z.array(z.number());
const WireSpecSchema = z.object({
  seed: z.number(),
  radius: z.number(),
  relief: z.number(),
  seaDepth: z.number(),
  seaLevel: z.number(),
  randomContinents: z.boolean(),
  randomCount: z.number(),
  randomMinRadius: z.number(),
  randomMaxRadius: z.number(),
  blobs: z.array(z.object({ dir: vec3(), radius: z.number() })),
  features: z.array(z.object({ kind: z.enum(FEATURE_KINDS), dir: vec3(), radius: z.number(), height: z.number() })),
  climate: z.boolean(),
  temperature: z.number(),
  moisture: z.number(),
  regions: z.array(
    z.object({ label: z.string(), dir: vec3(), radius: z.number(), raise: z.number(), flatten: z.boolean(), flattenTo: z.number(), biome: z.enum(WIRE_BIOMES) }),
  ),
});
export const ResultSchema = z.object({
  action: z.enum(['apply', 'undo', 'none']),
  summary: z.string(),
  spec: WireSpecSchema,
});
export type WireSpec = z.infer<typeof WireSpecSchema>;

/** PlanetSpec -> wire (what the model is shown, so it can copy what it does not change). */
export function toWire(s: PlanetSpec): WireSpec {
  const c = s.continents;
  const f = s.features;
  const r3 = (v: number[]) => v.map((x) => +x.toFixed(4));
  return {
    seed: s.seed,
    radius: s.radius,
    relief: s.terrain.relief,
    seaDepth: s.terrain.seaDepth,
    seaLevel: s.terrain.seaLevel,
    randomContinents: c.kind === 'random',
    randomCount: c.kind === 'random' ? c.count : 0,
    randomMinRadius: c.kind === 'random' ? c.minRadius : 0,
    randomMaxRadius: c.kind === 'random' ? c.maxRadius : 0,
    blobs: c.kind === 'blobs' ? c.blobs.map((b) => ({ dir: r3(b.dir), radius: b.radius })) : [],
    features: FEATURE_KINDS.flatMap((k) => {
      const p = f[k] as { dir: number[]; radius?: number; height?: number } | undefined;
      return p ? [{ kind: k, dir: r3(p.dir), radius: p.radius ?? 0, height: p.height ?? 0 }] : [];
    }),
    climate: !!s.climate,
    temperature: s.climate?.temperature ?? 0,
    moisture: s.climate?.moisture ?? 0,
    regions: (s.regions ?? []).map((r) => ({
      label: r.label, dir: r3(r.dir), radius: r.radius, raise: r.raise ?? 0, flatten: r.flatten != null, flattenTo: r.flatten ?? 0, biome: r.biome ?? 'keep',
    })),
  };
}

export interface PlanetRequest {
  prompt: string;
  spec: PlanetSpec;
  /** Earlier turns, oldest first: what the player asked and what was done. */
  history: { prompt: string; summary: string }[];
  /**
   * Where the player stands and the point they aim at with the crosshair (unit directions), plus how far
   * away that point is in metres. When the crosshair hits nothing (sky), target is ~25 m ahead.
   */
  player?: { dir: [number, number, number]; target: [number, number, number]; targetDist?: number };
}
export interface PlanetResponse {
  action: 'apply' | 'undo' | 'none';
  summary: string;
  spec: PlanetSpec | null;
}

export const SYSTEM = `You reshape a small walkable planet from the player's words. The planet is plain data (the spec below) and the game rebuilds the world from whatever spec you return.

The spec, field by field:
- seed: integer; changes all the terrain noise and the random continents. Keep it unless asked for a new or different world.
- radius: sea-level radius in metres. 60 is the default; 20..120 is sensible (the player is 1.7 m tall).
- relief: multiplies hill height on land (1 default, 0.3 nearly flat, 2.5 rugged). seaDepth: depth of the open sea (7 default). seaLevel: raises (+) or lowers (-) the sea in metres (floods or drains the coasts; -3 exposes a lot of seabed, +2 drowns beaches).
- Land: either blobs (randomContinents false): hand-placed land, each {dir, radius} where radius is an ANGLE in radians (0.2 an island, 0.6 a continent, 1.2 half the world); or randomContinents true: randomCount blobs with angular radii between randomMinRadius and randomMaxRadius, scattered from the seed (land is also raised under every feature). The fields of the unused mode are ignored.
- features: list of placed things, at most one of each kind. spawn (required) is where the player appears; village (11 cottages around a square), windmill (on a knoll), lighthouse (put it on a coast), forest (pine forest), hills (rolling hills). Leaving a kind out removes it. radius in metres: village ~21.6, windmill ~18, lighthouse ~8.1, forest ~31, hills ~45; height (metres above sea) for village ~2.2, windmill ~8.5, lighthouse ~5, 0 for the rest. Buildings keep their real size, so on a small planet keep few features.
- climate false = temperate (the hand-made look) and temperature / moisture are ignored. climate true: temperature and moisture each in -1..1. temperature -1 frozen (snow down to the shore), -0.4 snowy uplands and polar caps, 0 temperate, 0.5 warm and drier, 1 scorching. moisture -1 desert dry, 0 normal, 0.6+ boggy lowlands. Climate repaints the whole planet; it does not move land.
- regions: local edits applied in order, each {label, dir, radius (metres along the surface), raise (metres: + mountain, - basin, 0 none), flatten (true pulls the ground to flattenTo metres above sea level), biome}. biome: keep (no repaint), ${REGION_BIOMES.join(', ')}. meadow clears snow/dry/wet/forest back to grass; forest grows pines; desert is dry ochre ground; snow; tundra is patchy snow on dry ground; swamp is bog with puddles in lowland; rock is bare stone. Typical: a mountain raise 6..14 radius 15..30; a lake raise -6 radius 10..20 (below sea level it fills with sea water); an island raise 4..6 in the sea; a plateau flatten true, flattenTo 5.
  A region changes ONLY what its fields say, inside its radius. Give each a short descriptive label in the player's language.

Directions: every dir is [x, y, z] from the planet centre (any length). +y is north. To move d metres from direction u along the surface, rotate u by d / radius radians. Use the named places and the player's position you are given: "here / there / this spot / ahead / in front" all mean the TARGET point the player aims at with the crosshair, unless they clearly mean where they stand ("under me", "where I stand"). Centre local edits on the target.

Rules:
- Change only what the player asked for. For a local request append one region (or edit the one they refer to by label) and copy everything else exactly. For a planet-wide request change climate / sea / relief. For "a new planet / create a world ...", design a whole new spec (new seed, land, features, climate, regions as the description implies).
- "undo", "cancel that", "go back", "скасуй", "поверни як було" and the like mean action "undo". Requests that are not about the planet, or impossible ones, get action "none" with a short reply. For undo and none, return the current spec unchanged.
- summary: one or two plain sentences in the player's language saying what you changed and where (name the place).`;

/** Wire -> PlanetSpec: clamp everything the schema cannot bound and turn flags into absent fields. */
export function sanitize(w: WireSpec): PlanetSpec {
  const cl = (x: number, a: number, b: number) => (Number.isFinite(x) ? Math.min(b, Math.max(a, x)) : a);
  const v3 = (v: number[]): [number, number, number] => {
    const [x = 0, y = 0, z = 1] = v;
    return Math.hypot(x, y, z) > 1e-6 ? [x, y, z] : [0, 0, 1];
  };
  const R = cl(w.radius, 8, 150);
  const continents: PlanetSpec['continents'] = w.randomContinents
    ? { kind: 'random', count: Math.round(cl(w.randomCount, 0, 24)), minRadius: cl(w.randomMinRadius, 0.03, 1.2), maxRadius: cl(Math.max(w.randomMaxRadius, w.randomMinRadius), 0.03, 1.6) }
    : { kind: 'blobs', blobs: w.blobs.slice(0, 32).map((b) => ({ dir: v3(b.dir), radius: cl(b.radius, 0.03, 1.6) })) };
  const MAX_R = { village: 40, windmill: 30, lighthouse: 15, forest: R * 2, hills: R * 2 } as const;
  const features: PlanetSpec['features'] = { spawn: { dir: [0, 0, 1] } };
  let spawn = false;
  for (const f of w.features) {
    if (f.kind === 'spawn') {
      if (!spawn) features.spawn = { dir: v3(f.dir) };
      spawn = true;
    } else if (!features[f.kind]) {
      const radius = cl(f.radius, f.kind === 'forest' || f.kind === 'hills' ? 3 : 2, MAX_R[f.kind]);
      if (f.kind === 'forest' || f.kind === 'hills') features[f.kind] = { dir: v3(f.dir), radius };
      else features[f.kind] = { dir: v3(f.dir), radius, height: cl(f.height, 0, 20) };
    }
  }
  // no spawn given: stand at the village, or wherever the first feature is
  if (!spawn) {
    const first = features.village ?? features.windmill ?? features.lighthouse ?? features.forest ?? features.hills;
    if (first) features.spawn = { dir: [...first.dir] };
  }
  const regions: RegionEdit[] = w.regions.slice(0, 32).map((r) => {
    const out: RegionEdit = { label: String(r.label).slice(0, 60), dir: v3(r.dir), radius: cl(r.radius, 1, R * Math.PI) };
    if (Number.isFinite(r.raise) && r.raise !== 0) out.raise = cl(r.raise, -20, 25);
    if (r.flatten) out.flatten = cl(r.flattenTo, -10, 20);
    if (r.biome !== 'keep' && (REGION_BIOMES as readonly string[]).includes(r.biome)) out.biome = r.biome as RegionEdit['biome'];
    return out;
  });
  // a fresh spec in the current shape; generators are not on the wire: the caller carries them
  // (carryGenerators in core/planetSpec.ts)
  const spec: PlanetSpec = {
    version: 2,
    seed: Math.round(cl(w.seed, -2147483648, 2147483647)),
    radius: R,
    terrain: { seaDepth: cl(w.seaDepth, 0.5, 25), relief: cl(w.relief, 0, 4), seaLevel: cl(w.seaLevel, -10, 10) },
    continents,
    features,
    // ~0.5 m cells at any radius, like the default (192 at R = 60), even, within what bakes in seconds
    gridN: Math.max(48, Math.min(384, 2 * Math.round((3.2 * R) / 2))),
  };
  if (w.climate) spec.climate = { temperature: cl(w.temperature, -1, 1), moisture: cl(w.moisture, -1, 1) };
  if (regions.length) spec.regions = regions;
  return spec;
}

/** The user turn: current spec, named places, where the player is, recent history, then the request. */
export function buildUserMessage(req: PlanetRequest): string {
  const s = req.spec;
  const r4 = (v: number[]) => JSON.stringify(v.map((x) => +x.toFixed(4)));
  const places = toWire(s).features.map((f) => `- ${f.kind}: dir ${r4(f.dir)}`)
    .concat((s.regions ?? []).map((r) => `- region "${r.label}": dir ${r4(r.dir)}, radius ${r.radius} m`));
  const context = [
    `Current spec:\n${JSON.stringify(toWire(s))}`,
    `Named places:\n${places.join('\n') || '(none)'}`,
    req.player
      ? `Player stands at dir ${r4(req.player.dir)}; they aim the crosshair at the TARGET dir ${r4(req.player.target)}${req.player.targetDist != null ? ` (${Math.round(req.player.targetDist)} m away)` : ''}.`
      : 'Player position unknown (title screen).',
    req.history.length ? `Earlier in this session:\n${req.history.slice(-8).map((h) => `- "${h.prompt}" -> ${h.summary}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
  return `${context}\n\nPlayer says: ${req.prompt}`;
}
