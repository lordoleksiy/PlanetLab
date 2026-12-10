// Region shapes (docs/implementation-plan.md, "Shapes and fields"): where on the sphere an edit acts.
//
// Every shape reduces to one number at a point, the normalised distance `u`: 0 in the shape's core (the
// centre of a circle, the centreline of a ring or a polyline, deep inside a polygon), 1 at its edge, > 1
// outside. The operations (raise, flatten, carve, terrace, biome) are profiles of `u` (core/planet.ts),
// so every operation works on every shape. Edge noise jitters `u` by at most EDGE_NOISE_REACH * edge.
//
// capAngle(uMax) is an exact upper bound on how far from `centre` a point with u < uMax can be. Planet
// skips a region outside that cap and diffSpecs (core/change.ts) reports the same cap as the dirty
// domain, so both read one definition.
import * as THREE from 'three';
import type { RegionEdit, RegionShape } from './planetSpec';

/** Edge noise moves `u` by up to this much per unit of `edge`. */
export const EDGE_NOISE_REACH = 0.35;
/** How far (radians) a polyline or polygon point may be from `dir`: twice this stays under pi / 2, so caps stay convex. */
export const MAX_SHAPE_EXTENT = 0.75;

export interface ShapeField {
  shape: RegionShape;
  /** Unit centre of the bounding cap. */
  centre: THREE.Vector3;
  /** Normalised distance at unit direction (x, y, z): 0 core, 1 edge, > 1 outside. */
  u(x: number, y: number, z: number): number;
  /** Upper bound (radians from `centre`) of every point with u < uMax; >= pi = everywhere. */
  capAngle(uMax: number): number;
}

const acos1 = (c: number) => Math.acos(c < -1 ? -1 : c > 1 ? 1 : c);
const _e = new THREE.Vector3();
const _n = new THREE.Vector3();

/** Unit direction `east` / `north` metres from unit `dir` along the surface (exponential map). */
export function offsetOnSphere(dir: THREE.Vector3, east: number, north: number, R: number, out = new THREE.Vector3()): THREE.Vector3 {
  const up = Math.abs(dir.y) > 0.999 ? _e.set(1, 0, 0) : _e.set(0, 1, 0);
  const e = new THREE.Vector3().crossVectors(up, dir).normalize();
  const n = _n.crossVectors(dir, e).normalize();
  const d = Math.hypot(east, north);
  if (!(d > 0)) return out.copy(dir);
  const t = new THREE.Vector3().addScaledVector(e, east / d).addScaledVector(n, north / d);
  const a = d / R;
  return out.copy(dir).multiplyScalar(Math.cos(a)).addScaledVector(t, Math.sin(a)).normalize();
}

/** The region's points as unit directions (polyline / polygon). */
export function shapePoints(r: RegionEdit, R: number): THREE.Vector3[] {
  const d = new THREE.Vector3(r.dir[0], r.dir[1], r.dir[2]).normalize();
  return (r.points ?? []).map(([e, n]) => offsetOnSphere(d, e, n, R));
}

/** Default widths (metres) when a region gives none. */
export function shapeWidth(r: RegionEdit): number {
  if (Number.isFinite(r.width) && (r.width as number) > 0) return r.width as number;
  switch (r.shape) {
    case 'ring': return 0.4 * r.radius;
    case 'polyline': return 6;
    case 'polygon': {
      const ext = Math.max(1, ...(r.points ?? []).map(([e, n]) => Math.hypot(e, n)));
      return 0.25 * ext;
    }
    default: return 0;
  }
}

/**
 * The field of a non-legacy region, or throws on a malformed one. `R` is the planet radius. Circles and
 * rings use `dir` and `radius`; polylines and polygons use `points` ([east, north] metres from `dir`).
 */
