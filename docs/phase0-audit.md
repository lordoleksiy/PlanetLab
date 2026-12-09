# Phase 0 audit

Phase 0 of [implementation-plan.md](implementation-plan.md): guardrails and baselines, no behaviour
change. Branch `feature/world-phase0`, from `60ec38f`. Checked on the RTX 3060 Laptop GPU (ANGLE D3D11),
Node 20.19.0 (V8 11.3.244.8), headless Chromium 158.0.8127.18 (Playwright).

## What phase 0 added

| item | where |
|---|---|
| builders exported as a pure move: grass `place()`, forest `placeAll()`, `buildOceanGeometry()`; the terrain attribute and index loops moved unchanged into `buildTerrainArrays(planet)` | `src/systems/{grass,forest,ocean,terrain}.ts` |
| golden hashes of every generated array, DEFAULT + the 5 planet-check examples (327 arrays) | `tools/world-check.mjs`, `tools/golden/world-hashes.json` |
| one collector for Node and Chromium (same code, same specs) | `tools/lib/world-arrays.mjs`, `world-check.mjs --browser` |
| shared example specs | `tools/lib/specs.mjs` (planet-check uses it too) |
| edit suite, 12 edits | `tools/lib/edits.mjs` |
| rebuild bench and its baseline | `tools/rebuild-bench.mjs`, `docs/bench/phase0-baseline.md` |
| CI without a GPU: typecheck, planet-check (Node part), world-check | `.github/workflows/checks.yml` |

## Acceptance criteria

