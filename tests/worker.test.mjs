// API tests for the public proxy: real handler, real Request/Response, a local
// server standing in for api.github.com, and a KV stub with real get/put/delete.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import worker from "../worker/index.js";

const REPO = "Jmoon028/my-hyperframes-videos";

let server;
let base;
let calls = [];
let upstream = { dispatchStatus: 204, dispatchBody: "", runs: [], releases: [] };

function resetUpstream() {
  calls = [];
  upstream = {
    dispatchStatus: 204,
    dispatchBody: "",
    runs: [],
    releases: [],
    oauthStatus: 200,
    connectStatus: 200,
    connectToken: "pd-connect-token-123",
  };
}

test.before(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, path: url.pathname, search: url.search, body, headers: req.headers });

    const json = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (req.method === "POST" && url.pathname.endsWith("/dispatches")) {
      if (upstream.dispatchStatus !== 204) {
        res.writeHead(upstream.dispatchStatus, { "content-type": "text/plain" });
        res.end(upstream.dispatchBody || "upstream said no");
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/runs")) {
      json(200, { workflow_runs: upstream.runs });
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/releases")) {
      json(200, upstream.releases);
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/oauth/token") {
      if (upstream.oauthStatus !== 200) {
        json(upstream.oauthStatus, { error: "invalid_client" });
        return;
      }
      json(200, { access_token: "pd-access-token-xyz", token_type: "Bearer", expires_in: 3600 });
      return;
    }
    if (req.method === "POST" && url.pathname.startsWith("/v1/connect/") && url.pathname.endsWith("/tokens")) {
      if (upstream.connectStatus !== 200) {
        json(upstream.connectStatus, { error: "connect unavailable" });
        return;
      }
      json(200, {
        token: upstream.connectToken,
        expires_at: new Date(Date.now() + 3600000).toISOString(),
        connect_link_url: `https://pipedream.test/connect?token=${upstream.connectToken}`,
      });
      return;
    }
    json(404, { message: "not found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server.close();
});

function makeEnv(overrides = {}) {
  const store = new Map();
  const env = {
    REPO,
    WORKFLOW: "generate-video.yml",
    REF: "main",
    GITHUB_API: base,
    ALLOWED_ORIGINS: "https://jmoon028.github.io,https://github.io,http://localhost:3000",
    PRO_CODES: "PRO-TEST-1,PRO-TEST-2",
    GH_TOKEN: "test-token",
    RATE: {
      async get(key) {
        return store.has(key) ? store.get(key) : null;
      },
      async put(key, value) {
        store.set(key, value);
      },
      async delete(key) {
        store.delete(key);
      },
    },
    ...overrides,
  };
  return { env, store };
}

const ORIGIN = "https://jmoon028.github.io";

function post(body, { headers = {}, env } = {}) {
  return worker.fetch(
    new Request("https://proxy.test/dispatch", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.7", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env
  );
}

function get(path, { headers = {}, env } = {}) {
  return worker.fetch(
    new Request(`https://proxy.test${path}`, {
      headers: { Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.7", ...headers },
    }),
    env
  );
}

function postPath(path, body, { headers = {}, env, ip = "203.0.113.7" } = {}) {
  return worker.fetch(
    new Request(`https://proxy.test${path}`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", "CF-Connecting-IP": ip, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env
  );
}

function quotaOf(body) {
  return { generations: body.quota.generations, extends: body.quota.extends };
}

test.beforeEach(() => resetUpstream());

test("cors: echoes an allowed origin and preflights the route", async () => {
  const { env } = makeEnv();
  const pre = await worker.fetch(
    new Request("https://proxy.test/dispatch", { method: "OPTIONS", headers: { Origin: ORIGIN } }),
    env
  );
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(pre.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
  assert.equal(pre.headers.get("vary"), "Origin");

  const res = await get("/releases", { env });
  assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN);
});

test("cors: refuses an origin that is not on the list", async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(
    new Request("https://proxy.test/status", { headers: { Origin: "https://evil.example" } }),
    env
  );
  assert.equal(res.status, 403);
  assert.equal(res.headers.get("access-control-allow-origin"), null);
  const body = await res.json();
  assert.equal(body.error.code, "origin_not_allowed");
});

test("routing: unknown path is 404 and a wrong method is 405", async () => {
  const { env } = makeEnv();
  const missing = await get("/nope", { env });
  assert.equal(missing.status, 404);
  const wrong = await worker.fetch(new Request("https://proxy.test/dispatch", { headers: { Origin: ORIGIN } }), env);
  assert.equal(wrong.status, 405);
  const body = await wrong.json();
  assert.equal(body.error.code, "method_not_allowed");
});

test("dispatch: rejects bad input at the boundary with a structured error", async () => {
  const { env } = makeEnv();
  const cases = [
    { send: "{not json", code: "invalid_json" },
    { send: { prompt: "   " }, code: "invalid_prompt" },
    { send: { prompt: "x".repeat(2001) }, code: "invalid_prompt" },
    { send: { prompt: "ok", duration: 25 }, code: "invalid_duration" },
    { send: { prompt: "ok", fps: 45 }, code: "invalid_fps" },
    { send: { prompt: "ok", resolution: "800x600" }, code: "invalid_resolution" },
    { send: { prompt: "ok", mode: "delete" }, code: "invalid_mode" },
    { send: { prompt: "ok", style: "vr" }, code: "invalid_style" },
    { send: { prompt: "ok", aspectRatio: "4:3" }, code: "invalid_aspect_ratio" },
    { send: { prompt: "ok", aspectRatio: 16 / 9 }, code: "invalid_aspect_ratio" },
    { send: { prompt: "ok", jobId: "bad id!" }, code: "invalid_jobId" },
    { send: { prompt: "ok", jobId: 123 }, code: "invalid_jobId" },
    { send: { prompt: "ok", extendFrom: "../etc/passwd" }, code: "invalid_extendFrom" },
    { send: { prompt: "ok", nope: true }, code: "unknown_field" },
  ];
  for (const c of cases) {
    const res = await post(c.send, { env });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(c.send)}`);
    const body = await res.json();
    assert.equal(body.error.code, c.code);
    assert.equal(typeof body.error.message, "string");
  }
  assert.equal(calls.filter((call) => call.path.endsWith("/dispatches")).length, 0, "nothing should reach GitHub");
});

test("dispatch: a free run reaches GitHub with the chosen options", async () => {
  const { env } = makeEnv();
  const res = await post(
    {
      prompt: "  Neon deep-sea promo ",
      duration: 45,
      fps: 30,
      resolution: "1080p",
      mode: "generate",
      aspectRatio: "16:9",
      jobId: "job-abc123",
    },
    { env }
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.pro, false);
  assert.equal(body.jobId, "job-abc123");
  assert.equal(body.aspectRatio, "16:9");
  assert.equal(body.quota.generations.remaining, 2);
  assert.equal(body.quota.extends.remaining, 3);

  const dispatch = calls.find((call) => call.path.endsWith("/dispatches"));
  assert.equal(dispatch.method, "POST");
  assert.equal(dispatch.headers.authorization, "Bearer test-token");
  const sent = JSON.parse(dispatch.body);
  assert.equal(sent.ref, "main");
  assert.deepEqual(sent.inputs, {
    prompt: "Neon deep-sea promo",
    duration: "45",
    fps: "30",
    resolution: "1080p",
    mode: "generate",
    style: "auto",
    aspectRatio: "16:9",
    jobId: "job-abc123",
    extendFrom: "",
  });
});

test("pro: 60 fps and 1440p need a code the Worker knows", async () => {
  const { env } = makeEnv();
  const missing = await post({ prompt: "ok", fps: 60 }, { env });
  assert.equal(missing.status, 403);
  assert.equal((await missing.json()).error.code, "pro_required");

  const wrong = await post({ prompt: "ok", resolution: "1440p", proCode: "nope" }, { env });
  assert.equal(wrong.status, 403);
  assert.equal((await wrong.json()).error.code, "invalid_pro_code");

  const valid = await post({ prompt: "ok", fps: 60, resolution: "1440p", proCode: "PRO-TEST-2" }, { env });
  assert.equal(valid.status, 200);
  const body = await valid.json();
  assert.equal(body.pro, true);
  assert.equal(body.quota.generations.remaining, 3, "Pro runs are not counted against the free quota");
  const sent = JSON.parse(calls.find((call) => call.path.endsWith("/dispatches")).body);
  assert.equal(sent.inputs.fps, "60");
  assert.equal(sent.inputs.resolution, "1440p");
});

test("verify-pro: answers without dispatching and never reveals the code list", async () => {
  const { env } = makeEnv();
  const ok = await postPath("/verify-pro", { code: "PRO-TEST-1" }, { env });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { valid: true });
  assert.equal(calls.length, 0, "verification must not reach GitHub");

  const bad = await postPath("/verify-pro", { code: "PRO-NOPE" }, { env });
  assert.equal(bad.status, 200);
  assert.deepEqual(await bad.json(), { valid: false });

  const missing = await postPath("/verify-pro", { code: "   " }, { env });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error.code, "invalid_code");

  const broken = await postPath("/verify-pro", "{not json", { env });
  assert.equal(broken.status, 400);

  const listed = await get("/verify-pro", { env });
  assert.equal(listed.status, 405);

  for (let i = 0; i < 20; i += 1) await postPath("/verify-pro", { code: "PRO-WRONG" }, { env, ip: "198.51.100.9" });
  const throttled = await postPath("/verify-pro", { code: "PRO-WRONG" }, { env, ip: "198.51.100.9" });
  assert.equal(throttled.status, 429, "guessing codes from one IP is throttled");
});

test("generate: three free videos per rolling 24 hours, then 429", async () => {
  const { env, store } = makeEnv();
  for (let i = 0; i < 3; i += 1) {
    const res = await post({ prompt: "a video", mode: "generate" }, { env });
    assert.equal(res.status, 200, `generation ${i + 1} should pass`);
    assert.equal((await res.json()).quota.generations.remaining, 2 - i);
  }
  const fourth = await post({ prompt: "one more", mode: "generate" }, { env });
  assert.equal(fourth.status, 429);
  const body = await fourth.json();
  assert.equal(body.error, "quota_exceeded");
  assert.ok(Date.parse(body.resetAt) > Date.now(), "resetAt must be in the future");
  assert.ok(Number(fourth.headers.get("retry-after")) > 0);

  const pro = await post({ prompt: "one more", mode: "generate", proCode: "PRO-TEST-1" }, { env });
  assert.equal(pro.status, 200, "a Pro code bypasses the free quota");
  assert.ok(store.get("gen:203.0.113.7"), "the free stamps are still tracked");
});

test("extend: three per five-hour window, then 429 with a reset time", async () => {
  const { env, store } = makeEnv();
  for (let i = 0; i < 3; i += 1) {
    const res = await post({ prompt: "add a scene", mode: "extend" }, { env });
    assert.equal(res.status, 200, `extend ${i + 1} should pass`);
    const body = await res.json();
    assert.equal(body.quota.extends.remaining, 2 - i);
  }
  const fourth = await post({ prompt: "add another scene", mode: "extend" }, { env });
  assert.equal(fourth.status, 429);
  const body = await fourth.json();
  assert.equal(body.error, "quota_exceeded");
  assert.ok(Date.parse(body.resetAt) > Date.now(), "resetAt must be in the future");
  assert.ok(Number(fourth.headers.get("retry-after")) > 0);

  const pro = await post({ prompt: "add another scene", mode: "extend", proCode: "PRO-TEST-1" }, { env });
  assert.equal(pro.status, 200, "a Pro code bypasses the extend window");

  // Entries older than the window drop out of the rolling count.
  store.set("ext:203.0.113.7", JSON.stringify([Date.now() - 6 * 3600 * 1000]));
  const afterWindow = await get("/status", { env });
  assert.equal((await afterWindow.json()).quota.extends.remaining, 3);
});

test("extend: a rejected dispatch gives the slot back", async () => {
  const { env } = makeEnv();
  upstream.dispatchStatus = 422;
  upstream.dispatchBody = "Invalid request: prompt too long";
  const failed = await post({ prompt: "add a scene", mode: "extend" }, { env });
  assert.equal(failed.status, 422, "GitHub's own 4xx status reaches the caller");
  const body = await failed.json();
  assert.equal(body.error.code, "dispatch_rejected");
  assert.match(body.error.details, /Invalid request/);

  upstream.dispatchStatus = 204;
  const status = await get("/status", { env });
  assert.equal((await status.json()).quota.extends.remaining, 3);
});

test("idempotency: the same key dispatches once", async () => {
  const { env } = makeEnv();
  const first = await post({ prompt: "one video" }, { env, headers: { "Idempotency-Key": "abc-1" } });
  const second = await post({ prompt: "one video" }, { env, headers: { "Idempotency-Key": "abc-1" } });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), await first.json());
  assert.equal(calls.filter((call) => call.path.endsWith("/dispatches")).length, 1);
});

test("status: proxies the latest run and the caller's extend quota", async () => {
  const { env } = makeEnv();
  upstream.runs = [
    {
      id: 9,
      run_number: 12,
      status: "in_progress",
      conclusion: null,
      event: "workflow_dispatch",
      created_at: "2026-11-28T10:00:00Z",
      run_started_at: "2026-11-28T10:00:30Z",
      updated_at: "2026-11-28T10:02:00Z",
      html_url: "https://github.com/Jmoon028/my-hyperframes-videos/actions/runs/9",
      head_branch: "main",
    },
    {
      id: 8,
      run_number: 11,
      status: "completed",
      conclusion: "success",
      event: "workflow_dispatch",
      created_at: "2026-11-27T10:00:00Z",
      run_started_at: "2026-11-27T10:00:30Z",
      updated_at: "2026-11-27T10:09:00Z",
      html_url: "https://github.com/Jmoon028/my-hyperframes-videos/actions/runs/8",
      head_branch: "main",
    },
  ];
  const res = await get("/status", { env });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.run.runNumber, 12);
  assert.equal(body.run.status, "in_progress");
  assert.equal(body.run.htmlUrl.endsWith("/runs/9"), true);
  assert.equal(body.quota.generations.limit, 3);
  assert.equal(body.quota.generations.remaining, 3);
  assert.equal(body.quota.generations.windowHours, 24);
  assert.equal(body.quota.extends.limit, 3);
  assert.equal(body.quota.extends.remaining, 3);
  assert.equal(body.quota.extends.windowHours, 5);

  const filtered = await get("/status?after=2026-11-28T09:00:00Z", { env });
  assert.equal((await filtered.json()).run.runNumber, 12, "a run created before the watermark is skipped");

  const none = await get("/status?after=2026-11-29T00:00:00Z", { env });
  assert.equal((await none.json()).run, null);
});

test("releases: normalised list, cached for the next call", async () => {
  const { env } = makeEnv();
  upstream.releases = [
    {
      tag_name: "v20261128-1015-gaming-30s",
      name: "Gaming · 30s",
      body: "Hook\n\nBody text.\n\n#gaming #shorts #neon",
      published_at: "2026-11-28T10:15:00Z",
      html_url: "https://github.com/Jmoon028/my-hyperframes-videos/releases/tag/v20261128-1015-gaming-30s",
      prerelease: false,
      assets: [{ name: "video.mp4", size: 5242880, browser_download_url: "https://example.test/video.mp4" }],
    },
  ];

  const first = await get("/releases", { env });
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(body.cached, false);
  assert.deepEqual(body.releases[0], {
    tagName: "v20261128-1015-gaming-30s",
    name: "Gaming · 30s",
    body: "Hook\n\nBody text.\n\n#gaming #shorts #neon",
    publishedAt: "2026-11-28T10:15:00Z",
    htmlUrl: "https://github.com/Jmoon028/my-hyperframes-videos/releases/tag/v20261128-1015-gaming-30s",
    prerelease: false,
    assets: [{ name: "video.mp4", size: 5242880, downloadUrl: "https://example.test/video.mp4" }],
  });

  const before = calls.filter((call) => call.path.endsWith("/releases")).length;
  const second = await get("/releases", { env });
  const cached = await second.json();
  assert.equal(cached.cached, true);
  assert.equal(calls.filter((call) => call.path.endsWith("/releases")).length, before, "cache hit must not hit GitHub");
});

test("upstream: an unreachable GitHub is a 502, not a crash", async () => {
  const { env } = makeEnv({ GITHUB_API: "http://127.0.0.1:9" });
  const res = await post({ prompt: "ok" }, { env });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error.code, "upstream_unreachable");

  const status = await get("/status", { env });
  assert.equal(status.status, 502);
  const releases = await get("/releases", { env });
  assert.equal(releases.status, 502);
});

test("dispatch: the visual mode is validated and passed to the workflow", async () => {
  const { env } = makeEnv();
  const res = await post({ prompt: "Walking robots", style: "3d-roblox" }, { env });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.style, "3d-roblox");
  const sent = JSON.parse(calls.find((call) => call.path.endsWith("/dispatches")).body);
  assert.equal(sent.inputs.style, "3d-roblox");
});

test("dispatch: aspect ratio, jobId and extendFrom reach the workflow", async () => {
  const { env } = makeEnv();
  const res = await post(
    { prompt: "Square finance short", aspectRatio: "1:1", jobId: "1750000000000-ab12", mode: "extend", extendFrom: "1749000000000-zz99" },
    { env }
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.jobId, "1750000000000-ab12");
  assert.equal(body.aspectRatio, "1:1");
  assert.equal(body.extendFrom, "1749000000000-zz99");
  const sent = JSON.parse(calls.find((call) => call.path.endsWith("/dispatches")).body);
  assert.equal(sent.inputs.aspectRatio, "1:1");
  assert.equal(sent.inputs.jobId, "1750000000000-ab12");
  assert.equal(sent.inputs.extendFrom, "1749000000000-zz99");
});

test("dispatch: each request without a jobId gets its own, so renders never collide", async () => {
  const { env } = makeEnv();
  const first = await (await post({ prompt: "One" }, { env })).json();
  const second = await (await post({ prompt: "Two" }, { env })).json();
  assert.match(first.jobId, /^\d+-[a-z0-9]{1,4}$/);
  assert.match(second.jobId, /^\d+-[a-z0-9]{1,4}$/);
  assert.notEqual(first.jobId, second.jobId, "two runs must never share a job id");
  const ids = calls
    .filter((call) => call.path.endsWith("/dispatches"))
    .map((call) => JSON.parse(call.body).inputs.jobId);
  assert.deepEqual(ids, [first.jobId, second.jobId]);
});

test("generate-image: validates the body before the model runs", async () => {
  let runs = 0;
  const { env } = makeEnv({
    AI: {
      async run() {
        runs += 1;
        return { image: "AAA" };
      },
    },
  });
  const cases = [
    { send: "{not json", code: "invalid_json" },
    { send: { prompt: "   " }, code: "invalid_prompt" },
    { send: { prompt: "x".repeat(2001) }, code: "invalid_prompt" },
    { send: { prompt: "ok", steps: 9 }, code: "invalid_steps" },
    { send: { prompt: "ok", seed: 4 }, code: "unknown_field" },
  ];
  for (const c of cases) {
    const res = await postPath("/generate-image", c.send, { env });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(c.send)}`);
    assert.equal((await res.json()).error.code, c.code);
  }
  assert.equal(runs, 0, "the model must not run for an invalid body");
});

test("generate-image: returns a PNG data URI from flux-1-schnell", async () => {
  const seen = [];
  const { env } = makeEnv({
    AI: {
      async run(model, input) {
        seen.push({ model, input });
        return { image: "iVBORw0KGgo=" };
      },
    },
  });
  const res = await postPath("/generate-image", { prompt: "Pixar robot on a hill", steps: 4 }, { env });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.model, "@cf/black-forest-labs/flux-1-schnell");
  assert.equal(body.mediaType, "image/png");
  assert.equal(body.image, "data:image/png;base64,iVBORw0KGgo=");
  assert.deepEqual(seen, [
    { model: "@cf/black-forest-labs/flux-1-schnell", input: { prompt: "Pixar robot on a hill", steps: 4 } },
  ]);
});

