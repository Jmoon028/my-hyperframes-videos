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

// Device sessions (POST /auth/session): a token per device, kept in PRO_KV.
const SESSION_TTL_S = 30 * 24 * 60 * 60;
const SESSION_LIMIT = 12;
const SESSION_WINDOW_MS = 60 * 60 * 1000;
const REDEEM_IP_LIMIT = 10;
const REDEEM_WINDOW_MS = 60 * 60 * 1000;
const REDEEM_DEVICE_LIMIT = 6;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const CODE_PATTERN = /^PRO-[A-Z0-9](?:[A-Z0-9-]{2,20})$/;
const SESSION_TOKEN_PATTERN = /^[a-f0-9]{32,64}$/;

// Pipedream login integration. The Worker authenticates to Pipedream with its own
// OAuth client (client id + secret) and only ever hands the page a Connect link.
// Both credentials are Worker secrets (PIPEDREAM_CLIENT_ID, PIPEDREAM_CLIENT_SECRET,
// PIPEDREAM_PROJECT_ID); none of them is read by app.html.
const PIPEDREAM_API_DEFAULT = "https://api.pipedream.com";
const PIPEDREAM_TIMEOUT_MS = 8000;
const PIPEDREAM_LINK_TTL_S = 3600;
const PIPEDREAM_LINK_LIMIT = 20;
const PIPEDREAM_LINK_WINDOW_MS = 60 * 60 * 1000;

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
      "access-control-allow-headers": "Content-Type, Idempotency-Key, Authorization",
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

// Pro sessions and code claims live in PRO_KV; the free-rate windows live in RATE.
// PRO_KV is optional so `wrangler dev` and the tests can run with one namespace.
const kvNamespace = (env) => env.PRO_KV || env.RATE || null;

async function kvGet(env, key) {
  const ns = kvNamespace(env);
  if (!ns) return memoryStore.get(key) ?? null;
  const value = await ns.get(key);
  return value ?? null;
}

async function kvPut(env, key, value, expirationTtl) {
  const ns = kvNamespace(env);
  if (!ns) {
    memoryStore.set(key, value);
    return;
  }
  await ns.put(key, typeof value === "string" ? value : JSON.stringify(value), expirationTtl ? { expirationTtl } : undefined);
}

