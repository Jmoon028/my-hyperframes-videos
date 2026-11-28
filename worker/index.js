// Public proxy for app.html. Visitors never see a GitHub token or an API key:
// every write goes through this Worker, which holds GH_TOKEN as a secret.

const DEFAULTS = {
  REPO: "Jmoon028/my-hyperframes-videos",
  WORKFLOW: "generate-video.yml",
  REF: "main",
  GITHUB_API: "https://api.github.com",
  ALLOWED_ORIGINS: "https://jmoon028.github.io,https://github.io,http://localhost:3000",
};

const RESOLUTIONS = ["720p", "1080p", "1440p"];
const PRO_RESOLUTION = "1440p";
const DURATIONS = [30, 45, 60];
const FRAME_RATES = [30, 60];
const PRO_FRAME_RATE = 60;
const MODES = ["generate", "extend"];
// Visual modes (AGENTS.md "Visual modes"): the Worker only passes the choice on.
const STYLES = ["auto", "2d-motion", "3d-roblox", "3d-pixar"];
// Canvas shapes. The workflow turns these into data-width/data-height on index.html.
const ASPECT_RATIOS = ["9:16", "16:9", "1:1"];
const DEFAULT_ASPECT_RATIO = "9:16";
// A job id names the render, its last frame and the release tag, so it is restricted
// to what both a git tag and a file name accept.
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const GEN_LIMIT = 3;
const GEN_WINDOW_MS = 24 * 60 * 60 * 1000;
const EXTEND_LIMIT = 3;
const EXTEND_WINDOW_MS = 5 * 60 * 60 * 1000;
const PRO_TRY_LIMIT = 20;
const PRO_TRY_WINDOW_MS = 60 * 60 * 1000;
// 3D Pixar Art needs 5–6 stills per video, so the image budget is generous but finite.
const IMAGE_LIMIT = 30;
const IMAGE_WINDOW_MS = 60 * 60 * 1000;
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const IMAGE_PROMPT_MAX = 2000;
const IMAGE_STEPS = [1, 2, 3, 4, 5, 6, 7, 8];
const IMAGE_TIMEOUT_MS = 60000;

const IDEMPOTENCY_TTL_S = 600;
const RELEASES_TTL_S = 120;
const PROMPT_MAX = 2000;
const UPSTREAM_TIMEOUT_MS = 15000;
const RELEASES_PER_PAGE = 20;
const RUNS_PER_PAGE = 10;

// Used only when the RATE KV namespace is not bound (local `wrangler dev`, tests).
const memoryStore = new Map();

const cfg = (env) => ({
  repo: env.REPO || DEFAULTS.REPO,
  workflow: env.WORKFLOW || DEFAULTS.WORKFLOW,
  ref: env.REF || DEFAULTS.REF,
  api: (env.GITHUB_API || DEFAULTS.GITHUB_API).replace(/\/$/, ""),
  origins: String(env.ALLOWED_ORIGINS || DEFAULTS.ALLOWED_ORIGINS)
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean),
});

function json(body, status, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function fail(status, code, message, details, headers = {}) {
  return json({ error: { code, message, ...(details === undefined ? {} : { details }) } }, status, headers);
}

// The plan-limit answer app.html keys off: { error: "quota_exceeded", resetAt }.
function quotaExceeded(resetAt, headers = {}) {
  const waitSeconds = Math.max(60, Math.ceil((new Date(resetAt).getTime() - Date.now()) / 1000));
  return json({ error: "quota_exceeded", resetAt }, 429, {
    "retry-after": String(waitSeconds),
    "x-reset-at": resetAt,
    ...headers,
  });
}

function corsHeaders(request, { origins }) {
  const origin = request.headers.get("Origin") || "";
  if (!origin) return { allowed: true, headers: { vary: "Origin" } };
  if (!origins.includes(origin)) return { allowed: false, headers: {} };
  return {
    allowed: true,
    headers: {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Content-Type, Idempotency-Key",
      "access-control-max-age": "86400",
      "access-control-expose-headers": "X-Reset-At, Retry-After",
      vary: "Origin",
    },
  };
}

function clientIp(request) {
  const cf = request.headers.get("cf-connecting-ip");
  if (cf) return cf;
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return "unknown";
}

function requestId() {
  return crypto.randomUUID();
}

function log(event) {
  console.log(JSON.stringify(event));
}

// ---------------------------------------------------------------- KV helpers

async function kvGet(env, key) {
  if (!env.RATE) return memoryStore.get(key) ?? null;
  const value = await env.RATE.get(key);
  return value ?? null;
}

async function kvPut(env, key, value, expirationTtl) {
  if (!env.RATE) {
    memoryStore.set(key, value);
    return;
  }
  await env.RATE.put(key, typeof value === "string" ? value : JSON.stringify(value), expirationTtl ? { expirationTtl } : undefined);
}

async function kvDelete(env, key) {
  if (!env.RATE) {
    memoryStore.delete(key);
    return;
  }
  await env.RATE.delete(key);
}

async function readStamps(env, key) {
  const raw = await kvGet(env, key);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((at) => Number.isFinite(at)) : [];
  } catch {
    return [];
  }
}

