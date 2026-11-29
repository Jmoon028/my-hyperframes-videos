# Security policy — Anim8Reel

Anim8Reel is a static studio page (`app.html`, served from `https://jmoon028.github.io`) in front
of one Cloudflare Worker (`hyperframes-studio`, `worker/index.js`) that holds every credential,
plus a GitHub Actions workflow that renders the videos. Nothing secret ever reaches the browser.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through GitHub:
**Security** tab of `Jmoon028/my-hyperframes-videos` → **Report a vulnerability** (private
advisory), or email the maintainer listed on the GitHub profile.

Include the affected URL or route (for example `POST /redeem-pro`), what an attacker gains,
and the smallest set of steps that reproduces it. We aim to acknowledge within 3 business days
and to ship a fix or a documented mitigation within 30 days. Please do not run destructive tests
against the live Worker (no bulk redemption attempts, no load floods) and do not exfiltrate other
users' data.

## Trust boundaries

| Boundary | Component | Holds | Never holds |
|---|---|---|---|
| Public, untrusted | `app.html`, `manifest.json`, `sw.js` | Public repo coordinates, the visitor's own device id, history and Pro state in `localStorage` (`app.html:1457-1477`, `app.html:1694-1715`) | Any token, API key or Pro list |
| Public API edge | Worker routes in `worker/index.js` | `GH_TOKEN`, `PRO_CODES`, `PIPEDREAM_CLIENT_ID` / `PIPEDREAM_CLIENT_SECRET` / `PIPEDREAM_PROJECT_ID`, read only from `env` (`worker/index.js:325`, `worker/index.js:445`) | Client-supplied identity |
| Durable state | KV namespace `PRO_KV` | `sess:<token>`, `device:<deviceId>`, `procode:<code>`, `pro-device:<deviceId>`, quota and rate-limit counters | Plaintext passwords or payment data |
| Build/render | `.github/workflows/generate-video.yml` | `secrets.MLAI_API_KEY`, `secrets.MLAI_ROUTINE_ID`, injected as step env only | Visitor data |
| Local only | Vault, `.pro-codes.local`, `.hyperframes/`, `.wrangler/`, `.dev.vars` | The live Pro-code set and Worker credentials | Anything committed |

All Worker requests are origin-checked against the `ALLOWED_ORIGINS` allow-list before routing
(`worker/index.js:104-119`, enforced at `worker/index.js:1131`); an unknown origin gets
`403 origin_not_allowed`. Unknown routes get `404`, a wrong verb gets `405`.

### `app.html` (public, untrusted)

The page is public source. It talks to the Worker over `fetch` and to the GitHub REST API only for
public release listings (`app.html:2655`), both read-only and unauthenticated. Session tokens it
receives are kept in `localStorage` for this device only; treat them as bearer credentials. Do not
add a GitHub token, a Pro code, a client secret or a Worker URL that bypasses the proxy to this file.

### `worker/index.js` and `PRO_KV`

- Secrets come from `env` only. `GH_TOKEN` is attached to upstream GitHub calls
  (`worker/index.js:439-447`) and never echoed in a response; every failure path returns the fixed
  message "The studio proxy failed. Try again." (`worker/index.js:1155-1157`).
- Sessions: `POST /auth/session` mints a 24-byte `crypto.getRandomValues` token
  (`worker/index.js:337-341`) bound to a validated `deviceId`, stored as `sess:<token>` with a
  30-day expiry. `readSession` re-validates the token shape and the device id on every read
  (`worker/index.js:359-370`).
- Pro codes are single-use and device-locked: the first device to redeem claims `procode:<code>`
  and gets `pro-device:<deviceId>` (`worker/index.js:395-411`); a code claimed by another device is
  refused (`worker/index.js:431-433`). Redeeming and per-device Pro calls require a valid session
  (`worker/index.js:553`, `worker/index.js:587`, `worker/index.js:796`).
- Abuse controls live in `PRO_KV`: per-IP generation windows, per-IP and per-device redemption
  limits, and per-IP caps on sessions, image generation and Pipedream linking. Keep them when
  changing the routes.
- `POST /dispatch` validates the whole body (duration, fps, resolution, aspect, jobId, mode)
  before anything reaches GitHub, and Pro-only values (`1440p`, 60 fps) are gated behind a Pro
  entitlement.

### `.github/workflows/generate-video.yml`

Secrets are referenced as `${{ secrets.NAME }}` and consumed as step-level environment
(`.github/workflows/generate-video.yml:106-107`, `.github/workflows/generate-video.yml:185-186`).
Never echo them, never write them to an artifact, and keep the `permissions:` block at the least
privilege the job needs. Dispatch inputs are untrusted strings: they are validated and quoted
before they reach the shell.

### Local files and the Vault

These are gitignored and must stay that way (`.gitignore:2`, `.gitignore:3`, `.gitignore:14`):

- `.pro-codes.local` — the current live Pro-code set (20 codes, `chmod 600`). It exists
  because a Worker secret cannot be read back; it is the operator's only copy.
- `.hyperframes/`, `.thumbnails/`, `.wrangler/` — render state, preview snapshots and local
  Wrangler cache (which can contain account ids).
- `.venv/`, `node_modules/`, `__pycache__/`, logs.

Real values belong in the ML AI Code Vault (as `*` environment variables) and on the Worker
(`npx wrangler secret put NAME`), never in `wrangler.toml`: it is committed and holds only public
`[vars]`. `tests/studio.test.mjs:193` fails the build if a live Pro code ever appears there again.

## Rotation and invalidation of the Pro codes committed on 2026-11-28

Four Pro codes — `PRO-8492`, `PRO-1937`, `PRO-5504`, `PRO-7721` — were committed to the `#   PRO_CODES`
comment in `wrangler.toml` in commit `db9346b` and were publicly readable in that repository.
They are **invalidated**, not deleted from history:

1. The `PRO_CODES` Worker secret was replaced with an unrelated set of 20 codes via
   `npx wrangler secret put PRO_CODES`, so the four values are no longer in the accepted list.
2. `wrangler.toml` was scrubbed in commit `b462d0d`; the comment now reads
   `#   PRO_CODES  comma-separated Pro codes — never commit the real ones`.
3. `tests/studio.test.mjs:193` ("the Worker config never carries live Pro codes") reproduces the
   mistake in CI: it fails if a `PRO-####` literal reappears in `wrangler.toml`.
4. Verified live on 2026-11-28 against `POST /verify-pro` on the production Worker — all four
   answer `{"valid":false}`.

**Git history was deliberately not rewritten.** The strings remain in the published commits
`db9346b`..`b462d0d^`. Because the codes are dead on the server and the set actually sold is
different, the residue grants nothing; a force-push would rewrite published history and break
every clone for no security gain. If history is ever rewritten for another reason, drop those
strings at the same time.

If you receive a code someone reports as leaked or shared: rotate `PRO_CODES` on the Worker with a
fresh set, save the new set to `.pro-codes.local`, and treat every previously issued code as
unusable. Rotation is a secret change, not a code change — no deploy is required.
