// The single source of truth for the shape of a planet.
// `new Planet(spec)` turns a PlanetSpec (plain data, core/planetSpec.ts) into the terrain every system
// samples (terrain mesh, ocean, grass, trees, village, player). Each planet owns its seeded noise and its
// baked grid / height texture; call dispose() when it is replaced.
import * as THREE from 'three';
import { createNoise, rng, type Noise } from './noise';
import { REGION_BIOMES, REGION_SHAPES, type ClimateSpec, type ContinentBlob, type PlanetSpec, type RegionBiome, type Vec3 } from './planetSpec';
import { bakeGrid, makeHeightTexture, type PlanetGrid } from '../terrain/grid';
import { EDGE_NOISE_REACH, SHAPE_BIOME_JITTER, isShaped, makeShapeField, type ShapeField } from './shapes';

/**
 * Radius the hand-made layout was tuned on. Feature footprints below are angles tuned at this radius and
 * at the DEFAULT_SPEC feature sizes; `Feature.k` rescales them (k = 1 exactly for DEFAULT_SPEC).
 */
const REF_RADIUS = 60;
/** Feature sizes (metres) of DEFAULT_SPEC, the reference for Feature.k. */
const REF_SIZE = { village: 21.6, windmill: 18, lighthouse: 8.1, forest: 31.2, hills: 45 } as const;

/** A placed feature, resolved for this planet. */
export interface Feature {
  /** Unit direction of its centre. */
  dir: THREE.Vector3;
  /**
   * Angular scale of the feature's footprint relative to the reference layout:
   * (size / reference size) * (60 / radius). Multiply any angle tuned on the default planet by it.
   */
  k: number;
  /** Target height above sea level (village green, windmill top, lighthouse table); 0 for areas. */
  height: number;
}

export interface Biome {
  /** height above sea level */
  h: number;
  /** 0..1 dry sand beach */
  sand: number;
  /** 0..1 pine forest density */
  forest: number;
  /** 0..1 inside the village green (1 in the flat core) */
  village: number;
  /** 0..1 how much tall swaying grass belongs here (0 on sand, in the village core, under dense forest, on rock) */
  grass: number;
  /** 0..1 bare rock (lighthouse cape, steep slopes) */
  rock: number;
  /** 0..1 snow cover (climate snow line, snow / tundra regions). 0 on the default planet. */
  snow: number;
  /** 0..1 dry ground: dust, ochre sand, cracked earth (arid / hot climate, desert regions). */
  dry: number;
  /** 0..1 waterlogged ground: bog, mud, puddles (wet climate lowlands, swamp regions). */
  wet: number;
}

/** A RegionEdit resolved for this planet. */
interface Region {
  d: THREE.Vector3;
  /** angular radius */
  a: number;
  raise: number;
  flatten: number | null;
  biome: RegionBiome | null;
  /** Shaped regions only (core/shapes.ts); null = the original circle code. */
  shaped: {
    field: ShapeField;
    /** 0..1 edge noise. */
    edge: number;
    carve: number | null;
    terrace: number | null;
    /** Angles (radians from field.centre) beyond which the height / the biome are untouched. */
    hCap: number;
    bCap: number;
  } | null;
}

const dirOf = (d: Vec3) => new THREE.Vector3(d[0], d[1], d[2]).normalize();
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
export const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const angle = (x: number, y: number, z: number, d: THREE.Vector3) =>
  Math.acos(Math.max(-1, Math.min(1, x * d.x + y * d.y + z * d.z)));

const _t1 = new THREE.Vector3();
const _t2 = new THREE.Vector3();
const _p0 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _e = new THREE.Vector3();
const _n = new THREE.Vector3();
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();

/** Any stable tangent frame at `dir`: `east` and `north` are unit, perpendicular to dir. north points toward +Y. */
export function tangentFrame(dir: THREE.Vector3, east = new THREE.Vector3(), north = new THREE.Vector3()) {
  const up = Math.abs(dir.y) > 0.999 ? _t1.set(1, 0, 0) : _t1.set(0, 1, 0);
  east.crossVectors(up, dir).normalize();
  north.crossVectors(dir, east).normalize();
  return { east, north };
}

/**
 * Quaternion that stands an object upright on the planet at `dir`: local +Y = away from the centre,
 * local -Z (three's "forward") = heading `yaw` radians clockwise from north when seen from above.
 */
