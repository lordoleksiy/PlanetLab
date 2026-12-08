# World generation architecture: execution plan

Status: **superseded draft.** Implement from [implementation-plan.md](implementation-plan.md), which fixes
decisions D1-D4 and replaces this document where they differ.

Builds on: [incremental-edits.md](incremental-edits.md). That note holds the measurements; section 1
below repeats only the numbers this plan depends on.

Scope: how `PlanetSpec` turns into a live world. That covers `src/core`, `src/terrain`, `src/systems`,
`src/flora`, `src/village` and `src/player/colliders.ts`, plus the `setPlanet` lifecycle in
`src/main.ts`. The goal is to make it incremental, deterministic, cached and versioned, and to leave room
for later kinds of content (creatures, ecosystems, dynamic objects, moons, rings) without a rewrite.

---

## 0. Summary

**What to build now.** Five foundational pieces, each needed by the measured bottlenecks:

1. A **ChangeSet**: a spec diff expressed as dirty domains, i.e. sets of caps on the sphere plus "global"
   flags.
2. A **two-stage system contract**: pure *generation* (typed arrays, no THREE scene) and *presentation*
   (scene objects). The contract has an explicit `apply(change)` path and explicit inputs.
3. A **small, hand-written dependency graph** of generation layers. It replaces polling `ctx.systems`.
4. **Keyed deterministic randomness**: each random value comes from a hash of seed, layer and
   cell/candidate, instead of shared sequential streams.
5. **Versioned generators**: the spec records which placement algorithm made it. That lets the legacy
   default planet stay bit-identical while edited planets use the incremental algorithm.

**What to defer.** These get documented extension points, not code: an entity/simulation layer for
creatures and dynamic objects, multiple celestial bodies, Web Worker generation, and a generic reactive
engine. Section 9 names the seams they will attach to and the constraints this plan puts in place so
they need no rewrite.

**Legacy vs new generation.** Recommended: **explicit versioned generators (option C, section 5)**. The
spec carries `generators.placement`. `DEFAULT_SPEC` pins `legacy-1`, so the default stays exactly as it
is today. The first Prompt -> Planet edit upgrades the planet to `cell-2` (a one-time ~2.1 s
placement). Every later edit is incremental. Undo restores the spec together with its generator version,
so it reproduces the earlier world exactly.

**Expected results** (sections 1 and 8). A typical region edit goes from ~3.3 s to ≤ 0.15 s for
r ≤ 12 m and ≤ 0.4 s for r ≤ 30 m. A climate edit drops to ≤ 0.1 s. The first-ever covers prompt loses
its 3.7 s shader stall.

**Decisions needed from you before phase 5:**

- D1: option C as recommended, or A or B (section 5).
- D2: whether the per-tuft grass density may drift by up to about 15% on heavily snowed or desert planets
  (section 6, phase 5).

---

## 1. Evidence this plan rests on

Measured on the RTX 3060 (ANGLE D3D11), from incremental-edits.md.

| finding | number | consequence for the design |
|---|---|---|
| `setPlanet` is CPU bound | 3.1-3.4 s, of which grass 41%, forest 27%, terrain 19%, grid 9%, village 3% | the win is in skipping generation work, not in GPU tricks |
| The CPU time is mostly the same pure function evaluated again | `heightAtXYZ` + `biomeAt` ≈ 90% of all build time; one `biomeAt` = 4 height evaluations | caching per sample and per candidate pays off; dirty domains decide what to recompute |
| Heights outside a changed region are bit-identical | prototype local re-bake: **0 differing samples** in 4 cases (0.4-6.9% dirty) | exact local updates are possible for the grid and the terrain *now* |
| Grass and forest are globally coupled | one sequential RNG stream per layer, a global grass density, global tree caps, order-dependent occupancy | they cannot be patched locally while matching a full build; the algorithm must change, so it needs **versioning** |
| Every swap re-creates 8 GPU programs | first frame 125-260 ms; first covers planet 3.7 s | presentation must keep its materials across edits; pre-compile the covers variant |
| `new Planet(spec)` costs 0.1-0.4 ms | | keep `Planet` immutable and cheap, and move the caches *beside* it, handed from the old world to the new one |
| Collision reads analytic `ctx.planet.heightAtXYZ` | | swapping `Planet` is the source of truth for the player; meshes may lag a frame without a gameplay bug |

---

## 2. The code as it is (inspected at `d082433`)