async function writeStamps(env, key, stamps, ttlMs) {
  if (!stamps.length) {
    await kvDelete(env, key);
    return;
  }
  await kvPut(env, key, JSON.stringify(stamps), Math.ceil(ttlMs / 1000));
}

function windowState(stamps, now, limit, windowMs) {
  const live = stamps.filter((at) => at > now - windowMs && at <= now);
  const remaining = Math.max(0, limit - live.length);
  const resetAt = live.length ? new Date(Math.min(...live) + windowMs).toISOString() : null;
  return { live, remaining, resetAt };
}

async function readQuota(env, ip) {
  const now = Date.now();
  const gens = windowState(await readStamps(env, `gen:${ip}`), now, GEN_LIMIT, GEN_WINDOW_MS);
  const exts = windowState(await readStamps(env, `ext:${ip}`), now, EXTEND_LIMIT, EXTEND_WINDOW_MS);
  return {
    generations: { limit: GEN_LIMIT, remaining: gens.remaining, resetAt: gens.resetAt, windowHours: GEN_WINDOW_MS / 3600000 },
    extends: { limit: EXTEND_LIMIT, remaining: exts.remaining, resetAt: exts.resetAt, windowHours: EXTEND_WINDOW_MS / 3600000 },
  };
}

function bucketFor(mode) {
  return mode === "extend"
    ? { key: "ext", limit: EXTEND_LIMIT, windowMs: EXTEND_WINDOW_MS }
    : { key: "gen", limit: GEN_LIMIT, windowMs: GEN_WINDOW_MS };
}

async function claimSlot(env, ip, mode) {
  const bucket = bucketFor(mode);
  const key = `${bucket.key}:${ip}`;
  const now = Date.now();
  const state = windowState(await readStamps(env, key), now, bucket.limit, bucket.windowMs);
  if (state.remaining <= 0) return { ok: false, resetAt: state.resetAt };
  await writeStamps(env, key, [...state.live, now], bucket.windowMs);
  return { ok: true, stamp: now };
}

async function releaseSlot(env, ip, mode, stamp) {
  const bucket = bucketFor(mode);
  const key = `${bucket.key}:${ip}`;
  await writeStamps(env, key, (await readStamps(env, key)).filter((at) => at !== stamp), bucket.windowMs);
}

// ---------------------------------------------------------------- validation

const FIELD_TYPES = {
  prompt: "string",
  duration: "number",
  fps: "number",
  resolution: "string",
  mode: "string",
  style: "string",
  aspectRatio: "string",
  jobId: "string",
  extendFrom: "string",
  proCode: "string",
  dryRun: "boolean",
};

// Every dispatch gets its own job id, so two people rendering at the same moment
// never write the same file, the same last frame or the same release tag.
function newJobId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function readJobId(raw, label) {
  if (raw === undefined) return { value: "" };
  if (typeof raw !== "string") return { error: fail(400, `invalid_${label}`, `Send ${label} as a string.`) };
  const value = raw.trim();
  if (!value) return { value: "" };
  if (!JOB_ID_PATTERN.test(value)) {
    return { error: fail(400, `invalid_${label}`, `${label} may only use letters, digits, _ and - (64 characters at most).`) };
  }
  return { value };
}