export function uprightQuaternion(dir: THREE.Vector3, yaw = 0, out = new THREE.Quaternion()): THREE.Quaternion {
  const up = _t2.copy(dir).normalize();
  tangentFrame(up, _e, _n);
  _f.copy(_n).multiplyScalar(Math.cos(yaw)).addScaledVector(_e, Math.sin(yaw)); // forward
  _r.crossVectors(_f, up).normalize(); // right (+X)
  _m.makeBasis(_r, up, _f.clone().negate());
  return out.setFromRotationMatrix(_m);
}

export class Planet {
  readonly spec: PlanetSpec;
  /** Sea-level radius of the planet, in world units (1 unit ~ 1 metre, the player is ~1.7 tall). */
  readonly radius: number;
  /** Terrain noise, seeded by spec.seed. */
  readonly noise: Noise;
  /** Where the player starts. */
  readonly spawn: THREE.Vector3;
  readonly village: Feature | null;
  readonly windmill: Feature | null;
  readonly lighthouse: Feature | null;
  readonly forest: Feature | null;
  readonly hills: Feature | null;

  private readonly blobs: { d: THREE.Vector3; r: number }[];
  private readonly regions: Region[];
  private readonly climate: ClimateSpec | null;
  private readonly seaDepth: number;
  private readonly relief: number;
  private readonly seaLevel: number;
  private _grid: PlanetGrid | null = null;
  private _heightTex: THREE.DataTexture | null = null;

  constructor(spec: PlanetSpec) {
    if (!(spec.radius > 0)) throw new Error(`PlanetSpec.radius must be > 0 (got ${spec.radius})`);
    if (!(spec.gridN >= 8) || spec.gridN % 2) throw new Error(`PlanetSpec.gridN must be an even number >= 8 (got ${spec.gridN})`);
    this.spec = structuredClone(spec);
    this.radius = spec.radius;
    this.noise = createNoise(spec.seed);
    this.seaDepth = spec.terrain.seaDepth;
    this.relief = spec.terrain.relief;
    this.seaLevel = spec.terrain.seaLevel;

    const f = spec.features;
    const feature = (p: { dir: Vec3; radius: number; height?: number } | undefined, ref: number): Feature | null =>
      p ? { dir: dirOf(p.dir), k: (p.radius / ref) * (REF_RADIUS / spec.radius), height: p.height ?? 0 } : null;
    this.spawn = dirOf(f.spawn.dir);
    this.village = feature(f.village, REF_SIZE.village);
    this.windmill = feature(f.windmill, REF_SIZE.windmill);
    this.lighthouse = feature(f.lighthouse, REF_SIZE.lighthouse);
    this.forest = feature(f.forest, REF_SIZE.forest);
    this.hills = feature(f.hills, REF_SIZE.hills);
    this.blobs = this.continentBlobs().map((b) => ({ d: dirOf(b.dir), r: b.radius }));

    const cl = spec.climate;
    if (cl && !(Number.isFinite(cl.temperature) && Number.isFinite(cl.moisture))) throw new Error('PlanetSpec.climate needs finite temperature and moisture');
    this.climate = cl ? { temperature: Math.max(-1, Math.min(1, cl.temperature)), moisture: Math.max(-1, Math.min(1, cl.moisture)) } : null;
    this.regions = (spec.regions ?? []).map((r, i) => {
      if (!(r.radius > 0)) throw new Error(`PlanetSpec.regions[${i}].radius must be > 0 (got ${r.radius})`);
      if (!r.dir || !(Math.hypot(r.dir[0], r.dir[1], r.dir[2]) > 1e-6)) throw new Error(`PlanetSpec.regions[${i}].dir must be a non-zero vector`);
      if (r.biome != null && !REGION_BIOMES.includes(r.biome)) throw new Error(`PlanetSpec.regions[${i}].biome must be one of ${REGION_BIOMES.join(', ')}`);
      let shaped: Region['shaped'] = null;
      if (isShaped(r)) {
        if (r.shape != null && !REGION_SHAPES.includes(r.shape)) throw new Error(`PlanetSpec.regions[${i}].shape must be one of ${REGION_SHAPES.join(', ')}`);
        const field = makeShapeField(r, spec.radius, `PlanetSpec.regions[${i}]`);
        const edge = Number.isFinite(r.edge) ? Math.max(0, Math.min(1, r.edge as number)) : 0;
        const reach = 1 + EDGE_NOISE_REACH * edge;
        shaped = {
          field, edge,
          carve: Number.isFinite(r.carve) ? (r.carve as number) : null,
          terrace: Number.isFinite(r.terrace) && (r.terrace as number) > 0 ? (r.terrace as number) : null,
          hCap: field.capAngle(reach),
          bCap: field.capAngle(reach + SHAPE_BIOME_JITTER),
        };
      }
      return {
        d: dirOf(r.dir),
        a: Math.min(Math.PI, r.radius / spec.radius),
        raise: Number.isFinite(r.raise) ? (r.raise as number) : 0,
        flatten: Number.isFinite(r.flatten) ? (r.flatten as number) : null,
        biome: r.biome ?? null,
        shaped,
      };
    });
  }

