// A planet as plain data. Everything here is JSON-serialisable: no class instances, no functions.
// `new Planet(spec)` (core/planet.ts) turns it into the terrain every system samples.
//
// Units: world units are metres (the player is ~1.7 tall). Directions are [x, y, z] from the planet
// centre and need not be normalised. Feature sizes are metres along the surface, so a village keeps
// its size on any radius; continent blobs are angles (radians), so continents scale with the planet.

export type Vec3 = [number, number, number];

/** A round patch of land: centre direction + angular radius (radians). */
export interface ContinentBlob {
  dir: Vec3;
  radius: number;
}

export type ContinentSpec =
  /** Hand-placed continents. */
  | { kind: 'blobs'; blobs: ContinentBlob[] }
  /**
   * Continents scattered from the planet seed: `count` blobs with angular radii in [minRadius, maxRadius],
   * plus one blob under every placed feature (village, windmill, lighthouse, forest, hills) so they sit on land.
   */
  | { kind: 'random'; count: number; minRadius: number; maxRadius: number };

/** The village green: flattened to `height` within ~`radius` * 0.56 and blended out by `radius`. */
export interface VillagePlacement {
  dir: Vec3;
  /** Metres from the centre to where the flattening ends. */
  radius: number;
  /** Height of the green above sea level. */
  height: number;
}

/** A round knoll with a flat top for the windmill. */
export interface WindmillPlacement {
  dir: Vec3;
  /** Metres from the centre to the foot of the knoll. */
  radius: number;
  /** Height of the flat top above sea level. */
  height: number;
}

/** A small rocky table on the coast for the lighthouse. */
export interface LighthousePlacement {
  dir: Vec3;
  /** Metres from the centre to where the flattening ends. */
  radius: number;
  /** Height of the table above sea level. */
  height: number;
}

/** A biome area (pine forest, rolling hills): centre + extent. */
export interface AreaPlacement {
  dir: Vec3;
  /** Metres from the centre to the edge of the area. */
  radius: number;
}

/** Ground cover a region can be repainted with. `meadow` clears the other covers back to grass. */
export type RegionBiome = 'meadow' | 'forest' | 'desert' | 'snow' | 'tundra' | 'swamp' | 'rock';
export const REGION_BIOMES: readonly RegionBiome[] = ['meadow', 'forest', 'desert', 'snow', 'tundra', 'swamp', 'rock'];

/**
 * Where a region acts (core/shapes.ts). `circle` (the default): `radius` around `dir`. `ring`: a band
 * `width` wide at `radius` from `dir` (crater rims, atolls). `polyline`: a strip `width` wide along
 * `points` (rivers, ridges, roads). `polygon`: the area inside `points`, softened over `width`.
 */
export type RegionShape = 'circle' | 'ring' | 'polyline' | 'polygon';
export const REGION_SHAPES: readonly RegionShape[] = ['circle', 'ring', 'polyline', 'polygon'];

/**
 * A local edit, applied on top of everything else in list order. Its weight is 1 in the shape's core
 * (inside ~55% of a circle's `radius`) and fades to 0 at its edge.
 *
 * A plain circle with only raise / flatten / biome is built by the original code, so old specs give the
 * same world bit for bit. Any other shape, `edge`, `carve` or `terrace` takes the shaped path.
 */
export interface RegionEdit {
  /** Short name, so later prompts (and undo) can refer to it. */
  label: string;
  /** Centre (circle, ring) or anchor of `points` (polyline, polygon). */
  dir: Vec3;
  /**
   * Circle: metres along the surface from the centre to where the edit fades out. Ring: metres to the
   * middle of the band. Polyline / polygon: not read by the terrain (sanitize sets it to the extent).
   */
  radius: number;
  /** Absent = circle. */
  shape?: RegionShape;
  /** Polyline / polygon vertices as [east, north] metres from `dir` along the surface. */
  points?: [number, number][];
  /** Metres. Ring: band width (default 0.4 radius). Polyline: strip width (default 6). Polygon: soft edge (default 1/4 of its size). */
  width?: number;
  /** 0..1: how ragged the edge is (0 = smooth geometric edge). */
  edge?: number;
  /** Metres added to the ground (negative digs a basin; enough of it floods it). */
  raise?: number;
  /** Pull the ground to this height above sea level (a plateau, a plain). */
  flatten?: number;
  /** Dig down to this many metres below sea level (only lowers): a channel or a lake that fills with water. */
  carve?: number;
  /** Step height in metres: cut the ground into flat terraces. */
  terrace?: number;
  /** Repaint the ground cover. */
  biome?: RegionBiome;
}

