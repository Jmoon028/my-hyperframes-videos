# my-hyperframes-videos

[📲 Open & Install Mobile App](https://jmoon028.github.io/my-hyperframes-videos/app.html)
[💙 Support via GCash / Maya QR](https://jmoon028.github.io/my-hyperframes-videos/app.html)

Vertical (1080×1920) promo videos built with HyperFrames, published as GitHub
Releases. The studio page is `app.html`; the current cut is `out/video.mp4`.

## What is here

| File | Purpose |
| --- | --- |
| `app.html` | Studio: one prompt box, Generate / Extend, live run status, preview player, video history, QR support |
| `worker/index.js`, `wrangler.toml` | Public proxy: dispatch, run status, releases; holds the GitHub token |
| `index.html` | The HyperFrames composition that gets rendered |
| `.github/workflows/generate-video.yml` | Manual workflow: takes a prompt and starts the ML AI Code agent on this repo |
| `AGENTS.md` | Repo rules: local GSAP, 30s minimum, `out/post.txt`, `gh release create` |
| `scripts/` | `doctor.py` (toolchain check), `voiceover.py` (edge-tts), `media_helper.py` (Pexels B-roll + BGM mix) |
| `assets/vendor/` | Local GSAP build — no CDN |
| `out/` | Render output; `out/post.txt` holds the caption |

## Generate from the page

`app.html` asks for one thing: what the video should be, plus length, frame rate and
resolution. **✨ Generate Video** and **➕ Extend (3/3)** both go through the Worker in
`worker/`, which dispatches `.github/workflows/generate-video.yml` on `main` and then
watches the run; the player reloads `out/video.mp4` when it finishes.

Visitors never handle a token. The Worker holds the GitHub credential:

| What | Where |
| --- | --- |
| `GH_TOKEN` | Worker secret: fine-grained PAT, this repo only, **Actions: read and write** |
| `PRO_CODES` | Worker secret: comma-separated codes that unlock 60 fps and 1440×2560 |
| `PIPEDREAM_CLIENT_ID`, `PIPEDREAM_CLIENT_SECRET`, `PIPEDREAM_PROJECT_ID` | Worker secrets: the Pipedream OAuth client that mints Connect links for signed-in devices. Optional — without them logins still work, the session just reports `pipedream.status: "unconfigured"` |
| `MLAI_API_KEY` | Repository secret for the workflow |
| `MLAI_ROUTINE_ID` | Repository secret: an ML AI Code routine, trigger **API**, project this repo |

The routine receives the prompt, the render spec and the `AGENTS.md` contract and does the
work on its own computer: render at the chosen size with local GSAP and voiceover, write
`out/post.txt`, commit `out/video.mp4`, then `gh release create`.

### Deploy the proxy

```bash
npx wrangler kv namespace create RATE     # paste the id into wrangler.toml
npx wrangler secret put GH_TOKEN
npx wrangler secret put PRO_CODES
npx wrangler secret put PIPEDREAM_CLIENT_ID      # optional, for Connect links
npx wrangler secret put PIPEDREAM_CLIENT_SECRET
npx wrangler secret put PIPEDREAM_PROJECT_ID
npx wrangler deploy                      # copy the printed URL
```

Paste that URL into `var WORKER_URL` near the top of the script in `app.html`. While it is
empty, Generate says the proxy is missing and the Releases list reads `api.github.com`
directly.

Routes (CORS: `https://jmoon028.github.io`, `http://localhost:3000`):

| Route | Purpose |
| --- | --- |
| `POST /dispatch` | `{prompt, duration, fps, resolution, mode, proCode, jobId, aspectRatio, style}` → dispatches the workflow. Extends are capped at 3 per IP per 5-hour window; `Idempotency-Key` replays a dispatch instead of repeating it; `{dryRun: true, fps: 60, proCode}` checks a Pro code without spending anything |
| `POST /auth/session` | `{deviceId, deviceName?}` → a 30-day device session `{session:{token,…}, pro, quota, pipedream}`. Send the token as `Authorization: Bearer …`. `pipedream` is `{status: "linked", connectUrl, expiresAt}`, `{status: "unconfigured"}` or `{status: "unavailable"}` — never a client id or secret |
| `POST /auth/pipedream` | Bearer session → a fresh Pipedream Connect link for that device, minted with the Worker's client credentials (20 per IP per hour; `503` when the secrets are absent) |
| `GET /session` | Who the bearer token belongs to, its Pro entitlement and the caller's quota |
| `POST /auth/logout` | Drops the token; the redeemed code stays bound to the device |
| `POST /redeem-pro` | `{code}` with a bearer session → single-use, device-locked redemption. `409 code_already_redeemed` once another device holds the code |
| `POST /verify-pro` | `{code}` → `{valid}`; a boolean check that does not claim the code |
| `GET /status?after=<ms>` | Latest `workflow_dispatch` run plus the caller's extend quota |
| `GET /releases` | Public release list, cached two minutes |

Sessions and code claims live in the `PRO_KV` namespace (30-day sessions, codes permanent),
so a code redeemed on one phone keeps working there after a reload and is refused on any
other device.

## First render

```bash
python scripts/doctor.py
npx hyperframes lint
npx hyperframes render . --end 30 -q delivery -o out/video.mp4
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