test("generate-image: 503 without the binding, slot released on failure, 429 past the budget", async () => {
  const { env } = makeEnv();
  const unbound = await postPath("/generate-image", { prompt: "ok" }, { env });
  assert.equal(unbound.status, 503);
  assert.equal((await unbound.json()).error.code, "ai_unavailable");

  let failing = true;
  const withAi = makeEnv({
    AI: {
      async run() {
        if (failing) throw new Error("model down");
        return { image: "AAA" };
      },
    },
  });
  const failed = await postPath("/generate-image", { prompt: "ok" }, { env: withAi.env });
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).error.code, "image_failed");
  failing = false;
  const ok = await postPath("/generate-image", { prompt: "ok" }, { env: withAi.env });
  assert.equal(ok.status, 200, "a failed call must not spend an image slot");

  const limited = makeEnv({
    AI: {
      async run() {
        return { image: "AAA" };
      },
    },
  });
  let last;
  for (let i = 0; i < 31; i += 1) {
    last = await postPath("/generate-image", { prompt: "ok" }, { env: limited.env, ip: "198.51.100.9" });
  }
  assert.equal(last.status, 429);
  const body = await last.json();
  assert.equal(body.error, "quota_exceeded");
  assert.equal(typeof body.resetAt, "string");
});

// ------------------------------------------------- device sessions and Pro codes