  /** True when biomeAt() can return snow / dry / wet (the planet has a climate or region edits). */
  get hasCovers(): boolean {
    return !!this.climate || this.regions.length > 0;
  }

  /** The spec's continent blobs, or the ones scattered from the seed. */
  private continentBlobs(): ContinentBlob[] {
    const c = this.spec.continents;
    if (c.kind === 'blobs') return c.blobs;
    const r = rng(this.spec.seed ^ 0x5eed);
    const out: ContinentBlob[] = [];
    for (let i = 0; i < c.count; i++) {
      const z = r() * 2 - 1;
      const a = r() * Math.PI * 2;
      const s = Math.sqrt(1 - z * z);
      out.push({ dir: [s * Math.cos(a), z, s * Math.sin(a)], radius: c.minRadius + r() * (c.maxRadius - c.minRadius) });
    }
    // land under every placed feature, about twice its own size
    const f = this.spec.features;
    for (const p of [f.village, f.windmill, f.lighthouse, f.forest, f.hills]) {
      if (p) out.push({ dir: p.dir, radius: Math.min(0.8, Math.max(0.2, (1.8 * p.radius) / this.radius)) });
    }
    return out;
  }

  /** > 0 on land, < 0 in the sea, ~0 at the coastline. Roughly "fraction of the way inland". */
  private landMask(x: number, y: number, z: number): number {
    const { fbm3, simplex3 } = this.noise;
    const k = 7;
    let sum = 0;
    for (const b of this.blobs) sum += Math.exp(k * (1 - angle(x, y, z, b.d) / b.r));
    let c = Math.log(sum) / k;
    c += 0.16 * fbm3(x * 2.1, y * 2.1, z * 2.1, 3) + 0.05 * simplex3(x * 6.5, y * 6.5, z * 6.5);
    return c;
  }

  /**
   * Terrain height above sea level along unit direction (x, y, z).
   * Smooth and continuous. Negative = seabed.
   */
  heightAtXYZ(x: number, y: number, z: number): number {
    const { fbm3, simplex3 } = this.noise;
    const c = this.landMask(x, y, z);
    let h: number;
    if (c < 0) {
      h = -this.seaDepth * (1 - Math.exp(c * 1.9));
    } else {
      const inland = smoothstep(0.1, 0.45, c);
      const roll = fbm3(x * 3.3 + 5, y * 3.3, z * 3.3, 4) * 0.5 + 0.5;
      const hl = this.hills;
      const hillBoost = hl ? 1 + 0.7 * smoothstep(0.75 * hl.k, 0.2 * hl.k, angle(x, y, z, hl.dir)) : 1;
      h = 0.85 * smoothstep(0, 0.13, c) + 2.6 * smoothstep(0.08, 0.5, c) + roll * roll * 6.2 * inland * hillBoost * 0.75;
      h += 0.25 * simplex3(x * 11, y * 11, z * 11) * inland;
      h *= this.relief;
    }

    // Village green: flatten.
    const v = this.village;
    if (v) {
      const av = angle(x, y, z, v.dir);
      if (av < 0.36 * v.k) {
        const w = smoothstep(0.36 * v.k, 0.2 * v.k, av);
        h = h + (v.height + 0.25 * simplex3(x * 5, y * 5, z * 5) - h) * w;
      }
    }
    // Windmill hill: a round knoll with a flat top.
    const wm = this.windmill;
    if (wm) {
      const aw = angle(x, y, z, wm.dir);
      if (aw < 0.3 * wm.k) {
        const s = 0.1 * wm.k;
        h += 4.5 * Math.exp(-(aw * aw) / (s * s)) * smoothstep(0.3 * wm.k, 0.2 * wm.k, aw);
        const w = smoothstep(0.075 * wm.k, 0.035 * wm.k, aw);
        h = h + (wm.height - h) * w;
      }
    }
    // Lighthouse cape: a small rocky table.
    const lh = this.lighthouse;
    if (lh) {
      const al = angle(x, y, z, lh.dir);
      if (al < 0.135 * lh.k) {
        const w = smoothstep(0.135 * lh.k, 0.075 * lh.k, al);
        h = h + (lh.height - h) * w;
      }
    }
    // Region edits: a peaked rise (with a little ridged noise on big ones), then a flat-topped pull.
    for (const r of this.regions) {
      if (r.shaped) {
        h = this.shapedHeight(r, r.shaped, h, x, y, z);
        continue;
      }
      const a = angle(x, y, z, r.d);
      if (a >= r.a) continue;
      if (r.raise) {
        const peak = smoothstep(r.a, 0, a);
        const rough = Math.abs(r.raise) > 2 ? 0.3 * fbm3(x * 9 + 2, y * 9 - 5, z * 9 + 1, 3) : 0;
        h += r.raise * peak * (0.85 + rough);
      }
      if (r.flatten !== null) h += (r.flatten - h) * smoothstep(r.a, 0.55 * r.a, a);
    }
    return h - this.seaLevel;
  }

