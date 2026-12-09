# Incremental Prompt -> Planet edits

Research note, written before any implementation. The question: can a Prompt -> Planet edit go into
the live world without rebuilding everything?

Today every applied change calls `setPlanet(spec)` (`src/main.ts`). That builds a new `Planet`
(`src/core/planet.ts`), disposes every non-persistent system and builds terrain, ocean, village, grass,
forest, clouds and sky from scratch. Most edits are much smaller than that: one `RegionEdit`
(raise / flatten / biome inside a radius) or a planet-wide `climate` change.

**Short answer.** Yes, but most of the speed-up depends on one design change. About 90% of today's
rebuild time is the analytic `heightAtXYZ` / `biomeAt` being evaluated again at points where nothing
changed. That part is easy to cache:

- Outside a changed region's cap, a full rebuild's heights are bit-identical. A prototype that re-bakes
  only the cap matched a full bake exactly (0 differing samples in 4 cases).
- The grid and the terrain can therefore be updated exactly and locally today.
- Grass and forest are the hard part, and they are 65% of the cost. Their placement is a single global
  random stream, and grass density is a global normaliser. Neither can be patched locally while staying
  equal to a full rebuild. They have to move to per-cell / counter-based randomness first.
- The same change lets climate edits avoid placing anything again.

With that change, a typical region edit should take about 0.1-0.4 s instead of about 3.4 s, and a
climate edit under 0.1 s. Without it, the exact local terrain path alone brings an edit down to about
2.1 s.

All measurements below come from this machine: RTX 3060 Laptop GPU, ANGLE D3D11, headless Chromium
through `tools/browser.mjs` `openApp` (GPU asserted). They were taken on the code at `52e3b87`, whose
`src/` is identical to `feature/planet-spec` `d082433` for every file involved (that branch only renames
the game). The scripts were throwaway scripts in a scratch folder (see "How it was measured").

---

## 1. What a rebuild costs today

### 1.1 Wall clock, `__tp.setPlanet(spec)`

The examples are from `tools/planet-check.mjs`. `covers` is that tool's `covers` example (cold climate
and three regions). `coversPlus` is `covers` plus one more region, a 12 m flatten + rock mesa, which is a
typical follow-up prompt.

| transition | `setPlanet` | 1st frame after | 2nd frame |
|---|---:|---:|---:|
| default -> covers (first ever covers planet) | 3.13-3.20 s | 3.7 s (compiles the covers shader variants) | 10-17 ms |
| covers -> default | 3.16-3.38 s | 125-245 ms | 8-13 ms |
| covers -> coversPlus (one more region) | 3.14-3.21 s | 140-200 ms | 16-36 ms |

- **Total cost of a typical edit is about 3.3-3.4 s.** During that time the main thread is blocked and
  the game freezes.
- On a fresh page the very first frame (at boot) costs about 7.5 s of shader compilation. Do not mistake
  it for a rebuild cost.

### 1.2 Per system (median of 3, fresh `Planet`, built into a throwaway scene)

| part | default | covers | coversPlus | share (default) |
|---|---:|---:|---:|---:|
| `new Planet(spec)` (validation, features) | 0.1-0.4 ms | 0.1 | 0.2 | 0% |
| `planet.grid` (bake 6 x 205² = 252 150 samples) | 283 ms | 329 | 336 | 9% |
| `makeHeightTexture` | 1.9-2.5 ms | 1.9 | 1.8 | 0% |
| terrain (vertex attributes, indices, material) | 590 ms | 678 | 806 | 19% |
| ocean | 6-10 ms | 7 | 9 | 0% |
| village | 89-109 ms | 102 | 108 | 3% |
| **grass** | **1 291-1 335 ms** | 989 | 1 000 | **41%** |
| **forest** | **830-854 ms** | 991 | 1 091 | **27%** |
| clouds | 0.7-1.3 ms | 0.6 | 0.7 | 0% |
| sky | 3-4 ms | 3 | 2 | 0% |
| `renderer.compile` (programs already alive) | 18 ms | 15 | 19 | 1% |
| **sum** | **≈ 3.1 s** | ≈ 3.1 s | ≈ 3.4 s | |