async function signIn(env, deviceId, ip = "203.0.113.7") {
  const res = await postPath("/auth/session", { deviceId, deviceName: "Test phone" }, { env, ip });
  const body = await res.json();
  return { res, body, token: body.session ? body.session.token : "" };
}

const DISPATCH = { prompt: "A neon stall in Manila", duration: 30, mode: "generate", resolution: "1080p" };

test("session: mints a token per device and reuses it on the next visit", async () => {
  const { env } = makeEnv();
  const first = await signIn(env, "device-aaaaaaaa01");
  assert.equal(first.res.status, 200);
  assert.match(first.token, /^[a-f0-9]{48}$/);
  assert.equal(first.body.session.deviceId, "device-aaaaaaaa01");
  assert.equal(first.body.pro.active, false);

  const again = await signIn(env, "device-aaaaaaaa01");
  assert.equal(again.token, first.token, "a reload keeps the same device session");
});

test("session: rejects a device id that is not one", async () => {
  const { env } = makeEnv();
  const res = await postPath("/auth/session", { deviceId: "short" }, { env });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "invalid_device");
});

test("session: GET /session needs a bearer token and names the device", async () => {
  const { env } = makeEnv();
  const anonymous = await get("/session", { env });
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, "session_required");

  const { token } = await signIn(env, "device-bbbbbbbb02");
  const mine = await get("/session", { env, headers: { Authorization: `Bearer ${token}` } });
  assert.equal(mine.status, 200);
  const body = await mine.json();
  assert.equal(body.session.deviceId, "device-bbbbbbbb02");
  assert.equal(body.pro.active, false);
});