  /** Edge-noise offset of `u` at a point: within +-EDGE_NOISE_REACH * edge. */
  private edgeJitter(edge: number, x: number, y: number, z: number): number {
    if (!edge) return 0;
    const f = 0.12 * this.radius; // ~8 m wavelength on any planet
    const n = this.noise.fbm3(x * f + 31, y * f - 17, z * f + 5, 3);
    return EDGE_NOISE_REACH * edge * Math.max(-1, Math.min(1, n));
  }

  /** One shaped region's height operations, in order: raise, flatten, carve, terrace. */
  private shapedHeight(r: Region, s: NonNullable<Region['shaped']>, h: number, x: number, y: number, z: number): number {
    const c = s.field.centre;
    if (s.hCap < Math.PI && angle(x, y, z, c) >= s.hCap) return h;
    const u = s.field.u(x, y, z) + this.edgeJitter(s.edge, x, y, z);
    if (!(u < 1)) return h;
    if (r.raise) {
      const rough = Math.abs(r.raise) > 2 ? 0.3 * this.noise.fbm3(x * 9 + 2, y * 9 - 5, z * 9 + 1, 3) : 0;
      h += r.raise * smoothstep(1, 0, u) * (0.85 + rough);
    }
    if (r.flatten !== null) h += (r.flatten - h) * smoothstep(1, 0.55, u);
    if (s.carve !== null) {
      // a channel bed `carve` metres below the (final) sea level, with sloped banks; never raises
      const bed = this.seaLevel - s.carve;
      if (h > bed) h += (bed - h) * smoothstep(1, 0.45, u);
    }
    if (s.terrace !== null) {
      const t = s.terrace, k = h / t, f = k - Math.floor(k);
      // flat treads with a short steep riser at the end of each step
      const stepped = t * (Math.floor(k) + smoothstep(0.8, 1, f));
      h += (stepped - h) * smoothstep(1, 0.6, u);
    }
    return h;
  }

  /** Terrain height above sea level along a unit direction. */
  heightAt(dir: THREE.Vector3): number {
    return this.heightAtXYZ(dir.x, dir.y, dir.z);
  }

  /** World position of the ground (or seabed) along `dir` (need not be normalised). `lift` raises it. */
  surfacePoint(dir: THREE.Vector3, out = new THREE.Vector3(), lift = 0): THREE.Vector3 {
    out.copy(dir).normalize();
    return out.multiplyScalar(this.radius + this.heightAt(out) + lift);
  }

  /** Geometric terrain normal at unit direction `dir` (finite differences, eps in world units). */
  normalAt(dir: THREE.Vector3, out = new THREE.Vector3(), eps = 0.35): THREE.Vector3 {
    const e = new THREE.Vector3();
    const n = new THREE.Vector3();
    tangentFrame(dir, e, n);
    const a = eps / this.radius;
    this.surfacePoint(dir, _p0);
    this.surfacePoint(_t2.copy(dir).addScaledVector(e, a), _p1);
    this.surfacePoint(_t2.copy(dir).addScaledVector(n, a), _p2);
    _p1.sub(_p0);
    _p2.sub(_p0);
    return out.crossVectors(_p1, _p2).normalize();
  }