export function makeShapeField(r: RegionEdit, R: number, label = 'region'): ShapeField {
  const shape = r.shape ?? 'circle';
  const dir = new THREE.Vector3(r.dir[0], r.dir[1], r.dir[2]).normalize();
  const W = shapeWidth(r);
  switch (shape) {
    case 'circle': {
      const A = Math.min(Math.PI, r.radius / R);
      return { shape, centre: dir, u: (x, y, z) => acos1(x * dir.x + y * dir.y + z * dir.z) / A, capAngle: (m) => m * A };
    }
    case 'ring': {
      const A = Math.min(Math.PI, r.radius / R);
      const H = Math.max(1e-4, W / 2 / R);
      return { shape, centre: dir, u: (x, y, z) => Math.abs(acos1(x * dir.x + y * dir.y + z * dir.z) - A) / H, capAngle: (m) => A + m * H };
    }
    case 'polyline': {
      const pts = shapePoints(r, R);
      if (pts.length < 2) throw new Error(`${label}: a polyline needs at least 2 points`);
      const H = Math.max(1e-4, W / 2 / R);
      const centre = centroid(pts);
      const ext = Math.max(...pts.map((p) => p.angleTo(centre)));
      const segs = pts.slice(1).map((b, i) => {
        const a = pts[i];
        const nrm = new THREE.Vector3().crossVectors(a, b);
        const len = nrm.length();
        return { a, b, nrm: len > 1e-12 ? nrm.divideScalar(len) : null };
      });
      return {
        shape, centre,
        u(x, y, z) {
          let best = Infinity;
          for (const s of segs) {
            let d: number;
            const along = s.nrm
              // the foot of the perpendicular lies between a and b
              && (s.a.y * z - s.a.z * y) * s.nrm.x + (s.a.z * x - s.a.x * z) * s.nrm.y + (s.a.x * y - s.a.y * x) * s.nrm.z >= 0
              && (y * s.b.z - z * s.b.y) * s.nrm.x + (z * s.b.x - x * s.b.z) * s.nrm.y + (x * s.b.y - y * s.b.x) * s.nrm.z >= 0;
            if (along) d = Math.asin(Math.min(1, Math.abs(x * s.nrm!.x + y * s.nrm!.y + z * s.nrm!.z)));
            else d = Math.min(acos1(x * s.a.x + y * s.a.y + z * s.a.z), acos1(x * s.b.x + y * s.b.y + z * s.b.z));
            if (d < best) best = d;
          }
          return best / H;
        },
        // the nearest polyline point is inside the convex cap of radius ext around the centre
        capAngle: (m) => (ext < Math.PI / 2 ? ext + m * H : Math.PI),
      };
    }
    case 'polygon': {
      const pts = shapePoints(r, R);
      if (pts.length < 3) throw new Error(`${label}: a polygon needs at least 3 points`);
      const centre = centroid(pts);
      // gnomonic projection onto the tangent plane at the centre: great circles become straight lines,
      // so inside / outside is exact; distances are in the plane (x R for metres), a little longer than
      // on the sphere away from the centre
      const up = Math.abs(centre.y) > 0.999 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
      const E = new THREE.Vector3().crossVectors(up, centre).normalize();
      const N = new THREE.Vector3().crossVectors(centre, E).normalize();
      const P = pts.map((p) => {
        const k = 1 / p.dot(centre);
        return [p.dot(E) * k, p.dot(N) * k] as const;
      });
      const F = Math.max(1e-4, W / R);
      const maxT = Math.max(...P.map(([a, b]) => Math.hypot(a, b)));
      return {
        shape, centre,
        u(x, y, z) {
          const c = x * centre.x + y * centre.y + z * centre.z;
          if (c < 0.05) return Infinity;
          const qx = (x * E.x + y * E.y + z * E.z) / c, qy = (x * N.x + y * N.y + z * N.z) / c;
          let inside = false, dmin = Infinity;
          for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
            const [ax, ay] = P[j], [bx, by] = P[i];
            if ((by > qy) !== (ay > qy) && qx < ((ax - bx) * (qy - by)) / (ay - by) + bx) inside = !inside;
            const ex = bx - ax, ey = by - ay, l2 = ex * ex + ey * ey;
            const t = l2 > 0 ? Math.max(0, Math.min(1, ((qx - ax) * ex + (qy - ay) * ey) / l2)) : 0;
            const d = Math.hypot(qx - ax - t * ex, qy - ay - t * ey);
            if (d < dmin) dmin = d;
          }
          return inside ? Math.max(0, 1 - dmin / F) : 1 + dmin / F;
        },
        // u < m: within (m - 1) F of the polygon in the plane, so |q| < maxT + (m - 1) F (|q| = tan angle)
        capAngle: (m) => Math.atan(maxT + Math.max(0, m - 1) * F) * 1.000001,
      };
    }
  }
}

function centroid(pts: THREE.Vector3[]): THREE.Vector3 {
  const c = new THREE.Vector3();
  for (const p of pts) c.add(p);
  return c.lengthSq() > 1e-12 ? c.normalize() : pts[0].clone();
}

/** Does this region need the shaped path? Plain circles with only raise / flatten / biome keep the original code. */
export function isShaped(r: RegionEdit): boolean {
  return (r.shape != null && r.shape !== 'circle') || !!r.edge || r.carve != null || r.terrace != null;
}

/** Biome edges jitter `u` by up to this much (like legacy regions' 0.15 * a). */
export const SHAPE_BIOME_JITTER = 0.15;