| area | today | problem for incremental / extensible work |
|---|---|---|
| `PlanetSpec` (`src/core/planetSpec.ts`) | plain JSON. No version field. `regions` and `climate` are optional and were added later | it cannot record *how* it was generated; no migration hook |
| `Planet` (`src/core/planet.ts`) | immutable fields + pure `heightAtXYZ` / `biomeAt`. Lazily owns `grid` and `heightTexture` | the caches are tied to one instance; `biomeAt` mixes climate-free and climate parts in one function |
| System contract (`src/core/context.ts`) | `{ update?, resize?, dispose? }`. Systems are discovered by `import.meta.glob`, built concurrently, with `order` sorting only `update` | no build/apply split, no declared inputs, no partial update |
| Cross-system data | forest polls `ctx.systems.village` for up to 4 s (`villageColliders`, `src/systems/forest.ts:592`); `ColliderSet` polls `getColliders` / `getTreePositions` by name, with duck typing (`src/player/colliders.ts`) | implicit, timing-dependent dependencies; nothing can tell what must update when the village changes |
| Generation vs presentation | each system computes placement **and** builds THREE objects in one function (`place()` in grass, `placeAll()` in forest, the village builder) | placement cannot be tested in Node without THREE scene setup, cached or moved to a worker |
| Randomness | `rng(seed)` = mulberry32 sequential streams with fixed seeds per system (grass 7001, trees 4242, bushes 5151, rocks 6262, village parts) | locality is impossible: one changed draw shifts everything after it |
| Global shared state | `planetUniforms` (module singleton), glow slots (`ctx.registerGlow`, cleared wholesale by `clearGlows()` in `setPlanet`), `planetPaths` `WeakMap` per `Planet` | glows have no owner, so a partial village rebuild cannot release only its own slots |
| `setPlanet` (`src/main.ts:104`) | dispose every non-persistent system -> dispose planet -> build all | programs are released and then rebuilt; the whole world is rebuilt for any change |
| Prompt flow (`src/ui/promptPanel.ts`, `src/prompt/planetPrompt.ts`) | `sanitize(wire)` builds a *fresh* spec (it recomputes `gridN` from R); the undo stack holds full specs | fields the model does not see (a future generator version) would be dropped unless they are carried over from the previous spec |
| Checks | `tools/planet-check.mjs` (default heights sha, GPU screenshots, leak check), `tools/player-test.mjs`, `tsc`. CI only builds and deploys (`.github/workflows/deploy.yml`) | there is no equivalence oracle (incremental == full) and no committed performance bench |

---

## 3. Architectural principles

1. **The spec is the only input. Every generated artefact is a pure function of (spec, generator
   version).** No wall-clock time, no `Math.random`, no order of async completion.
2. **Equivalence is the correctness oracle.** For every edit, *incremental result == full build of the
   new spec*, byte for byte, on every generated array. If an algorithm cannot meet that, it is not used
   incrementally.
3. **Generation and presentation are separate.** Generation produces typed arrays from planet fields:
   pure, Node-testable, worker-ready. Presentation owns the THREE objects and turns generation output
   (or patches of it) into GPU updates.
4. **Locality by construction.** Each random decision is keyed by *where* it happens (cell, candidate
   index), not by *when* it happens. A layer declares how far its inputs reach (stencil radius, jitter
   bound); that number becomes the dilation of its dirty domain.
5. **Dependencies are explicit and static.** A small hand-written graph, not runtime polling and not a
   generic reactive engine.
6. **Versions are data.** A generator change that would alter existing planets' output is a new version
   id, selected by the spec. Old versions stay until no supported spec uses them.
7. **Full rebuild is always available and always correct.** Every incremental path is an optimisation
   with a fallback: unknown change, too large a domain, or a patch that fails its budget guard.
8. **Commit atomically.** All patches of one edit reach the screen in the same frame as the `Planet`
   swap, so the player never sees new terrain with old trees.
9. **Build only what is measured to matter now.** Extension points for future content are interfaces and
   constraints, not frameworks.

---

## 4. Target architecture

### 4.1 Layers

```
PlanetSpec (+ version, generators)              data, JSON, versioned, migrated on load
   |
Planet                                          immutable fields: heightAtXYZ, biomeBase, applyCovers, features
   |
WorldGen graph (generation, pure)               keyed caches, ChangeSet in, ChangeSet out
   heightGrid -> heightTex
   terrainBase (positions, normals, cavity, biomeBase per vertex) -> terrainCovers
   coverAtlas
   villageLayout -> colliders.village
   grassPlacement (+ density)
   forestCandidates -> forestPlacement -> colliders.trees
   |
Presenters (systems, THREE)                     own meshes/materials; apply patches; never recompute generation
   terrain, ocean, village, grass, forest, clouds, sky
   |
Runtime                                         player, input, HUD, camera; reads Planet + WorldQuery
```

### 4.2 Data ownership