| criterion (plan, phase 0) | result | evidence |
|---|---|---|
| hashes identical over 3 runs | **met** | 3 Node runs: 327/327 identical |
| hashes identical in Node and Chromium for the CPU arrays | **dropped at close**: engine `Math` differs in the last bit; accepted under D1 (per engine) | see "Node vs Chromium" below |
| default heights sha unchanged | **met** in Node | `3b4673d9173e…` (planet-check and world-check) |
| bench reproduces incremental-edits.md within ±15% | **replaced at close**: the phase 0 baseline is the reference from now on | big parts and `setPlanet` within ±15% in warm runs; small parts 16-23% faster; the laptop has a slow state (`docs/bench/phase0-baseline.md`) |
| `planet-check --gpu` screenshots unchanged | **met** (within the GPU's run-to-run noise); cross-run screenshot compare is not a gate from now on | see "Screenshots" below |
| CI `checks.yml`: typecheck + world-check, no GPU | **met** | passes locally (Windows) and on GitHub's ubuntu runner, Node 20.19.0 / V8 11.3.244.8: run 48202069399, 327/327 identical |
| section 7 gates: typecheck, golden hashes, planet-check --gpu, player-test | **met** | below |

### The pure move changed nothing

The golden hashes were made after the move, so they cannot prove it on their own. Independent check:
the live game scene was hashed in Chromium on `60ec38f` and on this branch (every geometry attribute,
index, instance matrix and instance colour after `__tp.setPlanet`, for default, seed42, covers and
noVillageLighthouse): **955 of 955 buffers byte-identical.** The code diff of `src/` is 4 files,
22 + / 9 - lines.

### Node vs Chromium

`world-check --browser` builds the same specs with the same collector inside the app page:

- **seed42 matches completely** (55/55).
- In default, r40, r120, covers and noVillageLighthouse, exactly 4 arrays differ (51/55, 52/56, 39/43 match): `grid.heights` and the terrain
  arrays computed from it (`position`, `normal`, `aExtra`). Grass, forest, village, biome weights and all
  indices match.
- Chromium is deterministic on its own (same hashes on two runs).

Cause, established before touching anything:

1. Default grid: **1 sample of 252 150 differs**: index 250 313, on the seabed, -5.650729 (Node) vs
   -5.650523 (Chromium). The unit directions (float32) are identical.
2. Tracing every `Math` call of `heightAtXYZ` for that sample: `Math.exp(-15.197656402524192)` returns
   `2.5103928339165194e-7` in Node and `2.51039283391652e-7` in Chromium, for the same argument. The
   float64 direction (from `Math.tan`) already differs in its last bit.
3. A sweep of 200 000 inputs per function: `sin`, `cos`, `tan`, `exp`, `log`, `pow`, `acos`, `asin`,
   `atan`, `atan2`, `cbrt`, `tanh` differ in the last bit on 3-24% of inputs between V8 11.3 (Node 20) and
   Chromium 158's V8. `sqrt` and `hypot` agree. The generators use `exp`, `tan`, `pow`, `sin`, `cos`, `acos`,
   `log`.

Almost all of it disappears when the outputs are rounded to float32, which is why grass, forest and
village match. A last-bit difference gets through only where it changes a threshold or is amplified (as in
the one seabed sample). **This is not caused by phase 0**: phase 0 did not touch `bakeGrid` or `heightAtXYZ`, and the live
scene is byte-identical to `60ec38f` in Chromium. The game's world has always depended on the engine's
`Math`.

Consequences:

- The golden hashes belong to one engine: Node 20.19 / V8 11.3. CI pins exactly that version. Another
  Node version can change hashes without any code change.
- "The same spec gives the same world" (D1) holds per JS engine, not across browsers: in Chromium 158 the
  default planet's heights hash is `3744bf4c6b13…`, not `3b4673d9173e…`. This was already true before
  phase 0. Players never mix engines in one session.
- Incremental == full (the oracle of phases 2-6) is checked within one engine, so it is not affected.
- `world-check --browser` stays strict (exit 1) and prints the known cause. It is not in CI. The golden
  hashes were **not** updated.

### Screenshots

`planet-check --gpu` on `60ec38f` and on this branch, 12 screenshots each, compared pixel by pixel:

- all 6 ground views: identical;
- seed42 from space: identical;
- the 5 other space views: 5-51 pixels of 921 600 differ, by 1/255.

`60ec38f` against itself (a second run) gives the same pattern: the same 5 space views, 6-53 pixels at
1/255. So the differences are the GPU's run-to-run noise, not a change. Both runs: 0 shader errors,
memory flat after 10 rebuilds (geometries 25 -> 25, textures 14 -> 14), the same program, geometry and
texture counts after every swap. Reviewed by eye: default village, covers, noVillageLighthouse, r120.

### Other gates

- `pnpm typecheck`: passes.
- `node tools/planet-check.mjs`: default heights bit-identical.
- `node tools/world-check.mjs`: 327/327 identical.
- `node tools/player-test.mjs`: all checks pass. By default it loads only player + terrain, so it skips
  the collider check; with `--only terrain,ocean,village,forest,grass` the collider check passes too
  (682 colliders, walking into one stops at 0.83 m, r 0.45).

## Decisions at close

Phase 0 is closed. The findings above changed the plan ([implementation-plan.md](implementation-plan.md),
revised at close) as follows:

| finding | decision |
|---|---|
| Node and Chromium differ in the last bit of `Math` | D1 reads "same spec, same world **in one JS engine**". Accepted, not addressed. Golden hashes stay Node 20.19 only; `world-check --browser` stays a diagnostic, not a gate. No Chromium golden set. |
| The plan said "identical" (phase 0) and "warning only" (section 7) | resolved: neither; the comparison is not a check any more |
| CI runs on ubuntu | kept as is: it checks Node 20.19 output, which is OS-independent. Linux is not a product platform. |
| Node 20 is past end of life | risk recorded (plan section 12); a Node move is one reviewed golden update, done when something forces it |
| Screenshots differ by 1/255 between runs of the same code | cross-run screenshot compare is not a gate; `planet-check --gpu` gates on shader errors and leaks; screenshots are for review by eye. For phases 3-6 the useful pixel check is incremental vs full **in one session** (exact), which catches upload bugs that array hashes cannot. |
| The bench does not reproduce the research numbers within ±15% | the phase 0 baseline is the reference; a regression needs two agreeing runs |
| Mobile: the game loads on an iPhone but has no touch input | mobile controls are planned, not scheduled (plan section 11). Generation never reads device or quality settings (principle 1), so mobile support never needs a different world. No mobile checks. |

Removed from the plan as unneeded now: `GlowRegistry` (only the village registers glows), `WorldQuery.has` /
`coverAt` and removed / added id lists in `Commit` (no consumer), the "only writer of generators" grep
check, `__tp.upgradeGenerators()`, the separate undo-symmetry and density rows in section 7 (covered by
equivalence and phase 5), the global "GPU frame time" regression rule (not measured; kept in phase 5,
which changes GPU load), intermediate columns of section 8 (kept in each phase).

Kept because they prevent problems later phases cannot fix: generator versions in the spec (D1), frozen
released versions, stable ids in `cell-2`, keyed randomness, incremental == full, the exact density sum,
pure generation separate from presentation, `onCommit` as the single point where the world changes.

## Limitations and open issues

These stay true after the close; none blocks phase 1.

1. **Golden hashes are engine-bound.** They hold for Node 20.19 / V8 11.3 only. Moving CI or the golden
   file to another Node version is a reviewed golden update, never an automatic one. Making the world
   engine-independent would need deterministic replacements for `Math.exp/tan/pow/sin/cos/acos/log`
   (an output change, so a new generator version under D1). Decided at close: accepted, not addressed.
2. **Linux and Windows agree** for Node 20.19 (CI run 48202069399 on ubuntu: 327/327 identical). The
   run carries a GitHub notice that the actions themselves (checkout, setup-node, pnpm/action-setup v4)
   are forced from Node 20 to Node 24; it does not touch the Node 20.19.0 that runs the checks.
3. **The bench has a bimodal machine state** (~1.6x slower runs of reps on this laptop). The baseline
   records `min` and slow-rep counts, and how to read them. The ±15% criterion is only partly met for that
   reason; the bench was not rerun for this audit.
4. **`appendRegion` in the baseline was measured only in the slow state** (5/5 reps). Its fast value comes
   from the reference row covers -> coversPlus (same transition).
5. The cause of the 1/255 pixel noise on space views was not investigated: it is present on the untouched
   baseline and has the same size.