  /** 0 = flat, 1 = vertical. */
  slopeAt(dir: THREE.Vector3): number {
    const n = this.normalAt(dir, _t2.clone());
    return 1 - Math.max(0, n.dot(dir));
  }

  /** Biome weights at a unit direction. Use this to decide what to place / how to colour. */
  biomeAt(dir: THREE.Vector3): Biome {
    const { fbm3, simplex3 } = this.noise;
    const { x, y, z } = dir;
    const h = this.heightAt(dir);
    const v = this.village, lh = this.lighthouse, fo = this.forest, wm = this.windmill;
    const village = v ? smoothstep(0.34 * v.k, 0.22 * v.k, angle(x, y, z, v.dir)) : 0;
    let forest = 0;
    if (fo) {
      const af = angle(x, y, z, fo.dir);
      const fn = fbm3(x * 4 + 9, y * 4, z * 4, 2);
      forest = smoothstep(0.52 * fo.k, 0.3 * fo.k, af + fn * (0.12 * fo.k)) * smoothstep(1.3, 2.2, h) * (1 - village);
    }
    // a few stray copses elsewhere
    forest = Math.max(forest, smoothstep(0.45, 0.7, fbm3(x * 2.6 - 3, y * 2.6 + 7, z * 2.6, 2)) * smoothstep(2, 3.5, h) * (1 - village) * 0.7);
    const aw = wm ? angle(x, y, z, wm.dir) : Infinity;
    if (wm) forest *= smoothstep(0.1 * wm.k, 0.2 * wm.k, aw);
    const sand = 1 - smoothstep(0.75, 1.25, h + 0.25 * simplex3(x * 9, y * 9, z * 9));
    const slope = this.slopeAt(dir);
    const cape = lh ? smoothstep(0.13 * lh.k, 0.06 * lh.k, angle(x, y, z, lh.dir)) * smoothstep(0.5, 1.5, h) : 0;
    const rock = Math.max(cape, smoothstep(0.22, 0.38, slope));
    let grass = (1 - sand) * (1 - rock) * (1 - 0.75 * forest) * (1 - 0.85 * village) * (h > 0.9 ? 1 : 0);
    if (wm) grass *= smoothstep(0.05 * wm.k, 0.085 * wm.k, aw); // keep the windmill's flat top clear
    if (!this.climate && !this.regions.length) return { h, sand: h > 0 ? sand : 0, forest, village, grass: clamp01(grass), rock, snow: 0, dry: 0, wet: 0 };

    // Climate and region covers. Only planets that have them take this path (the default planet never does).
    let snow = 0, dry = 0, wet = 0, rk = rock;
    const n = fbm3(x * 3.1 - 7, y * 3.1 + 2, z * 3.1 + 11, 2);
    const cl = this.climate;
    if (cl) {
      const t = cl.temperature, m = cl.moisture;
      // snow line in metres: ~8.5 at temperate (only the highest polar ground), sea level when frozen
      const line = 8.5 + 9 * t;
      const score = h + 9 * Math.pow(Math.abs(y), 4) + 1.2 * n;
      snow = h > 0.3 ? smoothstep(line - 0.8, line + 0.8, score) : 0;
      dry = smoothstep(0.15, 0.75, -0.9 * m + 0.7 * Math.max(0, t) + 0.35 * n) * (1 - snow);
      wet = smoothstep(0.25, 0.8, 0.9 * m - 0.4 * Math.max(0, t) + 0.35 * n) * smoothstep(3.5, 1.5, h) * (h > 0.9 ? 1 : 0) * (1 - snow);
    }
    const forest0 = forest;
    for (const r of this.regions) {
      if (!r.biome) continue;
      let w: number;
      if (r.shaped) {
        const s = r.shaped;
        if (s.bCap < Math.PI && angle(x, y, z, s.field.centre) >= s.bCap) continue;
        const u = s.field.u(x, y, z) + this.edgeJitter(s.edge, x, y, z) + Math.max(-1, Math.min(1, n)) * SHAPE_BIOME_JITTER;
        if (!(u < 1)) continue;
        w = smoothstep(1, 0.55, u);
      } else {
        const a = angle(x, y, z, r.d) + n * 0.15 * r.a;
        if (a >= r.a) continue;
        w = smoothstep(r.a, 0.55 * r.a, a);
      }
      switch (r.biome) {
        case 'meadow': snow *= 1 - w; dry *= 1 - w; wet *= 1 - w; forest *= 1 - w; rk *= 1 - 0.7 * w; break;
        case 'forest': forest = Math.max(forest, w * smoothstep(0.9, 1.6, h) * (1 - village)); break;
        case 'desert': dry = Math.max(dry, w); snow *= 1 - w; wet *= 1 - w; break;
        case 'snow': snow = Math.max(snow, w * (h > 0.2 ? 1 : 0)); dry *= 1 - w; wet *= 1 - w; break;
        case 'tundra': snow = Math.max(snow, 0.55 * w * (h > 0.2 ? 1 : 0)); dry = Math.max(dry, 0.35 * w); wet *= 1 - w; break;
        case 'swamp': wet = Math.max(wet, w * (h > 0.9 ? 1 : 0)); dry *= 1 - w; snow *= 1 - w; break;
        case 'rock': rk = Math.max(rk, w); break;
      }
    }
    grass *= (1 - snow) * (1 - 0.92 * dry) * (1 - 0.55 * wet) * (1 - 0.75 * Math.max(0, forest - forest0)) * (1 - Math.max(0, rk - rock));
    forest *= (1 - 0.9 * dry) * (1 - 0.5 * snow) * (1 - 0.5 * wet);
    return { h, sand: h > 0 ? sand : 0, forest, village, grass: clamp01(grass), rock: rk, snow, dry, wet };
  }

