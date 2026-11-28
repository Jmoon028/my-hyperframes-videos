# HyperFrames Composition Project

This folder is a [HyperFrames](https://hyperframes.heygen.com) video: HTML, CSS and seekable
animations (GSAP by default) that the `hyperframes` CLI previews in the browser and renders to
MP4.

## Repository rules (non-negotiable)

These four are specific to this repo and outrank the general guidance below.

1. **GSAP and Three.js come from the local copies.** Load `assets/vendor/gsap.min.js`, and
   for the 3D modes `assets/vendor/three.min.js` (Three.js r149, UMD global `THREE`), never a
   CDN (`cdn.jsdelivr.net`, `unpkg.com`, `cdnjs.cloudflare.com`). The render sandbox has no
   network for third-party hosts, so a CDN link produces an unanimated video, silently.
   `node scripts/doctor.py` fails when either local file is missing.
2. **Every video runs at least 30 seconds.** A composition's `data-duration` (or its timeline
   sum) is ≥ 30s. Durations we ship: 30s, 45s, 60s. Shorter cuts are drafts in `out/` and are
   never released.
3. **Every release carries social copy in `out/post.txt`** — hook line, two to four sentences,
   three hashtags — passed with `--notes-file out/post.txt`.
4. **Delivery is `gh release create`** on `Jmoon028/my-hyperframes-videos`, never a loose MP4.
   Every dispatched run carries its own `jobId`, so its files and its release are its own —
   never reuse another job's names:

```bash
npx hyperframes render index.html --end 30 -q delivery -o out/anim8reel-<jobId>.mp4
gh release create "job-<jobId>" out/anim8reel-<jobId>.mp4 \
  --repo Jmoon028/my-hyperframes-videos \
  --title "<Niche> · <aspect>-<duration>s" \
  --notes-file out/post.txt
```

   Refresh `out/video.mp4` as a copy of the newest render so the studio keeps a stable
   latest cut, but publish and commit under `anim8reel-<jobId>.mp4`.

`app.html` reads that release list for its video history, so tag, title and asset name are
part of the product. Never commit `node_modules/`, `.hyperframes/`, `.thumbnails/` or
`assets/*.mp3`.

## Skills — read these first

**Invoke the relevant skill before writing or modifying compositions.** Skills encode framework-specific patterns (e.g., `window.__timelines` registration, `data-*` attribute semantics, shader-compatible CSS rules) that generic web docs don't cover, so compositions written without them break.

**Doing anything with HyperFrames?** Start at `/hyperframes`. Make any video by asking for it; the `/hyperframes` skill carries the contract and the references (each kind of film, story, motion, look, sound, review, captions, overlays). Read it first, especially when there's no project context to orient you.

- `/hyperframes` — read first for any request to make, edit, animate or render a video, motion graphic, captions or overlays. Holds the render contract and the work loop.
- `/hyperframes-cli` — the CLI by job: scaffold, check, look at frames, edit the timeline, preview, render, publish, project history.
- `/hyperframes-registry` — ready-made blocks and components installed as editable source. Search it before hand-building any named visual.
- `/media-use` — get or make any media (music, sound effects, images, voiceover, avatar and generated video, transcripts, cutouts, colour grades) and mix placed audio.
- `/reverse-any-video` — rebuild any video file as an editable HyperFrames project and check it against the original frame by frame (HyperFrames Pro).
- `/style-sampling` — make a new episode on your topic in one of five proven styles (HyperFrames Pro).
- `/figma` — bring a Figma design, frame, logo or brand into a video.
- `/slideshow` — a presentation or pitch deck. Output is a navigable deck, not a rendered MP4.
- `/remotion-to-hyperframes` — bring existing video code or footage into HyperFrames (Remotion first; also Motion Canvas, Lottie, Three.js, canvas, or renders from other tools) and verify it frame by frame against the original.

**Changing how real footage or images look or reveal?** Load `/media-use` and read its `references/media-treatments.md` before editing, even when the request only says dark, flat, boring, retro, private, or “make the reveal cooler.” It governs how footage is treated, never whether media may be used. Use canonical media treatments and seek-safe motion; do not improvise equivalent CSS/SVG filters or overlays.

> **Tailwind v4 projects** (`hyperframes init --tailwind`): see `hyperframes-cli/references/init-and-scaffold.md` (Tailwind).