| data | owner | lifetime | who reads it |
|---|---|---|---|
| `PlanetSpec` | `World` (new, in `src/core/world.ts`) | one per applied edit; the undo stack keeps older specs | everything, read-only |
| `Planet` (fields) | `World` | rebuilt every edit (0.1-0.4 ms) | generation layers, player, tools |
| `HeightGrid`, `heightTex` | `heightGrid` layer | handed from the old world to the new one and patched in place (copy-on-write when undo snapshots need it) | terrain and ocean presenters, `fitToPlanet` |
| per-vertex `biomeBase` cache (Float64) | `terrainBase` layer | same | `terrainCovers` |
| cover atlas (snow, dry, wet per grid sample) | `coverAtlas` layer | same | terrain, grass and (later) forest presenters |
| village layout + colliders + glow requests | `villageLayout` layer | rebuilt when its recorded samples are dirty | village presenter, forest, `WorldQuery.colliders` |
| grass tufts (per-cell blocks) | `grassPlacement` layer | per-cell blocks are replaced | grass presenter (chunks) |
| forest candidates (memo) and accepted instances | `forest*` layers | the candidate memo outlives edits | forest presenter, colliders |
| THREE meshes, materials, programs | presenters | **survive edits**; disposed only on a full rebuild or a teardown | renderer |
| glow slots | `GlowRegistry` (replaces the bare `registerGlow` / `clearGlows`) | owned by a key, e.g. `'village'` | lighting uniforms |
| player state | player (persistent) | the session | |

### 4.3 Contracts (TypeScript sketches, not final code)

```ts
// src/core/change.ts
export interface Cap { dir: THREE.Vector3; angle: number }          // unit dir, radians
export interface Domain { all: boolean; caps: Cap[] }               // empty = clean
export interface ChangeSet {
  full: false | string;           // reason for a full rebuild, else false
  height: Domain;                 // heightAtXYZ may differ here
  biome: Domain;                  // biomeBase may differ here (height domain + normal eps)
  cover: Domain;                  // covers may differ (climate => all, biome regions => 1.15·a)
  features: boolean;              // feature placements changed (=> full today)
  radius: boolean;                // => full
}
export function diffSpecs(prev: PlanetSpec, next: PlanetSpec): ChangeSet;
export function dilate(d: Domain, angle: number): Domain;
export function inDomain(d: Domain, x: number, y: number, z: number, eps?: number): boolean;
export function domainFraction(d: Domain): number;                  // sphere fraction, for the fallback
```

```ts
// src/core/worldgen.ts: one node of the generation graph
export interface Layer<Out> {
  readonly id: string;
  readonly version: string;                     // bump when output for the same inputs changes
  readonly deps: readonly string[];             // upstream layer ids
  /** Full generation. Pure: reads planet + upstream outputs only. */
  build(planet: Planet, up: UpstreamOutputs): Out;
  /** Patch `prev` for `change`; return null to request a full build of this layer. */
  apply?(planet: Planet, up: UpstreamOutputs, prev: Out, change: ChangeSet): { out: Out; patch: Patch } | null;
  /** What this layer's change means downstream (usually: its own domain dilated by its stencil). */
  propagate(change: ChangeSet): ChangeSet;
}
export type Patch = { kind: 'none' } | { kind: 'full' } | { kind: 'ranges'; ranges: Uint32Array } | { kind: 'cells'; cells: Uint32Array };
```

```ts
// src/core/context.ts: presenter contract (System v2). The current System stays valid (adapter below).
export interface Presenter<In = unknown> extends System {
  readonly inputs: readonly string[];           // layer ids it renders
  /** Create scene objects from layer outputs. */
  mount(ctx: Ctx, data: In): void;
  /** Upload the patch. Must not build new materials. Return false to request remount. */
  patch?(ctx: Ctx, data: In, patch: Patch): boolean;
}
```

```ts
// src/core/query.ts: the one read API for runtime consumers (player now; creatures, ecosystems later)
export interface WorldQuery {
  planet: Planet;                               // heightAt, biomeBase, normalAt, surfacePoint
  coverAt(dir: THREE.Vector3): { snow: number; dry: number; wet: number };
  colliders(near: THREE.Vector3, radius: number, out: Circle[]): Circle[];
  onChange(fn: (change: ChangeSet) => void): () => void;
}
```

Adapter: an old-style system (a default export `(ctx) => System`) is a presenter with
`inputs = ['planet']` and no `patch`. Any change remounts it. So clouds, sky and anything new keep working
unchanged, and migration can go one system at a time.

### 4.4 The dependency graph (static, about 10 nodes)

