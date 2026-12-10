// What an edit changes: a spec diff expressed as dirty domains on the sphere (docs/implementation-plan.md,
// section 3.3). The generation layers read it to decide what to recompute; nothing here builds anything.
//
// The domains are exact upper bounds, derived from how Planet reads the spec (core/planet.ts):
//   - a region with `raise` / `flatten` changes heightAtXYZ only where angle < a (a = radius / R): outside
//     its cap the loop `continue`s, so heights there are the same IEEE values;
//   - biomeAt reads the height at the point and normalAt's two samples NORMAL_EPS_M away, so biomes may
//     differ in the height domain dilated by that distance;
//   - a region with `biome` repaints where angle + n * 0.15 * a < a, with |n| <= 1 (normalised fbm), so
//     within (1 + BIOME_JITTER) * a;
//   - a shaped region (core/shapes.ts) changes heights and covers only inside field.capAngle(...), the
//     same cap Planet skips by;
//   - climate repaints everywhere and moves no ground.
// Every other spec field is global and gives a full rebuild.
import * as THREE from 'three';
import { resolveGenerators, type GeneratorVersions, type PlanetSpec, type RegionEdit, type Vec3 } from './planetSpec';
import { EDGE_NOISE_REACH, SHAPE_BIOME_JITTER, isShaped, makeShapeField } from './shapes';

/** A spherical cap: every unit direction within `angle` radians of `dir` (unit). */
export interface Cap {
  dir: THREE.Vector3;
  angle: number;
}
/** A set of caps, or the whole sphere. Empty (`all: false`, no caps) = nothing changed there. */
export interface Domain {
  all: boolean;
  caps: Cap[];
}
export interface ChangeSet {
  /** A reason when only a full rebuild is valid (seed, radius, continents...); false otherwise. */
  full: false | string;
  /** heightAtXYZ may differ here. */
  height: Domain;
  /** biomeAt's base (everything but the covers) may differ here: the height domain + NORMAL_EPS_M. */
  biome: Domain;
  /**
   * The covers (snow, dry, wet, region repaints) may differ here *in addition to* the biome domain, where
   * the covers can change with the ground under them. Climate => all; a biome region => (1 + 0.15) * a.
   */
  cover: Domain;
  /** Layers whose generator version changed: those rebuild in full whatever the domains say. */
  generators: string[];
}

/** Planet.normalAt's default eps (metres): biomeAt's slope term reads the height this far away. */
export const NORMAL_EPS_M = 0.35;
/** biomeAt jitters a biome region's edge by n * 0.15 * a with |n| <= 1. */
export const BIOME_JITTER = 0.15;

/** Layers built by each generator (section 3.4): a version change there rebuilds them in full. */
export const GENERATOR_LAYERS: { readonly [K in keyof Required<GeneratorVersions>]: readonly string[] } = {
  placement: ['grassPlacement', 'forestCandidates', 'forestPlacement'],
};

// ---------------------------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------------------------

export const emptyDomain = (): Domain => ({ all: false, caps: [] });
export const allDomain = (): Domain => ({ all: true, caps: [] });

/** A cap around a spec direction (need not be unit). */
export function capOf(dir: Vec3 | THREE.Vector3, angle: number): Cap {
  const d = Array.isArray(dir) ? new THREE.Vector3(dir[0], dir[1], dir[2]) : dir.clone();
  return { dir: d.normalize(), angle };
}

// equal vectors are 0 apart exactly (acos of a unit vector's dot with itself can come out ~1e-8)
const angleBetween = (a: THREE.Vector3, b: THREE.Vector3) => (a.equals(b) ? 0 : Math.acos(Math.max(-1, Math.min(1, a.dot(b)))));

/**
 * Canonical form: a cap of angle >= pi is the whole sphere; caps inside another cap are dropped (the
 * first of two equal caps is kept). Keeps domainFraction from counting the old and new cap of an edited
 * region twice.
 */
export function normalize(d: Domain): Domain {
  if (d.all || d.caps.some((c) => c.angle >= Math.PI)) return allDomain();
  // exact containment only: a cap that sticks out by any amount is kept
  const contains = (o: Cap, c: Cap) => angleBetween(c.dir, o.dir) + c.angle <= o.angle;
  const keep: Cap[] = [];
  for (const c of d.caps) {
    if (!(c.angle > 0) || keep.some((o) => contains(o, c))) continue;
    for (let i = keep.length - 1; i >= 0; i--) if (contains(c, keep[i])) keep.splice(i, 1);
    keep.push(c);
  }
  return { all: false, caps: keep };
}

