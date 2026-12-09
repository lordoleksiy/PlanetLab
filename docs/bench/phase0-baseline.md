# Rebuild baseline (phase 0)

The numbers every later phase is compared with (implementation plan, section 8). Produced by
`node tools/rebuild-bench.mjs` (5 reps) on the code of phase 0 step 1 (`b3edfdf`, `src/` output
bit-identical to `60ec38f`, checked by `tools/world-check.mjs`).

Machine: RTX 3060 Laptop GPU (ANGLE D3D11), i7-12700H, on mains power, Windows "Balanced" power plan,
headless Chromium through `tools/browser.mjs`.

## Read this first: the machine has a slow state

Reps are bimodal: about 2.6-3.2 s or about 4.9-5.5 s for the same edit, in runs of several reps. When a
rep is slow, every part (grid, terrain, grass, forest, village) is slow by the same ~1.6x, so it is the
CPU clock or the core the page runs on, not the code. A whole bench section can land in the slow state:
in one smoke run the reference rows were all +60%.

So:

- `min` (fastest rep) and `slow` (reps over 1.4 x min) are in every report. Compare medians only when
  `slow` is 0 or 1. Otherwise compare `min`, or rerun.
- Run benches plugged in, with the "High performance" power plan, nothing else heavy running.
- The phase gates (regress > 10%) need two runs that agree before a regression is believed.

## Edits (`tools/lib/edits.mjs`), ms

`apply` = `__tp.setPlanet` wall clock (median of 5). `fast apply` and the parts are medians over the fast
reps only. `frame 1` includes the shader programs re-created by the swap.

| edit | kind | apply | min | slow | fast apply | frame 1 | frame 2 | new programs | grid | terrain | ocean | village | grass | forest |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| raiseSmall | region | 3216 | 2916 | 1/5 | 3201 | 156 | 38 | 7 | 269 | 571 | 4 | 84 | 1275 | 882 |
| raiseLarge | region | 3051 | 2973 | 0/5 | 3051 | 162 | 38 | 7 | 259 | 573 | 4 | 78 | 1295 | 848 |
| flatten | region | 2951 | 2841 | 0/5 | 2951 | 175 | 38 | 7 | 258 | 559 | 4 | 84 | 1278 | 830 |
| biomeOnly | region | 3229 | 2985 | 1/5 | 3170 | 175 | 39 | 7 | 277 | 593 | 4 | 88 | 1238 | 867 |
| climateOnly | climate | 3375 | 2760 | 2/5 | 3150 | 208 | 39 | 7 | 340 | 571 | 7 | 150 | 2040 | 1329 |
| appendRegion | region | 5045 | 4975 | 5/5 * | - | 247 | 37 | 6 | 529 | 1127 | 7 | 156 | 1598 | 1593 |
| removeRegion | region | 2830 | 2604 | 2/5 | 2726 | 174 | 34 | 6 | 272 | 571 | 4 | 74 | 834 | 875 |
| modifyRegion | region | 2789 | 2581 | 0/5 | 2789 | 160 | 34 | 6 | 287 | 614 | 4 | 93 | 895 | 874 |
| cubeEdge | region | 3057 | 2956 | 0/5 | 3057 | 176 | 39 | 7 | 275 | 562 | 4 | 78 | 1275 | 840 |
| undo | region | 2882 | 2744 | 2/5 | 2813 | 159 | 36 | 6 | 292 | 667 | 4 | 80 | 896 | 967 |
| seaLevel | full | 3044 | 2628 | 2/5 | 2666 | 164 | 38 | 6 | 242 | 468 | 4 | 77 | 1124 | 722 |
| seed | full | 2839 | 2741 | 1/5 | 2826 | 171 | 38 | 6 | 245 | 505 | 4 | 80 | 1221 | 784 |

\* All five `appendRegion` reps ran in the slow state (the bench's `slow` count cannot see that: it is
relative to the fastest rep). The same transition (covers -> coversPlus) in the reference rows below,
measured fast: apply 2 783 ms, frame 1 174 ms.

`planet` (`new Planet`) is 0 ms, `heightTexture` 2-3 ms, `clouds` 1 ms, `sky` 2-4 ms in every row.

Cold, first covers planet on a fresh page (default -> covers): apply 2.85 s + first frame 2.40 s, 11 new
programs. Earlier runs: 3.0 s + 2.5-3.3 s.

## Against docs/incremental-edits.md

Reference rows, 5 reps, after one untimed warm-up pass:

| | now | research | |
|---|---:|---:|---:|
| setPlanet covers -> default | 2 765 | 3 270 | -15% |
| setPlanet covers -> coversPlus | 2 783 | 3 175 | -12% |
| default: grid / terrain / village / grass / forest | 239 / 537 / 76 / 1 170 / 754 | 283 / 590 / 99 / 1 313 / 842 | -16 / -9 / -23 / -11 / -10% |
| covers | 270 / 603 / 79 / 890 / 882 | 329 / 678 / 102 / 989 / 991 | -18 / -11 / -23 / -10 / -11% |
| coversPlus | 277 / 595 / 91 / 895 / 865 | 336 / 806 / 108 / 1 000 / 1 091 | -18 / -26 / -16 / -11 / -21% |

The big parts (grass, forest, terrain, `setPlanet`) are within ±15%, now about 10% faster than the
research run. The small parts (village ~80 ms, grid ~250 ms) are 16-23% faster. A second warm run
(3 reps) had 16 of 17 numbers within ±15% (`coversPlus` terrain -19%; the research number, 806 ms, is
itself the outlier of its row). Shares are unchanged: grass ≈ 40%, forest ≈ 27%, terrain ≈ 19%,
grid ≈ 9%, village ≈ 3%.

New programs per swap: 6-7 (research: 8; the count depends on which programs the previous world used).