| layer | deps | reads from the spec through `Planet` | stencil / dilation | update on `height` domain | on `cover` domain |
|---|---|---|---|---|---|
| `heightGrid` | `planet` | height field | 0 | re-bake samples in the domain (exact) | - |
| `heightTex` | `heightGrid` | | 0 | regenerate the half-float atlas (2 ms) | - |
| `terrainBase` | `heightGrid` | `biomeBase` at float32 grid dirs | ±`CAV_STEP` samples (2.5 m) + 0.35 m normal eps | re-derive dilated vertices; re-split cells; caster index | - |
| `terrainCovers` | `terrainBase` | `applyCovers` | 0 | covered vertices whose base changed | all land vertices (arithmetic only) |
| `coverAtlas` | `heightGrid` | `applyCovers` at grid samples | 0 | dirty samples | all samples |
| `ocean` (geometry) | `heightGrid` | | 1 cell | rebuild (6-10 ms) if the domain touches h ≤ 0.6 | - |
| `villageLayout` | `planet` | `heightAt` samples (recorded) | its recorded sample set | rebuild if a recorded sample is in the domain | - |
| `grassPlacement` | `terrainBase`* | biome grid, height, paths | 2.5 m cavity + cell size | re-place dirty cells (`cell-2`) / full (`legacy-1`) | none with atlas thinning (`cell-2`) / full (`legacy-1`) |
| `forestCandidates` | `planet` | height, `biomeBase` per candidate | 0.35 m | re-evaluate candidates in the domain (`cell-2`) | - |
| `forestPlacement` | `forestCandidates`, `coverAtlas`, `villageLayout` | covers, colliders, paths | occupancy radius | run the accept loop again over the memo (`cell-2`) / full (`legacy-1`) | same |
| `clouds`, `sky` | `planet.radius` | | - | never | never |

\* Grass keeps its own 101² biome grid today, separate from the terrain's 193² vertex grid. Phase 5
decides whether to sample the shared `biomeBase` cache instead. That is only allowed under `cell-2`,
because it changes values.

The graph is a module-level array walked in topological order. Writing it by hand is deliberate. At this
size a generic engine (automatic memoisation, dynamic dependencies) would cost more to understand than it
saves, and it would hide the dilation rules that make exactness provable.

### 4.5 Update lifecycle

```
applySpec(next):
  1  validate + migrate         migrateSpec(next); new Planet(next) (throws before anything is touched)
  2  diff                       change = diffSpecs(world.spec, next)
                                if change.full or domainFraction(change) > 0.35 -> FULL path
  3  plan                       for each layer in topo order: apply? -> patch | null -> build
                                propagate change downstream
  4  generate (CPU)             produce new outputs; nothing visible changes yet
                                (phase 7 can move this step into a Worker)
  5  commit (one frame)         world.planet = next; ctx.planet = next; fitToPlanet if maxHeight changed
                                presenters: patch(...) or remount; glows re-registered per owner
                                WorldQuery.onChange(change) -> player keeps pose, colliders refresh
  6  verify (debug / tools)     optional: full build of `next` in a shadow world, compare bytes
FULL path:
  build new presenters BEFORE disposing the old ones (programs stay referenced), then swap, then dispose
```

Rules:

- Steps 1-4 may throw. The live world stays untouched, which is today's guarantee
  (`new Planet(spec)` validates before anything is torn down).
- Step 5 never throws by design. A presenter whose `patch` returns false is remounted inside the same
  commit.
- Calls go through the existing `planetQueue`, and the diff is computed when an edit *runs*, against the
  live spec, not when it is queued.

### 4.6 Deterministic randomness

```ts
// src/core/noise.ts additions
export function hash32(...k: number[]): number;                    // e.g. murmur3 fmix over the ints
export function keyedRng(seed: number, layer: number, ...key: number[]): () => number;  // mulberry32(hash32(...))
```

- A grass cell uses `keyedRng(spec.seed, GRASS, f, i, j)`.
- Forest candidate *k* draws its direction and u0..u5 from `keyedRng(seed, TREES, k)`. Accept-only draws
  (colour, scale) come from `keyedRng(seed, TREES_ACC, k)`.
- Legacy generators keep `rng(7001)` and the other fixed seeds untouched.
- Every layer gets a fixed numeric id, registered once, so adding a layer never shifts another layer's
  randomness. Sequential streams are allowed **only** in generators that are always rebuilt in full (the
  village today, clouds, sky).

### 4.7 Versioning

```ts
interface PlanetSpec {
  version?: 2;                                          // schema version; absent = 1 (today's shape)
  generators?: { placement?: 'legacy-1' | 'cell-2' };   // absent = 'legacy-1'
  ...
}
```

- `migrateSpec(raw): PlanetSpec` is the single entry for any spec coming from outside: tools, the undo
  stack (already in memory, so a no-op) and saved files later. v1 -> v2 only adds the fields with legacy
  values, so it is behaviour-preserving.
