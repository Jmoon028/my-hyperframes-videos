// Public proxy for app.html. Visitors never see a GitHub token or an API key:
// every write goes through this Worker, which holds GH_TOKEN as a secret.

const DEFAULTS = {
  REPO: "Jmoon028/my-hyperframes-videos",
  WORKFLOW: "generate-video.yml",
  REF: "main",
  GITHUB_API: "https://api.github.com",
  ALLOWED_ORIGINS: "https://jmoon028.github.io,http://localhost:3000",
};

const RESOLUTIONS = ["1080x1920", "1440x2560"];
const PRO_RESOLUTION = "1440x2560";
const DURATIONS = [30, 45, 60];
const FRAME_RATES = [30, 60];
const PRO_FRAME_RATE = 60;
const MODES = ["new", "extend"];

const EXTEND_LIMIT = 3;
const EXTEND_WINDOW_MS = 5 * 60 * 60 * 1000;
const IDEMPOTENCY_TTL_S = 600;
const RELEASES_TTL_S = 120;
const PROMPT_MAX = 2000;
const UPSTREAM_TIMEOUT_MS = 15000;
const RELEASES_PER_PAGE = 20;
const RUNS_PER_PAGE = 10;

// Used only when the RATE KV namespace is not bound (local `wrangler dev`, tests).
// On a deployed Worker the KV binding is what makes the window survive isolates.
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

