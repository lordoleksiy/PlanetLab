# PlanetLab: plan

Status: **replaces the incremental-generation plan.** Phases 0-2 of that plan are merged and stay (see
"Built so far"). Its phases 3-6 are dropped or folded in below. The old text, with the section numbers
that code comments cite (`docs/implementation-plan.md, section 3.x`), is in git history at `6385950`.

## Product

A pocket planet you shape in words, then watch life adapt to it.

- The player aims at a spot and says what should be there: "a volcano", "an oasis with palms", "crystal
  spires", "make it colder".
- The world is data (the spec). A model turns words into spec changes. The engine turns the spec into
  terrain, things and, later, living creatures.
- Later, creatures live on the planet, eat, reproduce and mutate. Reshaping the world is how the
  player steers evolution.

What matters, in order:

1. **What you can make.** Today a prompt can only become a round patch of one of 7 colours with a bump
   (see "Why generation is poor today"). This is the main limit of the product.
2. **Life.** It is the reason to keep reshaping.
3. **Edit speed.** A model thinks for 5-20 s. A 2.5-3 s rebuild is a secondary cost until edits become
   frequent during a running simulation.

## Built so far (phases 0-2, merged)

| piece | where | kept because |
|---|---|---|
| Spec versioning, `migrateSpec` | `src/core/planetSpec.ts` | saved and shared planets must keep loading |
| `ChangeSet`, `diffSpecs` | `src/core/change.ts` | tells layers what an edit touched; skips layers it did not |
| Generation layers, `World` (validate, diff, generate, commit) | `src/core/worldgen.ts`, `layers.ts`, `world.ts` | the place every new layer below plugs in |
| Presenters keep their materials | `src/core/context.ts` | 0 shader compiles per edit |
| `WorldQuery`, `onCommit`, collider registry | `src/core/query.ts` | how creatures will read the world and react to edits |
| `keyedRng(seed, layer, ...key)` | `src/core/noise.ts` | placement keyed by *where*, so ids stay stable |
| `world-check`, `planet-check --gpu`, `player-test`, `rebuild-bench`, `model-eval` | `tools/` | the checks below |

## Why generation is poor today

- A region is a circle: `raise`, `flatten` and one `biome` out of 7.
- A biome is a ground colour plus a multiplier on grass and pines. "Desert" is ochre ground with 8% of
  the grass left: no dunes, no cacti, no dry scrub.
- Things are 5 fixed singletons (village, windmill, lighthouse, forest, hills) plus pines, bushes and
  rocks.
- So every prompt becomes a coloured patch with a bump. A river, a volcano, ruins or mushrooms can not be
  expressed at all.

## Open-ended generation

Adding biomes and objects one by one never ends. Instead, the spec gets **three small vocabularies that
compose**. The model writes data in them, never code. Their combinations are practically unlimited, the
way a few dozen words make any sentence.

### 1. Shapes and fields: what the ground is

- **Shapes:** `circle`, `ring`, `polyline` (with width), `polygon`, each with an irregular-edge noise
  amount. They come with the operations `raise`, `carve` (a channel that fills with water below sea
  level), `flatten`, `terrace` and `roughen`.
- **Fields:** temperature, moisture and fertility, set planet-wide and changed by shapes. Ground colour,
  snow, sand and bog come from the fields, not from a biome name. A desert is hot + dry + low fertility,
  and its edge is a gradient.
- **Ground material:** a few base surfaces (soil, sand, rock, snow, ash, crystal, moss) with a colour
  tint, mixed by the fields or set by a shape.
- The 7 biome names stay as presets that expand to field values, so prompts and old specs keep working.

### 2. Recipes: what a thing looks like

An asset is a recipe made of parts:

```ts
interface AssetRecipe {
  name: string;                       // "saguaro", "crystal spire", "ruined arch"
  parts: Part[];                      // ≤ 24
  sway?: number;                      // wind, for plants
  glow?: { color: string; at: 'night' | 'always' };
}
interface Part {
  shape: 'cone' | 'cylinder' | 'box' | 'sphere' | 'lathe' | 'blob' | 'leafCluster';
  size: [number, number, number];
  pos: [number, number, number]; rot?: [number, number, number];
  color: string; jitter?: number;     // colour and shape noise per instance
  repeat?: { count: number; radial?: boolean; scale?: number; climb?: number };   // whorls, stacks, rings
  branch?: { depth: number; count: number; angle: number; shrink: number };      // trees, corals, antlers
}
```

- The engine builds one merged, low-poly mesh per recipe, flat-shaded with the planet's lighting, so
  everything a model invents still looks like it belongs to the same cosy world.
- Recipes live in `spec.assets` by name. "More of those crystals" reuses the same one. Pines, bushes and
  rocks become built-in recipes.
- Life uses the same grammar later: a creature body is a recipe whose numbers come from its genome.

### 3. Placement: where things go

```ts
interface Scatter {
  asset: string;
  where: { shape?: Shape; height?: [number, number]; slope?: [number, number];
           temperature?: [number, number]; moisture?: [number, number]; nearWater?: number };
  density: number; cluster?: number; scale?: [number, number]; alignToSlope?: boolean;
}
interface Placed { asset: string; dir: Vec3; yaw?: number; scale?: number }   // single landmarks
```

