// A World is one applied PlanetSpec: the spec, its Planet and the outputs of the generation layers
// (core/layers.ts). Generating the next world from the live one is steps 1-3 of the update lifecycle
// (docs/implementation-plan.md, section 3.5): validate, diff, generate. It is pure and may throw; the live
// world is never changed by it. Step 4, the commit, is main.ts's (it owns the scene and the presenters).
import { allDomain, diffSpecs, type ChangeSet } from './change';
import { LAYERS } from './layers';
import { Planet } from './planet';
import { migrateSpec, type PlanetSpec } from './planetSpec';
import { checkOrder, closure, rebuildReason, type Layer } from './worldgen';

checkOrder(LAYERS);

export interface LayerLog {
  id: string;
  /** build: generated for this world; carry: the previous world's output, still valid. */
  action: 'build' | 'carry';
  /** What made it rebuild (a ChangeSet part, an upstream layer, 'generator' or the full reason). */
  reason: string | null;
  ms: number;
}

export class World {
  private constructor(
    readonly spec: PlanetSpec,
    readonly planet: Planet,
    /** What changed from the previous world (a first build is `full`). */
    readonly change: ChangeSet,
    private readonly outputs: ReadonlyMap<string, unknown>,
    readonly log: readonly LayerLog[],
  ) {}

  /** Layer ids generated anew for this world (not carried over). */
  get rebuilt(): Set<string> {
    return new Set(this.log.filter((l) => l.action === 'build').map((l) => l.id));
  }

  has(id: string): boolean {
    return this.outputs.has(id);
  }

  get<T>(id: string): T {
    if (!this.outputs.has(id)) throw new Error(`layer "${id}" was not generated for this world`);
    return this.outputs.get(id) as T;
  }

  /**
   * Generate the world for `spec`. With `prev` (the live world) only the layers the edit reaches are built;
   * the rest are carried over from it. `layers` limits generation to these layers and their upstream
   * (default: all). Throws on an invalid spec or a failing layer; `prev` is left as it was.
   */
  static generate(spec: PlanetSpec, opts: { prev?: World | null; layers?: Iterable<string> } = {}): World {
    const prev = opts.prev ?? null;
    const next = migrateSpec(spec);
    const planet = new Planet(next);
    const change: ChangeSet = prev
      ? diffSpecs(prev.spec, next)
      : { full: 'first build', height: allDomain(), biome: allDomain(), cover: allDomain(), generators: [] };
    const want = closure(LAYERS, opts.layers ?? LAYERS.map((l) => l.id));
    const outputs = new Map<string, unknown>();
    const log: LayerLog[] = [];
    const rebuilt = new Set<string>();
    const up = (id: string) => {
      if (!outputs.has(id)) throw new Error(`layer output "${id}" read before it was generated`);
      return outputs.get(id);
    };
    try {
      for (const layer of want as Layer[]) {
        const t = performance.now();
        const reason = prev && prev.has(layer.id) ? rebuildReason(layer, change, prev.spec, next, rebuilt) : (change.full || 'new layer');
        if (reason === null) {
          const old = prev!.get(layer.id);
          outputs.set(layer.id, layer.carry ? layer.carry(planet, prev!.planet, old) : old);
          log.push({ id: layer.id, action: 'carry', reason, ms: performance.now() - t });
        } else {
          outputs.set(layer.id, layer.build(planet, up));
          rebuilt.add(layer.id);
          log.push({ id: layer.id, action: 'build', reason, ms: performance.now() - t });
        }
      }
    } catch (e) {
      planet.dispose(prev?.planet);
      throw e;
    }
    return new World(next, planet, change, outputs, log);
  }
}
