# World generation: implementation plan (final)

Status: **approved for implementation; phases 0-2 done** ([phase0-audit.md](phase0-audit.md)). This is the
document to implement from. It supersedes the draft [world-architecture-plan.md](world-architecture-plan.md).
The measurements behind it are in [incremental-edits.md](incremental-edits.md) and
[bench/phase0-baseline.md](bench/phase0-baseline.md).

Revised at the close of phase 0: Node vs Chromium findings folded into D1; checks reduced to the ones that
catch real, reproducible faults (section 7); speculative seams removed (glow registry, `GenId` queries,
commit id lists); platform scope stated (section 11).

## Decisions (fixed)

| id | decision |
|---|---|
| **D1** | **The placement algorithm is stored in the spec** (`spec.generators.placement`). Existing planets stay stable: a spec without the field is `legacy-1` forever and is never upgraded on load. The move to the new algorithm is an **explicit, recorded spec change**, made at one defined point (section 5), so the same spec always gives the same world **in one JS engine**. Engines differ in the last bit of `Math.exp/tan/pow/sin/cos/acos/log` (phase 0: Node 20.19 vs Chromium 158 differ in 1 of 252 150 default height samples). That is accepted and not addressed in this project. |
| **D2** | Under the new algorithm, grass density may be **up to 15% lower** than today in extreme snow or desert conditions. Density must be **deterministic**: a pure function of the spec, quantised, and computed with an exact integer sum, so incremental and full builds agree (section 6, phase 5). |
| **D3** | **Correct architecture and measured main-thread speed first.** Web Workers are not part of this project. They are deferred with entry criteria (section 10). No phase depends on them and no task prepares for them beyond keeping generation pure, which the tests need anyway. |
| **D4** | Generated and dynamic state are separate categories with fixed rules (section 4). The check in section 4.4 found no conflict with the incremental scheme, provided those rules are in place. |

---

## 1. Goal and evidence

Make Prompt -> Planet edits apply in a fraction of a second instead of a full world rebuild. Keep:

- the default planet bit-identical: heights sha256 `3b4673d9173e…`, plus every generated array under
  `legacy-1`;
- the `MAX_DENSITY = 40` grass cap.

Measured on the RTX 3060 (ANGLE D3D11):

| finding | number |
|---|---|
| `setPlanet` (any edit) | 3.1-3.4 s, CPU bound: grass 41%, forest 27%, terrain 19%, grid 9%, village 3% |
| what the time is spent on | `heightAtXYZ` + `biomeAt` ≈ 90%; 1 `biomeAt` = 4 height evaluations |
| heights outside a changed region | bit-identical (prototype local re-bake: 0 differing samples) |
| grass and forest | globally coupled (sequential RNG streams, global density, global caps): need a new algorithm |
| first frame after a swap | 125-260 ms (8 programs re-created every swap); first covers planet: +3.7 s compile |
| `new Planet(spec)` | 0.1-0.4 ms |

Targets (section 8): region edit ≤ 0.15 s for r ≤ 12 m and ≤ 0.4 s for r ≤ 30 m; climate edit ≤ 0.1 s;
no compile stall on the first covers prompt. All on the main thread.

---

## 2. Principles

1. **Every generated artefact is a pure function of (spec, generator versions).** No wall clock, no
   `Math.random`, no async ordering, no device or quality setting, and never any dynamic state. A device
   that needs less (a phone) draws less in presentation; it never generates a different world.
2. **Incremental == full, byte for byte.** This is the correctness oracle for every incremental path.
3. **Generation is separate from presentation.** Generation produces typed arrays and runs in Node with
   no scene. Presentation owns the THREE objects and applies patches without creating new materials.
4. **Locality by construction.** Randomness is keyed by *where* (cell, candidate), not *when*. Each
   layer declares the reach of its inputs; that becomes the dilation of its dirty domain.
5. **Explicit, static dependencies.** A small hand-written graph. No polling of `ctx.systems`, and no
   generic reactive engine.
6. **Versions are data.** An output change for the same inputs means a new version id. Released versions
   are frozen.
7. **Full rebuild is always available and correct.** Any incremental path may fall back to it.
8. **Atomic commit.** All patches of one edit reach the screen in the same frame as the `Planet` swap.
9. **Build what the measurements need.** Future content gets constraints and seams, not frameworks.

---

## 3. Target architecture

### 3.1 Layers

```
PlanetSpec (+ version, generators)        authored data; migrated on load; the only input of generation
   |
Planet                                    immutable fields: heightAtXYZ, biomeBase, applyCovers, features
   |
Generation graph (pure)                   keyed caches; ChangeSet in, patches out; stable ids
   heightGrid -> heightTex
   terrainBase -> terrainCovers
   coverAtlas
   villageLayout (colliders, glow requests)
   grassPlacement (density)
   forestCandidates -> forestPlacement (colliders)
   |
Presenters (THREE)                        own meshes/materials; patch or remount; never generate
   |
Runtime (dynamic state)                   player today; creatures / simulation later.
                                          Reads the world only through WorldQuery; never writes generation
```

### 3.2 Data ownership

