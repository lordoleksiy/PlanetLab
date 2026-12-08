# PlanetLab

A fork of [Tiny Planet](https://github.com/StarKnightt/tiny-planet) by Prasenjit, with Prompt → Planet:
describe a change in plain words and a model reshapes the world.

A small round world you can walk and fly around in the browser, built in Three.js. It has a turquoise
sea and pale beaches, rolling grass hills that sway in the wind, a pine forest, a village of eleven
cottages around a cobbled square, a lighthouse on a rocky cape and a windmill that turns on its hill.
Clouds orbit overhead and cast shadows. Gravity pulls toward the centre, so you can walk all the way
round, over the poles and back to where you started.

The sun stays put while the planet turns under it, so one side is always at sunset. Walk toward the
terminator and the light warms to orange, the sky turns pink, and the cottage windows and street
lamps come on one by one. On the night side the lighthouse beam sweeps the sea.

Everything is made in code: the terrain, water, grass, trees, buildings, clouds, sky and sound. No
models, textures, fonts or audio were downloaded.

![Flying over the windmill and into the village square as the sun sets](media/tiny-planet.gif)

**Play it here: https://lordoleksiy.github.io/PlanetLab/**

You need a keyboard and a mouse. It was built and measured in Chrome on Windows with an RTX 4060.

## Controls

Click the title screen to start. The mouse is captured until you press Esc.

| Key | Action |
| --- | --- |
| W A S D / arrow keys | Walk |
| Mouse | Look |
| Shift | Run |
| Space | Jump (climb while flying) |
| C / Ctrl | Descend while flying |
| F | Toggle flying: rise above the clouds and look at the whole planet |
| M | Mute the ambient sound |
| Esc | Pause |

![The planet from space, with clouds orbiting over the sea and the village continent](media/from-space.jpg)

## Tech stack

- **Three.js 0.187** (WebGL2) with a hand-written post pass: HDR, MSAA, bloom, ACES tone mapping,
  colour grade, vignette and dither.
- **TypeScript** (strict) and **Vite**, with **pnpm**. `three` is the only runtime dependency.
- **One shadow-casting sun.** Its colour is worked out per pixel from the local sun height, so noon,
  sunset and night all exist on the planet at once.
- **Web Audio** for the ambient sound: wind, waves and birds synthesised in the browser.
- **Playwright and ffmpeg (NVENC)** for the tooling only: GPU screenshots and an offline, frame-by-frame
  1080p60 recording of the cinematic fly-in.

## Running it locally

```
git clone https://github.com/lordoleksiy/PlanetLab.git
cd PlanetLab
pnpm install
pnpm dev          # http://127.0.0.1:5173/
pnpm build        # type-check, then a production build into dist/
pnpm preview      # serve dist/
```

The build uses a relative base, so `dist/` works from any sub-path, including `/PlanetLab/` on
GitHub Pages. Pages is deployed by `.github/workflows/deploy.yml` on every push to `main`.

URL options: `?cinematic=1` plays the 20-second fly-in in real time, and `?debug=1` logs the GPU.

Two tool scripts drive the real build in headless Chromium:

```
node tools/shot.mjs --name test --view "0,40,190;0,0,0"   # stills into shots/
node tools/capture.mjs --stills 6                          # the fly-in to recordings/tiny-planet.mp4
```

Both need a hardware GPU. They print the WebGL renderer on every run and stop on a software
rasteriser or any shader error. `capture` also needs an ffmpeg build with NVENC on the `PATH`.

The planet itself is data: a `PlanetSpec` (`src/core/planetSpec.ts`) gives the seed, radius,
continents and where the village, windmill, lighthouse, forest and hills go. `DEFAULT_SPEC` is the
hand-made planet. In the browser console, `__tp.setPlanet({ ...__tp.defaultSpec(), seed: 42,
continents: { kind: 'random', count: 8, minRadius: 0.15, maxRadius: 0.5 } })` swaps the planet and
rebuilds the world. `node tools/planet-check.mjs --gpu` checks that the default planet is unchanged
and that rebuilding frees all GPU memory.

A spec can also carry a `climate` (temperature and moisture, each -1..1: snow line, dry and boggy
ground) and `regions`: local edits that raise, dig or flatten a patch of ground or repaint it as meadow,
forest, desert, snow, tundra, swamp or rock.

### Prompt → Planet

The **Reshape the world** button in the bottom-left corner (or Enter in the game) opens a box that takes plain-language changes: "a new frozen world of islands", "a snowy
mountain right here", "turn the hills into a desert", "make the whole planet hot and dry", "undo". The box
closes when you send; progress and the result show in a small note above the button, with Undo on it. The request, the current spec and where you stand go to a model, which
returns the next spec, and the world is rebuilt from it. Edits to the same world keep you where you
are. Undo (the button, Ctrl+Z or saying it) restores the previous spec without asking the model.

There are two ways to reach a model:

- **Your own OpenRouter key (works on GitHub Pages).** Press **Key**, paste an OpenRouter key
  (`sk-or-…`) and pick the model: Claude Haiku 5.5 (default) or GPT-6 Luna. The browser calls
  openrouter.ai directly (`src/prompt/openRouter.ts`); the key is kept in this tab's session storage,
  or in local storage if you tick "remember on this device", and is sent nowhere else. Give each player
  their own key with a spending limit. One change costs well under a cent (about $0.0008 with Haiku,
  $0.0003 with Luna, measured with `tools/model-eval.mjs`).
- **The dev server.** With no key set, `pnpm dev` sends the request to Claude through
  `server/planetAgent.ts`. That needs Anthropic API credentials in its environment: run
  `ant auth login`, or set `ANTHROPIC_API_KEY`.

![The village square at dusk, windows lit, the lighthouse behind](media/village-dusk.jpg)

## How it was built

It was built with **Claude Fable 5.2**, with **Claude Opus 5.5** subagents doing the parallel work.
Fable wrote the shared core (the planet shape, the lighting contract and the system loader) and a
brief for the builders. Six Opus subagents then built the terrain and ocean, the grass and forest,
the village, the sky and clouds, the player and sound, and the video capture, each checking its own
work with GPU screenshots. Fable reviewed the integrated game the same way and sent pieces back
until they looked right.

## Limitations

- **Browsers.** Tested only in Chrome on Windows. Firefox and Safari are untested.
- **No touch controls.** It needs a keyboard and mouse.
- **The video isn't in the repository.** Run `node tools/capture.mjs` to render your own.

## Licence

MIT. See [LICENSE](LICENSE).

<a href="https://buymeacoffee.com/prasenx"><img src="https://raw.githubusercontent.com/StarKnightt/StarKnightt/main/assets/support/bmc-button.png" alt="Buy me a coffee" height="40"></a>&nbsp;<a href="https://github.com/sponsors/StarKnightt"><img src="https://raw.githubusercontent.com/StarKnightt/StarKnightt/main/assets/support/github-sponsor.svg" alt="Sponsor on GitHub" height="40"></a>