- Layer `version` strings, together with the spec's generator choice, form the **cache key** of a layer
  output. Phase 1 needs no cache keyed across sessions, but keeping the key honest now is free and makes
  persistent caches possible later.
- The model never sees `generators`. `PromptPlanet` carries them from the previous spec into the sanitized
  one (`sanitize(wire)` builds a fresh spec, `src/prompt/planetPrompt.ts:106`).

---

## 5. The legacy vs new generation decision

The new placement (per-cell grass, memoised forest) moves the default planet's grass tufts and trees. The
heights hash `3b4673d9173e…` is unaffected, but the look of the default planet changes. The options:

| | A: replace | B: implicit gate | **C: versioned generator (recommended)** |
|---|---|---|---|
| mechanism | `cell-2` everywhere; delete legacy | `legacy-1` when `!climate && !regions`, else `cell-2` | `spec.generators.placement`; DEFAULT_SPEC pins `legacy-1`; the first edit upgrades to `cell-2` |
| default planet | grass/tree layout changes once (new reference screenshots) | exact | exact |
| first edit of the default planet | incremental | one full placement (~2.1 s) | one full placement (~2.1 s) |
| undo back to the default | incremental | **jumps algorithm**: full placement, layout back to legacy | restores `legacy-1` together with the spec: full placement, exact old layout |
| an edit that removes the last region | incremental | silently switches back to legacy (full placement, the whole layout jumps) | stays `cell-2` (the spec says so): incremental |
| reproducibility of a saved spec | yes | depends on a rule hidden in code | yes, the spec states its algorithm |
| code cost | one placement path | two paths + a hidden gate | two paths + a field + migration |
| future algorithm changes | each one changes every planet | no general mechanism | the same mechanism (`cell-3` …) |

**Recommendation: C.**

- It is the only option that preserves the default exactly **and** keeps undo, redo and save/load
  reproducible. B makes the algorithm depend on spec contents in a way that flips at surprising moments.
  "Remove the last region" changing every tree on the planet would be a visible bug.
- It is also the general versioning mechanism this plan needs anyway.
- Its extra cost over B is one optional field plus `migrateSpec`.

Choose A instead if exact preservation of the default's flora is not actually required. It removes the
legacy code paths and the one-time 2.1 s on the first edit. **This is decision D1.**

Retiring legacy under C: once no shipped content pins `legacy-1` (for example after a deliberate
re-baseline of the default screenshots), DEFAULT_SPEC can move to `cell-2` and the legacy code can be
deleted in one change. No other part of the architecture depends on legacy existing.

---

## 6. Implementation phases

Each phase can be merged on its own and leaves the game working. Equivalence and golden checks gate
every phase from phase 0 on.

### Phase 0: guardrails and baselines (no behaviour change)

- Add `tools/world-check.mjs`, Node only via `withSrc`. It hashes **every generated array** for DEFAULT +
  the `planet-check` examples: grid heights, terrain attributes and both indices, ocean index, grass
  hero/carpet/flower buffers, forest instance matrices and colours, village geometry and colliders. It
  writes and compares `tools/golden/world-hashes.json`.
  - This needs placement reachable without a scene. In this phase, export the existing `place()` /
    `placeAll()` (grass, forest) and the terrain attribute builder as named functions. That is a pure
    move: same code, same order.
- Commit the measurement scripts as `tools/rebuild-bench.mjs`: `setPlanet` wall clock, per-layer times,
  first frame, programs created, all for the edit suite.
- Add an **edit suite**: `tools/lib/edits.mjs`, about 12 representative edits (small/large raise,
  flatten, biome-only, climate-only, append/remove/modify a region, undo, a region crossing a cube edge,
  sea level, seed).

Acceptance:

- Golden hashes are identical over 3 runs, and identical in Node and in the browser for the CPU arrays.
- The default heights sha is unchanged.
- The bench reproduces incremental-edits.md within ±15%.
- `pnpm typecheck` passes and `planet-check --gpu` passes, screenshots unchanged.

### Phase 1: spec versioning and ChangeSet (pure, no lifecycle change)

- `version` / `generators` in `PlanetSpec`, `migrateSpec`, and carrying generators through
  `PromptPlanet`.
- `src/core/change.ts`: `diffSpecs` (LCS over regions by deep-equal content), `Domain` helpers,
  `domainFraction`.
- `keyedRng` / `hash32` (not used yet).

Acceptance:

- Unit checks (Node, `withSrc`) for the diff table: each spec field maps to the expected ChangeSet; a
  region reorder, removal and modification yields the right caps; undo is symmetrical.
- `migrateSpec(DEFAULT_SPEC)` hashes identically.
- Wire round-trip: `sanitize(toWire(s))` plus carried generators equals `s` for the examples.
- Golden hashes are unchanged.