The sum matches the `setPlanet` wall clock. The rebuild is CPU (JavaScript) bound. GPU work is limited to
the first frame afterwards.

### 1.3 Where the CPU time goes (CDP sampling profile, inclusive ms)

| build | total | `heightAtXYZ` | of which `landMask` | `biomeAt` | `normalAt`/`slopeAt` | `pathAt` | rest |
|---|---:|---:|---:|---:|---:|---:|---|
| grid | 278 | 251 | 180 | - | - | - | loop |
| terrain | 553 | 443 | 263 | 509 | 345 | - | ≈ 40 (arrays, indices) |
| grass | 1 223 | 787 | 477 | 251 | 159 | 82 | `chunkLayer` 42, simplex clumps |
| forest | 796 | 658 | 423 | 469 | 322 | 1 | occupancy, instancing < 10 |
| village | 92 | 5 | 4 | - | - | - | geometry building ≈ 80 |

Call counts on the default planet, with one `heightAtXYZ` at about 1.2 µs (1.55 µs on `covers`) and one
`biomeAt` at about 5.3 µs (7.1 µs):

| system | `heightAtXYZ` | `biomeAt` | `normalAt` |
|---|---:|---:|---:|
| terrain | 398 636 | 99 659 | 99 659 |
| grass | 738 040 | 61 206 | 61 206 |
| forest | 577 331 | 86 336 | 86 717 |
| village | 4 256 | 0 | 0 |

`biomeAt` calls `heightAt` once and `slopeAt` -> `normalAt` -> `surfacePoint` 3 more times, so each
`biomeAt` costs 4 `heightAtXYZ` evaluations. Two-thirds of a height evaluation is `landMask`: the `exp`
over every continent blob, plus fbm. **Nearly all of the rebuild is evaluating the same pure function of
direction again, at points where the spec diff cannot have changed its value.** That is what makes
incremental updates worthwhile.

### 1.4 The first frame: upload and shader programs

- Every `setPlanet` re-creates **8 GPU programs**, even when the old and the new planet use identical
  shaders. `renderer.info.programs` shows 8 new cache keys on each swap. Disposing the old materials
  releases the programs (and the `ShaderMaterial` shader-cache ids). The new materials then build them
  again.
- Probably helped by the browser's program cache (not verified), this costs about 125-260 ms in the first frame, together with
  uploading every buffer again: the terrain has 222k vertices, and the grass about 400k tufts in
  instanced chunks.
- The **first** planet with covers (climate or regions) creates 16 programs, 8 more than a normal swap.
  These are most likely the covers terrain program (`terrainColor(..., covers)`, the `aCover` attribute)
  and its shadow / depth variants; the individual programs were not timed. That first frame takes
  **3.7 s**. Every player pays it on their first prompt
  that adds climate or regions to the default planet.
- Building the new world while the old one is still alive does not change the warm number
  (123-135 ms, against 140-174 ms). That number is mostly upload, not compiling.
- An incremental path that keeps the existing meshes and materials avoids both costs. It uploads only
  the changed attribute ranges and keeps every program alive.

---

## 2. What depends on what

### 2.1 Spec fields -> `Planet` functions

