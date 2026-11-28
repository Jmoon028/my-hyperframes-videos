# HyperFrames Studio — plan

## Goal and users

A single-page studio (`app.html`) for one creator (Jmoon028) who builds vertical
1080×1920 promo videos with HyperFrames and delivers them through GitHub
Releases. "Working" means: open `app.html`, watch the rendered MP4, pick a niche
style and a duration, see the exact build/delivery command, and reach the video
history and the QR-only support sheet — all with keyboard and screen reader, zero
serious axe findings. The repo's support scripts and static files are valid and
consistent with the workflow `AGENTS.md` documents.

## Scope

In scope for this run (Phase 1):
- Audit + fixes: `.gitignore`, `manifest.json`, `sw.js`, `scripts/doctor.py`,
  `scripts/voiceover.py`, `scripts/media_helper.py`, `README.md`.
- `app.html`: native `<video src="out/video.mp4">`, four niche chips
  (Viral Facts, Finance, Gaming, Motivation), duration selector (30 s / 45 s /
  60 s, 30 s minimum), live render countdown, GitHub Releases history modal
  (`Jmoon028/my-hyperframes-videos`), QR-only GCash/Maya support modal.
- `AGENTS.md` with the four repository rules.
- `out/video.mp4` copied from `out/test-video.mp4`.

Out of scope: real rendering from the browser (rendering stays a CLI step),
server-side GitHub API proxying other than the public read endpoint, and
re-cutting `index.html`.

## Architecture

- **Static site, no bundler.** `app.html` ships its own CSS/JS so it opens from
  disk and from Pages. Reason: the repo is already plain HTML + `node_modules`
  tooling; no build step to break.
- **Design tokens** copied from `index.html` (`--bg`, `--surface`, `--ink`,
  `--muted`, `--accent` mint, `--accent-2` pink) so the studio and the promo
  share one look. System font stacks only — no blocked CDN font requests.
- **Video**: `out/video.mp4` (H.264/AAC, 1080×1920). Ours is not yet uploaded;
  the player falls back to an honest "not rendered yet" panel if the file 404s.
- **Releases history**: `fetch('https://api.github.com/repos/Jmoon028/my-hyperframes-videos/releases')`
  when online; on failure the modal says so and links to the releases page.
  No token is needed or embedded.
- **Support QR**: `assets/gcash-qr.png`, `assets/maya-qr.png` referenced by
  `<img>`; a missing image renders an explicit "QR not uploaded yet" note. No
  phone numbers, no fabricated payment codes.
- **Service worker**: cache-first for the shell, network fallback; cached URLs
  are prefetched during install.
- **Delivery**: `gh release create <tag> out/video.mp4 --title ... --notes-file out/post.txt`.

## Risks and assumptions

- The GCash/Maya QR images are not in the repo; the modals ship with a labelled
  empty state until the owner drops in the real QR PNGs.
- `out/video.mp4` may not exist yet; the player shows a clear empty state.
- GitHub's public API is rate-limited per IP; the modal handles the failure path.
- No credentials are committed; `gh` uses the ambient token.

## Phase 1: Audit and fix the repo surface, then ship the studio page

Goal: valid static files, fixed helper scripts, a working accessible studio.

- [x] `.gitignore` covers `node_modules/`, `.hyperframes/`, `.thumbnails/`, `assets/*.mp3`
- [x] `manifest.json` metadata valid, local icon (no external `heygen.com` icon)
- [x] `sw.js` caches a real shell list instead of an empty cache
- [x] `scripts/voiceover.py` and `scripts/media_helper.py` read argv correctly and hit the real Pexels API
- [x] `scripts/doctor.py` checks `edge_tts` the way it is imported
- [x] `app.html` complete valid HTML with all six features
- [x] `AGENTS.md` documents local GSAP, 30 s minimum, `out/post.txt`, `gh release create`
- [x] `out/video.mp4` present
- [x] axe-core: 0 serious/critical; keyboard-only pass of the main flow

Acceptance: `npx html-validate app.html` is clean, axe reports no serious or
critical issues, every control is reachable by Tab with a visible focus ring, the
releases and support modals trap focus and return it, and the page plays
`out/video.mp4` without horizontal scroll at 360 px.