function corsHeaders(request, { origins }) {
  const origin = request.headers.get("Origin") || "";
  if (!origin) return { allowed: true, headers: { vary: "Origin", "access-control-expose-headers": "X-Extend-Remaining" } };
  if (!origins.includes(origin)) return { allowed: false, headers: {} };
  return {
    allowed: true,
    headers: {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Content-Type, Idempotency-Key",
      "access-control-max-age": "86400",
      "access-control-expose-headers": "X-Extend-Remaining",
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

async function kvGet(env, key, type) {
  if (!env.RATE) return memoryStore.get(key) ?? null;
  const value = await env.RATE.get(key, type);
  return value ?? null;
}

async function kvPut(env, key, value, expirationTtl) {
  if (!env.RATE) {
    memoryStore.set(key, value);
    return;
  }
  await env.RATE.put(
    key,
    typeof value === "string" ? value : JSON.stringify(value),
    expirationTtl ? { expirationTtl } : undefined
  );
}

async function kvDelete(env, key) {
  if (!env.RATE) {
    memoryStore.delete(key);
    return;
  }
  await env.RATE.delete(key);
}

// ------------------------------------------------------------ extend window

function windowState(stamps, now) {
  const live = stamps.filter((at) => Number.isFinite(at) && at > now - EXTEND_WINDOW_MS && at <= now);
  const remaining = Math.max(0, EXTEND_LIMIT - live.length);
  const resetAt = live.length ? new Date(Math.min(...live) + EXTEND_WINDOW_MS).toISOString() : null;
  return { live, remaining, resetAt };
}

async function readExtendLog(env, ip) {
  const raw = await kvGet(env, `extend:${ip}`);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function extendQuota(env, ip) {
  const { remaining, resetAt } = windowState(await readExtendLog(env, ip), Date.now());
  return { limit: EXTEND_LIMIT, remaining, resetAt, windowHours: EXTEND_WINDOW_MS / 3600000 };
}

async function claimExtend(env, ip) {
  const now = Date.now();
  const logEntries = await readExtendLog(env, ip);
  const { live, remaining, resetAt } = windowState(logEntries, now);
  if (remaining <= 0) return { ok: false, resetAt };
  const next = [...live, now];
  await kvPut(env, `extend:${ip}`, JSON.stringify(next), Math.ceil(EXTEND_WINDOW_MS / 1000));
  return { ok: true, stamp: now, quota: await extendQuota(env, ip) };
}

async function releaseExtend(env, ip, stamp) {
  const logEntries = await readExtendLog(env, ip);
  const next = logEntries.filter((at) => at !== stamp);
  if (next.length) await kvPut(env, `extend:${ip}`, JSON.stringify(next), Math.ceil(EXTEND_WINDOW_MS / 1000));
  else await kvDelete(env, `extend:${ip}`);
}

// ---------------------------------------------------------------- validation

const FIELD_TYPES = {
  prompt: "string",
  duration: "number",
  fps: "number",
  resolution: "string",
  mode: "string",
  proCode: "string",
  dryRun: "boolean",
};

function readBody(body) {
  const unknown = Object.keys(body).filter((key) => !(key in FIELD_TYPES));
  if (unknown.length) {
    return { error: fail(400, "unknown_field", `Unknown field(s): ${unknown.join(", ")}.`, { fields: unknown }) };
  }
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const optionalPrompt = body.dryRun === true;
  if (!optionalPrompt && !prompt) return { error: fail(400, "invalid_prompt", "Describe the video you want to make.") };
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
  const resolution = body.resolution === undefined ? "1080x1920" : body.resolution;
  if (!RESOLUTIONS.includes(resolution)) {
    return { error: fail(400, "invalid_resolution", "Resolution must be 1080x1920 or 1440x2560.", { allowed: RESOLUTIONS }) };
  }
  const mode = body.mode === undefined ? "new" : body.mode;
  if (!MODES.includes(mode)) {
    return { error: fail(400, "invalid_mode", 'Mode must be "new" or "extend".', { allowed: MODES }) };
  }
  const proCode = typeof body.proCode === "string" ? body.proCode.trim() : "";
  if (proCode.length > 200) return { error: fail(400, "invalid_pro_code", "That code is not valid.") };
  const dryRun = body.dryRun === true;
  return { value: { prompt, duration, fps, resolution, mode, proCode, dryRun } };
}

function proCodes(env) {
  return String(env.PRO_CODES || "")
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean);
}

function checkPro(value, env) {
  const wantsPro = value.fps === PRO_FRAME_RATE || value.resolution === PRO_RESOLUTION;
  if (!wantsPro) return { pro: false };
  const codes = proCodes(env);
  if (!codes.length) return { error: fail(403, "pro_unavailable", "Pro rendering is not set up on this Worker yet.") };
  if (!value.proCode) {
    return {
      error: fail(403, "pro_required", "60 fps and 1440x2560 need a Pro code. Support the studio with a GCash or Maya QR to get one."),
    };
  }
  if (!codes.includes(value.proCode)) {
    return { error: fail(403, "invalid_pro_code", "That Pro code is not valid.") };
  }
  return { pro: true };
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

async function handleDispatch(request, env, context) {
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

  const pro = checkPro(value, env);
  if (pro.error) {
    log({ evt: "dispatch.rejected", reqId, reason: "pro" });
    return pro.error;
  }

  if (value.dryRun) {
    return json({ ok: true, pro: pro.pro, quota: await extendQuota(env, ip) }, 200);
  }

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
  if (value.mode === "extend") {
    claim = await claimExtend(env, ip);
    if (!claim.ok) {
      log({ evt: "dispatch.rate_limited", reqId });
      return fail(
        429,
        "rate_limited",
        `You have used all ${EXTEND_LIMIT} extends in the last ${EXTEND_WINDOW_MS / 3600000} hours.`,
        { limit: EXTEND_LIMIT, remaining: 0, resetAt: claim.resetAt },
        { "retry-after": String(Math.max(60, Math.ceil((new Date(claim.resetAt).getTime() - Date.now()) / 1000))) }
      );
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
      },
    }),
  });

  if (response.networkError) {
    if (claim) await releaseExtend(env, ip, claim.stamp);
    log({ evt: "dispatch.upstream_error", reqId, reason: "network" });
    return fail(502, "upstream_unreachable", "GitHub Actions could not be reached. Try again in a moment.");
  }

  if (!response.ok) {
    if (claim) await releaseExtend(env, ip, claim.stamp);
    const detail = (await response.text()).slice(0, 300);
    log({ evt: "dispatch.upstream_error", reqId, status: response.status });
    // GitHub's 4xx means this request was unacceptable; keep that status so the
    // caller sees why. Anything else (5xx, abuse limits) is a bad gateway.
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    return fail(status, "dispatch_rejected", `GitHub rejected the dispatch (${response.status}).`, detail);
  }

  const quota = await extendQuota(env, ip);
  const payload = {
    ok: true,
    requestId: reqId,
    mode: value.mode,
    duration: value.duration,
    fps: value.fps,
    resolution: value.resolution,
    pro: pro.pro,
    dispatchedAt: new Date().toISOString(),
    quota,
  };
  if (idemStore) await kvPut(env, idemStore, JSON.stringify(payload), IDEMPOTENCY_TTL_S);
  log({ evt: "dispatch.ok", reqId, mode: value.mode, fps: value.fps, resolution: value.resolution, pro: pro.pro });
  return json(payload, 200, { "x-extend-remaining": String(quota.remaining) });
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

  const quota = await extendQuota(env, ip);

  if (response.networkError) {
    return fail(502, "upstream_unreachable", "GitHub Actions could not be reached.", undefined);
  }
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
  if (response.networkError) {
    return fail(502, "upstream_unreachable", "GitHub Releases could not be reached.");
  }
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    return fail(502, "upstream_error", `GitHub answered ${response.status} for releases.`, detail);
  }

  const releases = (await response.json()).map(releaseSummary);
  await kvPut(env, cacheKey, JSON.stringify(releases), RELEASES_TTL_S);
  return json({ releases, cached: false }, 200);
}

// ------------------------------------------------------------------- worker

export default {
  async fetch(request, env, ctx) {
    const config = cfg(env);
    const cors = corsHeaders(request, config);
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const started = Date.now();

    if (!cors.allowed) {
      return fail(403, "origin_not_allowed", "This origin is not allowed to use the studio proxy.");
    }

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors.headers });

    const route = `${request.method} ${path}`;
    let response;
    try {
      if (route === "POST /dispatch") response = await handleDispatch(request, env, ctx);
      else if (route === "GET /status") response = await handleStatus(request, env);
      else if (route === "GET /releases") response = await handleReleases(request, env);
      else if (path === "/dispatch" || path === "/status" || path === "/releases") {
        response = fail(405, "method_not_allowed", `${path} only accepts ${path === "/dispatch" ? "POST" : "GET"}.`);
      } else {
        response = fail(404, "not_found", "Unknown route. Use /dispatch, /status or /releases.");
      }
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