export function union(...ds: Domain[]): Domain {
  if (ds.some((d) => d.all)) return allDomain();
  return normalize({ all: false, caps: ds.flatMap((d) => d.caps) });
}

/** Grow every cap by `angle` radians (a layer's stencil, the normal eps...). */
export function dilate(d: Domain, angle: number): Domain {
  if (d.all) return allDomain();
  return normalize({ all: false, caps: d.caps.map((c) => ({ dir: c.dir.clone(), angle: c.angle + angle })) });
}

/**
 * Is direction (x, y, z) (need not be unit) in the domain? Strict `<`, like Planet's own test, so a point
 * exactly on a region's rim (which Planet leaves untouched) is outside. Pass `eps` (radians) when the
 * direction is not the exact float64 one the full build evaluates (float32 vertex directions).
 */
export function inDomain(d: Domain, x: number, y: number, z: number, eps = 0): boolean {
  if (d.all) return true;
  const l = Math.hypot(x, y, z);
  if (!(l > 0)) return false;
  for (const c of d.caps) {
    const a = Math.acos(Math.max(-1, Math.min(1, (x * c.dir.x + y * c.dir.y + z * c.dir.z) / l)));
    if (a < c.angle + eps) return true;
  }
  return false;
}

/**
 * Fraction of the sphere the domain covers: the sum of the cap areas after normalize(), clamped to 1. An
 * upper bound (partly overlapping caps count twice), which is the safe side for the fall-back-to-full test.
 */
export function domainFraction(d: Domain): number {
  const n = normalize(d);
  if (n.all) return 1;
  let f = 0;
  for (const c of n.caps) f += (1 - Math.cos(c.angle)) / 2;
  return Math.min(1, f);
}

export const isEmpty = (d: Domain) => !d.all && d.caps.length === 0;

/** Nothing to do: no domain, no generator change, not full. */
export function isNoChange(c: ChangeSet): boolean {
  return !c.full && isEmpty(c.height) && isEmpty(c.biome) && isEmpty(c.cover) && c.generators.length === 0;
}

// ---------------------------------------------------------------------------------------------
// diffSpecs
// ---------------------------------------------------------------------------------------------

/** Structural equality of JSON-like data (key order ignored; undefined-valued keys count as absent). */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return Number.isNaN(a) && Number.isNaN(b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => deepEqual(x, bb[i]));
  }
  const ao = a as Record<string, unknown>, bo = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
  for (const k of keys) if (!deepEqual(ao[k], bo[k])) return false;
  return true;
}

/** What of a region feeds the world: everything but its label. */
const regionContent = (r: RegionEdit) => {
  const { label: _label, ...content } = r;
  return content;
};

/**
 * Longest common subsequence of two lists under `eq`. Returns, for each side, which items are in it
 * (true = matched, unchanged; false = added / removed / edited).
 */