function readBody(body) {
  const unknown = Object.keys(body).filter((key) => !(key in FIELD_TYPES));
  if (unknown.length) {
    return { error: fail(400, "unknown_field", `Unknown field(s): ${unknown.join(", ")}.`, { fields: unknown }) };
  }
  const dryRun = body.dryRun === true;
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!dryRun && !prompt) return { error: fail(400, "invalid_prompt", "Describe the video you want to make.") };
  if (prompt.length > PROMPT_MAX) {
    return { error: fail(400, "invalid_prompt", `Keep the prompt to ${PROMPT_MAX} characters or fewer.`, { max: PROMPT_MAX }) };
  }
  const duration = body.duration === undefined ? 30 : body.duration;
  if (!DURATIONS.includes(duration)) {
    return { error: fail(400, "invalid_duration", "Duration must be 30, 45 or 60 seconds.", { allowed: DURATIONS }) };
  }
  const fps = body.fps === undefined ? 30 : body.fps;
  if (!FRAME_RATES.includes(fps)) {
    return { error: fail(400, "invalid_fps", "Frame rate must be 30 or 60.", { allowed: FRAME_RATES }) };
  }
  const resolution = body.resolution === undefined ? "1080p" : body.resolution;
  if (!RESOLUTIONS.includes(resolution)) {
    return { error: fail(400, "invalid_resolution", "Resolution must be 720p, 1080p or 1440p.", { allowed: RESOLUTIONS }) };
  }
  const mode = body.mode === undefined ? "generate" : body.mode;
  if (!MODES.includes(mode)) {
    return { error: fail(400, "invalid_mode", 'Mode must be "generate" or "extend".', { allowed: MODES }) };
  }
  const style = body.style === undefined ? "auto" : body.style;
  if (!STYLES.includes(style)) {
    return { error: fail(400, "invalid_style", "Visual mode must be auto, 2d-motion, 3d-roblox or 3d-pixar.", { allowed: STYLES }) };
  }
  const aspectRatio = body.aspectRatio === undefined ? DEFAULT_ASPECT_RATIO : body.aspectRatio;
  if (!ASPECT_RATIOS.includes(aspectRatio)) {
    return { error: fail(400, "invalid_aspect_ratio", 'Aspect ratio must be "9:16", "16:9" or "1:1".', { allowed: ASPECT_RATIOS }) };
  }
  const jobId = readJobId(body.jobId, "jobId");
  if (jobId.error) return { error: jobId.error };
  const extendFrom = readJobId(body.extendFrom, "extendFrom");
  if (extendFrom.error) return { error: extendFrom.error };
  const proCode = typeof body.proCode === "string" ? body.proCode.trim() : "";
  if (proCode.length > 200) return { error: fail(400, "invalid_pro_code", "That code is not valid.") };
  return {
    value: {
      prompt,
      duration,
      fps,
      resolution,
      mode,
      style,
      aspectRatio,
      // A caller that sends no job id still gets a unique video: the Worker mints one.
      jobId: jobId.value || newJobId(),
      extendFrom: extendFrom.value,
      proCode,
      dryRun,
    },
  };
}

function proCodes(env) {
  return String(env.PRO_CODES || "")
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean);
}

function isValidProCode(code, env) {
  return Boolean(code) && proCodes(env).includes(code);
}

// ------------------------------------------------------------------ upstream

function githubHeaders(env) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "HyperFrames-Studio",
  };
  if (env.GH_TOKEN) headers.Authorization = `Bearer ${env.GH_TOKEN}`;
  return headers;
}