| data | owner | lifetime |
|---|---|---|
| `PlanetSpec`, undo stack | `World` (`src/core/world.ts`, new) + `PromptPlanet` | one per applied edit |
| `Planet` | `World` | rebuilt every edit |
| grid, height texture, cached biome bases, cover atlas, grass blocks, forest memo | their generation layer, inside `World` | carried from the old world to the new one and patched |
| meshes, materials, programs | presenters | survive edits; disposed on remount or teardown only |
| glow slots | the village presenter (the only system that registers glows) | cleared and re-registered when the village remounts; untouched otherwise |
| colliders | `ColliderRegistry` inside `WorldQuery`: the *generated* set (village, trees) | replaced on commit |
| player pose, camera, input, HUD, audio | runtime systems | the session; never reverted by undo |

### 3.3 Contracts

```ts
// src/core/change.ts
export interface Cap { dir: THREE.Vector3; angle: number }
export interface Domain { all: boolean; caps: Cap[] }
export interface ChangeSet {
  full: false | string;              // reason, when only a full rebuild is valid
  height: Domain;                    // heightAtXYZ may differ here
  biome: Domain;                     // biomeBase may differ here (height domain + 0.35 m normal eps)
  cover: Domain;                     // covers may differ (climate => all; biome regions => 1.15·a)
  generators: string[];              // layers whose generator version changed (=> full for those layers)
}
export function diffSpecs(prev: PlanetSpec, next: PlanetSpec): ChangeSet;
export function dilate(d: Domain, angle: number): Domain;
export function inDomain(d: Domain, x: number, y: number, z: number, eps?: number): boolean;
export function domainFraction(d: Domain): number;
```

```ts
// src/core/worldgen.ts
export interface Layer<Out> {
  readonly id: string;
  readonly deps: readonly string[];
  /** Version of the algorithm, resolved from spec.generators where the layer has variants. */
  version(spec: PlanetSpec): string;
  build(planet: Planet, up: Upstream): Out;
  /** Patch prev; null = build this layer in full. */
  apply?(planet: Planet, up: Upstream, prev: Out, change: ChangeSet): { out: Out; patch: Patch } | null;
  /** This layer's dirty domain for its dependants (own domain dilated by its stencil). */
  propagate(change: ChangeSet): ChangeSet;
}
export type Patch =
  | { kind: 'none' } | { kind: 'full' }
  | { kind: 'ranges'; ranges: Uint32Array }                         // attribute element ranges
  | { kind: 'items'; removed: Uint32Array; added: Uint32Array };     // stable ids (section 4)
```

```ts
// src/core/context.ts: presenter contract. The existing System stays valid through an adapter.
export interface Presenter<In = unknown> extends System {
  readonly inputs: readonly string[];
  mount(ctx: Ctx, data: In): void;
  /** Upload the patch with the existing materials; false = remount. */
  patch?(ctx: Ctx, data: In, patch: Patch): boolean;
}
```

```ts
// src/core/query.ts: the only read API for runtime code (player now, entities later)
export interface WorldQuery {
  readonly planet: Planet;
  colliders(near: THREE.Vector3, radius: number, out: Circle[]): Circle[];
  /** Called once per commit, after the swap, before the next runtime update. */
  onCommit(fn: (c: Commit) => void): () => void;
}
export interface Commit { change: ChangeSet; full: boolean }
```

Only what the player needs today. Queries by generated id (`has(id)`, removed / added id lists) are added
with their first consumer; the ids they need are already stable under `cell-2` (4.2), so nothing has to
be prepared for them now.

Adapter: a default export `(ctx) => System` becomes a presenter with `inputs = ['planet']` and no
`patch`. It is remounted on any change. Clouds, sky and new systems keep working unchanged.

### 3.4 Dependency graph

| layer | deps | stencil / dilation | height domain | cover domain | generator change |
|---|---|---|---|---|---|
| `heightGrid` | planet | 0 | re-bake samples (exact) | - | - |
| `heightTex` | heightGrid | 0 | regenerate (2 ms) | - | - |
| `terrainBase` | heightGrid | ±`CAV_STEP` samples + 0.35 m | re-derive dilated vertices; cell diagonals; caster index | - | - |
| `terrainCovers` | terrainBase | 0 | vertices whose base changed | all land vertices (arithmetic only) | - |
| `coverAtlas` | heightGrid | 0 | dirty samples | all samples | - |
| `ocean` | heightGrid | 1 cell | rebuild (6-10 ms) if the domain reaches h ≤ 0.6 | - | - |
| `villageLayout` | planet | recorded sample set | rebuild if a recorded sample is dirty | - | - |
| `grassPlacement` | heightGrid, planet | cell + 2.5 m cavity | `cell-2`: dirty cells; `legacy-1`: full | `cell-2`: none (shader thinning) unless the density step changes; `legacy-1`: full | full |
| `forestCandidates` | planet | 0.35 m | `cell-2`: re-evaluate candidates in the domain | - | full |
| `forestPlacement` | forestCandidates, coverAtlas, villageLayout | occupancy radius | `cell-2`: run the accept loop again over the memo; `legacy-1`: full | same | full |
| `clouds`, `sky` | `radius` | - | never | never | - |

Fallback to full: `change.full`, or `domainFraction > 0.35`, or a layer `apply` returning null.

### 3.5 Update lifecycle