> Follow the loaded skill’s launcher instructions for every CLI command below.
>
> **Using a HyperFrames plugin?** Load skills from that installed bundle and follow
> its `hyperframes/references/plugin-installation.md` execution rules. The person updates
> the plugin through its plugin manager; the standalone commands below do not apply.
>
> **Standalone skill missing or stale?** Installing and updating skills is the person's step:
> tell them which skill is missing or stale, and do not run the install yourself. For the user:
> `npx hyperframes skills update <name>` installs/refreshes that skill, and bare
> `npx hyperframes skills update` refreshes the core set plus everything already installed —
> neither pulls the full set. Newly installed skills load in a new agent session.

## Commands

```bash
npm run dev          # human-operated foreground preview (blocks until stopped)
npx hyperframes preview --background  # agent-safe persistent Studio preview
npx hyperframes preview --status      # verify the persistent preview is listening
npx hyperframes preview --stop        # stop it when review is finished
npm run check        # lint + runtime + layout + motion + contrast (one command)
npx hyperframes snapshot --at 1,3,5  # PNG frames at those seconds, to look at before rendering
npm run render       # render to MP4
npm run publish      # publish and get a shareable link
npx hyperframes lint --verbose  # include info-level findings
npx hyperframes lint --json     # machine-readable output for CI
npx hyperframes docs <topic> # reference docs in terminal
```

> **Agents must use `npx hyperframes preview --background` for Studio handoff.** Do not rely
> on a shell/tool `run_in_background` wrapper around `npm run dev`: that foreground process
> remains owned by the invoking session and can disappear while the browser stays open,
> leaving refreshes at `ERR_CONNECTION_TIMED_OUT`. Verify with `preview --status`. The desktop
> app can't edit the project while this preview runs, so `npx hyperframes open` stops it first.
> If you hand the project to the app another way, run `preview --stop` before you do. Otherwise keep it
> alive through review, and stop it explicitly with `preview --stop` afterward.

> **Back from the desktop app.** Once this project was opened in the HyperFrames desktop app, run `npx hyperframes catch-up` before your next change here: it lists what the person asked Framey in the app and which files changed since.

> **Pinned CLI version.** These scripts pin an exact `hyperframes@X.Y.Z` so this project re-renders identically over time. Weeks later that pin lags fixes shipped since. With standalone skills, run the installed launcher with `--cli-version latest upgrade --project . --check` to see the delta. Repeat without `--check` to rewrite the pins. Plugin workflows keep their bundled CLI.

## Documentation

**For quick reference**, use the local CLI docs command (no network required):

```bash
npx hyperframes docs <topic>
```

Topics: `data-attributes`, `gsap`, `compositions`, `rendering`, `examples`, `troubleshooting`

**For full documentation**, discover pages via the machine-readable index — do NOT guess URLs:

```
https://hyperframes.heygen.com/llms.txt
```

## Project Structure

- `index.html` — main composition (root timeline)
- `compositions/` — sub-compositions referenced via `data-composition-src`
- `meta.json` — project metadata (id, name)
- `transcript.json` — whisper word-level transcript (if generated)

## Linting — ALWAYS RUN AFTER CHANGES

After creating or editing any `.html` composition, **always** run the full check before considering the task complete:

```bash
npm run check
```

Fix all errors before presenting the result. Warnings should be reviewed before rendering.

Then look at what you changed: `npx hyperframes snapshot --at <seconds>` (or `--range START,END`, `--composition <id>`) at the moments you edited, and read the frames before you reply. A passing check does not show how it looks.

## Visual modes — the `style` input

`app.html` sends `style` to `worker/index.js`, which forwards it to `generate-video.yml` as a
dispatch input. Every composition follows the rules above; the mode only changes the visuals.

- `auto` — the agent picks what fits the prompt. Default.
- `2d-motion` — HTML/CSS kinetic type, shapes, gradients and GSAP. The house look of this repo.
- `3d-roblox` — real-time WebGL with `assets/vendor/three.min.js` (regular `<script>`, global
  `THREE`, no CDN, no `import`). One `THREE.Scene` per scene with a `PerspectiveCamera`,
  a directional key light plus ambient fill, `renderer.shadowMap.enabled = true` and a
  shadow-receiving ground. Characters are blocky `BoxGeometry` head/torso/limbs built from
  articulated `THREE.Group` shoulder and hip joints: each limb hangs from a pivot group placed
  at its joint, so rotating the pivot swings the whole arm or leg. Walking swings opposite arm
  and leg in the same phase and is driven by the timeline clock (a GSAP tween or a
  `renderer.setAnimationLoop` gated on the composition clock), never `Date.now()` or
  `Math.random()`. Time the walk, cuts and camera moves off `assets/narration_words.json`
  (word-level `{word, start, end}` timings written by `scripts/voiceover.py`); when the file is
  absent, use fixed beat timings. Call `renderer.render(scene, camera)` from a GSAP ticker or
  `onUpdate` so a seek reproduces the exact frame, and keep the whole scene inside a `.clip`
  element with `data-start` like any other scene.