test("redeem: the first device claims the code, the same device redeems once", async () => {
  const { env, store } = makeEnv();
  const { token } = await signIn(env, "device-cccccccc03");
  const auth = { Authorization: `Bearer ${token}` };

  const first = await postPath("/redeem-pro", { code: "pro-test-1" }, { env, headers: auth });
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(body.valid, true);
  assert.equal(body.alreadyRedeemed, false);
  assert.equal(body.pro.code, "PRO-TEST-1");
  assert.ok(store.has("procode:PRO-TEST-1"), "the claim is written to KV");

  const second = await postPath("/redeem-pro", { code: "PRO-TEST-1" }, { env, headers: auth });
  assert.equal(second.status, 200);
  assert.equal((await second.json()).alreadyRedeemed, true, "redeeming again on the same device is a no-op");

  const session = await get("/session", { env, headers: auth });
  assert.equal((await session.json()).pro.active, true, "the session reports the entitlement");
});

test("redeem: another device is refused and cannot spend the code", async () => {
  const { env } = makeEnv();
  const owner = await signIn(env, "device-dddddddd04");
  await postPath("/redeem-pro", { code: "PRO-TEST-2" }, { env, headers: { Authorization: `Bearer ${owner.token}` } });

  const other = await signIn(env, "device-eeeeeeee05");
  const thief = await postPath("/redeem-pro", { code: "PRO-TEST-2" }, { env, headers: { Authorization: `Bearer ${other.token}` } });
  assert.equal(thief.status, 409);
  assert.equal((await thief.json()).error.code, "code_already_redeemed");
  assert.equal((await get("/session", { env, headers: { Authorization: `Bearer ${other.token}` } }).then((r) => r.json())).pro.active, false);
});