async function github(env, path, init = {}) {
  const url = `${cfg(env).api}${path}`;
  try {
    return await fetch(url, {
      ...init,
      headers: { ...githubHeaders(env), ...(init.headers || {}) },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (err) {
    return { networkError: err.message || "network failure" };
  }
}

// ------------------------------------------------------------------- routes

async function handleVerifyPro(request, env) {
  const reqId = requestId();
  const ip = clientIp(request);

  let body;
  try {
    body = await request.json();
  } catch {
    return fail(400, "invalid_json", "The request body must be JSON.");
  }
  const code = body && typeof body.code === "string" ? body.code.trim() : "";
  if (!code) return fail(400, "invalid_code", "Send the code you were given.");
  if (code.length > 200) return fail(400, "invalid_code", "That code is not valid.");

  const attempts = windowState(await readStamps(env, `pro:${ip}`), Date.now(), PRO_TRY_LIMIT, PRO_TRY_WINDOW_MS);
  if (attempts.remaining <= 0) return quotaExceeded(attempts.resetAt);

  const valid = isValidProCode(code, env);
  if (!valid) await writeStamps(env, `pro:${ip}`, [...attempts.live, Date.now()], PRO_TRY_WINDOW_MS);
  log({ evt: "verify_pro", reqId, valid });
  return json({ valid }, 200);
}

async function handleDispatch(request, env) {
  const reqId = requestId();
  const config = cfg(env);
  const ip = clientIp(request);

  let body;
  try {
    body = await request.json();
  } catch {
    log({ evt: "dispatch.rejected", reqId, reason: "invalid_json" });
    return fail(400, "invalid_json", "The request body must be JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(400, "invalid_json", "The request body must be a JSON object.");
  }

  const parsed = readBody(body);
  if (parsed.error) {
    log({ evt: "dispatch.rejected", reqId, reason: "validation" });
    return parsed.error;
  }
  const value = parsed.value;

  const pro = isValidProCode(value.proCode, env);
  const wantsPro = value.fps === PRO_FRAME_RATE || value.resolution === PRO_RESOLUTION;
  if (wantsPro && !pro) {
    log({ evt: "dispatch.rejected", reqId, reason: "pro" });
    return fail(
      403,
      value.proCode ? "invalid_pro_code" : "pro_required",
      value.proCode ? "That Pro code is not valid." : "60 fps and 1440p need a Pro code. Unlock Pro to continue."
    );
  }

  if (value.dryRun) return json({ ok: true, pro, quota: await readQuota(env, ip) }, 200);

  const idemKey = request.headers.get("Idempotency-Key");
  const idemStore = idemKey ? `idem:${ip}:${idemKey}` : null;
  if (idemStore) {
    const cached = await kvGet(env, idemStore);
    if (cached) {
      log({ evt: "dispatch.replayed", reqId });
      try {
        return json(JSON.parse(cached), 200);
      } catch {
        /* fall through to a fresh dispatch */
      }
    }
  }

  let claim = null;
  if (!pro) {
    claim = await claimSlot(env, ip, value.mode);
    if (!claim.ok) {
      log({ evt: "dispatch.quota_exceeded", reqId, mode: value.mode });
      return quotaExceeded(claim.resetAt);
    }
  }

  const response = await github(env, `/repos/${config.repo}/actions/workflows/${config.workflow}/dispatches`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ref: config.ref,
      inputs: {
        prompt: value.prompt,
        duration: String(value.duration),
        fps: String(value.fps),
        resolution: value.resolution,
        mode: value.mode,
        style: value.style,
        aspectRatio: value.aspectRatio,
        jobId: value.jobId,
        extendFrom: value.extendFrom,
      },
    }),
  });

  if (response.networkError) {
    if (claim) await releaseSlot(env, ip, value.mode, claim.stamp);
    log({ evt: "dispatch.upstream_error", reqId, reason: "network" });
    return fail(502, "upstream_unreachable", "GitHub Actions could not be reached. Try again in a moment.");
  }

  if (!response.ok) {
    if (claim) await releaseSlot(env, ip, value.mode, claim.stamp);
    const detail = (await response.text()).slice(0, 300);
    log({ evt: "dispatch.upstream_error", reqId, status: response.status });
    // GitHub's 4xx means this request was unacceptable; keep it so the caller sees why.
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    return fail(status, "dispatch_rejected", `GitHub rejected the dispatch (${response.status}).`, detail);
  }

  const quota = await readQuota(env, ip);
  const payload = {
    ok: true,
    requestId: reqId,
    jobId: value.jobId,
    mode: value.mode,
    duration: value.duration,
    fps: value.fps,
    resolution: value.resolution,
    style: value.style,
    aspectRatio: value.aspectRatio,
    extendFrom: value.extendFrom,
    pro,
    dispatchedAt: new Date().toISOString(),
    quota,
  };
  if (idemStore) await kvPut(env, idemStore, JSON.stringify(payload), IDEMPOTENCY_TTL_S);
  log({
    evt: "dispatch.ok",
    reqId,
    jobId: value.jobId,
    mode: value.mode,
    style: value.style,
    aspectRatio: value.aspectRatio,
    fps: value.fps,
    resolution: value.resolution,
    pro,
  });
  return json(payload, 200);
}

function parseAfter(raw) {
  if (!raw) return 0;
  const asNumber = Number(raw);
  if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
  const asDate = Date.parse(raw);
  return Number.isFinite(asDate) ? asDate : 0;
}

function runSummary(run) {
  return {
    id: run.id,
    runNumber: run.run_number,
    status: run.status,
    conclusion: run.conclusion,
    event: run.event,
    createdAt: run.created_at,
    startedAt: run.run_started_at,
    updatedAt: run.updated_at,
    htmlUrl: run.html_url,
    headBranch: run.head_branch,
  };
}

async function handleStatus(request, env) {
  const config = cfg(env);
  const url = new URL(request.url);
  const after = parseAfter(url.searchParams.get("after"));
  const ip = clientIp(request);

  const response = await github(
    env,
    `/repos/${config.repo}/actions/workflows/${config.workflow}/runs?event=workflow_dispatch&per_page=${RUNS_PER_PAGE}`
  );
  const quota = await readQuota(env, ip);

  if (response.networkError) return fail(502, "upstream_unreachable", "GitHub Actions could not be reached.");
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    return fail(502, "upstream_error", `GitHub answered ${response.status} for the run list.`, detail);
  }

  const data = await response.json();
  const runs = (data.workflow_runs || []).filter((run) => {
    if (!after) return true;
    return new Date(run.created_at).getTime() >= after - 120000;
  });
  const latest = runs[0] || null;
  return json({ run: latest ? runSummary(latest) : null, quota }, 200);
}

