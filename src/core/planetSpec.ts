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
 * A local edit: a round patch of the surface, applied on top of everything else in list order.
 * Its weight is 1 inside ~55% of `radius` and fades to 0 at `radius`.
 */
export interface RegionEdit {
  /** Short name, so later prompts (and undo) can refer to it. */
  label: string;
  dir: Vec3;
  /** Metres along the surface from the centre to where the edit fades out. */
  radius: number;
  /** Metres added to the ground (negative digs a basin; enough of it floods it). */
  raise?: number;
  /** Pull the ground to this height above sea level (a plateau, a plain). */
  flatten?: number;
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

export interface PlanetSpec {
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
