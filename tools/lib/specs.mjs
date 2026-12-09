// Example PlanetSpecs shared by the checks (planet-check, world-check). Each is a patch on DEFAULT_SPEC:
//   EXAMPLES.covers(structuredClone(DEFAULT_SPEC)) -> a PlanetSpec
export const EXAMPLES = {
  seed42: (d) => ({ ...d, seed: 42, continents: { kind: 'random', count: 8, minRadius: 0.15, maxRadius: 0.5 } }),
  r40: (d) => ({ ...d, radius: 40, gridN: 128 }),
  r120: (d) => ({ ...d, radius: 120, gridN: 384 }),
  covers: (d) => ({
    ...d,
    climate: { temperature: -0.5, moisture: 0.4 },
    regions: [
      { label: 'peak', dir: [-0.82, 0.22, 0.52], radius: 26, raise: 11, biome: 'snow' },
      { label: 'desert', dir: [0.78, 0.32, 0.54], radius: 30, biome: 'desert' },
      { label: 'lake', dir: [-0.2, -0.05, 0.98], radius: 9, raise: -6 },
    ],
  }),
  noVillageLighthouse: (d) => {
    const { village: _v, lighthouse: _l, ...features } = d.features;
    return { ...d, features };
  },
};
