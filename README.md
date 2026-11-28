# my-hyperframes-videos

[📲 Open & Install Mobile App](https://github.io)
[💙 Support via GCash / Maya QR](https://github.io)

Vertical (1080×1920) promo videos built with HyperFrames, published as GitHub
Releases. The studio page is `app.html`; the current cut is `out/video.mp4`.

## What is here

| File | Purpose |
| --- | --- |
| `app.html` | Studio: preview player, niche style + duration picker, render countdown, video history, QR support |
| `index.html` | The HyperFrames composition that gets rendered |
| `AGENTS.md` | Repo rules: local GSAP, 30s minimum, `out/post.txt`, `gh release create` |
| `scripts/` | `doctor.py` (toolchain check), `voiceover.py` (edge-tts), `media_helper.py` (Pexels B-roll + BGM mix) |
| `assets/vendor/` | Local GSAP build — no CDN |
| `out/` | Render output; `out/post.txt` holds the caption |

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

`app.html` → **Video history** lists those releases live from the GitHub API.

## Support

The support sheet is QR only (`assets/gcash-qr.png`, `assets/maya-qr.png`) — no
phone numbers. Drop the two PNGs into `assets/` to fill the cards.

## Requirements

Node 20+ (HyperFrames CLI), Python 3.10+ with `pip install -r requirements.txt`,
`ffmpeg`, and an authenticated `gh`.