async function kvDelete(env, key) {
  const ns = kvNamespace(env);
  if (!ns) {
    memoryStore.delete(key);
    return;
  }
  await ns.delete(key);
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
  deviceId: "string",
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
  const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
  if (deviceId && !DEVICE_ID_PATTERN.test(deviceId)) {
    return { error: fail(400, "invalid_device", "Send a device id of 8 to 64 letters, digits, _ or -.") };
  }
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
      deviceId,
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

// ------------------------------------------------- sessions and Pro claims

function newSessionToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bearerToken(request) {
  const raw = (request.headers.get("Authorization") || "").trim();
  const match = /^Bearer\s+([A-Za-z0-9_-]+)$/.exec(raw);
  return match ? match[1] : "";
}

function publicSession(session) {
  return {
    token: session.token,
    deviceId: session.deviceId,
    deviceName: session.deviceName,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
  };
}

async function readSession(env, token) {
  if (!SESSION_TOKEN_PATTERN.test(token || "")) return null;
  const raw = await kvGet(env, `sess:${token}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.deviceId !== "string" || !DEVICE_ID_PATTERN.test(parsed.deviceId)) return null;
    return { ...parsed, token };
  } catch {
    return null;
  }
}

async function readEntitlement(env, deviceId) {
  if (!deviceId) return null;
  const raw = await kvGet(env, `pro-device:${deviceId}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.code === "string" ? parsed : null;
  } catch {
    return null;
  }
}

async function readCodeClaim(env, code) {
  const raw = await kvGet(env, `procode:${code}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.deviceId === "string" ? parsed : null;
  } catch {
    return null;
  }
}

// A code is single-use: the first device to redeem it owns it for good. KV has
// no compare-and-swap, so the claim is read then written once; the window is
// small and a second device is rejected on every later call.
async function claimCode(env, code, session) {
  const claimedAt = new Date().toISOString();
  const claim = {
    code,
    deviceId: session.deviceId,
    deviceName: session.deviceName || "this device",
    sessionId: session.token.slice(0, 8),
    claimedAt,
  };
  await kvPut(env, `procode:${code}`, JSON.stringify(claim));
  const entitlement = { code, claimedAt, active: true, deviceId: session.deviceId };
  await kvPut(env, `pro-device:${session.deviceId}`, JSON.stringify(entitlement));
  return { claim, entitlement };
}

// Dispatch accepts a Pro code or a session that already redeemed one. A code
// redeemed by another device is refused, which is what keeps it single-use.
async function resolvePro(request, env, proCode, requestDeviceId) {
  const session = await readSession(env, bearerToken(request));
  // Without a session the page still names its device, so a code it already
  // redeemed keeps working after a sign-out; an unknown device matches no claim.
  const deviceId = session
    ? session.deviceId
    : DEVICE_ID_PATTERN.test(requestDeviceId || "")
      ? requestDeviceId
      : "";
  if (deviceId) {
    const entitlement = await readEntitlement(env, deviceId);
    if (entitlement) return { pro: true, via: "session", session, deviceId, code: entitlement.code };
  }
  if (!proCode) return { pro: false, session, deviceId, code: "" };
  if (!isValidProCode(proCode, env)) return { pro: false, session, deviceId, code: proCode, invalidCode: true };
  const claim = await readCodeClaim(env, proCode);
  if (claim && claim.deviceId !== deviceId) {
    return { pro: false, session, deviceId, code: proCode, foreignClaim: claim };
  }
  return { pro: true, via: "code", session, deviceId, code: proCode };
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

// Read the JSON body of an auth request: an object, or 400.
async function readJsonBody(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return { error: fail(400, "invalid_json", "The request body must be JSON.") };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: fail(400, "invalid_json", "The request body must be a JSON object.") };
  }
  return { body };
}

function proResponse(entitlement) {
  if (!entitlement) return { active: false, code: "", claimedAt: null };
  return { active: true, code: entitlement.code, claimedAt: entitlement.claimedAt || null };
}

// POST /auth/session — the studio's login: a device signs in with a stable id
// and gets a token it sends as `Authorization: Bearer` from then on.
async function handleCreateSession(request, env) {
  const reqId = requestId();
  const ip = clientIp(request);
  const { body, error } = await readJsonBody(request);
  if (error) return error;

  const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    return fail(400, "invalid_device", "Send a device id of 8 to 64 letters, digits, _ or -.");
  }
  const deviceName = typeof body.deviceName === "string" ? body.deviceName.trim().slice(0, 60) : "";

  const created = windowState(await readStamps(env, `sess:${ip}`), Date.now(), SESSION_LIMIT, SESSION_WINDOW_MS);
  if (created.remaining <= 0) return quotaExceeded(created.resetAt);

  // One live session per device: a reload keeps the same token instead of piling up.
  const stored = await kvGet(env, `device:${deviceId}`);
  const reusable = SESSION_TOKEN_PATTERN.test(stored || "") ? await readSession(env, stored) : null;
  const token = reusable ? reusable.token : newSessionToken();
  const now = Date.now();
  const session = {
    token,
    deviceId,
    deviceName: deviceName || (reusable && reusable.deviceName) || "",
    createdAt: new Date(now).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_S * 1000).toISOString(),
  };
  await kvPut(env, `sess:${token}`, JSON.stringify(session), SESSION_TTL_S);
  await kvPut(env, `device:${deviceId}`, token, SESSION_TTL_S);
  if (!reusable) await writeStamps(env, `sess:${ip}`, [...created.live, now], SESSION_WINDOW_MS);

  const entitlement = await readEntitlement(env, deviceId);
  const pipedream = await linkPipedream(env, session, { reqId });
  log({ evt: "session.ok", reqId, fresh: Boolean(reusable) === false, pro: Boolean(entitlement) });
  return json(
    { session: publicSession(session), pro: proResponse(entitlement), pipedream, quota: await readQuota(env, ip) },
    200,
    { "cache-control": "no-store" }
  );
}

// GET /session — who this token belongs to, and whether it carries Pro.
async function handleSession(request, env) {
  const session = await readSession(env, bearerToken(request));
  if (!session) return fail(401, "session_required", "Sign in on this device to continue.");
  const entitlement = await readEntitlement(env, session.deviceId);
  return json(
    {
      session: publicSession(session),
      pro: proResponse(entitlement),
      pipedream: await pipedreamState(env, session),
      quota: await readQuota(env, clientIp(request)),
    },
    200,
    { "cache-control": "no-store" }
  );
}

// POST /auth/logout — drops the token. The code stays bound to the device, so
// signing in again on the same phone restores Pro without spending it twice.
async function handleLogout(request, env) {
  const token = bearerToken(request);
  const session = await readSession(env, token);
  if (session) {
    await kvDelete(env, `sess:${session.token}`);
    const stored = await kvGet(env, `device:${session.deviceId}`);
    if (stored === session.token) await kvDelete(env, `device:${session.deviceId}`);
  }
  log({ evt: "session.logout", reqId: requestId(), hadSession: Boolean(session) });
  return json({ ok: true }, 200, { "cache-control": "no-store" });
}

// POST /redeem-pro — single-use, device-locked redemption of a PRO- code.
async function handleRedeemPro(request, env) {
  const reqId = requestId();
  const ip = clientIp(request);
  const session = await readSession(env, bearerToken(request));
  if (!session) {
    return fail(401, "session_required", "Sign in on this device before redeeming a Pro code.");
  }
  const { body, error } = await readJsonBody(request);
  if (error) return error;

  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  if (!CODE_PATTERN.test(code)) {
    return fail(400, "invalid_code", "That is not a Pro code. Codes look like PRO-1234.");
  }
  const deviceId = typeof body.deviceId === "string" && body.deviceId.trim() ? body.deviceId.trim() : session.deviceId;
  if (deviceId !== session.deviceId) {
    return fail(403, "device_mismatch", "That session belongs to another device.");
  }

  const ipAttempts = windowState(await readStamps(env, `pro:${ip}`), Date.now(), PRO_TRY_LIMIT, PRO_TRY_WINDOW_MS);
  if (ipAttempts.remaining <= 0) return quotaExceeded(ipAttempts.resetAt);
  const deviceAttempts = windowState(await readStamps(env, `redeem:${deviceId}`), Date.now(), REDEEM_DEVICE_LIMIT, REDEEM_WINDOW_MS);
  if (deviceAttempts.remaining <= 0) return quotaExceeded(deviceAttempts.resetAt);

  const stampFailure = async () => {
    const now = Date.now();
    await writeStamps(env, `pro:${ip}`, [...ipAttempts.live, now], PRO_TRY_WINDOW_MS);
    await writeStamps(env, `redeem:${deviceId}`, [...deviceAttempts.live, now], REDEEM_WINDOW_MS);
  };

  if (!isValidProCode(code, env)) {
    await stampFailure();
    log({ evt: "redeem.rejected", reqId, reason: "unknown_code" });
    return fail(400, "invalid_code", "That Pro code is not one of ours.");
  }

  const claim = await readCodeClaim(env, code);
  if (claim && claim.deviceId !== deviceId) {
    await stampFailure();
    log({ evt: "redeem.rejected", reqId, reason: "claimed_elsewhere" });
    return fail(409, "code_already_redeemed", "That Pro code was already activated on another device.", {
      claimedAt: claim.claimedAt,
    });
  }

  const entitlement = claim ? (await readEntitlement(env, deviceId)) || claim : (await claimCode(env, code, session)).entitlement;
  log({ evt: "redeem.ok", reqId, alreadyRedeemed: Boolean(claim) });
  return json(
    {
      ok: true,
      valid: true,
      alreadyRedeemed: Boolean(claim),
      pro: proResponse(entitlement),
      session: publicSession(session),
      quota: await readQuota(env, ip),
    },
    200,
    { "cache-control": "no-store" }
  );
}

// ------------------------------------------------------- Pipedream (login side)

function pipedreamConfig(env) {
  const clientId = String(env.PIPEDREAM_CLIENT_ID || "").trim();
  const clientSecret = String(env.PIPEDREAM_CLIENT_SECRET || "").trim();
  const projectId = String(env.PIPEDREAM_PROJECT_ID || "").trim();
  return {
    configured: Boolean(clientId && clientSecret && projectId),
    clientId,
    clientSecret,
    projectId,
    api: String(env.PIPEDREAM_API || PIPEDREAM_API_DEFAULT).replace(/\/+$/, ""),
    environment: env.PIPEDREAM_ENVIRONMENT === "development" ? "development" : "production",
    // Only real browser origins: Pipedream checks the page that calls its API.
    origins: cfg(env).origins.filter((origin) => /^https?:\/\/[^/]+$/.test(origin) && origin !== "https://github.io"),
  };
}

async function pipedreamRequest(url, init) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(PIPEDREAM_TIMEOUT_MS) });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { ok: res.ok, status: res.status, body };
  } catch (err) {
    return { ok: false, status: 0, body: null, reason: err && err.name === "TimeoutError" ? "timeout" : "network" };
  }
}

// Client-credentials exchange. The access token lives in KV until shortly before
// Pipedream's 1-hour expiry, so a busy Worker does not re-authenticate per login.
async function pipedreamAccessToken(env, pd) {
  const cacheKey = `pd:oauth:${pd.clientId}`;
  const cached = await kvGet(env, cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (parsed && typeof parsed.token === "string" && Number(parsed.expiresAt) > Date.now() + 60000) {
        return parsed.token;
      }
    } catch {
      /* a corrupt cache entry just means a fresh exchange */
    }
  }
  const res = await pipedreamRequest(`${pd.api}/v1/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: pd.clientId,
      client_secret: pd.clientSecret,
    }),
  });
  if (!res.ok || !res.body || typeof res.body.access_token !== "string") {
    const err = new Error(`oauth ${res.status || res.reason || "failed"}`);
    err.code = "pipedream_auth_failed";
    throw err;
  }
  const ttlS = Number.isFinite(res.body.expires_in) ? Math.max(120, Number(res.body.expires_in) - 60) : 1800;
  await kvPut(env, cacheKey, JSON.stringify({ token: res.body.access_token, expiresAt: Date.now() + ttlS * 1000 }), ttlS);
  return res.body.access_token;
}