test("redeem: needs a session, and an unknown code claims nothing", async () => {
  const { env } = makeEnv();
  const anonymous = await postPath("/redeem-pro", { code: "PRO-TEST-1" }, { env });
  assert.equal(anonymous.status, 401);

  const { token } = await signIn(env, "device-ffffffff06");
  const auth = { Authorization: `Bearer ${token}` };
  const unknown = await postPath("/redeem-pro", { code: "PRO-0000" }, { env, headers: auth });
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).error.code, "invalid_code");
  assert.equal((await get("/session", { env, headers: auth }).then((r) => r.json())).pro.active, false);

  const malformed = await postPath("/redeem-pro", { code: "hello" }, { env, headers: auth });
  assert.equal(malformed.status, 400);
});

test("dispatch: a claimed code is refused on another device", async () => {
  const { env } = makeEnv();
  const owner = await signIn(env, "device-gggggggg07");
  await postPath("/redeem-pro", { code: "PRO-TEST-1" }, { env, headers: { Authorization: `Bearer ${owner.token}` } });

  const other = await signIn(env, "device-hhhhhhhh08");
  const stolen = await postPath(
    "/dispatch",
    { ...DISPATCH, fps: 60, proCode: "PRO-TEST-1" },
    { env, headers: { Authorization: `Bearer ${other.token}` } }
  );
  assert.equal(stolen.status, 403);
  assert.equal((await stolen.json()).error.code, "code_already_redeemed");
});

