import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const workflow = readFileSync(".github/workflows/generate-video.yml", "utf8");
const app = readFileSync("app.html", "utf8");
const wrangler = readFileSync("wrangler.toml", "utf8");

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

test("workflow: takes a jobId and an aspect ratio per run", () => {
  const inputs = workflow.slice(workflow.indexOf("workflow_dispatch:"));
  assert.match(inputs, /jobId:/);
  assert.match(inputs, /extendFrom:/);
  assert.match(inputs, /aspectRatio:/);
  for (const ratio of ['"9:16"', '"16:9"', '"1:1"']) {
    assert.ok(inputs.includes(ratio), `aspect ratio ${ratio} is missing from the dispatch inputs`);
  }
  // One concurrency lane per job: two people rendering at once do not queue behind each other.
  assert.match(workflow, /group: generate-video-\$\{\{ inputs\.jobId \|\| github\.run_id \}\}/);
});

test("workflow: renders to this job's files and publishes this job's tag", () => {
  const script = stepRun("Start the routine");
  assert.match(script, /out_file="out\/anim8reel-\$\{JOB_ID\}\.mp4"/);
  assert.match(script, /last_frame="out\/last_frame-\$\{JOB_ID\}\.png"/);
  assert.match(script, /release_tag="job-\$\{JOB_ID\}"/);
  // 1080p long edge 1920, 720p 1280, 1440p 2560 — derived, not hard-coded per shape.
  assert.match(script, /width=\$\(\(base \* 16 \/ 9\)\)/);
  assert.match(script, /height=\$\(\(base \* 16 \/ 9\)\)/);
  for (const base of ["720p) base=720", "1440p) base=1440", "*) base=1080"]) {
    assert.ok(script.includes(base), `resolution ${base} is not mapped to a canvas`);
  }
});