export function lcsMatch<T>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean): { a: boolean[]; b: boolean[] } {
  const n = a.length, m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = eq(a[i], b[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ma = new Array<boolean>(n).fill(false), mb = new Array<boolean>(m).fill(false);
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (eq(a[i], b[j]) && L[i][j] === L[i + 1][j + 1] + 1) {
      ma[i] = mb[j] = true;
      i++;
      j++;
    } else if (L[i + 1][j] >= L[i][j + 1]) i++;
    else j++;
  }
  return { a: ma, b: mb };
}

/** Spec fields that change the whole world. Checked in this order; the first that differs is the reason. */
const GLOBAL_FIELDS = ['seed', 'radius', 'gridN', 'terrain', 'continents', 'features'] as const;
/** Fields diffSpecs understands. Any other top-level field that differs gives `full` (safe for new fields). */
const KNOWN_FIELDS = new Set<string>([...GLOBAL_FIELDS, 'version', 'generators', 'climate', 'regions']);

const hasCovers = (s: PlanetSpec) => !!s.climate || (s.regions?.length ?? 0) > 0;

/**
 * The ChangeSet from `prev` to `next` (both already through migrateSpec). Pure and symmetric in its
 * domains: diffSpecs(a, b) and diffSpecs(b, a) cover the same caps, so undo is just the reverse diff.
 *
 * Regions are matched by an LCS over their content (label ignored: it feeds nothing). Every region not in
 * the LCS (added, removed, edited, or moved past an overlapping one) contributes its old and/or new caps.
 * Matching by label alone would miss an edit that keeps the label and changes the numbers.
 *
 * Whether a large domain is better served by a full rebuild (domainFraction > 0.35) is the caller's
 * decision; diffSpecs only reports `full` where no domain is valid.
 */
export function diffSpecs(prev: PlanetSpec, next: PlanetSpec): ChangeSet {
  const gp = resolveGenerators(prev), gn = resolveGenerators(next);
  const generators = (Object.keys(GENERATOR_LAYERS) as (keyof typeof GENERATOR_LAYERS)[]).filter((k) => gp[k] !== gn[k]).flatMap((k) => GENERATOR_LAYERS[k]);

  const full = (reason: string): ChangeSet => ({ full: reason, height: allDomain(), biome: allDomain(), cover: allDomain(), generators });
  const p = prev as unknown as Record<string, unknown>, n = next as unknown as Record<string, unknown>;
  for (const f of GLOBAL_FIELDS) {
    if (deepEqual(p[f], n[f])) continue;
    const sub = p[f] && n[f] && typeof p[f] === 'object' && !Array.isArray(p[f])
      ? [...new Set([...Object.keys(p[f] as object), ...Object.keys(n[f] as object)])].find((k) => !deepEqual((p[f] as Record<string, unknown>)[k], (n[f] as Record<string, unknown>)[k]))
      : undefined;
    return full(`${f}${sub ? `.${sub}` : ''} changed`);
  }
  for (const k of new Set([...Object.keys(p), ...Object.keys(n)])) {
    if (!KNOWN_FIELDS.has(k) && !deepEqual(p[k], n[k])) return full(`${k} changed`);
  }

  const R = next.radius;
  const heightCaps: Cap[] = [];
  const coverCaps: Cap[] = [];
  const addRegion = (r: RegionEdit) => {
    if (isShaped(r)) {
      // exactly Planet's reading (core/planet.ts, constructor and shapedHeight)
      const f = makeShapeField(r, R);
      const reach = 1 + EDGE_NOISE_REACH * (Number.isFinite(r.edge) ? Math.max(0, Math.min(1, r.edge as number)) : 0);
      const ops = (Number.isFinite(r.raise) && r.raise !== 0) || Number.isFinite(r.flatten) || Number.isFinite(r.carve) || (Number.isFinite(r.terrace) && (r.terrace as number) > 0);
      if (ops) heightCaps.push(capOf(f.centre, Math.min(Math.PI, f.capAngle(reach))));
      if (r.biome != null) coverCaps.push(capOf(f.centre, Math.min(Math.PI, f.capAngle(reach + SHAPE_BIOME_JITTER))));
      return;
    }
    const a = Math.min(Math.PI, r.radius / R);
    // exactly Planet's reading of the fields (core/planet.ts, constructor and heightAtXYZ)
    const raise = Number.isFinite(r.raise) ? (r.raise as number) : 0;
    if (raise !== 0 || Number.isFinite(r.flatten)) heightCaps.push(capOf(r.dir, a));
    if (r.biome != null) coverCaps.push(capOf(r.dir, Math.min(Math.PI, (1 + BIOME_JITTER) * a)));
  };
  const ra = prev.regions ?? [], rb = next.regions ?? [];
  const m = lcsMatch(ra, rb, (x, y) => deepEqual(regionContent(x), regionContent(y)));
  ra.forEach((r, i) => m.a[i] || addRegion(r));
  rb.forEach((r, i) => m.b[i] || addRegion(r));

  const height = normalize({ all: false, caps: heightCaps });
  // climate repaints everything; so does switching the covers path on or off (terrain.ts builds the cover
  // attribute and shader variant only when the planet has covers)
  const coverAll = !deepEqual(prev.climate, next.climate) || hasCovers(prev) !== hasCovers(next);
  return {
    full: false,
    height,
    biome: dilate(height, NORMAL_EPS_M / R),
    cover: coverAll ? allDomain() : normalize({ all: false, caps: coverCaps }),
    generators,
  };
}