test("dispatch: a redeemed session unlocks 60 fps without sending the code", async () => {
  const { env } = makeEnv();
  const { token } = await signIn(env, "device-iiiiiiii09");
  await postPath("/redeem-pro", { code: "PRO-TEST-1" }, { env, headers: { Authorization: `Bearer ${token}` } });

  const run = await postPath(
    "/dispatch",
    { ...DISPATCH, fps: 60, resolution: "1440p" },
    { env, headers: { Authorization: `Bearer ${token}` } }
  );
  assert.equal(run.status, 200, "Pro comes from the session, not only from a pasted code");
  const body = await run.json();
  assert.equal(body.pro, true);
});

test("logout: drops the token but the device keeps its code", async () => {
  const { env } = makeEnv();
  const { token } = await signIn(env, "device-jjjjjjjj10");
  const auth = { Authorization: `Bearer ${token}` };
  await postPath("/redeem-pro", { code: "PRO-TEST-2" }, { env, headers: auth });

  const out = await postPath("/auth/logout", {}, { env, headers: auth });
  assert.equal(out.status, 200);
  assert.equal((await get("/session", { env, headers: auth })).status, 401, "the token is gone");

  const after = await postPath("/dispatch", { ...DISPATCH, fps: 60, proCode: "PRO-TEST-2", deviceId: "device-jjjjjjjj10" }, { env });
  assert.equal(after.status, 200, "the code still belongs to this device");
});