- Scatter is keyed by cell (`keyedRng`), so every instance has a stable id and an edit re-places only
  the cells it touches.
- Grass becomes one scatter type driven by the fields, so it disappears in a desert without a special
  case.

### Limits that keep it working

- **Budgets, enforced by `sanitize`:** ≤ 64 assets, ≤ 24 parts each, a planet-wide instance budget
  split by density, and a triangle budget per recipe. Over budget means it is clamped, never a crash.
- **Style:** a constrained palette (saturation and lightness ranges) and the shared lighting.
- **Determinism:** same spec, same world. It is the condition for undo, sharing and simulation replays.
- **Quality:** `model-eval` grows cases per vocabulary. Later, a rendered thumbnail of a new recipe can
  go back to a vision model for one correction pass.
- **No model-written code or shaders.** They are unsafe, not reproducible and not saveable as a spec.

## Phases

Each phase merges on its own and keeps the game working.

### A. Prompt composition and shapes (S)

- The aim point under the crosshair is "here" (done on `feature/planetlab-ui`).
- One prompt may produce several regions (oasis = dry ground + lake + ring of trees). This needs few-shot
  examples in the system prompt.
- The `ring`, `polyline` (rivers, ridges) and `polygon` shapes, edge noise, `carve` and `terrace`.

Done when the new `model-eval` cases (river, volcano, crater lake, oasis, ridge) pass for the default
model, and a screenshot of each looks like what was asked.

In progress on `feature/phase-a`:

- Shapes live in `src/core/shapes.ts`: every shape reduces to a normalised distance `u` (0 core, 1 edge),
  and raise, flatten, carve, terrace and biome are profiles of `u`, so every operation works on every
  shape. Polyline and polygon points are `[east, north]` metres from `dir`, which models write far more
  reliably than unit vectors. A plain circle with only raise / flatten / biome keeps the original code,
  so old specs and the golden hashes are unchanged.
- `diffSpecs` reports `field.capAngle(...)`, the same cap Planet skips by; `tools/shape-check.mjs` (in CI)
  checks that nothing changes outside it, the wire round trip, and what each shape does.
- The system prompt has few-shot compositions (volcano, crater lake, river, oasis, ridge, terraces).
  `model-eval --refs` runs the new checks on reference answers without API calls; all five pass, and
  their screenshots (`node tools/shot.mjs --spec shots/ref-<case>.json`) look like what was asked.
- Still open: the `model-eval` run against the default model (the OpenRouter key had expired).

### B. Fields replace biomes; retire `legacy-1` (M)

- Temperature, moisture and fertility as fields: planet-wide values plus shape edits. They are baked into
  a texture in the height-atlas layout (the old plan's `coverAtlas`) that the terrain, grass and
  scatter read.
- Ground materials and tints. Biome names become presets.
- **Retire `legacy-1`:** re-author `DEFAULT_SPEC` in the new terms and update the golden hashes once.
  One generation path from here on.

Done when a desert, tundra, swamp and the default planet are each made of fields only, with soft
gradient edges, and the default planet still looks like the hand-made one (side-by-side screenshots,
signed off).

### C. Recipes and scatter (L): the core of open-ended generation

- The recipe builder (parts → merged instanced mesh, wind sway, night glow).
- The scatter layer with keyed cells and stable ids. Pines, bushes, rocks and grass are ported onto it.
- The wire schema and prompt for `assets`, `scatter` and `placed`, with budgets in `sanitize`.

Done when:

- prompts such as "a grove of glowing mushrooms", "cacti and dry bushes here" and "a ring of standing
  stones" each produce new recipes that look right in screenshots;
- a planet at full budget keeps 60 fps on the ground view on the RTX 3060;
- an edit rebuilds only the scatter cells inside its shapes.

### D. Life, first version (L)

- One runtime system on a fixed tick, reading the world only through `WorldQuery`.
- Plant biomass grows from fertility, moisture and temperature.
- Herbivores have a genome (size, speed, cold and heat tolerance, appetite, body-recipe numbers), eat
  biomass, reproduce with mutation and die.
- A creature's home or food item is referenced by a stable scatter id. `onCommit` re-validates them
  after an edit.

Done when, after a climate or region edit, the population visibly shifts within a few minutes of play
(for example, the survivors of a cold edit are larger and slower), and the frame rate holds at the
target population.

### Later: only when measured as a problem in play

- Incremental height re-bake: when edits during a running simulation cause a visible hitch.
- Web Workers: when a full rebuild blocks the main thread on a device players use.
- Mobile touch controls: when phones are scheduled.

## Checks

| check | gate for |
|---|---|
| `pnpm typecheck` | every PR |
| `world-check`: same spec → same arrays (golden hashes, updated on purpose when output changes) | every PR |
| `model-eval` cases for the vocabularies | phases A-C |
| `planet-check --gpu`: shader errors, memory flat over rebuilds, screenshots by eye | every PR |
| `player-test` | phases B-D |
| `rebuild-bench --quick` and a ground-view fps check | phases B-D; ask before a full bench |

Dropped from the old plan:

- byte-equality of incremental and full builds;
- 200-edit fuzzing;
- integer µm² density sums;
- a frozen `legacy-1`;
- the 0.15 s per-edit target.

They protected a goal (sub-second edits) that is not what limits the product now.