/**
 * Planet-wide climate. Absent = the hand-made temperate planet, exactly.
 * temperature: -1 frozen .. 0 temperate .. 1 scorching. moisture: -1 arid .. 0 normal .. 1 soaked.
 */
export interface ClimateSpec {
  temperature: number;
  moisture: number;
}

/** Placement algorithm for grass and forest. `legacy-1` is today's; `cell-2` is planned (keyed per cell). */
export type PlacementGenerator = 'legacy-1' | 'cell-2';

/**
 * Which version of each generator built this world. Part of the spec, so the same spec always gives the
 * same world. Absent fields resolve to the oldest version (`legacy-1`) and are never filled in on load:
 * only upgradeGenerators() changes them (docs/implementation-plan.md, section 5).
 */
export interface GeneratorVersions {
  placement?: PlacementGenerator;
}

export interface PlanetSpec {
  /** Shape version. Absent = 1 (the shape before versioning); migrateSpec() writes 2. */
  version?: 2;
  /** Generator versions. Absent = `legacy-1` everywhere. Never shown to the model. */
  generators?: GeneratorVersions;
  /** Seeds the terrain noise (and the random continents). */
  seed: number;
  /** Sea-level radius in world units. */
  radius: number;
  terrain: {
    /** Depth of the open seabed below sea level. */
    seaDepth: number;
    /** Multiplies the height of land above the shore (1 = the default rolling hills). */
    relief: number;
    /** Raises (+) or lowers (-) the sea relative to the terrain, in metres. */
    seaLevel: number;
  };
  continents: ContinentSpec;
  /** Where things are. A feature that is absent here is not shaped into the terrain and not built. */
  features: {
    /** Where the player starts (required: you have to stand somewhere). */
    spawn: { dir: Vec3 };
    village?: VillagePlacement;
    windmill?: WindmillPlacement;
    lighthouse?: LighthousePlacement;
    forest?: AreaPlacement;
    hills?: AreaPlacement;
  };
  /** Planet-wide climate (snow line, dry and wet ground). Absent = temperate. */
  climate?: ClimateSpec;
  /** Local edits, applied in order after the features. */
  regions?: RegionEdit[];
  /** Cube-sphere grid cells per face edge for the terrain bake (192 -> ~0.5 m spacing at radius 60). Even. */
  gridN: number;
}

/** The original hand-made Tiny Planet. `new Planet(DEFAULT_SPEC)` reproduces it bit for bit. */
export const DEFAULT_SPEC: PlanetSpec = {
  version: 2,
  seed: 1337,
  radius: 60,
  terrain: { seaDepth: 7, relief: 1, seaLevel: 0 },
  continents: {
    kind: 'blobs',
    blobs: [
      { dir: [0, 0.15, 1], radius: 0.66 }, // village continent
      { dir: [0.78, 0.32, 0.54], radius: 0.62 }, // forest
      { dir: [-0.82, 0.22, 0.52], radius: 0.68 }, // hills
      { dir: [-0.1, 0.95, 0.3], radius: 0.5 }, // northern highlands
      { dir: [0.13, -0.5, 0.86], radius: 0.2 }, // the lighthouse cape
      { dir: [0.2, -0.25, -1], radius: 0.3 }, // far-side islands
      { dir: [-0.75, -0.5, -0.45], radius: 0.22 },
      { dir: [0.9, -0.35, -0.35], radius: 0.2 },
      { dir: [0.3, 0.6, -0.75], radius: 0.16 },
    ],
  },
  features: {
    /** On the village green edge, facing the village. */
    spawn: { dir: [-0.06, -0.26, 0.96] },
    village: { dir: [0, -0.12, 1], radius: 21.6, height: 2.2 },
    windmill: { dir: [-0.36, 0.08, 0.93], radius: 18, height: 8.5 },
    lighthouse: { dir: [0.13, -0.5, 0.86], radius: 8.1, height: 5 },
    forest: { dir: [0.78, 0.32, 0.54], radius: 31.2 },
    hills: { dir: [-0.82, 0.22, 0.52], radius: 45 },
  },
  gridN: 192,
};