```
applySpec(next)                               queued behind earlier edits (existing planetQueue)
 1 validate   next = migrateSpec(next); new Planet(next)          may throw: live world untouched
 2 diff       change = diffSpecs(world.spec, next)                computed when the edit RUNS
 3 generate   layers in topo order: apply | build; propagate      may throw: live world untouched
 4 commit     one frame, never throws:
                swap Planet (ctx.planet, World), fitToPlanet if maxHeight changed
                presenters: patch | remount (remount builds the new before disposing the old)
                WorldQuery.onCommit(commit) -> runtime re-validates (section 4.3)
 5 verify     tools only: full build of `next` in a shadow world, compare bytes (the equivalence check)
```

Commits happen at a frame boundary: after the previous frame is rendered and before the next runtime
`update`. Runtime code never sees half a commit.

### 3.6 Deterministic randomness

- `hash32(...ints)` (murmur3 finaliser) and `keyedRng(seed, layerId, ...key)` = `mulberry32(hash32(…))`,
  in `src/core/noise.ts`.
- Layer ids are fixed constants in one table. Adding a layer never shifts another layer's randomness.
- Sequential `rng(seed)` streams are allowed only in generators that are always rebuilt whole: the
  village parts, clouds, sky, and every `legacy-1` placement, which stays byte-for-byte as today.

### 3.7 Spec versioning

```ts
interface PlanetSpec {
  version?: 2;                                          // absent = 1 (today's shape)
  generators?: { placement?: 'legacy-1' | 'cell-2' };   // absent = 'legacy-1'
  ...
}
export const LATEST_GENERATORS = { placement: 'cell-2' } as const;
export function migrateSpec(raw: unknown): PlanetSpec;   // v1 -> v2 adds nothing that changes output
export function upgradeGenerators(spec: PlanetSpec): PlanetSpec;   // the ONLY place that changes generators
```

Rules:

- `migrateSpec` **never** changes `generators`. A spec without the field resolves to `legacy-1`, so old
  planets are stable.
- **Released versions are frozen.** Any change to `cell-2` output after it ships is a new id (`cell-3`),
  guarded by golden hashes per version.
- The model never sees `generators`. `PromptPlanet` carries them from the previous spec across
  `sanitize(wire)`, which builds a fresh spec (`src/prompt/planetPrompt.ts:106`).

---

## 4. Generated vs dynamic state (D4)

### 4.1 Categories

| category | definition | examples today | examples later |
|---|---|---|---|
| **Authored** | the spec: what the world *is* | seed, continents, features, climate, regions, generators | persistent player edits promoted to spec overlays (4.3 rule R4) |
| **Generated** | a pure function of the authored data | grid, terrain, covers, grass, forest, village, colliders, glows | initial creature populations (spawn tables), resource nodes, ring particles |
| **Time-derived** | a pure function of (generated, `ctx.time`) | wind, sails, smoke, lighthouse beam, clouds (shader `uTime`) | orbital positions, day/season cycles |
| **Dynamic** | runtime state that evolves through input or simulation | player pose, controller, camera, HUD, audio | creatures' live state, carried or moved objects, ecosystem state |

Today, dynamic state is only the player, which already reads the world through `ctx.planet` and handles
a planet change (`controller.setPlanet(planet, keepPose)` in `src/player/controller.ts:105`).
Time-derived content needs nothing from an edit: it re-evaluates every frame from generated data.

### 4.2 Stable ids for generated items