| spec field | `heightAtXYZ` | `biomeAt` | reach |
|---|---|---|---|
| `seed` | everything (noise permutation, random continents) | everything | global |
| `radius`, `gridN` | grid layout, every feature angle (`Feature.k`), mesh sizes | | global |
| `terrain.seaDepth`, `terrain.relief` | every sea / land sample | via h | global |
| `terrain.seaLevel` | `h - seaLevel` everywhere | every height threshold (sand, `h > 0.9` grass, forest band, snow line) | global, but uniform in height |
| `continents` | `landMask` sums every blob through `exp(k(1 - angle/r))`, so a blob reaches the whole sphere | via h | global |
| `features.*` | inside the feature's cap (village `0.36k`, windmill `0.3k`, lighthouse `0.135k`, hills `0.75k`) | inside the cap (village `0.34k`, forest `0.52k + noise`, cape `0.13k`) | local, **but** `continents: random` adds a blob under every feature, which makes it global |
| `features.spawn` | - | - | spawn view, forest "spots", paths (village -> spawn) |
| `climate` | **no** | everywhere (snow line, dry, wet, then grass and forest multipliers) | global, biomes only |
| `regions[i]` with `raise` / `flatten` | **exactly inside its cap** `angle < r.a` (`r.a = radius / R`); outside, the loop `continue`s, so values are bit-identical | inside the cap + 0.35 m (`normalAt` eps for slope) | local |
| `regions[i]` with `biome` only | no | inside `angle + 0.15·r.a·n < r.a`. `n` is fbm, normalised to about [-1, 1], so the edit stays within `1.15·r.a` | local |

Region order matters only where caps overlap. `flatten` reads the h left by earlier regions.

### 2.2 Systems -> `Planet`

| system | reads | output | randomness |
|---|---|---|---|
| grid (`bakeGrid`) | `heightAtXYZ` at fixed float64 cube-sphere directions | `heights` (Float32), `maxHeight` | none: **pure per sample** |
| height texture | grid | half-float atlas (ocean depth, foam) | none |
| terrain | grid heights; normal = ±1 sample, cavity = ±`CAV_STEP` (5) samples; `biomeAt(float32 dir)` per vertex with `h > -1.5`; diagonal split per cell; shadow-caster index = cells with a corner above -1.2 | `position`, `normal`, `aBiome`, `aExtra`, `aCover`, index, caster index | none: **pure per vertex, 5-sample stencil** |
| ocean | grid (cell kept if min h <= 0.6), height texture | small mesh | none |
| village | `heightAt` near the village, windmill and lighthouse; `findCoast` for the pier; paths | meshes + colliders (read by forest and player) | fixed seeds per part |
| grass | 6 x 101² biome grid (`biomeAt` + 4-sample cavity), **global density** = `min(400k·1.18 / weighted grass area, 40)`, then per cell `cnt = area·density` candidates from **one sequential `rng(7001)`**: `heightAtXYZ`, `pathAt`, simplex per candidate | hero / carpet tuft buffers (chunked 6·CH²), flowers | **global stream**: a change anywhere shifts every later cell |
| forest | trees: up to 160 000 random directions from `rng(4242)` until **1000** accepted; bushes `rng(5151)` until 420; rocks `rng(6262)` until 380. Each candidate: `heightAtXYZ` quick reject, `biomeAt`, occupancy grid (order-dependent), `clear()` against village colliders and paths | instanced pines, bushes, rocks; tree positions (colliders) | **global streams + global caps + order-dependent occupancy**; extra `rand()` draws only on accept, so the streams diverge at the first changed decision |
| clouds, sky | radius only | | fixed seeds |
| player (persistent) | analytic `heightAtXYZ` of `ctx.planet` (not the mesh); colliders from village and forest | | |

The player already handles an edit well. When `ctx.planet` changes with the same seed and radius it
keeps its pose and stands on the new ground (`controller.setPlanet(planet, keepPose)`), and it collects
colliders again. Collision uses the analytic function, so swapping in the new `Planet` (0.1-0.4 ms) makes
collision exact at once, whatever the meshes are doing.

---

## 3. Spec diff -> cheapest update path

`new Planet(spec)` is almost free. The cost is in the caches: the grid, and the per-system data built
from `heightAt` / `biomeAt`. The proposal:

1. Always build the new `Planet` (it validates the spec, as now).
2. Compute `diffSpecs(old, new)`:

```ts
type SpecDiff =
  | { kind: 'none' }
  | { kind: 'full'; reason: string }
  | {
      kind: 'edit';
      /** Caps whose heights may differ: changed raise/flatten regions, old and new. */
      heightCaps: Cap[];
      /** Caps whose biomes may differ: heightCaps grown by the 0.35 m normal eps, plus biome-only regions at 1.15·a. */
      biomeCaps: Cap[];
      /** Climate changed: biomes everywhere, heights nowhere. */
      climate: boolean;
    };
interface Cap { dir: THREE.Vector3; angle: number }
```

