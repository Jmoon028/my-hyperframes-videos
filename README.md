# my-hyperframes-videos

[📲 Open & Install Mobile App](https://github.io)
[💙 Support via GCash / Maya QR](https://github.io)

Vertical (1080×1920) promo videos built with HyperFrames, published as GitHub
Releases. The studio page is `app.html`; the current cut is `out/video.mp4`.

## What is here

| File | Purpose |
| --- | --- |
| `app.html` | Studio: one prompt box, Generate button, live run status, preview player, video history, QR support |
| `index.html` | The HyperFrames composition that gets rendered |
| `.github/workflows/generate-video.yml` | Manual workflow: takes a prompt and starts the ML AI Code agent on this repo |
| `AGENTS.md` | Repo rules: local GSAP, 30s minimum, `out/post.txt`, `gh release create` |
| `scripts/` | `doctor.py` (toolchain check), `voiceover.py` (edge-tts), `media_helper.py` (Pexels B-roll + BGM mix) |
| `assets/vendor/` | Local GSAP build — no CDN |
| `out/` | Render output; `out/post.txt` holds the caption |

## Generate from the page

`app.html` asks for one thing: what the video should be. Press **✨ Generate Video**
and it dispatches `.github/workflows/generate-video.yml` on `main` with that prompt,
then watches the run and reloads `out/video.mp4` when it finishes.

Two repository secrets are needed (Settings → Secrets and variables → Actions):

| Secret | Value |
| --- | --- |
| `MLAI_API_KEY` | An ML AI Code API key (`mlai_sk_…`, Settings → API keys) |
| `MLAI_ROUTINE_ID` | The id of an ML AI Code routine, trigger **API**, project this repo |

The routine receives the prompt plus the `AGENTS.md` contract and does the work on its
own computer: render 1080×1920 at 30s or more with local GSAP and voiceover, write
`out/post.txt`, commit `out/video.mp4`, then `gh release create`.

The page itself needs a GitHub token with **Actions: read and write** and
**Contents: read** on this repo; it is pasted once in the page's Settings dialog and
kept in that browser's `localStorage` only.

## First render

```bash
python scripts/doctor.py
npx hyperframes lint
npx hyperframes render index.html --end 30 -q delivery -o out/video.mp4
```

Open `app.html` (or serve the folder) to play the render.

## Publish

```bash
printf 'Hook line\n\nContext.\n\n#shorts #hyperframes\n' > out/post.txt
gh release create "v$(date -u +%Y%m%d-%H%M)-viral-facts-30s" out/video.mp4 \
  --repo Jmoon028/my-hyperframes-videos \
  --title "Viral Facts · 30s" \
  --notes-file out/post.txt
```

`app.html` → **Releases** lists those releases live from the GitHub API.

## Support

The support sheet is QR only (`assets/gcash-qr.png`, `assets/maya-qr.png`) — no
phone numbers. Drop the two PNGs into `assets/` to fill the cards.

## Requirements

Node 20+ (HyperFrames CLI), Python 3.10+ with `pip install -r requirements.txt`,
`ffmpeg`, and an authenticated `gh`.
