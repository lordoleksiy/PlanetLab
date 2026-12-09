// The edit suite: typical Prompt -> Planet changes as (from, to) spec pairs, built from DEFAULT_SPEC.
// Used by rebuild-bench.mjs now, and later by the incremental == full equivalence checks.
//
//   import { EDITS, editSpecs } from './lib/edits.mjs';
//   const { from, to } = editSpecs(EDITS[0], structuredClone(DEFAULT_SPEC));
//
// `kind` is the path a phase is expected to take for it (see docs/implementation-plan.md):
//   region  - height and/or cover change inside one or more caps
//   climate - biomes everywhere, heights nowhere
//   full    - seed, radius, continents, features, sea level: a full rebuild
import { EXAMPLES } from './specs.mjs';

const covers = (d) => EXAMPLES.covers(d);
/** `covers` plus one more region: a 12 m flatten + rock mesa, a typical follow-up prompt. */
const MESA = { label: 'mesa', dir: [0.42, 0.12, 0.9], radius: 12, flatten: 3.5, biome: 'rock' };
const coversPlus = (d) => {
  const s = covers(d);
  return { ...s, regions: [...s.regions, MESA] };
};
const withRegion = (r) => (d) => ({ ...d, regions: [...(d.regions ?? []), r] });

/** @type {{ name: string, kind: 'region' | 'climate' | 'full', from: (d: any) => any, to: (d: any) => any }[]} */
export const EDITS = [
  {
    name: 'raiseSmall', kind: 'region', from: (d) => d,
    to: withRegion({ label: 'knoll', dir: [0.45, 0.1, 0.89], radius: 12, raise: 3 }),
  },
  {
    name: 'raiseLarge', kind: 'region', from: (d) => d,
    to: withRegion({ label: 'ridge', dir: [-0.82, 0.22, 0.52], radius: 30, raise: 8 }),
  },
  {
    name: 'flatten', kind: 'region', from: (d) => d,
    to: withRegion({ label: 'plain', dir: [-0.5, 0.2, 0.84], radius: 12, flatten: 3 }),
  },
  {
    name: 'biomeOnly', kind: 'region', from: (d) => d,
    to: withRegion({ label: 'dunes', dir: [0.78, 0.32, 0.54], radius: 20, biome: 'desert' }),
  },
  {
    name: 'climateOnly', kind: 'climate', from: (d) => d,
    to: (d) => ({ ...d, climate: { temperature: 0.4, moisture: -0.3 } }),
  },
  { name: 'appendRegion', kind: 'region', from: covers, to: coversPlus },
  {
    // remove the middle region: the regions after it keep their content but move up one place
    name: 'removeRegion', kind: 'region', from: coversPlus,
    to: (d) => {
      const s = coversPlus(d);
      return { ...s, regions: s.regions.filter((r) => r.label !== 'desert') };
    },
  },
  {
    name: 'modifyRegion', kind: 'region', from: covers,
    to: (d) => {
      const s = covers(d);
      return { ...s, regions: s.regions.map((r) => (r.label === 'peak' ? { ...r, raise: 14 } : r)) };
    },
  },
  {
    // centred on the edge between the +y and +z cube faces, so the cap spans two faces of every grid
    name: 'cubeEdge', kind: 'region', from: (d) => d,
    to: withRegion({ label: 'saddle', dir: [0.05, 0.7, 0.7], radius: 14, raise: 4 }),
  },
  { name: 'undo', kind: 'region', from: coversPlus, to: covers },
  {
    name: 'seaLevel', kind: 'full', from: (d) => d,
    to: (d) => ({ ...d, terrain: { ...d.terrain, seaLevel: 0.6 } }),
  },
  { name: 'seed', kind: 'full', from: (d) => d, to: (d) => ({ ...d, seed: 7 }) },
];

/** The (from, to) specs of an edit, each built from its own copy of `base` (DEFAULT_SPEC). */
export function editSpecs(edit, base) {
  return { from: edit.from(structuredClone(base)), to: edit.to(structuredClone(base)) };
}