Rules:

- `seed`, `radius`, `gridN`, `terrain.seaDepth`, `terrain.relief`, `continents`, any `features` change
  -> `full`. Moving a feature is local in principle, because its caps are bounded. It is rare in prompts,
  and with random continents it moves a blob, which is global.
- `terrain.seaLevel` -> `full` (see 4.4 for an optional instant preview).
- `climate` changed (or added / removed) -> `climate: true`.
- `regions`: take an LCS of the old and new lists, comparing region content with deep-equal. Every region
  that is not in the LCS is "changed" (added, removed or edited) and adds its old and/or new cap. A pure
  reorder of overlapping regions also falls out of the LCS, which is correct, since only their overlap
  changes. Matching by `label` is not enough: the model may keep a label and change the numbers.
- Fallback: if the caps cover more than about 35% of the sphere, or a region is larger than the planet
  (`r.a ≈ π`), use `full`. Past that point the incremental path does nearly the same work with more risk.
- Undo is the same diff in reverse. `PromptPlanet.undo()` needs no special case.

3. `setPlanet` keeps its queue and asks each system for `applyEdit?(next: Planet, diff): boolean`. A
   system that cannot (missing method, or it returns `false`) is disposed and rebuilt alone. **Even this
   alone helps.** Clouds and sky depend only on `radius`, and village, ocean and the grid are untouched by
   a climate edit. The order of building and disposing should change as well: build the replacement
   first, then dispose the old one, so that its programs stay referenced.

Exactness relies on one property, proven by the prototype below. **Outside the changed caps every
height is the same IEEE value**, because a region whose cap does not contain the point contributes
nothing (the loop `continue`s), and every other term is unchanged. The dirty test must be conservative
(test `angle < cap + ε` on the stored float32 directions, then recompute the exact float64 direction for
the hits). Cached values are then interchangeable with recomputed ones.

---

## 4. Design per edit kind

### 4.1 Region raise / flatten (height changes inside a cap)

**Grid: exact, prototyped.** Mark grid samples whose direction falls inside a `heightCap`, testing every
padded sample (the aprons included), not face rectangles. Re-evaluate `heightAtXYZ` only at those
samples, using the same float64 direction as `bakeGrid`. Copy every other sample from the old grid.
Recompute `maxHeight` (one pass, under 1 ms). This needs `Planet` to accept a grid from the previous
planet plus a dirty mask, for example `next.adoptGrid(old.grid, caps)`. Faces share edges, and edge and
apron samples come from the same pure function, so seams stay bit-identical.

Prototype result (Node, scratch script, `bakeGrid`'s exact loop, compared with a full bake of the new
spec):

| case | dirty samples | differing samples vs full bake | local re-bake | full bake |
|---|---:|---:|---:|---:|
| mesa r = 12 m, appended to `covers` | 2 018 (0.80%) | **0** | 4-50 ms* | 212-263 ms |
| hill r = 30 m, raise 6, appended | 17 300 (6.86%) | **0** | 19-72 ms* | 215-235 ms |
| `covers` peak raise 11 -> 16 (old and new cap) | 12 130 (4.81%) | **0** | 19-81 ms* | 212-236 ms |
| lake r = 9 m on the default planet | 1 082 (0.43%) | **0** | 4-48 ms* | 204 ms |

\* The spread is GC and JIT noise in the prototype, which allocates two full grids per case. The
height work itself is dirty samples x about 1.2 µs, so 1-21 ms. The mask pass over 252k float32
directions is a dot product per sample, a few ms.

**Terrain: exact.** A vertex goes dirty if any sample in its stencil (±1 for the normal, ±`CAV_STEP` for
the cavity) is dirty, or if its direction lies in a `biomeCap`. That is 0.74-7.2% of the vertices in
the cases above. Then:

- Recompute `position`, `normal`, `aExtra`, `aBiome`, `aCover` for those vertices, with the same code
  as today, moved into a function shared by the full build and the patch.
- Recompute the diagonal of every cell with a dirty corner.
- Rebuild the caster index in one pass over the cells. It is a compacted list, but only an integer loop
  over 221k cells (estimated under 10 ms; not measured).
- Upload with `BufferAttribute.addUpdateRange` per dirty row run. Three r187 supports several ranges per
  attribute.
- Update `boundingSphere` from the new `maxHeight` and call `fitToPlanet` (shadow frustum).

Expected cost: 590 ms x dirty fraction, so about 5-45 ms. No new material and no recompile.

**Height texture, ocean.** Regenerate the half-float atlas (about 2 ms) and set `needsUpdate`, or update
sub-ranges. The ocean's index depends on min-h per cell, so rebuild the ocean (6-10 ms) when a
`heightCap` reaches water. Swap `uHeightTex` to the new planet's texture.

**Village.** It reads about 4 000 `heightAt` samples, plus `findCoast`. Record them during the build
(wrap `planet.heightAt`, keep the sampled directions, or simply their bounding caps). On an edit, rebuild
the village (about 90-110 ms) only if a sample lies in a `heightCap`. Otherwise reuse it as it is: its
meshes are positioned absolutely, and nothing else changes. When it is rebuilt its colliders change,
and forest must re-check `clear()` (see 4.3).

**Grass and forest.** See 4.3. With today's placement both must be rebuilt in full (about 2.1 s).

### 4.2 Climate change (biomes everywhere, heights nowhere)

- Grid, height texture, ocean, village, terrain `position` / `normal` / `aExtra` / index: **untouched**.
  The heights are bit-identical by construction, because `heightAtXYZ` never reads `climate`.
- Terrain: `aCover` (snow, dry, wet) and the forest channel of `aBiome` change on every land vertex.
  Calling `biomeAt` again on about 100k vertices is the expensive half of the terrain build (509 of
  553 ms). Split `biomeAt` into:
  - `biomeBase(dir)`: everything up to the early return (h, sand, forest, village, grass, rock), plus the
    cover noise `n` and `|y|`;
  - `applyCovers(base, climate, regions)`: the climate and region block.

  This is a pure refactor that keeps the arithmetic order, so it stays bit-identical. Keep the bases of
  the land vertices in a Float64 array. A climate edit then runs only the covers block: arithmetic plus a
  short region loop, about 0.2-0.3 µs per vertex, **estimated 20-40 ms**. Upload `aCover` and `aBiome`
  (about 1 MB).
- **Variant switch.** The first climate or region on a planet that had neither (`hasCovers` false ->
  true) needs the covers program (3.7 s cold, see 1.4) and a new `aCover` attribute. Keep the default's
  shader as it is, so the default planet stays exact. Instead, **pre-compile the covers terrain variant
  while idle after boot** (`renderer.compileAsync` on a hidden covers material), then switch the material
  on the live mesh.
- Grass and forest depend on climate through `biomeAt` (grass x (1-snow)(1-0.92·dry)(1-0.55·wet);
  forest x (1-0.9·dry)(1-0.5·snow)(1-0.5·wet)). Both factors are **at most 1** (a `meadow` region only
  removes covers again). That makes climate a thinning of a climate-free placement, see 4.3.

### 4.3 Grass and forest: the part that needs a design change

Today neither can be patched and still equal a full rebuild:

- **Grass.** One `rng(7001)` stream runs over the cells in order, and at least one draw per cell is
  consumed whatever the cell holds. A changed accept/reject decision in the region changes the stream
  for every later cell. On top of that, `density` normalises the tuft budget by the planet-wide weighted
  grass area, so a local edit changes tuft counts everywhere.
- **Forest.** The candidate directions are a sequential stream. Extra draws happen only on accept. Caps
  are global (1000 trees: a forest region "uses up" trees from elsewhere). The occupancy test depends on
  order.