  /**
   * Walk from `from` toward `toward` along the great circle and return the first unit direction
   * where the terrain height crosses `level` (default: the waterline). Handy for piers / boats.
   */
  findCoast(from: THREE.Vector3, toward: THREE.Vector3, level = 0, out = new THREE.Vector3()): THREE.Vector3 {
    const a = from.clone().normalize();
    const b = toward.clone().normalize();
    const total = a.angleTo(b);
    const axis = new THREE.Vector3().crossVectors(a, b).normalize();
    const start = this.heightAt(a) > level;
    for (let t = 0; t <= total; t += 0.004) {
      out.copy(a).applyAxisAngle(axis, t);
      if (this.heightAt(out) > level !== start) return out;
    }
    return out.copy(b);
  }

  /** Place `obj` on the ground at `dir`, upright, facing `yaw`. `sink` pushes it into the ground a little. */
  placeOnSurface(obj: THREE.Object3D, dir: THREE.Vector3, yaw = 0, sink = 0): void {
    this.surfacePoint(dir, obj.position, -sink);
    uprightQuaternion(dir, yaw, obj.quaternion);
  }

  /** Unit direction reached by walking `east`/`north` world units from `dir` (small offsets; exact enough < 30 units). */
  offsetDir(dir: THREE.Vector3, east: number, north: number, out = new THREE.Vector3()): THREE.Vector3 {
    const e = new THREE.Vector3();
    const n = new THREE.Vector3();
    tangentFrame(dir, e, n);
    return out.copy(dir).multiplyScalar(this.radius).addScaledVector(e, east).addScaledVector(n, north).normalize();
  }

  /** heightAt() baked on the cube-sphere grid (terrain mesh, ocean). Baked on first use, then cached. */
  get grid(): PlanetGrid {
    return (this._grid ??= bakeGrid(this.spec.gridN, (x, y, z) => this.heightAtXYZ(x, y, z)));
  }

  /** The grid as a half-float atlas texture for shaders (see heightTexGlsl). Owned by the planet. */
  get heightTexture(): THREE.DataTexture {
    return (this._heightTex ??= makeHeightTexture(this.grid));
  }

  /**
   * Use `from`'s baked grid and height texture instead of baking them again. Valid only when the two
   * planets have the same heights everywhere (an edit whose ChangeSet height domain is empty). `from` is
   * not changed: the planets share both, and dispose(except) leaves the texture alone while the other holds it.
   */
  shareGrid(from: Planet): void {
    if (from.spec.gridN !== this.spec.gridN || from.radius !== this.radius) throw new Error('shareGrid: the planets differ in gridN or radius');
    this._grid = from.grid;
    this._heightTex = from.heightTexture;
  }

  /**
   * Free GPU resources the planet owns. The CPU-side terrain functions keep working. `except`: the planet
   * that replaces this one; a height texture shared with it (shareGrid) is left to it.
   */
  dispose(except?: Planet): void {
    if (this._heightTex && this._heightTex !== except?._heightTex) this._heightTex.dispose();
    this._heightTex = null;
  }
}
