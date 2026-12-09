// The generation graph (docs/implementation-plan.md, sections 3.3-3.5): a small, static, hand-written list
// of layers. Each layer is a pure function of the Planet and its upstream layers' outputs. Nothing here
// touches the scene, the renderer, ctx or any runtime state (rule R1), so it runs the same in Node.
//
// Phase 2: layers only `build`. An edit rebuilds a layer when the ChangeSet reaches what the layer reads,
// when its generator version changed, or when an upstream layer was rebuilt; otherwise the previous
// world's output is carried over unchanged. Incremental `apply` / `propagate` arrive with phase 3.
import type { ChangeSet } from './change';
import { isEmpty } from './change';
import type { Planet } from './planet';
import type { PlanetSpec } from './planetSpec';

/** The parts of a ChangeSet a layer can read through Planet (heightAtXYZ, biomeAt's base, its covers). */
export type Reads = 'height' | 'biome' | 'cover';

/** Outputs of the layers built so far, by id. */
export type Upstream = (id: string) => unknown;

export interface Layer<Out = unknown> {
  readonly id: string;
  /** Layers whose outputs `build` takes. A rebuilt dependency rebuilds this layer. */
  readonly deps: readonly string[];
  /** What of the planet `build` reads. An edit that changes none of it leaves the output as it was. */
  readonly reads: readonly Reads[];
  /** Version of the algorithm, resolved from spec.generators where the layer has variants. */
  version(spec: PlanetSpec): string;
  build(planet: Planet, up: Upstream): Out;
  /**
   * Hand the previous output to the new planet when the layer is not rebuilt (default: reuse it as is).
   * The previous world must stay valid: generation can still fail after this.
   */
  carry?(planet: Planet, prevPlanet: Planet, prev: Out): Out;
}

/** Why a layer is rebuilt for `change`, or null when its previous output stays valid. */
export function rebuildReason(layer: Layer, change: ChangeSet, prev: PlanetSpec, next: PlanetSpec, rebuilt: ReadonlySet<string>): string | null {
  if (change.full) return change.full;
  if (change.generators.includes(layer.id) || layer.version(prev) !== layer.version(next)) return 'generator';
  for (const r of layer.reads) if (!isEmpty(change[r])) return r;
  for (const d of layer.deps) if (rebuilt.has(d)) return d;
  return null;
}

/** The layers `ids` need (them and everything upstream), in the order of `layers` (a topological order). */
export function closure(layers: readonly Layer[], ids: Iterable<string>): Layer[] {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const need = new Set<string>();
  const visit = (id: string) => {
    if (need.has(id)) return;
    const l = byId.get(id);
    if (!l) throw new Error(`unknown layer "${id}"`);
    need.add(id);
    l.deps.forEach(visit);
  };
  for (const id of ids) visit(id);
  return layers.filter((l) => need.has(l.id));
}

/** Check that every dependency comes earlier in the list (the list is the build order). */
export function checkOrder(layers: readonly Layer[]): void {
  const seen = new Set<string>();
  for (const l of layers) {
    for (const d of l.deps) if (!seen.has(d)) throw new Error(`layer "${l.id}" depends on "${d}", which is not listed before it`);
    if (seen.has(l.id)) throw new Error(`layer "${l.id}" is listed twice`);
    seen.add(l.id);
  }
}