function releaseSummary(rel) {
  return {
    tagName: rel.tag_name,
    name: rel.name || rel.tag_name,
    body: rel.body || "",
    publishedAt: rel.published_at,
    htmlUrl: rel.html_url,
    prerelease: Boolean(rel.prerelease),
    assets: (rel.assets || []).map((asset) => ({
      name: asset.name,
      size: asset.size,
      downloadUrl: asset.browser_download_url,
    })),
  };
}

async function handleReleases(request, env) {
  const config = cfg(env);
  const cacheKey = `releases:${config.repo}`;
  const cached = await kvGet(env, cacheKey);
  if (cached) {
    try {
      return json({ releases: JSON.parse(cached), cached: true }, 200);
    } catch {
      /* ignore a corrupt entry and refetch */
    }
  }

  const response = await github(env, `/repos/${config.repo}/releases?per_page=${RELEASES_PER_PAGE}`);
  if (response.networkError) return fail(502, "upstream_unreachable", "GitHub Releases could not be reached.");
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    return fail(502, "upstream_error", `GitHub answered ${response.status} for releases.`, detail);
  }

  const releases = (await response.json()).map(releaseSummary);
  await kvPut(env, cacheKey, JSON.stringify(releases), RELEASES_TTL_S);
  return json({ releases, cached: false }, 200);
}