### Phase 2: lifecycle, presenter contract, explicit dependencies

- `World` object (`src/core/world.ts`) owns the spec, the planet and the layer outputs. `setPlanet`
  becomes `applySpec`, keeping its queue, with the lifecycle from section 4.5. To begin with, every layer
  only has `build`, so every change is "rebuild the affected layers".
- **Skip untouched systems**: clouds and sky depend only on radius; ocean, village and grid do not depend
  on climate.
- **Build before dispose** on remount, so programs stay referenced.
- Replace polling with dependencies:
  - forest receives `villageLayout.colliders` as an input instead of polling `ctx.systems.village` for up
    to 4 s;
  - `ColliderSet` reads `WorldQuery.colliders` (keeping the current duck-typed fallback for unknown
    systems).
- `GlowRegistry` with owners: the village releases and re-registers only its own slots.
  `clearGlows()` stays for the full path.
- Pre-compile the covers terrain variant while idle after boot (`renderer.compileAsync` on a hidden mesh).

Acceptance:

- After any edit, golden hashes equal a full build of the new spec (equivalence over the edit suite).
- A climate-only edit rebuilds terrain, grass and forest, but **not** village, ocean, clouds or sky.
  Expected ≈ 2.7-2.9 s against 3.3 s; grass, forest and terrain still rebuild in full.
- `renderer.info.programs` shows **0 newly created programs** for an edit that does not change shader
  variants (today: 8).
- The first covers prompt after boot has no frame over 250 ms caused by compiling (today: 3.7 s).
- The leak check is flat over 10 edits.
- `tools/player-test.mjs` passes, and the forest no longer polls for the village; it gets the colliders as an input.

### Phase 3: exact incremental height path

- `heightGrid.apply`: re-bake samples in the height domain (float32 pre-test with ε, exact float64
  directions). `maxHeight` recomputed.
- `terrainBase.apply` with stencil dilation; diagonal re-split of dirty cells; caster index rebuild;
  `addUpdateRange` uploads; bounding sphere update and `fitToPlanet`.
- Ocean rebuild only when the domain reaches water; `heightTex` regenerated.
- `villageLayout` records its sampled directions and rebuilds only when one is dirty.

Acceptance:

- Byte equality with a full build for every edit in the suite, including the cube-edge case.
- On mesa r = 12 m: grid + terrain + ocean + heightTex ≤ 60 ms, against ≈ 900 ms today.
- The end-to-end region edit is ≤ 2.3 s. Grass and forest are still full at this point, so this gain is
  modest on purpose.
- No visible seam or normal ring in GPU screenshots of edits crossing a face edge, checked by eye on the
  `planet-check` shots plus a pixel diff against a full rebuild (expected 0 differing pixels, since the
  data is byte-equal).

### Phase 4: split `biomeAt`, climate path for the terrain

- `Planet.biomeBase(dir)` + `Planet.applyCovers(base, …)`; `biomeAt = applyCovers(biomeBase)`. A pure
  refactor that keeps the arithmetic order.
- `terrainCovers` caches Float64 bases per land vertex; a climate change re-applies covers only.
- `coverAtlas` layer (snow, dry, wet per grid sample) as a texture, not yet used by grass.

Acceptance:

- Golden hashes unchanged: the refactor is exact.
- Climate-only edit: terrain covers ≤ 50 ms, and terrain attributes byte-equal to a full build.
- Climate-only end to end ≈ 2.2 s, limited now by grass and forest only.

### Phase 5: grass `cell-2` (needs D1 and D2)

- Per-cell `keyedRng`. Cells re-placed for dirty corners; chunk-level presenter patch (rebuild only the
  affected `chunkLayer` chunks).
- Density: computed once per *base planet* (the spec without `climate` / `regions`), cached in `World`.
  Budget guard: past 1.3x of the buffers -> full grass rebuild with a fresh density, still capped by
  `MAX_DENSITY = 40`.
- Climate thinning in the shader: one `vec4` per tuft (u, w0, vil, clump) and a cover-atlas lookup. Tufts
  are placed on climate-free grass.
- **D2:** with thinning, a heavily snowed planet no longer packs its leftover grass patches up to the cap
  of 40/m². It keeps the base density (≈ 34.5 on the default planet), which is ≤ 15% sparser.
- `legacy-1` stays, untouched, behind `generators.placement`.

Acceptance:

- `legacy-1`: golden hashes unchanged.
- `cell-2`: incremental == full, byte-equal across the edit suite and **random edit sequences** (seeded
  fuzz, 200 edits, including undo chains).
- Region r ≤ 12 m grass update ≤ 40 ms; r ≤ 30 m ≤ 120 ms.
- A climate edit re-places 0 tufts; atlas update ≤ 10 ms.
- Tuft count within ±10% of the `legacy-1` count on the default spec; GPU frame time on the ground view
  within +10% of legacy.