test("workflow: the routine contract carries the per-job paths and the canvas", () => {
  const start = workflow.indexOf("- name: Start the routine");
  const nextStep = workflow.indexOf("\n      - name:", start + 1);
  const section = nextStep === -1 ? workflow.slice(start) : workflow.slice(start, nextStep);
  assert.match(section, /This job: jobId \$\{JOB_ID\}/);
  assert.match(section, /data-width\/data-height/);
  assert.match(section, /out\/anim8reel-<jobId>\.mp4/);
  assert.match(section, /release tag \$\{release_tag\}/);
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
  assert.match(app, /var body = \{/);
  assert.match(app, /prompt: prompt,/);
  assert.match(app, /resolution: resolution,/);
  assert.match(app, /mode: mode,/);
  assert.match(app, /style: styleMode,/);
  assert.match(app, /aspectRatio: aspectRatio/);
  assert.match(app, /jobId: jobId/);
  assert.match(app, /var jobId = newJobId\(\)/);
  assert.match(app, /id="seg-aspect"/);
  assert.match(app, /id="seg-style"/);
  for (const value of ["auto", "2d-motion", "3d-roblox", "3d-pixar"]) {
    assert.match(app, new RegExp(`data-value="${value}"`), `the ${value} visual mode pill is missing`);
  }
  assert.ok(!app.includes('name="niche"'), "niche picker should be gone");
  assert.ok(!app.includes("npx hyperframes render"), "CLI command block should be gone");
});

test("studio: no GitHub token or API key reaches the browser", () => {
  assert.match(app, /var WORKER_URL = "https:\/\/hyperframes-studio\.jmoon028\.workers\.dev"/);
  for (const needle of ["PAT_KEY", "Personal access token", "ghp_", "github_pat_"]) {
    assert.ok(!app.includes(needle), `app.html still carries the token flow: ${needle}`);
  }
  // The one Authorization header the page sets is this device's Worker session
  // token; no GitHub credential is ever read in the browser.
  assert.ok(!/\$\{(GH|GITHUB)_TOKEN\}/.test(app), "app.html must not reference a GitHub token");
  assert.match(app, /headers\.Authorization = "Bearer " \+ token/);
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

test("studio: the Worker config never carries live Pro codes", () => {
  assert.ok(
    !/\bPRO-\d{4}\b/.test(wrangler),
    "wrangler.toml is committed: Pro codes belong in the PRO_CODES secret, never in it",
  );
  assert.match(wrangler, /PRO_CODES\s+comma-separated Pro codes/);
});

test("studio: keeps the player, the releases gallery and the QR support", () => {
  assert.match(app, /<video\s+id="preview-video"\s+src="out\/video\.mp4"/);
  assert.match(app, /id="releases-dialog"/);
  assert.match(app, /id="support-dialog"/);
  assert.match(app, /assets\/gcash-qr\.png/);
  assert.match(app, /assets\/maya-qr\.png/);
  assert.ok(!/tel:|\+63|09\d{9}/.test(app), "support must stay QR-only: no phone numbers");
});

test("studio: My History keeps each finished job in localStorage", () => {
  assert.match(app, /var HISTORY_KEY = "anim8reel_history"/);
  assert.match(app, /localStorage\.setItem\(HISTORY_KEY, JSON\.stringify\(list\.slice\(0, HISTORY_MAX\)\)\)/);
  // The stored record carries every field the history card renders.
  for (const field of ["jobId", "prompt", "style", "aspectRatio", "duration", "videoUrl", "lastFrameUrl", "timestamp"]) {
    assert.match(app, new RegExp(`^\\s+${field}:`, "m"), `history entries must save ${field}`);
  }
  assert.ok(app.includes('"out/anim8reel-" + jobId + ".mp4"'), "the job's video path is not built");
  assert.ok(app.includes('"out/last_frame-" + jobId + ".png"'), "the job's last frame path is not built");
});

test("studio: download links only point at a published file", () => {
  // No placeholder targets and no repo-path downloads: a missing file 404s on
  // Pages and GitHub's 404 page leads to docs.github.com.
  assert.ok(!app.includes("about:blank"), "story cards must not point at about:blank");
  assert.match(app, /function downloadableUrl\(url\)/);
  assert.match(app, /if \(downloadableUrl\(opts\.downloadUrl\)\)/);
  assert.ok(app.includes("/^https?:\\/\\//.test(url)"), "downloads must require an absolute http(s) URL");
  // History records keep the release asset separate from the may-not-exist repo path.
  assert.match(app, /videoUrl: mp4 \|\| paths\.video,/);
  assert.match(app, /downloadUrl: mp4,/);
  assert.match(app, /Download appears once this render's release is published\./);
});

test("studio: the feed has My History and Community Stories tabs with playable cards", () => {
  assert.match(app, /role="tablist"/);
  assert.match(app, /id="tab-history"/);
  assert.match(app, /id="tab-community"/);
  assert.match(app, /id="feed-history"/);
  assert.match(app, /id="feed-community"/);
  assert.match(app, /My History/);
  assert.match(app, /Community Stories/);
  // Community releases render as a <video> card, not a bare link list.
  assert.match(app, /document\.createElement\("video"\)/);
  assert.match(app, /document\.createElement\("li"\)/);
});

test("studio: the aspect pills adapt the player and the canvas", () => {
  for (const ratio of ['data-value="9:16"', 'data-value="16:9"', 'data-value="1:1"']) {
    assert.match(app, new RegExp(ratio), `the ${ratio} pill is missing`);
  }
  assert.match(app, /--video-aspect/);
  assert.match(app, /aspect-ratio: var\(--video-aspect\)/);
  assert.match(app, /panel\.style\.setProperty\("--video-aspect", aspectCss\(aspectRatio\)\)/);
  assert.match(app, /if \(aspectRatio === "16:9"\) return \{ width: long, height: base \}/);
  assert.match(app, /if \(aspectRatio === "1:1"\) return \{ width: base, height: base \}/);
  assert.ok(!app.includes("1440x2560"), "the page speaks 1440p, not raw pixels");
});

test("studio: the Pro panel signs a device in and redeems a code through the Worker", () => {
  // Session row: state pill, one line about the device, and a sign-in button.
  assert.match(app, /id="session-pill"/);
  assert.match(app, /id="session-state"/);
  assert.match(app, /id="session-device"/);
  assert.match(app, /id="session-btn"/);
  assert.match(app, /Sign out/);
  // Session endpoints, with the token sent as a bearer header.
  assert.match(app, /api\("\/auth\/session"\)/);
  assert.match(app, /api\("\/auth\/logout"\)/);
  assert.match(app, /headers\.Authorization = "Bearer " \+ token/);
  // Redemption is the path the claim button takes, and it says why 409 happens.
  assert.match(app, /api\("\/redeem-pro"\)/);
  assert.match(app, /body: JSON\.stringify\(\{ code: code, deviceId: deviceId\(\) \}\)/);
  assert.match(app, /res\.status === 409/);
  assert.match(app, /already active on another device/);
  // A device id is stored once and reused; dispatch carries it.
  assert.match(app, /var DEVICE_KEY = "anim8reel_device"/);
  assert.match(app, /var SESSION_KEY = "anim8reel_session"/);
  assert.match(app, /body\.deviceId = deviceId\(\)/);
  // The old single check stays as the fallback for a proxy without the route.
  assert.match(app, /if \(res\.status === 404\) return verifyCode\(code\)/);
  assert.match(app, /api\("\/verify-pro"\)/);
});

test("studio: the Pro panel scrolls as one sheet, so no section is cut off on a phone", () => {
  // The dialog itself is the scroll container; .dialog-body must not shrink, or
  // the lower half of the panel (code box, Activate button) spills out of the box.
  assert.match(app, /\.dialog-body\s*\{[^}]*flex: none;/);
  assert.match(app, /\.dialog-body\s*\{[^}]*overflow: visible;/);
  // Every reset scrolls the dialog, not the body that no longer scrolls.
  assert.match(app, /function scrollDialogTop\(dlg\)[\s\S]{0,600}?dlg\.scrollTop = 0;/);
  assert.match(app, /function openPro\([\s\S]{0,4000}?scrollDialogTop\(proDialog\);/);
  assert.match(app, /function resetPanelScroll\([\s\S]{0,400}?scrollDialogTop\(proDialog\);/);
});

test("studio: the Connect link is minted by the Worker, never by a key in the page", () => {
  // The link lives in the session row and is filled from the Worker's payload.
  assert.match(app, /id="session-connect"/);
  // The Go Pro trigger answers to both stable hooks the studio has shipped.
  assert.match(app, /id="unlock-pro"[\s\S]{0,160}id="pro-open"/);
  assert.match(app, /pipedreamLink = res\.payload\.pipedream && res\.payload\.pipedream\.status === "linked"/);
  assert.match(app, /sessionConnect\.href = live\.connectUrl/);
  // A stale link is refreshed through the Worker route, not by calling Pipedream.
  assert.match(app, /api\("\/auth\/pipedream"\)/);
  assert.match(app, /refreshPipedreamLink\(\)/);
  // No Pipedream credential, token endpoint or client id ships in the page.
  assert.ok(!/PIPEDREAM_CLIENT|PIPEDREAM_PROJECT|pd-client|api\.pipedream\.com/.test(app));
  assert.ok(!app.includes("oauth/token"), "the client-credentials exchange stays on the Worker");
});