Proposed placement, used by both the full build and the incremental path, so that the two are equal by
construction:

**Grass, per-cell placement.**

- Seed each biome-grid cell's random stream with a hash of `(f, i, j)` (counter-based, for example
  `mulberry32(hash(f, i, j, 7001))`). A cell's tufts are then a pure function of its 4 corner samples,
  the density, and the analytic `heightAtXYZ` / `pathAt` / simplex inside the cell.
- An edit re-places only the cells that touch a dirty corner sample (the biome cap plus the 2.5 m
  cavity stencil). Expected cost: 1.2 s x dirty fraction, about 10-100 ms. Only the chunks
  (`chunkLayer`, 6·CH² per layer) that contain changed cells are rebuilt and uploaded.
- **Density:** freeze it per *base planet*, meaning the spec without `climate` and without `regions`.
  `regions` and `climate` then never change it. Cache it next to the grid; a full rebuild must use the
  same rule, so it computes or looks up the base density too (about +300 ms on a full rebuild without a
  cache). Budget guard: if a patch would push the tuft count past the 1.3x buffers, fall back to a full
  grass rebuild with a fresh density, capped as now by `MAX_DENSITY = 40`.
- **Climate as thinning:**
  - Place tufts on the climate-free grass weight. Per tuft, store the acceptance draw `u`, the weight
    `w0`, `vil` and `clump` (one more `vec4` attribute, about 6.4 MB for 400k tufts).
  - The vertex shader samples a **cover atlas** (snow, dry, wet per grid sample, laid out like the height
    atlas) and recomputes `acceptW(w0 · coverFactor, vil) · clump`. It collapses the tuft when
    `u > accept`. The shader already collapses culled tufts to a point.
  - A climate edit then updates a texture (computed from cached bases: about 60k samples, a few ms) and
    places nothing. The terrain could read the same atlas instead of `aCover`.

**Forest, counter-based candidates and memoised evaluation.**

- Candidate *k* takes its direction and its u0..u5 from `hash(seed, k)`. Draws on accept (colour,
  scale) come from a second per-candidate hash, not from the shared stream. The candidate list is then
  the same for every spec.
- Cache per candidate: the quick-reject height and the `biomeBase`. That is the expensive part: 658 of
  796 ms is `heightAtXYZ` and `biomeAt`.
- On an edit, recompute only the candidates in dirty caps, then **run the accept loop again over the
  cached candidates**: caps, occupancy, `clear()` against the new village colliders, the same order. That
  is arithmetic plus a few thousand `surfacePoint` calls for survivors, estimated 10-30 ms.
- Because the loop, the caps and the order are the same as in a full build, **the result is bit-identical
  to a full rebuild**, including trees that move elsewhere when a new forest region uses up the cap.
- Climate is the same path: the covers are re-applied to the cached bases, then the loop runs again.
- Instances: rebuild the 4 pine, bush and rock `InstancedMesh` matrices and colours (at most 1 800
  instances, under 1 ms) and update `getTreePositions` for the player's colliders.
- Memory: about 86k evaluated candidates x about 64 B, around 5.5 MB.

**The default planet.** Both changes alter *where* the default planet's tufts and trees stand. The
`heights` sha256 `3b4673d9173e…` is untouched, but screenshots of the default would change. Two options:

- (a) Accept the visual drift once. The code is simpler.
- (b) Keep today's placement for planets without `regions` and `climate`, the same gate as `hasCovers`
  in `biomeAt`, and use the new placement once a planet has been edited. The first edit of the default
  planet then pays one full grass and forest placement (about 2.1 s). Every later edit is incremental.

This is a product decision. (b) keeps the default exact at the cost of two placement code paths.

### 4.4 Sea level (`terrain.seaLevel`)