- Visual review: side-by-side screenshots of the default under both versions, approved by you.

### Phase 6: forest `cell-2`

- Counter-based candidates (`keyedRng(seed, TREES, k)`), memo of height and `biomeBase` per candidate,
  accept loop run again over the memo (same order, caps, occupancy, `clear()` against the current
  village colliders). Instances rebuilt and `getTreePositions` updated.

Acceptance:

- `legacy-1` golden hashes unchanged.
- `cell-2` incremental == full on the suite and the fuzz.
- Region edit forest update ≤ 40 ms for r ≤ 12 m and ≤ 100 ms for r ≤ 30 m; climate ≤ 40 ms.
- Tree, bush and rock counts are within ±5% of legacy on the default spec, and a forest region that
  saturates the 1000-tree cap behaves the same as in a full build.
- End to end (section 8): all targets met.

### Phase 7 (optional, triggered by need): off-main-thread full builds and the sea-level preview

- Generation layers are already pure (phases 0-6), so they move to a Worker with transferable arrays;
  presenters stay on the main thread.
- Sea-level preview via a `uSeaOffset` uniform, then the exact rebuild in the worker.

Do it when full rebuilds (seed, radius, continents, features, sea level) are reported to hurt. Accept it
when no main-thread task during a full rebuild is longer than 100 ms and the result is byte-equal to the
main-thread build.

### Sequencing and size

Phases 0 → 1 → 2 → 3 → 4 run in order. Phase 3 and phase 4 could be swapped, but both need phase 2.
Phase 5 needs phase 4 (atlas, `biomeBase`) and the decision D1. Phase 6 needs phase 4 and is independent
of phase 5. Rough size: phase 0 S, phase 1 S, phase 2 M-L (the largest refactor), phase 3 M, phase 4 S,
phase 5 L, phase 6 M, phase 7 M.

---

## 7. Testing and validation

| check | what | where | runs |
|---|---|---|---|
| Golden hashes | every generated array, default + examples | `tools/world-check.mjs` (Node) | every phase, locally; can be added to CI because it needs no GPU |
| Equivalence | incremental(prev -> next) == full(next), byte-equal | the same tool, edit suite + seeded fuzz | phases 2-6 |
| Undo symmetry | apply(e) then undo == the original hashes | the same | phases 1-6 |
| Determinism | two runs and two engines (Node, Chromium) give equal hashes for the CPU arrays | the same | phase 0 onward |
| GPU smoke | screenshots, shader errors, leak check | `planet-check.mjs --gpu` | every phase (local, RTX) |
| Visual diff | incremental frame vs full-build frame, pixel diff | `planet-check.mjs --gpu` extension | phases 3-6 |
| Performance | per-layer ms, first frame, programs created | `tools/rebuild-bench.mjs` | every phase; record results in the PR |
| Player | spawn, keep pose on edit, collisions with trees and houses | `tools/player-test.mjs` | phases 2, 3, 6 |

The equivalence tool is the most important deliverable of phase 0. It turns "exact" from a code-review
argument into a checked fact, and it is what makes later algorithm work safe.

CI: add a Node-only job (`pnpm typecheck` + `node tools/world-check.mjs`) to a new workflow file. GPU
checks stay local, because hosted runners have no GPU. `openApp` refuses software rasterisers by design.

---

## 8. Performance targets

Main-thread time from "apply" to the first presented frame of the new world. Same machine (RTX 3060),
same scene. The "today" column was measured; the others are targets, with p50 over the bench.

| edit | today | after phase 2 | after phase 3/4 | after phase 6 (target) |
|---|---:|---:|---:|---:|
| region r ≤ 12 m | ≈ 3.3 s | ≈ 3.2 s | ≈ 2.2 s | **≤ 0.15 s** |
| region r ≤ 30 m | ≈ 3.4 s | ≈ 3.3 s | ≈ 2.3 s | **≤ 0.4 s** |
| climate only | ≈ 3.3 s | ≈ 2.8 s | ≈ 2.2 s | **≤ 0.1 s** |
| first covers prompt (cold) | ≈ 3.2 s + 3.7 s compile | ≈ 3.2 s | ≈ 2.2 s | ≈ 2.1 s once (C: upgrade), then as above |
| full (seed, radius, …) | ≈ 3.3 s + 125-260 ms first frame | ≈ 3.3 s, first frame without recompile | same | same; phase 7: no task > 100 ms |
| frame during an edit (render only) | 8-36 ms | same | same | same |

Budgets that fail a phase: a regression > 10% on any "today" number for an edit kind the phase does not
target, or more than +10% GPU frame time on the ground view.

---

