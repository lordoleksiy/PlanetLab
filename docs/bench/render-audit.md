# Rendering performance audit (grass, forest and the rest of a frame)

A one-off audit of what a frame costs, made after phase 1 (`a48cbc8`). It is **not** part of phases
0-6 of `docs/implementation-plan.md`: nothing here changes their scope. No app code was changed for it.

Measured with `node tools/perf-check.mjs` (and `--size 3840x2160`): headless Chromium through
`tools/browser.mjs`, RTX 3060 Laptop GPU (ANGLE D3D11), default planet (R = 60), daytime sun, tool mode
(pixel ratio 1). GPU times come from `EXT_disjoint_timer_query_webgl2`. The cost of a part is the median
over 10 frames of (frame - the same frame with that part hidden), the two timed back to back. Expect
+-0.5 ms of noise; the GPU clock of this laptop varies (see `phase0-baseline.md`).

Views: `orbit` = the default camera (190 from the centre), `meadow` = eye height in open grass,
`forest` = eye height in the pine forest.

## Bottom line

- **Grass and forest are not bottlenecks.** Together they cost under 1 ms of GPU at 1080p and nothing
  measurable at 4K. They need no optimisation now.
- The frame is **fill-rate bound**: it scales with the pixel count (about 6 ms at 1080p, 12-15 ms at 4K).
  The expensive parts are the **clouds**, **post** and the **terrain / sky fragment shaders**.
- A 1080p screen at devicePixelRatio 2 renders 4K (play mode uses `min(devicePixelRatio, 2)`). There the
  frame is at or over the 60 fps budget (16.7 ms) on this GPU. Mobile GPUs were not measured.
- CPU is not a bottleneck: every system's `update()` together takes at most 0.1 ms.

## GPU time, ms

| part | orbit 1080p | meadow 1080p | forest 1080p | orbit 4K | meadow 4K | forest 4K |
|---|---:|---:|---:|---:|---:|---:|
| **whole frame** | 5.96 | 6.14 | 4.71 | 11.66 | 15.40 | 14.12 |
| grass + flowers | 0.36 | 0.26 | 0.63 | 0.17 | -1.44 | -0.14 |
| forest | 0.28 | 0.17 | 0.19 | 0.32 | 0.02 | 0.14 |
| **clouds** | 0.56 | **1.86** | **1.47** | 1.02 | **6.98** | **4.90** |
| terrain | 1.41 | 0.43 | 0.63 | 3.06 | 1.39 | 2.00 |
| ocean | 0.05 | 0.02 | -0.01 | 0.23 | -0.04 | 0.02 |
| village | 0.08 | 0.03 | 0.02 | 0.06 | -0.15 | -0.03 |
| sky + stars | 0.82 | 0.31 | 0.26 | 2.68 | 1.02 | 0.76 |
| shadow map re-render | 0.90 | 0.82 | 0.89 | 0.73 | 0.82 | 0.77 |
| **post** (MSAA target, bloom, aerial perspective) | 0.87 | 0.88 | 1.02 | 2.80 | 3.36 | 2.98 |
| wall clock (render + 1 px readPixels) | 8.0 | 8.4 | 8.3 | 14.6 | 18.0 | 16.4 |

A negative cost means the frame got slower without the part: hiding the grass uncovers terrain whose
fragment shader is more expensive than the grass that hid it.

## Draw calls

45-50 per frame (all passes), 2.0-2.7 M triangles. `__tp.info()` reports `calls: 1` because
`renderer.info` resets on every `render()` call and the last one is post's full-screen quad; the real
count needs `renderer.info.autoReset = false` (as `perf-check` does).

| pass | calls | what |
|---|---:|---|
| shadow | 11 | terrain shadow caster (583k indices), village (215k), 2 village parts, 4 pine variants, bushes, rocks, clouds |
| main, world | 18-23 | terrain (1.33 M indices), 6-9 hero grass chunks, 0-4 carpet chunks, flowers, village, 4 pines, bushes, rocks, ocean (220k), sky, stars, clouds |
| main, post + small | 13-15 | bloom down (6) and up (5) passes, final pass, + 1-3 small unnamed meshes |

## How grass and forest are drawn

**Grass: instancing, never a mesh per blade.** One instance is a whole tuft:

| layer | instances on the planet | per instance | drawn as | fades out |
|---|---:|---|---|---|
| hero | ~140k | 4 blades x 5 tris (60 indices) | up to 54 chunk meshes (`CH = 3`, 6 x 3 x 3) | 40-125 m |
| carpet | ~260k | 10 blades x 1 tri (30 indices) | up to 54 chunk meshes | 10-36 m |
| flowers | ~12k | stem + 8-tri head (27 indices) | 1 mesh, whole planet, `frustumCulled = false` | 50-~105 m |