function pipedreamExternalUser(session) {
  // Stable per device, so a returning phone keeps the same Pipedream user.
  return `anim8reel_${session.deviceId}`;
}

async function readPipedreamLink(env, sessionToken) {
  const raw = await kvGet(env, `pd:link:${sessionToken}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.connectUrl !== "string" || typeof parsed.expiresAt !== "string") return null;
    if (Date.parse(parsed.expiresAt) <= Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function mintPipedreamLink(env, session, pd) {
  const accessToken = await pipedreamAccessToken(env, pd);
  const res = await pipedreamRequest(`${pd.api}/v1/connect/${encodeURIComponent(pd.projectId)}/tokens`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      "x-pd-environment": pd.environment,
    },
    body: JSON.stringify({
      external_user_id: pipedreamExternalUser(session),
      allowed_origins: pd.origins,
      expires_in: PIPEDREAM_LINK_TTL_S,
    }),
  });
  if (!res.ok || !res.body || typeof res.body.token !== "string") {
    const err = new Error(`connect token ${res.status || res.reason || "failed"}`);
    err.code = "pipedream_unavailable";
    throw err;
  }
  const expiresAt =
    typeof res.body.expires_at === "string"
      ? res.body.expires_at
      : new Date(Date.now() + PIPEDREAM_LINK_TTL_S * 1000).toISOString();
  const link = {
    externalUserId: pipedreamExternalUser(session),
    connectUrl:
      typeof res.body.connect_link_url === "string" && res.body.connect_link_url
        ? res.body.connect_link_url
        : `https://pipedream.com/_static/connect.html?token=${encodeURIComponent(res.body.token)}&connectLink=true`,
    expiresAt,
  };
  const ttlS = Math.max(60, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000));
  await kvPut(env, `pd:link:${session.token}`, JSON.stringify(link), ttlS);
  return link;
}