- `3d-pixar` — 5–6 custom 3D Pixar-style scene stills produced *before* rendering by the
  Worker's `POST /generate-image` (`@cf/black-forest-labs/flux-1-schnell` through the `AI`
  binding in `wrangler.toml`), saved as `assets/pixar/scene-1.png` … `scene-6.png` and
  committed with the render, then animated in HTML with smooth camera pushes, pans, parallax
  and depth-of-field blur over the stills, timed to `assets/narration_words.json`. Never call
  the network at render time: the stills are already local files.

Both 3D modes cost ₱0: `three.min.js` is bundled in this repo and the Pixar stills come from
our own Worker's `env.AI`, not a paid API.

## Key Rules

1. Every timed element needs `data-start` and a duration. `data-start` is what marks it as timed; `data-track-index` is an optional Studio display lane the render never reads
2. Give timed visual elements `class="clip"`. The framework keys visibility off `data-start`, not the class, but the shared `.clip` CSS is what gives a scene its full-frame box, and `lint` warns without it
3. Register one paused root timeline per composition on `window.__timelines`:
   ```js
   window.__timelines = window.__timelines || {};
   window.__timelines["composition-id"] = gsap.timeline({ paused: true });
   ```
   Scene timelines manually added to this root must not be paused. A paused
   child does not advance when the root is seeked. The runtime activates
   registered composition siblings, not arbitrary nested scene timelines.
4. A video with sound keeps it on the `<video>` (`data-has-audio="true"`, no `muted`). Use a separate `<audio>` for music, voiceover, replacement audio, J/L cuts, or audio detached in Studio. Silent footage and b-roll: `muted`.
5. Sub-compositions use `data-composition-src="compositions/file.html"` to reference other HTML files
6. Only deterministic logic — no `Date.now()`, no `Math.random()`, no network fetches
7. Resolution and aspect ratio come from the dispatch inputs. The pixel canvas is
   `data-width` × `data-height` on `index.html`: `720p` = 720/1280, `1080p` = 1080/1920,
   `1440p` = 1440/2560 along the long edge. Shape follows `aspectRatio` — `9:16` is
   portrait (1080x1920), `16:9` is landscape (1920x1080), `1:1` is square (1080x1080), and
   Pro `1440p` gives 1440x2560, 2560x1440 or 1440x1440. Set both attributes before
   rendering; a portrait composition rendered on a landscape canvas (or the reverse) is a
   broken release. `1440p` and 60 fps are Pro: the Worker only dispatches them with a valid
   `PRO_CODES` value
8. After every render extract the last frame for that job and commit it:
   ```bash
   ffmpeg -y -sseof -0.1 -i out/anim8reel-<jobId>.mp4 -frames:v 1 out/last_frame-<jobId>.png
   ```
   The job's `last_frame-<jobId>.png` is what `app.html` plays and what an extend starts from.
9. Continuations (`mode=extend`) never start over and never touch another job's files. Start
   from the source job's `out/anim8reel-<extendFrom>.mp4` and
   `out/last_frame-<extendFrom>.png`, render the new scenes at the same size, frame rate and
   codec, then stitch with the FFmpeg concat demuxer into this job's own render:
   ```bash
   printf "file '%s'\nfile '%s'\n" "$PWD/out/part-a.mp4" "$PWD/out/part-b.mp4" > out/concat.txt
   ffmpeg -y -f concat -safe 0 -i out/concat.txt -c copy out/anim8reel-<jobId>.mp4
   ```
   Check the joined length with
   `ffprobe -v error -show_entries format=duration -of csv=p=0 out/anim8reel-<jobId>.mp4`
   before publishing.
10. 3D runs follow the visual-mode rules: `assets/vendor/three.min.js` only for `3d-roblox`,
    `assets/pixar/scene-*.png` fetched once from our Worker's `POST /generate-image` before the
    render for `3d-pixar`, and animation timed to `assets/narration_words.json` when it exists.
