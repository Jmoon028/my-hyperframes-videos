import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const workflow = readFileSync(".github/workflows/generate-video.yml", "utf8");
const app = readFileSync("app.html", "utf8");

function stepRun(name) {
  const start = workflow.indexOf(`- name: ${name}`);
  assert.notEqual(start, -1, `workflow step "${name}" is missing`);
  const runAt = workflow.indexOf("run: |", start);
  assert.notEqual(runAt, -1, `step "${name}" has no run block`);
  const body = [];
  for (const line of workflow.slice(runAt + "run: |".length).split("\n").slice(1)) {
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    if (!line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n").trimEnd();
}

test("workflow: dispatch trigger takes a required prompt", () => {
  assert.match(workflow, /workflow_dispatch:/);
  const inputs = workflow.slice(workflow.indexOf("workflow_dispatch:"));
  assert.match(inputs, /prompt:/);
  assert.match(inputs, /required: true/);
  assert.match(inputs, /type: string/);
});

test("workflow: authenticates with the MLAI secrets, not a bare value", () => {
  assert.match(workflow, /secrets\.MLAI_API_KEY/);
  assert.match(workflow, /secrets\.MLAI_ROUTINE_ID/);
  assert.match(workflow, /Authorization: Bearer \$\{MLAI_API_KEY\}/);
  assert.match(workflow, /https:\/\/code\.ml\.ai\/api\/routines\/\$\{ROUTINE_ID\}\/run/);
  assert.match(workflow, /Idempotency-Key/);
});

test("workflow: carries the AGENTS.md contract into the run", () => {
  const start = workflow.indexOf("- name: Start the routine");
  assert.notEqual(start, -1);
  const nextStep = workflow.indexOf("\n      - name:", start + 1);
  const section = nextStep === -1 ? workflow.slice(start) : workflow.slice(start, nextStep);
  for (const needle of [
    "assets/vendor/gsap.min.js",
    "30 seconds",
    "out/post.txt",
    "out/video.mp4",
    "gh release create",
    "AGENTS.md",
  ]) {
    assert.ok(section.includes(needle), `contract no longer mentions ${needle}`);
  }
});

test("workflow: maps every documented status code", () => {
  const script = stepRun("Start the routine");
  for (const code of ["401", "402", "404", "409", "429", "000"]) {
    assert.match(script, new RegExp(`^\\s+${code}\\)`, "m"), `no branch for HTTP ${code}`);
  }
  assert.ok(script.includes("200 | 202"), "success branch must accept 200 (duplicate) and 202 (started)");
});

// Guardrail eval: run the workflow's own validation step with real inputs and
// check its exit code and message. No network, no secrets, no GitHub needed.
function runGuard(prompt, key, routine) {
  const script = stepRun("Check the prompt and secrets");
  return spawnSync("bash", ["-c", script], {
    env: { PATH: process.env.PATH, PROMPT: prompt, MLAI_API_KEY: key, MLAI_ROUTINE_ID: routine },
    encoding: "utf8",
  });
}

const cases = [
  { name: "valid prompt and secrets", prompt: "Neon deep-sea promo", key: "mlai_sk_test", routine: "r1", code: 0, says: "look valid" },
  { name: "empty prompt", prompt: "   ", key: "mlai_sk_test", routine: "r1", code: 1, says: "prompt input is empty" },
  { name: "missing key", prompt: "Anything", key: "", routine: "r1", code: 1, says: "Add the MLAI_API_KEY" },
  { name: "missing routine", prompt: "Anything", key: "mlai_sk_test", routine: "", code: 1, says: "MLAI_ROUTINE_ID" },
  { name: "wrong key format", prompt: "Anything", key: "ghp_abc", routine: "r1", code: 1, says: "mlai_sk_" },
];

for (const c of cases) {
  test(`guardrail eval: ${c.name}`, () => {
    const result = runGuard(c.prompt, c.key, c.routine);
    assert.equal(result.status, c.code, result.stderr || result.stdout);
    const output = (result.stdout || "") + (result.stderr || "");
    assert.ok(output.includes(c.says), `expected "${c.says}" in output: ${output}`);
  });
}

test("studio: one prompt box starts a run through the Worker", () => {
  assert.match(app, /placeholder="Describe the video you want to make\.\.\."/);
  assert.match(app, /✨ Generate Video/);
  assert.match(app, /fetch\(api\("\/dispatch"\)/);
  assert.match(app, /duration: duration, fps: fps, resolution: resolution, mode: mode, style: styleMode/);
  assert.match(app, /id="seg-style"/);
  for (const value of ["auto", "2d-motion", "3d-roblox", "3d-pixar"]) {
    assert.match(app, new RegExp(`data-value="${value}"`), `the ${value} visual mode pill is missing`);
  }
  assert.ok(!app.includes('name="niche"'), "niche picker should be gone");
  assert.ok(!app.includes("npx hyperframes render"), "CLI command block should be gone");
});

test("studio: no GitHub token or API key reaches the browser", () => {
  assert.match(app, /var WORKER_URL = "https:\/\/hyperframes-studio\.jmoon028\.workers\.dev"/);
  for (const needle of ["PAT_KEY", "Personal access token", "ghp_", "github_pat_", "Authorization"]) {
    assert.ok(!app.includes(needle), `app.html still carries the token flow: ${needle}`);
  }
  assert.match(app, /https:\/\/api\.github\.com\/repos\/" \+ REPO \+ "\/releases/, "releases keep the direct fallback");
  assert.match(app, /fetchReleases\(api\("\/releases"\)\)/, "releases go through the Worker when it is configured");
});

test("studio: polls the Worker and reloads out/video.mp4 when it completes", () => {
  assert.match(app, /fetch\(api\("\/status"/);
  assert.match(app, /run\.status === "completed"/);
  assert.match(app, /run\.conclusion === "success"/);
  assert.match(app, /video\.src = "out\/video\.mp4\?t=" \+ Date\.now\(\)/);
  assert.match(app, /var POLL_MS = 10000/);
  assert.match(app, /var POLL_LIMIT_MS = 45 \* 60 \* 1000/);
});

test("studio: Free vs Pro, PayPal and the code box come from the Worker", () => {
  assert.match(app, /var PRO_CODE_KEY = "mlai-pro-code"/);
  assert.match(app, /var GEN_LIMIT = 3/);
  assert.match(app, /var EXTEND_LIMIT = 3/);
  assert.match(app, /fetch\(api\("\/verify-pro"\)/, "codes are checked by the Worker, not in the page");
  assert.match(app, /"➕ Extend \(" \+ extendRemaining \+ "\/" \+ EXTEND_LIMIT \+ "\)"/);
  assert.match(app, /id="seg-fps"/);
  assert.match(app, /id="seg-resolution"/);
  assert.match(app, /data-value="1440p"/);
  assert.match(app, /id="pro-dialog"/);
  assert.match(app, /href="https:\/\/paypal\.me"/);
  assert.match(app, /id="show-code"/);
  assert.match(app, /id="code-box" hidden/);
  assert.match(app, /id="pro-countdown"/);
  assert.match(app, /applyQuota\(res\.payload\.quota\)/);
  assert.match(app, /payload\.error === "quota_exceeded"/);
  assert.ok(!app.includes("PRO-8492"), "the code list never ships in the page");
  assert.ok(!app.includes("1440x2560"), "the page speaks 1440p, not raw pixels");
});

test("studio: keeps the player, the releases gallery and the QR support", () => {
  assert.match(app, /<video\s+id="preview-video"\s+src="out\/video\.mp4"/);
  assert.match(app, /id="releases-dialog"/);
  assert.match(app, /id="support-dialog"/);
  assert.match(app, /assets\/gcash-qr\.png/);
  assert.match(app, /assets\/maya-qr\.png/);
  assert.ok(!/tel:|\+63|09\d{9}/.test(app), "support must stay QR-only: no phone numbers");
});
