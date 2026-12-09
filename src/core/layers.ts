// The generation layers (docs/implementation-plan.md, section 3.4), in build order. Each one is a pure
// function of the Planet and its `deps`; `reads` says which parts of an edit reach it. Phase 2 has only
// full `build`s; phases 3-6 split terrain, grass and forest further and add incremental `apply`s.
//
// Layer ids are also the presenter inputs (src/systems/*.ts). Changing what a layer reads, or its
// algorithm, is a generator-version question (section 3.7), not a silent edit.
import * as THREE from 'three';
import { resolveGenerators } from './planetSpec';
import type { Circle } from './query';
import type { Layer } from './worldgen';
import type { PlanetGrid } from '../terrain/grid';
import { buildTerrainArrays } from '../systems/terrain';
import { buildOceanArrays } from '../systems/ocean';
import { buildVillage, type VillageLayout } from '../systems/village';
import { place } from '../systems/grass';
import { buildForest, type ForestPlacement } from '../systems/forest';

const v1 = () => 'v1';
const placement = (spec: Parameters<Layer['version']>[0]) => resolveGenerators(spec).placement;

export const LAYERS: readonly Layer[] = [
  {
    // the baked height grid and its atlas texture (the planet holds both; heightTexture is built here too,
    // so its cost is generation's, not the first frame's)
    id: 'heightGrid',
    deps: [],
    reads: ['height'],
    version: v1,
    build: (planet): PlanetGrid => {
      void planet.heightTexture;
      return planet.grid;
    },
    carry: (planet, prevPlanet) => {
      planet.shareGrid(prevPlanet);
      return planet.grid;
    },
  },
  {
    id: 'terrain',
    deps: ['heightGrid'],
    reads: ['height', 'biome', 'cover'],
    version: v1,
    build: (planet) => buildTerrainArrays(planet),
  },
  {
    id: 'ocean',
    deps: ['heightGrid'],
    reads: ['height'],
    version: v1,
    build: (planet) => buildOceanArrays(planet),
  },
  {
    // heights only (heightAt, findCoast): biome and climate edits leave the village as it is
    id: 'villageLayout',
    deps: [],
    reads: ['height'],
    version: v1,
    build: (planet) => buildVillage(planet),
  },
  {
    id: 'grassPlacement',
    deps: [],
    reads: ['height', 'biome', 'cover'],
    version: placement,
    build: (planet) => place(planet),
  },
  {
    id: 'forestPlacement',
    deps: ['villageLayout'],
    reads: ['height', 'biome', 'cover'],
    version: placement,
    build: (planet, up) => buildForest(planet, (up('villageLayout') as VillageLayout).colliders),
  },
];

/** Default height of a generated collider (the old ColliderSet's default for both sources). */
const COLLIDER_H = 9;
/** Tree trunk collider radius. */
const TRUNK_R = 0.45;

/**
 * The generated collider set (rule R6) from the village layout and the trunk bases, village first. Same
 * circles the player collected from the systems before phase 2 (trunk positions are float32).
 */
export function generatedColliders(village: VillageLayout | null, forest: ForestPlacement | null): Circle[] {
  const out: Circle[] = [];
  for (const c of village?.colliders ?? []) if (c.r > 0) out.push({ p: new THREE.Vector3(c.x, c.y, c.z), r: c.r, h: COLLIDER_H });
  const t = forest?.treePositions;
  if (t) for (let i = 0; i + 3 <= t.length; i += 3) out.push({ p: new THREE.Vector3(t[i], t[i + 1], t[i + 2]), r: TRUNK_R, h: COLLIDER_H });
  return out;
}