// ---------------------------------------- Pipedream login (client id + secret)

function pipedreamEnv(overrides = {}) {
  return makeEnv({
    PIPEDREAM_API: base,
    PIPEDREAM_CLIENT_ID: "pd-client-id-1",
    PIPEDREAM_CLIENT_SECRET: "pd-client-secret-shh",
    PIPEDREAM_PROJECT_ID: "proj_test",
    ...overrides,
  });
}

function pdCalls(pathFragment) {
  return calls.filter((call) => call.path.includes(pathFragment));
}

test("pipedream: sign-in mints a Connect link server-side and never returns the credentials", async () => {
  resetUpstream();
  const { env } = pipedreamEnv();
  const { res, body } = await signIn(env, "device-pd00000001");

  assert.equal(res.status, 200);
  assert.equal(body.pipedream.status, "linked");
  assert.equal(body.pipedream.connectUrl, "https://pipedream.test/connect?token=pd-connect-token-123");
  assert.match(body.pipedream.expiresAt, /^\d{4}-\d{2}-\d{2}T/);

  const oauth = pdCalls("/v1/oauth/token");
  assert.equal(oauth.length, 1, "the Worker authenticates with its own client credentials");
  const oauthBody = JSON.parse(oauth[0].body);
  assert.equal(oauthBody.grant_type, "client_credentials");
  assert.equal(oauthBody.client_id, "pd-client-id-1");
  assert.equal(oauthBody.client_secret, "pd-client-secret-shh");

  const connect = pdCalls("/v1/connect/proj_test/tokens");
  assert.equal(connect.length, 1);
  assert.equal(connect[0].headers.authorization, "Bearer pd-access-token-xyz");
  assert.equal(connect[0].headers["x-pd-environment"], "production");
  const connectBody = JSON.parse(connect[0].body);
  assert.equal(connectBody.external_user_id, "anim8reel_device-pd00000001");
  assert.deepEqual(connectBody.allowed_origins, ["https://jmoon028.github.io", "http://localhost:3000"]);

  const wire = JSON.stringify(body);
  for (const secret of ["pd-client-id-1", "pd-client-secret-shh", "pd-access-token-xyz"]) {
    assert.ok(!wire.includes(secret), `the response must not carry ${secret}`);
  }
  assert.ok(
    !Object.keys(body.pipedream).some((key) => /token|secret|client/i.test(key) && key !== "expiresAt"),
    "the payload carries a link and an expiry, not the credential itself"
  );
});