Dynamic state must be able to point at a generated item (a creature's home tree, a felled tree) and
survive edits. Generated items therefore carry ids that are stable under incremental updates:

| layer | id under `cell-2` | under `legacy-1` |
|---|---|---|
| forest tree / bush / rock | candidate index `k` (counter-based candidates) | none: index order shifts on any change |
| village part | feature kind + part index (rebuilt whole; ids stable while the village layout is unchanged) | same |

`GenId = { layer: LayerId; key: number }`. A full rebuild of the same spec produces the same ids, by
construction of keyed randomness. This is the one seam that **must** be right before `cell-2` ships:
released generators are frozen (3.7), so ids cannot be made stable later without a `cell-3`.

### 4.3 Rules

- **R1. Generation never reads dynamic state.** Otherwise the output is no longer a function of the spec,
  and equivalence and undo break.
- **R2. Runtime reads the world only through `WorldQuery`.** No reaching into presenters or generation
  arrays. That keeps the commit the single point where the world changes.
- **R3. Runtime reacts to commits.** On `onCommit`, an entity whose position lies in `change.height`
  re-snaps to the surface (as the player does now). Later, an entity that references a removed `GenId`
  runs its own policy (despawn, relocate, or keep as an orphan). Entities outside every domain are
  untouched. This is O(entities in domain), so it fits the incremental budget.
- **R4. Dynamic changes that must survive regeneration and be reproducible become authored data.** For
  example "tree k felled" would become a spec overlay (`spec.overrides`, not built now), applied as the
  last generation step by `GenId`, and it goes through `diffSpecs` like any edit. Anything not promoted
  is transient and may be invalidated by a commit.
- **R5. Undo reverts authored and generated state only.** Dynamic state is not rewound. It is
  re-validated through R3. The player keeps its pose, as it does today.
- **R6. Dynamic colliders, when they exist, are a separate set** in `ColliderRegistry`. A commit replaces
  only the generated set.

### 4.4 Conflict check (D4 result)

| concern | conflict? | resolution in this plan |
|---|---|---|
| An incremental forest update moves or removes a tree that gameplay references | only under `legacy-1` | stable `GenId`s under `cell-2` (4.2) plus R3. Gameplay references to legacy items are not supported (the first edit upgrades the planet anyway) |
| Player changes (cut a tree) would be resurrected by the next regeneration | yes, if kept as runtime state | R4: promote to authored overrides; generation applies them; incremental and full stay equal |
| Entities standing on terrain that an edit raises or lowers | no | R3 re-snap in the dirty domain; collision is analytic `Planet`, exact at commit |
| Simulation running while an edit is generated | no | generation does not touch live state; commit at a frame boundary (3.5) |
| Undo rewinding dynamic state | no | R5 |
| Time-derived animation after an edit | no | re-evaluated from generated data every frame |
| Collider lists mixing generated and dynamic | no | R6: separate sets |
| Orbital bodies | no | each body is its own `World` with its own ChangeSet; positions are time-derived (section 9) |

**Result:** the incremental scheme and a future object lifecycle are compatible. Three things are needed
from this project to keep it so:

- `WorldQuery.onCommit` (phase 2);
- stable ids in `cell-2` outputs (phases 5 and 6);
- R1/R2 enforced by structure: generation modules take only `Planet` and upstream outputs.

---

## 5. The generator transition (D1)

- **Stable old planets.** No `generators` field = `legacy-1`. Loading, migrating, the tools
  (`__tp.setPlanet`) and undo never change it. `legacy-1` code is frozen by golden hashes.
- **Explicit transition.** The only function that changes `generators` is `upgradeGenerators(spec)`. It
  is called at exactly one point: when `PromptPlanet` applies a model edit to a spec whose placement is
  not `LATEST`.
  - The upgrade is part of that applied spec, so it appears in the diff (`change.generators` ->
    `grassPlacement`, `forestCandidates`, `forestPlacement` full) and on the undo stack.
  - Undoing that edit returns to the `legacy-1` spec and reproduces the old world exactly.
  - The status line says so once: "World generation upgraded (one-time rebuild)".
- **Reproducible.** The resulting spec says `cell-2`. Loading, sharing or undo/redo of it gives the same
  world, because the generator is data and is never inferred from the spec's contents.
- **Cost.** One full grass and forest placement on the first edit (≈ 2.1 s measured today). Every later
  edit is incremental.
- **Retiring `legacy-1`** is a separate, deliberate change outside this project: move `DEFAULT_SPEC` to
  `cell-2`, update the golden hashes, delete the legacy code. Nothing else depends on legacy
  existing.

---

## 6. Phases

Phases 0 → 1 → 2 → 3 → 4 run in order. Phase 5 and phase 6 both need phase 4 and are independent of each
other. Every phase can be merged on its own, keeps the game working, and passes the standing gates of
section 7 in addition to its own criteria below.

### Phase 0: guardrails and baselines (no behaviour change; size S) — closed

Done on `feature/world-phase0`; results and evidence in [phase0-audit.md](phase0-audit.md).

- Export the existing placement and attribute builders as plain functions, as a pure move with the same
  code and order: grass `place()`, forest `placeAll()`, the terrain attribute and index loops, the ocean
  index.
- `tools/world-check.mjs` (Node, `withSrc`): sha256 of every generated array for DEFAULT + the
  `planet-check` examples, stored in `tools/golden/world-hashes.json`. The arrays:
  - grid heights;
  - terrain position, normal, aBiome, aExtra, aCover, index and caster index;
  - ocean index;
  - grass hero / carpet / flower buffers;
  - forest instance matrices and colours;
  - village geometry and colliders.
- `tools/rebuild-bench.mjs`: `setPlanet` wall clock, per-layer ms, first frame, new programs, over the
  edit suite.
- `tools/lib/edits.mjs`: about 12 edits:
  - small and large raise;
  - flatten;
  - biome-only;
  - climate-only;
  - append / remove / modify a region;
  - a region crossing a cube edge;
  - undo;
  - sea level;
  - seed.
- A CI workflow `checks.yml` running `pnpm typecheck` + `node tools/world-check.mjs`. It needs no GPU.

Acceptance (as revised at close):

- Hashes are identical over 3 runs in Node 20.19. Node vs Chromium is a known last-bit engine difference
  (D1), not a criterion.
- The default heights sha is unchanged.
- The baseline is recorded in [bench/phase0-baseline.md](bench/phase0-baseline.md); it, not
  incremental-edits.md, is what later phases compare with.
- The live scene is byte-identical to the code before the move; `planet-check --gpu` reports no shader
  errors and flat memory.

### Phase 1: spec versioning and ChangeSet (size S)

- `version` / `generators` in `PlanetSpec`; `migrateSpec`, `upgradeGenerators`, `LATEST_GENERATORS`.
  `PromptPlanet` carries generators across `sanitize` (the upgrade call itself lands in phase 5).
- `src/core/change.ts`: `diffSpecs` (LCS over `regions` by deep-equal content), `Domain` helpers,
  `domainFraction`.
- `hash32`, `keyedRng` (not used yet).

Acceptance:

- Checks for the diff table: every spec field maps to the expected ChangeSet; a region reorder, removal
  and modification give the right caps; `diffSpecs(a, b)` and `diffSpecs(b, a)` cover the same domains.
- `migrateSpec` is idempotent and output-neutral (golden hashes unchanged).
- `sanitize(toWire(s))` plus carried generators equals `s`.

Done on `feature/world-phase1`; checked by `tools/spec-check.mjs` (in CI). Decisions made while building it:

- **Labels are not content.** The region LCS compares everything but `label` (it feeds nothing), so a
  rename is no change.
- **`migrateSpec` refuses generators this build cannot run** (`IMPLEMENTED_GENERATORS`; `cell-2` is
  added by phase 5). A spec naming `cell-2` is never built with `legacy-1` by mistake.
- **`cover: all` when the covers path switches on or off** (`climate` or the first / last region): the
  terrain builds its cover attribute and shader variant only then. So the first region on a planet
  without covers (every bench edit from DEFAULT) has `cover: all`, like a climate edit; phases 2-4 must
  treat a `cover`-only `all` as the cheap climate path, not as the `domainFraction > 0.35` fallback.
- **The domains are checked against `Planet` itself**, not only against the table: for every suite edit
  and region case, heights outside `height` and every `biomeAt` weight outside `biome` ∪ `cover` are
  the same IEEE values, at random points and just outside every rim (1e-9 relative). That includes the
  `1.15·a` biome jitter bound.
- `domainFraction` is an upper bound (sum of caps after dropping contained ones), the safe side for the
  fallback.
- The bench shows no change (phase 1 adds only `migrateSpec` to `setPlanet`); the machine's slow state
  was checked by running the phase 0 code back to back (undo: 4.9 s vs 5.1 s median, same layer times).

### Phase 2: lifecycle, presenters, explicit dependencies (size M-L)

- `World` + `applySpec` with the lifecycle of 3.5; `setPlanet` becomes a thin wrapper. To begin with,
  layers have only `build`: every change rebuilds the affected layers.
- Presenter contract + adapter. Migrate one system per commit, in this order: clouds and sky (adapter
  only), ocean, terrain, village, grass, forest.
- Skip untouched systems:
  - clouds and sky depend only on radius;
  - village, ocean and grid are untouched by climate.
- Remount builds before it disposes, so programs stay referenced.
- Forest takes `villageLayout.colliders` as an input. This replaces `villageColliders()` polling
  (`src/systems/forest.ts:592`).
- `WorldQuery` + `ColliderRegistry` (generated set) + `onCommit`. `ColliderSet` reads the registry. The
  player moves from `c.planet !== planet` detection to `onCommit`, with the same keep-pose behaviour.
- Glows stay with the village: it clears and re-registers its slots when it remounts, and only then.
- Pre-compile the covers terrain variant while idle after boot (`renderer.compileAsync`, hidden mesh).

Acceptance:

- After every edit in the suite, every array equals a full build of the new spec.
- A climate-only edit does not rebuild village, ocean, clouds or sky (bench: ≈ 2.7-2.9 s, against
  3.3 s).
- **0 programs created** for edits that do not change shader variants (today: 6-7).
- No compile-caused frame over 250 ms on the first covers prompt (today: 3.7 s).
- No `ctx.systems` lookups remain in generation code.

Done on `feature/world-phase2`; checked by `tools/equiv-check.mjs` (in CI), `world-check`, `player-test`
(new section: commits) and `rebuild-bench`. What was built:

- `src/core/world.ts` (`World.generate(spec, { prev })`: validate, diff, generate; pure, runs in Node),
  `src/core/worldgen.ts` (the `Layer` contract), `src/core/layers.ts` (the layer table: `heightGrid`,
  `terrain`, `ocean`, `villageLayout`, `grassPlacement`, `forestPlacement`), `src/core/query.ts`
  (`WorldQuery`, `ColliderRegistry`, `LiveWorld`). `main.ts` commits; `setPlanet` is `applySpec`.
- Village split into `buildVillage(planet)` (a layer) and a presenter; forest placement takes the
  village layout's colliders as an input. The player follows `ctx.world.onCommit`; `ColliderSet` reads the
  registry (colliders are there at the commit; the old poll waited up to 1.5 s).

Decisions made while building it:

- **A layer declares what it `reads`** (`height`, `biome`, `cover`) instead of a `propagate` function. With
  build-only layers that is the whole rule: rebuild when the ChangeSet reaches a read part, the generator
  version changed, or a dependency was rebuilt; otherwise carry the previous output. `apply` and
  `propagate` come with phase 3, where dilation starts to matter.
- **The grid is shared, not moved.** A carried `heightGrid` makes the new planet share the live planet's
  grid and height texture (`Planet.shareGrid`); `dispose(except)` frees the texture only when the other
  planet does not hold it. Generation never changes the live world, so a failure after the share is safe
  (checked in `equiv-check`).
- **Presenters keep their materials across mounts.** "Build before dispose" alone does not keep programs:
  three releases a program when the last material using it is disposed, before the new material is
  compiled at the next frame, and ShaderMaterials then come back under a new cache key. Keeping the
  materials is what gives 0 new programs. The terrain keeps one material per variant of the live
  planet's shape (with and without covers) and drops the others at the next mount, so a series of
  radius edits does not pile up programs.
- **Precompile against the scene target.** `ctx.precompile` compiles with post's render target bound
  (tone mapping and colour space are part of a program's key). Shadows are now `PCFShadowMap` up front:
  three r18x replaces the removed `PCFSoftShadowMap` with it only at the first shadow render, so a
  program compiled before that frame had another key and was never used (that was the 4.3 s frame).
- **Adapters declare `inputs` per module** (`export const inputs = ['radius']` for clouds and sky; default
  `['planet']`). At the boot commit adapters are not re-created.
- **`?only=forest` now grows around the village** (the forest layer always has its village input); before,
  the forest grew without it when the village system was not loaded. Tool mode only.
- **Not one system per commit.** Generation had to leave the systems and `main.ts` had to commit before any
  presenter could exist, so the migration is one change. The equivalence check and the golden hashes cover
  every array of it.
- The `domainFraction > 0.35` fallback is not wired: with build-only layers there is nothing to fall back
  from. It belongs to phase 3.

Results (RTX 3060 laptop, 5 reps; [bench/phase2.md](bench/phase2.md)):

- Equivalence: all 12 suite edits and 3 chains (undo, climate toggles, covers on/off, a full edit in the
  middle) byte-equal to a scratch build, 57-58 arrays each, plus trunk bases and the generated colliders.
- Climate-only: village, ocean, grid, clouds and sky kept; apply 2.43 s (phase 0: 3.15 s fast median).
- **0 new programs** on every edit (phase 0: 6-7); first frame after an edit 53-76 ms (156-247 ms).
- First covers prompt, cold: first frame 103 ms, 0 new programs (phase 0: 2.4-3.3 s, 11 programs).
- No `ctx.systems` lookups in generation (the forest's village polling and `ColliderSet` polling are gone).

### Phase 3: exact incremental height path (size M)

- `heightGrid.apply`: re-bake samples in the height domain (float32 pre-test with ε, exact float64
  directions as in `bakeGrid`); recompute `maxHeight`.
- `terrainBase.apply`:
  - stencil dilation (±`CAV_STEP`) + the 0.35 m normal eps;
  - cell diagonals re-split;
  - caster index rebuilt;
  - `addUpdateRange` uploads;
  - bounding sphere and `fitToPlanet` updated.
- `heightTex` regenerated; ocean rebuilt only when the domain reaches water.
- `villageLayout` records its sampled directions and rebuilds only when one is dirty.

Acceptance:

- Byte equality with a full build over the suite, including the cube-edge case.
- Mesa r = 12 m: grid + terrain + ocean + heightTex ≤ 60 ms (≈ 900 ms today).
- Region edit end to end ≤ 2.3 s (grass and forest are still full).

### Phase 4: `biomeAt` split and the climate path for the terrain (size S)

- `Planet.biomeBase(dir)` + `Planet.applyCovers(base, …)`; `biomeAt = applyCovers(biomeBase(dir))`. A
  pure refactor that keeps the arithmetic order.
- `terrainCovers` keeps Float64 bases per land vertex and re-applies only the covers.
- The `coverAtlas` layer: a texture in the height atlas layout.

Acceptance:

- Golden hashes unchanged.
- Climate-only edit: terrain covers ≤ 50 ms and byte-equal to a full build; ≈ 2.2 s end to end.

### Phase 5: grass `cell-2` with deterministic density (size L)

Placement:

- Per biome-grid cell `keyedRng(seed, GRASS, f, i, j)`.
- Tufts are placed on the **climate-free** grass weight (`biomeBase`).
- Per tuft, store `(u, w0, vil, clump)` in one extra `vec4`.
- The vertex shader samples `coverAtlas` and collapses a tuft when
  `u > acceptW(w0 · coverFactor, vil) · clump`. A climate edit places nothing.
- Dirty cells are re-placed; only the affected chunks are rebuilt (presenter `patch`).

**Deterministic density (D2):**

```
W0     = Σ cells  area · acceptW(grass0, village)         climate-free weighted area
Wf     = Σ cells  area · acceptW(grass_final, village)    final (with covers) weighted area
dBase  = 400k · 1.18 / W0                                  what the base planet would get
dLegacy= min(400k · 1.18 / Wf, 40)                         what legacy-1 gives today
dCap   = 1.25 · 400k · 1.18 / W0                           placement budget (accepted tufts ≈ d·W0/1.18; buffers are 1.3x)
d      = quantize( min(40, dCap, max(dBase, 0.85 · dLegacy)), step 0.25 tufts/m² )
```

- `d` is never more than 15% below `dLegacy`, except where the GPU budget `dCap` binds; the budget wins
  and the check reports it.
- The sums are **exact**: each cell's term is rounded to an integer number of µm². A cell is ≈ 0.9 m² at
  R = 60 and ≈ 3.6 m² at R = 120, so the total stays far below 2⁵³. The sum is order-independent, and an incremental update (subtract old cell terms, add
  new ones) equals the full sum exactly. Float accumulation is not allowed here.
- `d` is a pure function of the spec. There is **no hysteresis**: any state-dependent threshold would make
  the result depend on edit history.
- If `d` changes after quantisation, the grass layer does a full re-place. That happens only when the
  quantised step changes (an extreme climate, a huge region). Otherwise climate and region edits keep the
  existing placement.

Wiring: `PromptPlanet` calls `upgradeGenerators` (section 5).

Acceptance:

- `legacy-1` golden hashes unchanged.
- `cell-2`: incremental == full, byte-equal over the suite and a seeded fuzz of 200 edits, including
  undo chains and climate toggles.
- `d` is recomputed from scratch and compared with the incrementally maintained sums after every fuzz
  step (exactly equal).
- Visible density ≥ 0.85 × `dLegacy` on every example and fuzz planet where `dCap` does not bind.
- Region grass update ≤ 40 ms for r ≤ 12 m and ≤ 120 ms for r ≤ 30 m. Climate edit: 0 tufts re-placed,
  atlas ≤ 10 ms (when the `d` step is unchanged).
- Tuft count of the default under `cell-2` within ±10% of `legacy-1`; ground-view GPU frame time within
  +10%.
- A side-by-side screenshot review of the default (`legacy-1` vs `cell-2`) and of the `covers` example,
  signed off by you before the presenter work merges.
- Stable ids: re-placing cells never renumbers cells outside the domain.

### Phase 6: forest `cell-2` (size M)

- Candidate *k*: direction and u0..u5 from `keyedRng(seed, TREES, k)`; accept-only draws from
  `keyedRng(seed, TREES_ACC, k)`. The same for bushes and rocks with their own layer ids.
- Memo per candidate: the quick-reject height + `biomeBase`. Candidates in the domain are re-evaluated.
- The accept loop runs again over the memo, in the same order, with the same caps and occupancy and
  `clear()` against the current village colliders.
- Instances rebuilt; generated colliders replaced in the registry.

Acceptance:

- `legacy-1` golden hashes unchanged.
- `cell-2` incremental == full on the suite and the fuzz, including a forest region that saturates the
  1000-tree cap.
- Forest update ≤ 40 ms for r ≤ 12 m and ≤ 100 ms for r ≤ 30 m; climate ≤ 40 ms.
- Tree, bush and rock counts within ±5% of legacy on the default.
- **End to end, all section 8 targets met on the main thread.**

### Order of work and what not to do

- Do not start any worker, `OffscreenCanvas` or transferable-buffer work in phases 0-6 (D3).
- Do not add the creature, entity or orbital-body systems. Phases 2, 5 and 6 add only their seams
  (`WorldQuery`, `onCommit`, stable ids, the collider registry).
- Do not touch `legacy-1` placement code beyond the phase 0 export move.
- Do not add platform work (mobile controls, quality tiers, context-loss recovery) to phases 0-6
  (section 11).

---

## 7. Testing and validation

Standing gates. A check is here only if it catches a real fault reproducibly; phase-specific criteria
stay in their phase.

| check | how | gate for | catches |
|---|---|---|---|
| Typecheck + golden hashes | `pnpm typecheck`; `node tools/world-check.mjs` (Node 20.19, per generator version) | every phase, CI | any change to generated output |
| Equivalence | incremental(prev -> next) == full(next), every array, byte-equal, over the edit suite (undo is one of its edits) | phases 2-6 | wrong dirty domains, cache drift |
| Fuzz | 200 seeded edit sequences, incl. undo chains and the generator upgrade | phases 3-6 | the cases the suite does not list |
| Upload check | in one browser session: frame after the incremental edit == frame after a full build of the same spec, exact | phases 3-6 | patch uploads (`addUpdateRange`) that byte-equal arrays cannot see |
| GPU smoke | `planet-check.mjs --gpu`: shader errors, memory flat over 10 rebuilds | every phase, local | shader breaks, GPU leaks |
| Player | `player-test.mjs` (spawn, keep pose, collisions) | phases 2, 3, 6 | runtime broken by a commit |
| Performance | `rebuild-bench.mjs`, numbers in each PR | every phase | regressions (section 8) |

Not gates:

- **Screenshots across runs.** `planet-check --gpu` still writes them for review by eye; a pixel compare
  across runs is not a gate (5-53 pixels of the space views differ by 1/255 between two runs of the same
  code). Phase 5 has its own signed-off visual review.
- **Node vs Chromium hashes.** `world-check --browser` is a diagnostic for engine questions (D1), not a gate.
- **CI runner OS.** The CI job checks Node 20.19 output, which does not depend on the OS (ubuntu and Windows
  gave 327/327 identical). Linux is not a product platform.

GPU checks stay local (Windows, RTX): hosted CI has no GPU, and `openApp` refuses software rasterisers on
purpose.

---

## 8. Performance targets (main thread, RTX 3060)

Apply -> first presented frame of the new world, p50 over the bench. "Today" is the phase 0 baseline
(fast reps, [bench/phase0-baseline.md](bench/phase0-baseline.md)). Intermediate targets are in each
phase's acceptance.

| edit | today | **after phase 6** |
|---|---:|---:|
| region r ≤ 12 m | ≈ 2.8-3.2 s | **≤ 0.15 s** |
| region r ≤ 30 m | ≈ 2.8-3.1 s | **≤ 0.4 s** |
| climate only | ≈ 3.2 s | **≤ 0.1 s** (no density step change) |
| first covers prompt, cold | ≈ 2.9 s + 2.4-3.3 s first frame (compile) | ≈ 2.1 s once (generator upgrade), then as above |
| full (seed, radius, continents, features, sea level) | ≈ 2.7-2.8 s + ≈ 170 ms first frame | no target (section 10) |
| commit frame | - | ≤ 50 ms (from phase 3) |

A phase fails if an edit kind it does not target regresses by more than 10% in two bench runs that agree
(the bench machine has a slow state; see the baseline).

---

## 9. Extension seams for future content (not built here)

| future content | attaches to | already guaranteed by this plan |
|---|---|---|
| Creatures, dynamic objects | a runtime system + its presenter; `WorldQuery`; `onCommit`; a dynamic collider set; id queries added with the first consumer | R1-R3, R6, stable ids |
| Initial populations, resource nodes | a generation layer with `keyedRng(seed, LAYER, cell)` | keyed randomness, layer table, ChangeSet propagation |
| Ecosystems / simulation | a runtime system with fixed ticks; its own overlay textures read by presenters; replay records edits at a tick and commits at that tick boundary | R1 (no writes into generation), R4 (persisted results become authored overrides), commit at a frame boundary |
| Persistent player edits | `spec.overrides` applied as the last generation step by `GenId` | R4, versioning |
| Moons, satellites, rings | `SystemSpec { bodies }` -> one `World` per body; the transform is time-derived | `World` is not a singleton; `ctx.planet` stays the primary-body alias |
| Weather, seasons, other phenomena | cover-like atlases + new ChangeSet domain kinds | ChangeSet is an open record; layers ignore kinds they do not declare |
| Save files, persistent caches | `migrateSpec`, layer versions as cache keys | phase 1 |

Out of scope: ECS framework, generic reactive engine, plugin loading, terrain LOD streaming.

---

## 10. Deferred: Web Workers (D3)

Not scheduled. Revisit **only when all of these hold**:

1. Phase 6 is merged and the section 8 targets are met and recorded on the main thread.
2. A full rebuild (seed, radius, continents, features, sea level) is reported as a real problem in play,
   on any device players use (a phone hits this first: the same ~3 s of generation runs several times
   slower there).
3. A measurement shows that main-thread work during a full rebuild is the cause, not GPU upload or compile.

If it is revisited: the generation layers are already pure (R1), so the move is mechanical (typed arrays
in, transferables out; presenters stay on the main thread). Accept it when no main-thread task exceeds
100 ms during a full rebuild and the output is byte-equal to the main-thread build. Until then, nothing
in phases 0-6 may be justified by "workers later".

---

## 11. Platforms

| platform | status | in this project |
|---|---|---|
| Desktop Chromium on Windows | development and every GPU gate (RTX 3060, ANGLE D3D11) | yes |
| Node 20.19 | golden hashes, CI | yes |
| Mobile browsers (iOS Safari, Android Chrome) | the game loads and renders on an iPhone; it cannot be played: input is keyboard, mouse and pointer lock only (`src/player/input.ts`) | no: planned, not scheduled |
| Linux | not a product platform; the CI runner's OS is irrelevant (section 7) | no |

**Mobile controls (planned, not a priority).** When scheduled, the work is in the runtime only:
touch look and move through pointer events in `Input`, a pause control instead of Esc, `touch-action: none`
on the canvas, and `visualViewport` resize for the on-screen keyboard over the prompt panel. Phones are
also where WebGL context loss (tab in background) is common; recovery is a remount of the presenters from
the current spec, which the lifecycle of 3.5 already provides. Nothing in phases 0-6 blocks this, and two
rules keep it so:

- generation never reads device or quality settings (principle 1); a phone draws less, it does not
  generate a different world;
- input stays in the runtime layer (`Input` -> controller); nothing in generation or presenters reads it.

No mobile checks are gates. Performance on phones is measured when the controls are scheduled, not before.

---

## 12. Risks

| risk | mitigation |
|---|---|
| Dirty domain too small (stencil, biome jitter, normal eps) | dilation declared next to the sampling code; equivalence fuzz; cube-edge cases |
| float32 vs float64 input mismatch between cache and recompute | cache keyed by exactly the full build's inputs (terrain `biomeAt` on float32 dirs, grid on float64); equivalence catches it |
| Phase 2 refactor breaks boot or the player | adapter; one system per commit; `player-test` + `planet-check --gpu` per commit |
| Hidden global state (glows, `planetUniforms`, path cache) | glows owned by the village presenter; `planetPaths` keyed by feature content, not `Planet` identity |
| Float sums make the density history-dependent | integer µm² sums, quantised `d`, no hysteresis (phase 5) |
| Density step change triggers a full grass re-place in extreme climates | expected and rare; measured in the bench; still deterministic |
| Released generator output changes (`legacy-1`, `cell-2`) | frozen by golden hashes per version; any change = a new id |
| Golden hashes are bound to Node 20.19 (V8 11.3), which is past end of life | CI pins it; moving to another Node is one reviewed golden update, done when a dependency forces it, never automatically |
| `sanitize` drops `generators` | carried explicitly by `PromptPlanet`; checked in phase 1 |
| Commit frame hitch | patches are range uploads; commit frame ≤ 50 ms measured in the bench |
| Phase 5 visual change rejected at review | screenshot review before the presenter work merges (Node placement first) |
| Scope creep into workers, entities or platform work | D3, section 6 "what not to do", sections 10 and 11 |

---

## 13. Start here

Phases 0, 1 and 2 are done. Next: phase 3 (exact incremental height path), on a branch from `main` once phase 2 is merged.