Every height shifts by the same amount, but the biome thresholds are relative to the sea (sand band,
`h > 0.9` grass, forest band, snow line, flooded trees), so the biomes change everywhere. Exact: `full`.
Optional instant **preview**: shift the terrain and props radially in their vertex shaders through a
`uSeaOffset` uniform, and offset the ocean's height lookup. Then run the exact rebuild and swap when it
is ready. That second step really needs the rebuild off the main thread (see 6), or the preview is
followed by a 3 s freeze anyway.

### 4.5 Expected speed-ups

The costs are estimates built from the measured per-system costs times the dirty fraction. Rows marked
"measured" were measured.

| edit | today (`setPlanet` + 1st frame) | exact terrain path only (4.1 / 4.2, legacy grass and forest) | with per-cell grass + memoised forest (4.3) |
|---|---:|---:|---:|
| region r ≈ 12 m (≈ 1-2% dirty) | ≈ 3.3 s (measured) | ≈ 2.2 s | **≈ 0.06-0.15 s** |
| region r ≈ 30 m (≈ 7-9% dirty) | ≈ 3.4 s (measured) | ≈ 2.3 s | **≈ 0.2-0.4 s** |
| climate only | ≈ 3.3 s (measured) | ≈ 2.2 s (terrain ≈ 40 ms, but grass and forest in full) | **≈ 0.05-0.1 s** |
| first climate or region on the default planet | ≈ 3.2 s + 3.7 s compile (measured) | the compile goes away with pre-warming | ≈ 2.1 s once under option (b), then as above |
| seed / radius / continents / features / sea level | ≈ 3.3 s | unchanged (`full`) | unchanged (`full`) |

In the incremental column the first frame is a normal frame (10-36 ms) instead of 125-260 ms, because no
program is rebuilt and only the dirty ranges are uploaded.

---

## 5. Risks

- **Seams.** Grid samples are re-baked by direction, not by face rectangle, so faces and their aprons get
  the same values. Edge directions use the exact ±1 tangents of `bakeGrid`. The terrain stencil reaches
  5 samples, and `CAV_STEP <= GRID_PAD` keeps it inside the padded grid. Dilate the dirty mask by the
  stencil, or vertices just outside the cap keep stale normals and cavity, which shows as a shading ring.
- **Normals.** Covered by the stencil dilation above. `biomeAt`'s slope uses `normalAt` with a 0.35 m eps,
  so the biome caps get that margin as well.
- **Biome-cap jitter.** Biome regions reach up to `(1 + 0.15·|n|)·a`. fbm is normalised (`sum / norm`), so
  `1.15·a` is a safe bound. Test it on the edge rather than trusting the algebra.
- **Determinism.**
  - The terrain and grid path is bit-exact against a full rebuild, shown for the grid by the prototype.
  - Grass and forest are bit-exact only after the 4.3 changes, which make the full build itself
    local-random.
  - All of this assumes the same JS engine within a session. `Math.exp`, `Math.acos` and so on are not
    guaranteed bit-identical across engines, but that is already true today.
  - Cached values must come from exactly the same expression and inputs. For example, the terrain calls
    `biomeAt` on **float32** grid directions while the bake uses float64. Cache them keyed by the same
    inputs, or there will be one-ulp differences that flip a `Math.round(x * 255)`.
- **Verification.** Add a check, for example in `tools/planet-check.mjs`. For a list of edits, apply the
  edit incrementally and also build the same spec in full, then compare every array byte for byte: grid
  heights, terrain attributes and indices, grass instance buffers, forest instance matrices. Keep the
  default heights sha check.
- **Collision and the player.** Collision uses the analytic `ctx.planet.heightAtXYZ`, so it is exact as
  soon as the new `Planet` is set. It does not depend on the meshes at all (the rendered terrain was
  always a linear interpolation of the grid; that does not change). The player re-stands on the new
  floor via `setPlanet(planet, keepPose)`. A sudden raise under the player snaps them up, as it does
  today. Colliders: `ColliderSet.reset()` reads village colliders and tree positions again; the forest
  must expose the updated `getTreePositions`.
