# Rebuild bench, phase 2

Phase 2 (`feature/world-phase2`) against the phase 0 baseline ([phase0-baseline.md](phase0-baseline.md)).
Same machine: RTX 3060 Laptop GPU (ANGLE D3D11), i7-12700H, headless Chromium through `tools/browser.mjs`.

Two runs:

1. the full bench, `node tools/rebuild-bench.mjs --reps 5` (every edit, reference rows, per-layer builds);
2. `node tools/rebuild-bench.mjs --quick --reps 5 --only raiseSmall,raiseLarge,removeRegion,modifyRegion`
   (2 min 16 s), because those four edits ran 5/5 in the machine's slow state in run 1 (every layer ~1.6x,
   as described in the baseline).

`apply` = `__tp.setPlanet` (generate + commit), median of 5. `fast` = the phase 0 median over its fast
reps. Rows marked `slow` had 3-4 of 5 reps in the slow state in run 1; for them `min` is the number to
compare (the baseline's `min` beside it).

| edit | kind | apply | phase 0 fast | change | commit | frame 1 (phase 0) | new programs (phase 0) | built | run |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
| raiseSmall | region | 2927 | 3201 | -9% | 33 | 70 (156) | 0 (7) | all | 2 |
| raiseLarge | region | 3145 | 3051 | +3% | 33 | 68 (162) | 0 (7) | all | 2 |
| flatten | region | min 3103 | min 2841 | slow 4/5 | 69 | 74 (175) | 0 (7) | all | 1 |
| biomeOnly | region | 2519 | 3170 | -21% | 31 | 56 (175) | 0 (7) | terrain, grass, forest | 1 |
| climateOnly | climate | 2427 | 3150 | -23% | 28 | 53 (208) | 0 (7) | terrain, grass, forest | 1 |
| appendRegion | region | 2845 | 2783 * | +2% | 17 | 61 (247) | 0 (6) | all | 1 |
| removeRegion | region | 2347 | 2726 | -14% | 18 | 52 (174) | 0 (6) | terrain, grass, forest | 2 |
| modifyRegion | region | 2831 | 2789 | +2% | 19 | 61 (160) | 0 (6) | all | 2 |
| cubeEdge | region | min 2953 | min 2956 | slow 4/5 | 69 | 71 (176) | 0 (7) | all | 1 |
| undo | region | 2680 | 2813 | -5% | 18 | 60 (159) | 0 (6) | all | 1 |
| seaLevel | full | 2735 | 2666 | +3% | 35 | 71 (164) | 0 (6) | all | 1 |
| seed | full | min 2885 | min 2741 | slow 3/5 | 69 | 72 (171) | 0 (6) | all | 1 |

\* the baseline's `appendRegion` reps were all slow; its fast number is the reference row covers ->
coversPlus (2 783 ms).

`built` = layers the edit generated; the others were carried from the live world. `all` = heightGrid,
terrain, ocean, villageLayout, grassPlacement, forestPlacement. Clouds and sky were re-created only when the
radius changed (never in the suite).

Cold, first covers planet on the page (after `__tp.idle`, the idle precompile): first frame **103 ms, 0
new programs** (phase 0: 2.40 s, 11 programs). In run 2's cold row, measured fast: 84 ms.

## Reading it

- **0 new programs on every edit** and the first frame after an edit is 52-76 ms (phase 0: 156-247 ms):
  the presenters keep their materials.
- **Climate and biome-only edits** keep the height grid, ocean and village: 2.43 s and 2.52 s against
  3.15 s and 3.17 s. `removeRegion` (its removed region was biome-only) is the same case: -14%.
- **Height edits** still rebuild every layer, as phase 2 intends; they are within ±3% of phase 0 except
  `raiseSmall` (-9%, mostly the shorter first frame). No edit kind regressed by more than 10%.
- The commit step itself is 17-35 ms fast (69-114 ms in the slow state).
- The reference rows of run 1 (against docs/incremental-edits.md) were all in the slow state (+43 to
  +72%) and say nothing about the code; they were not rerun.