Each chunk is an `InstancedBufferGeometry` sharing the blade buffers and one material per layer. Shape,
wind, colour and distance fade are computed in the vertex shader. Grass and flowers receive shadows but
do not cast them.

**Forest: 6 `InstancedMesh`**: 4 pine variants (664 trees), bushes (164), rocks (381). All have
`frustumCulled = false`, so the whole planet's forest is drawn every frame, in the main pass and again
in the shadow pass (12 calls). Trees and bushes sway in the vertex shader, with a matching depth
material for the shadow.

## Culling

- Grass chunks: CPU culling in `update()` (chunk past the layer's fade distance or below the horizon)
  plus three's frustum culling per chunk (bounding sphere per chunk). Inside a drawn chunk the vertex
  shader collapses tufts that are over the horizon, off screen or fully faded to a point, before the
  wind and colour work.
- Chunks are large (about 30 m across at R = 60), so the orbit view still submits ~46k hero tufts that
  are all past the fade distance: about 2.8 M vertex shader runs that each exit early. Cheap here (the
  grass row above).
- Not culled at all: forest, flowers, terrain (one mesh), ocean, clouds. The far side of the planet is
  drawn every frame. Measured cost of that is small on this GPU.

## Shadows

One `DirectionalLight` shadow map, 4096 x 4096, `PCFSoftShadowMap`. Its orthographic frustum covers the
whole planet, and it is re-rendered every frame (the sun moves continuously and the trees sway).
Re-rendering costs about 0.8 ms. Casters: the terrain shadow caster (cells near or above the waterline),
the village, the forest and the clouds. The map plus its depth buffer take about 128 MB of VRAM.

## Distance LOD

- Grass and flowers: shader-only LOD (smooth random thinning and shrinking with distance). The
  geometry does not get smaller with distance; faded tufts become degenerate points.
- Forest, terrain, ocean: no LOD.

## Per-frame CPU work

All measured at 0.1 ms or less in total: grass chunk culling (at most 108 chunk tests), the clouds'
back-to-front sort of 577 puffs plus a 577-float index upload, the village's sails / boat / lighthouse,
the sky's moon direction, a handful of shared uniforms. Nothing found that runs needlessly.

One redundancy on the GPU: the grass vertex shader computes the ground colour (`grGround`: several
simplex noise calls) in every vertex, although it is the same for the whole tuft (28-30 vertices).
It does not show in the measurements above.

## Why the clouds are the most expensive part

Each puff is a camera-facing quad that ray-traces a half ellipsoid in the fragment shader, erodes its
edge with noise and writes `gl_FragDepth`. Writing depth from the shader turns off early depth
rejection for that draw, and the puffs are blended back to front, so every covered pixel is shaded
once per overlapping puff. The cost is fill rate: it is largest from the ground, where clouds cover
much of the screen, and grows with resolution.

## Minimal optimisation plan

In order of value. Each step has a target that `tools/perf-check.mjs` checks. All are outside phases 0-6.

1. **Cap the render resolution.** Cap the pixel ratio at 1.5, or adapt it to the measured GPU time.
   Target: a 1080p screen at devicePixelRatio 2 renders the meadow view in 12 ms GPU or less (now 15.4 ms
   at 4K).
2. **Cheaper clouds.** Render them into a half-resolution target, or reject pixels before the noise
   and the depth write. Target: clouds at 1 ms or less in the 1080p meadow view (now 1.86 ms) and 2.5 ms
   or less at 4K (now 7 ms).
3. **No multisampled canvas when post is on.** `antialias: true` on the canvas is wasted there: only
   post's full-screen pass draws to it, and the scene already has its own 4x MSAA target. Target: VRAM
   down by the canvas's MSAA buffers (tens of MB at 4K), post at 4K down measurably.
4. **Shadows, only if mobile needs it.** A 2048 x 2048 map, or re-render it every other frame.
   Target: about -0.5 ms and -96 MB VRAM.
5. **Make `__tp.info()` report the whole frame** (draw calls of all passes), so the next audit does not
   start from `calls: 1`.

**Not needed now**: changing grass instancing or the chunk size, forest LOD, culling the forest or the
far side of the planet, moving work to workers, trimming the per-frame updates.

Revisit grass only after measuring a mobile GPU. Then: bake the ground colour into a per-tuft attribute
on the CPU and use smaller chunks (`CH = 6`). Target: at most 0.5 M grass vertex shader runs in the
orbit view (now about 2.8 M).