// ---------------------------------------------------------------------------------------------
// Versioning (docs/implementation-plan.md, sections 3.7 and 5)
// ---------------------------------------------------------------------------------------------

/** The generators a fresh world would use. Only upgradeGenerators() moves a spec to them. */
export const LATEST_GENERATORS = { placement: 'cell-2' } as const satisfies Required<GeneratorVersions>;

/**
 * Generator versions this build can actually run. A spec naming any other one is refused rather than
 * built with a different algorithm, which would give a different world for the same spec. `cell-2` is
 * added here by the phase that implements it.
 */
export const IMPLEMENTED_GENERATORS: { readonly [K in keyof GeneratorVersions]-?: readonly NonNullable<GeneratorVersions[K]>[] } = {
  placement: ['legacy-1'],
};

/** Generator versions with the defaults filled in (what the builders should branch on). */
export function resolveGenerators(spec: PlanetSpec): Required<GeneratorVersions> {
  return { placement: spec.generators?.placement ?? 'legacy-1' };
}

/**
 * Any stored or received spec -> the current shape. v1 (no `version`) -> v2 changes nothing that the world
 * is built from: it only writes `version: 2`. It never adds, removes or changes `generators`, so an old
 * planet keeps its algorithm. Idempotent. Throws on what it cannot read; deep validation of the fields is
 * Planet's (new Planet(spec) throws on a bad radius, gridN, region...).
 */
export function migrateSpec(raw: unknown): PlanetSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('PlanetSpec must be an object');
  const r = raw as Record<string, unknown>;
  const v = r.version ?? 1;
  if (v !== 1 && v !== 2) throw new Error(`PlanetSpec.version ${JSON.stringify(v)} is not supported (this build reads 1 and 2)`);
  const g = r.generators;
  if (g !== undefined) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) throw new Error('PlanetSpec.generators must be an object');
    for (const [k, id] of Object.entries(g)) {
      const ok = (IMPLEMENTED_GENERATORS as Record<string, readonly string[]>)[k];
      if (!ok) throw new Error(`PlanetSpec.generators.${k} is not a known generator`);
      if (!ok.includes(id as string)) throw new Error(`PlanetSpec.generators.${k} = ${JSON.stringify(id)} is not available in this build (have: ${ok.join(', ')})`);
    }
  }
  const out = structuredClone(r) as unknown as PlanetSpec;
  if (v === 2) return out;
  delete (out as { version?: unknown }).version;
  // keep `version` first, like DEFAULT_SPEC and sanitize(), so JSON of equal specs is equal
  return { version: 2, ...out };
}

/**
 * The ONLY function that changes a spec's generators: moves every one to LATEST_GENERATORS. Called at one
 * point, when Prompt -> Planet applies a model edit to a spec that is not on the latest generators, so the
 * upgrade is a recorded, undoable spec change (section 5). Not called before `cell-2` exists.
 */
export function upgradeGenerators(spec: PlanetSpec): PlanetSpec {
  return { ...structuredClone(spec), generators: { ...spec.generators, ...LATEST_GENERATORS } };
}

/** True when every generator of `spec` is already the latest. */
export function onLatestGenerators(spec: PlanetSpec): boolean {
  const g = resolveGenerators(spec);
  return (Object.keys(LATEST_GENERATORS) as (keyof GeneratorVersions)[]).every((k) => g[k] === LATEST_GENERATORS[k]);
}

/**
 * `next` with the generators of `prev`. The model never sees `generators` and sanitize() builds a fresh
 * spec, so Prompt -> Planet carries them across every edit with this; without it the first edit would
 * silently move a planet to the default generators.
 */
export function carryGenerators(prev: PlanetSpec, next: PlanetSpec): PlanetSpec {
  const out = structuredClone(next);
  delete out.generators;
  if (prev.generators) out.generators = structuredClone(prev.generators);
  return out;
}