## 9. Future content: extension points, not frameworks

What phases 0-6 put in place, and what is deliberately **not** built yet:

| future content | what it attaches to | constraint enforced now | built when |
|---|---|---|---|
| **Creatures, dynamic objects** (animals, boats, falling rocks) | `WorldQuery` (height, biome, covers, colliders, `onChange`) and a presenter of its own | runtime consumers read the world **only** through `WorldQuery`, never other systems' internals. Spawning uses `keyedRng(seed, CREATURES, cell)`, so initial populations are deterministic and local | first creature feature. It adds an `entities` runtime system (simulation state is *not* a generation layer: it changes over time, so it is not a pure function of the spec) |
| **Ecosystems** (spreading forest, grazing) | the same, plus deterministic fixed-step ticks (`ctx.time` is already the only clock) | simulation never writes generation outputs. It produces its own overlay (for example a per-cell density multiplier) that presenters can read, like the cover atlas | when the first simulated behaviour is designed |
| **Moons, satellites, rings** | `PlanetSpec` -> `SystemSpec { bodies: BodySpec[] }` later; each body is a `World` with its own graph | `World` is not a singleton. `ctx.planet` stays the "primary body" alias. Lighting already takes the sun direction from `planetUniforms`, which is per scene, not per planet | first orbital body. It needs a `bodies` array, a transform per body and a per-body `heightTex` binding. The layer graph is reused as is |
| **Other phenomena** (weather, seasons, lava) | cover-like overlays (atlases sampled by presenters) and `ChangeSet` with new domain kinds | `ChangeSet` stays an open record: new domain kinds may be added; old layers ignore kinds they do not declare | per feature |
| **Persistent caches / save files** | layer cache keys (version + spec subset) and `migrateSpec` | versions and keys exist from phase 1 | when save/load is a feature |
| **Worker generation** | pure layers | no DOM or THREE scene in generation code (enforced in phase 0 by moving placement into plain functions) | phase 7 |

Deliberately out of scope: an ECS framework, a generic reactive/dataflow engine, plugin loading,
multi-threaded presenters, LOD streaming of terrain. None of the measured bottlenecks needs them, and
the contracts above do not block adding them later.

---

## 10. Risks and mitigations

| risk | impact | mitigation |
|---|---|---|
| A dirty domain that is too small (missing stencil or jitter) | stale normals, shading rings, non-determinism | dilation declared per layer next to the code that samples; the equivalence fuzz checks every array; cube-edge cases in the suite |
| float32 vs float64 inputs differ between cache and recompute | one-ulp differences that flip `round(x * 255)` | cache keyed by exactly the inputs the full build uses (the terrain calls `biomeAt` on float32 dirs; the grid uses float64); the equivalence check catches it |
| The refactor of phase 2 (lifecycle) breaks the boot or the player | broken game | the adapter keeps old systems working; migrate one system per commit; `player-test` and `planet-check --gpu` per commit |
| Hidden global state (glows, `planetUniforms`, path cache) | partial updates leave stale lights or paths | `GlowRegistry` with owners (phase 2); `planetPaths` keyed by feature content, not by `Planet` identity |
| Legacy code rot under option C | two placement paths drift | legacy is frozen: golden hashes forbid changes; delete it in one step when the default is re-baselined |
| Algorithm changes alter `cell-2` output after release | saved or shared specs change look | any output change = a new version id (`cell-3`); golden hashes per version |
| Memory growth from caches | ≈ 10-20 MB CPU + ≈ 6 MB GPU (estimate) | measured in the bench; caches are owned by `World` and dropped on a full rebuild |
| Large edits through the incremental path are slower than full | worse latency | `domainFraction > 0.35` -> full; the budget guard for grass density |
| Atomic commit stalls one frame when many presenters patch | a visible hitch | patches are uploads of ranges (≤ a few MB). Measure the commit frame in the bench; target ≤ 50 ms |
| `sanitize` drops non-wire fields | the generator version is lost on a model edit | carry `generators` explicitly in `PromptPlanet` (phase 1), with a test |
| Engine-level float differences (Node vs Chromium, browser updates) | golden mismatches | the golden check compares within one engine per run; cross-engine is a warning, not a failure |
| Phase 5 visual change rejected | the redesign is blocked | screenshots reviewed *before* the presenter work (prototype placement in Node first, render the default with both versions) |

---

## 11. First concrete steps

1. Phase 0: export the placement and attribute builders unchanged; write `tools/world-check.mjs` with
   golden hashes; commit the bench and the edit suite.
2. Phase 1: `migrateSpec`, `generators`, `diffSpecs` with its checks.
3. Get decision **D1** (option C recommended) and **D2** before phase 5 starts. Phases 0-4 do not depend
   on them.