test("pipedream: a second sign-in reuses the cached access token and the live link", async () => {
  resetUpstream();
  const { env } = pipedreamEnv();
  const first = await signIn(env, "device-pd00000002");
  const second = await signIn(env, "device-pd00000002");

  assert.equal(second.body.pipedream.status, "linked");
  assert.equal(second.body.pipedream.expiresAt, first.body.pipedream.expiresAt);
  assert.equal(pdCalls("/v1/oauth/token").length, 1, "the OAuth token is cached in KV");
  assert.equal(pdCalls("/v1/connect/proj_test/tokens").length, 1, "the Connect link is reused while live");
  assert.equal(second.token, first.token);
});

test("pipedream: login still works when Pipedream is down or unconfigured", async () => {
  resetUpstream();
  upstream.oauthStatus = 401;
  const down = await signIn(pipedreamEnv().env, "device-pd00000003");
  assert.equal(down.res.status, 200, "a third-party outage must not block login");
  assert.equal(down.body.pipedream.status, "unavailable");
  assert.ok(down.token);

  resetUpstream();
  const bare = await signIn(makeEnv().env, "device-pd00000004");
  assert.equal(bare.res.status, 200);
  assert.equal(bare.body.pipedream.status, "unconfigured");
  assert.equal(pdCalls("/v1/").length, 0, "no Pipedream call without credentials");
});

test("pipedream: GET /session reports the link, not the token", async () => {
  resetUpstream();
  const { env } = pipedreamEnv();
  const { token } = await signIn(env, "device-pd00000005");
  const res = await get("/session", { env, headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.pipedream.status, "linked");
  assert.match(body.pipedream.connectUrl, /^https:\/\/pipedream\.test\/connect\?token=/);
  assert.ok(!JSON.stringify(body).includes("pd-access-token-xyz"));
});

test("pipedream: POST /auth/pipedream needs a session, respects config and upstream health", async () => {
  resetUpstream();
  const anonymous = await postPath("/auth/pipedream", {}, { env: pipedreamEnv().env });
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, "session_required");

  const { env } = pipedreamEnv();
  const { token } = await signIn(env, "device-pd00000006");
  const fresh = await postPath("/auth/pipedream", {}, { env, headers: { Authorization: `Bearer ${token}` } });
  assert.equal(fresh.status, 200);
  const freshBody = await fresh.json();
  assert.equal(freshBody.pipedream.status, "linked");
  assert.equal(pdCalls("/v1/connect/proj_test/tokens").length, 2, "a refresh mints a new link");

  const bare = await postPath("/auth/pipedream", {}, {
    env: { ...env, PIPEDREAM_CLIENT_ID: "", PIPEDREAM_CLIENT_SECRET: "", PIPEDREAM_PROJECT_ID: "" },
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(bare.status, 503);
  assert.equal((await bare.json()).error.code, "pipedream_unconfigured");

  resetUpstream();
  upstream.connectStatus = 500;
  const broken = await postPath("/auth/pipedream", {}, { env, headers: { Authorization: `Bearer ${token}` } });
  assert.equal(broken.status, 502);
  assert.equal((await broken.json()).error.code, "pipedream_unavailable");
});