// 3D Pixar Art stills: one PNG per call from Cloudflare Workers AI (flux-1-schnell).
// The `AI` binding comes from `[ai] binding = "AI"` in wrangler.toml, so there is no API key.
async function handleGenerateImage(request, env) {
  const reqId = requestId();
  const ip = clientIp(request);

  let body;
  try {
    body = await request.json();
  } catch {
    return fail(400, "invalid_json", "The request body must be JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(400, "invalid_json", "The request body must be a JSON object.");
  }
  const unknown = Object.keys(body).filter((key) => key !== "prompt" && key !== "steps");
  if (unknown.length) {
    return fail(400, "unknown_field", `Unknown field(s): ${unknown.join(", ")}.`, { fields: unknown });
  }
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return fail(400, "invalid_prompt", "Describe the image you want.");
  if (prompt.length > IMAGE_PROMPT_MAX) {
    return fail(400, "invalid_prompt", `Keep the prompt to ${IMAGE_PROMPT_MAX} characters or fewer.`, { max: IMAGE_PROMPT_MAX });
  }
  const steps = body.steps === undefined ? 4 : body.steps;
  if (!IMAGE_STEPS.includes(steps)) {
    return fail(400, "invalid_steps", "steps must be a whole number from 1 to 8.", { allowed: IMAGE_STEPS });
  }

  if (!env.AI || typeof env.AI.run !== "function") {
    log({ evt: "image.unavailable", reqId });
    return fail(503, "ai_unavailable", "Image generation is not configured: deploy the Worker with the AI binding.");
  }

  const key = `img:${ip}`;
  const state = windowState(await readStamps(env, key), Date.now(), IMAGE_LIMIT, IMAGE_WINDOW_MS);
  if (state.remaining <= 0) {
    log({ evt: "image.quota_exceeded", reqId });
    return quotaExceeded(state.resetAt);
  }
  const stamp = Date.now();
  await writeStamps(env, key, [...state.live, stamp], IMAGE_WINDOW_MS);

  const release = async () => {
    await writeStamps(env, key, (await readStamps(env, key)).filter((at) => at !== stamp), IMAGE_WINDOW_MS);
  };

  let result;
  let timer;
  try {
    result = await Promise.race([
      env.AI.run(IMAGE_MODEL, { prompt, steps }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("image timeout")), IMAGE_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    await release();
    log({ evt: "image.error", reqId, message: err.message });
    return fail(502, "image_failed", "The image model did not answer. Try again in a moment.");
  } finally {
    clearTimeout(timer);
  }

  const base64 = result && typeof result.image === "string" ? result.image : "";
  if (!base64) {
    await release();
    log({ evt: "image.error", reqId, message: "no image in model response" });
    return fail(502, "image_failed", "The image model returned no image.");
  }

  log({ evt: "image.ok", reqId, steps, bytes: base64.length });
  return json({ model: IMAGE_MODEL, prompt, steps, mediaType: "image/png", image: `data:image/png;base64,${base64}` }, 200);
}

// ------------------------------------------------------------------- worker

const ROUTES = {
  "/dispatch": "POST",
  "/verify-pro": "POST",
  "/generate-image": "POST",
  "/status": "GET",
  "/releases": "GET",
};

export default {
  async fetch(request, env) {
    const config = cfg(env);
    const cors = corsHeaders(request, config);
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const started = Date.now();

    if (!cors.allowed) return fail(403, "origin_not_allowed", "This origin is not allowed to use the studio proxy.");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors.headers });

    const route = `${request.method} ${path}`;
    let response;
    try {
      if (route === "POST /dispatch") response = await handleDispatch(request, env);
      else if (route === "POST /generate-image") response = await handleGenerateImage(request, env);
      else if (route === "POST /verify-pro") response = await handleVerifyPro(request, env);
      else if (route === "GET /status") response = await handleStatus(request, env);
      else if (route === "GET /releases") response = await handleReleases(request, env);
      else if (ROUTES[path]) response = fail(405, "method_not_allowed", `${path} only accepts ${ROUTES[path]}.`);
      else response = fail(404, "not_found", "Unknown route. Use /dispatch, /generate-image, /verify-pro, /status or /releases.");
    } catch (err) {
      log({ evt: "worker.error", route, message: err.message });
      response = fail(500, "internal_error", "The studio proxy failed. Try again.");
    }

    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(cors.headers)) headers.set(name, value);
    log({ evt: "request", route, status: response.status, ms: Date.now() - started });
    return new Response(response.body, { status: response.status, headers });
  },
};