- **Lifetime.** Systems now keep data across planets: the grid moves to the new planet, and cached
  bases outlive one `Planet`. `planet.dispose()` must not free the height texture the next planet adopts.
  The `planetPaths` `WeakMap` cache is per `Planet`; paths depend only on features, which a local edit
  does not change, so carrying them over is safe. Watch the `tools/planet-check.mjs --gpu` leak check
  (geometries and textures flat across rebuilds).
- **Memory.** Cached biome bases and candidates add about 10-20 MB. The grass thinning attribute adds
  about 6 MB of GPU memory.
- **Concurrency.** Edits stay in the existing `planetQueue`, and an incremental edit must read
  `ctx.planet` at run time, not at enqueue time. Two queued diffs compose because each is computed
  against the planet that is live when it runs.

---

## 6. Complementary, not incremental

- **Building off the main thread.** `Planet`, `bakeGrid` and the placement loops are plain math on typed
  arrays (THREE is used only for vectors). They can run in a Worker that returns transferable arrays, and
  the main thread only wraps them in geometries. Full rebuilds would stop freezing the game, though they
  would not get shorter. This matters for edits that stay `full` (seed, radius, continents, sea level).
- **A cheaper `biomeAt`.** Three of its four height evaluations are for the slope. Taking the slope from
  the baked grid would make every build about 2x faster, but it changes the default planet's biomes
  slightly, so it is outside the "stay exact" constraint.

---

## 7. Recommended first step

1. **Infrastructure plus the exact terrain path** (4.1 and the terrain half of 4.2). This is low risk and
   needs no visual change:
   - `diffSpecs` with `heightCaps` / `biomeCaps` / `climate`;
   - `Planet` adopting the previous grid and re-baking dirty samples;
   - terrain `applyEdit` with stencil dilation and `addUpdateRange`;
   - skipping or patching ocean, village, clouds and sky;
   - `setPlanet` building replacements before disposing;
   - the byte-for-byte equality check against a full rebuild in `planet-check.mjs`.

   On its own this saves about 1.1 s of 3.3 s per edit (grid, terrain, village, first-frame upload). Its
   main value is that everything after it builds on it.
2. **In the same PR or right after: pre-warm the covers terrain variant** in idle after boot. It removes
   the 3.7 s stall on the first climate or region prompt and is independent of everything else.
3. **Then grass** (41% of the cost): per-cell seeding, frozen base density, cover-atlas thinning. First
   decide between options (a) and (b) for the default planet.
4. **Then forest:** counter-based candidates and the memoised accept loop.

Steps 3 and 4 are where an edit goes from seconds to about a tenth of a second.

---

## How it was measured

The scripts ran in a scratch folder, not committed. Each one uses `tools/browser.mjs` `openApp` and
asserts the RTX GPU (ANGLE D3D11); `local-bake` uses `tools/lib/ssr.mjs` `withSrc` in Node.

- **rebuild-cost**
  - `__tp.setPlanet` wall clock for default / covers / coversPlus, then two `__tp.render()` calls, each
    followed by a 1-pixel `readPixels` to wait for the GPU.
  - Per system: `mod.default(fakeCtx)`, with `fakeCtx = Object.create(ctx)` plus a fresh `Planet` and a
    throwaway `Scene`. Median of 3.
  - `heightAtXYZ`, `biomeAt` and `normalAt` counted by wrapping them on the instance.
  - Per-call cost from 200k / 50k calls on a Fibonacci sphere.
- **profile:** a CDP `Profiler` sampling profile (100 µs) around each system build. Inclusive time,
  each function counted once per stack.
- **first-frame / compile:** `renderer.info.programs` cache keys before and after each swap;
  `renderer.compile` timed apart from the first render. The same comparison with the new world built
  while the old one is still alive.
- **local-bake:** `bakeGrid`'s exact loop, evaluated only inside the changed caps (prefiltered on the
  stored float32 directions with a 1e-5 margin), compared value by value with `new Planet(newSpec).grid`.
  Third warm pass reported.

Numbers vary by about ±10% from run to run (V8 JIT, GC). Everything ran on the GPU named above; nothing
was skipped for lack of a GPU.