async function pipedreamState(env, session) {
  if (!pipedreamConfig(env).configured) return { status: "unconfigured" };
  const live = await readPipedreamLink(env, session.token);
  return live ? { status: "linked", connectUrl: live.connectUrl, expiresAt: live.expiresAt } : { status: "not_linked" };
}

// A login never fails because Pipedream is unconfigured or down: the device
// session is local, and the payload says which of the two happened.
async function linkPipedream(env, session, { reqId, refresh = false } = {}) {
  const pd = pipedreamConfig(env);
  if (!pd.configured) return { status: "unconfigured" };
  if (!refresh) {
    const live = await readPipedreamLink(env, session.token);
    if (live) return { status: "linked", connectUrl: live.connectUrl, expiresAt: live.expiresAt };
  }
  try {
    const link = await mintPipedreamLink(env, session, pd);
    log({ evt: "pipedream.linked", reqId, device: session.deviceId.slice(0, 10) });
    return { status: "linked", connectUrl: link.connectUrl, expiresAt: link.expiresAt };
  } catch (err) {
    log({ evt: "pipedream.error", reqId, reason: err.code || "request_failed" });
    return { status: "unavailable" };
  }
}

// POST /auth/pipedream — a fresh Connect link for the device that is signed in.
async function handlePipedreamLink(request, env) {
  const reqId = requestId();
  const ip = clientIp(request);
  const session = await readSession(env, bearerToken(request));
  if (!session) return fail(401, "session_required", "Sign in on this device to connect an app.");
  if (!pipedreamConfig(env).configured) {
    return fail(503, "pipedream_unconfigured", "App connections are not configured on the studio proxy yet.");
  }
  const attempts = windowState(await readStamps(env, `pd:${ip}`), Date.now(), PIPEDREAM_LINK_LIMIT, PIPEDREAM_LINK_WINDOW_MS);
  if (attempts.remaining <= 0) return quotaExceeded(attempts.resetAt);

  const link = await linkPipedream(env, session, { reqId, refresh: true });
  if (link.status !== "linked") {
    return fail(502, "pipedream_unavailable", "Pipedream did not answer. Try again in a moment.");
  }
  await writeStamps(env, `pd:${ip}`, [...attempts.live, Date.now()], PIPEDREAM_LINK_WINDOW_MS);
  log({ evt: "pipedream.link.ok", reqId });
  return json({ ok: true, pipedream: link, session: publicSession(session) }, 200, { "cache-control": "no-store" });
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

  // Pro comes from the device's session (a redeemed code) or from a code this
  // request carries, as long as no other device has claimed that code.
  const resolution = await resolvePro(request, env, value.proCode, value.deviceId);
  if (resolution.foreignClaim) {
    log({ evt: "dispatch.rejected", reqId, reason: "code_claimed_elsewhere" });
    return fail(403, "code_already_redeemed", "That Pro code was already activated on another device.");
  }
  const pro = resolution.pro;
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
  "/redeem-pro": "POST",
  "/auth/session": "POST",
  "/auth/pipedream": "POST",
  "/auth/logout": "POST",
  "/session": "GET",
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
      else if (route === "POST /redeem-pro") response = await handleRedeemPro(request, env);
      else if (route === "POST /auth/session") response = await handleCreateSession(request, env);
      else if (route === "POST /auth/pipedream") response = await handlePipedreamLink(request, env);
      else if (route === "POST /auth/logout") response = await handleLogout(request, env);
      else if (route === "GET /session") response = await handleSession(request, env);
      else if (route === "GET /status") response = await handleStatus(request, env);
      else if (route === "GET /releases") response = await handleReleases(request, env);
      else if (ROUTES[path]) response = fail(405, "method_not_allowed", `${path} only accepts ${ROUTES[path]}.`);
      else
        response = fail(
          404,
          "not_found",
          "Unknown route. Use /dispatch, /generate-image, /verify-pro, /redeem-pro, /auth/session, /auth/pipedream, /session, /status or /releases."
        );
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
