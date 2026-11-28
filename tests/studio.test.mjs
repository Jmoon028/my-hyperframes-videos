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

test("studio: one prompt box starts the workflow", () => {
  assert.match(app, /placeholder="Describe the video you want to make\.\.\."/);
  assert.match(app, /✨ Generate Video/);
  assert.match(app, /\/actions\/workflows\/" \+ WORKFLOW \+ "\/dispatches/);
  assert.match(app, /JSON\.stringify\(\{ ref: "main", inputs: \{ prompt: prompt \} \}\)/);
  assert.ok(!app.includes('name="niche"'), "niche picker should be gone");
  assert.ok(!app.includes('name="duration"'), "duration picker should be gone");
  assert.ok(!app.includes("npx hyperframes render"), "CLI command block should be gone");
});

test("studio: token stays in localStorage and only leaves for api.github.com", () => {
  assert.match(app, /var PAT_KEY = "mlai-gh-pat"/);
  assert.match(app, /localStorage\.setItem\(PAT_KEY, value\)/);
  const fetches = [...app.matchAll(/fetch\(\s*"([^"]+)"/g)].map((m) => m[1]);
  for (const url of fetches) {
    assert.ok(
      url.includes("api.github.com") || url.includes("REPO"),
      `unexpected fetch target: ${url}`
    );
  }
  const absolute = fetches.filter((u) => u.startsWith("http"));
  for (const url of absolute) {
    assert.ok(url.startsWith("https://api.github.com/"), `token would be sent to ${url}`);
  }
});

test("studio: polls the run and reloads out/video.mp4 when it completes", () => {
  assert.match(app, /\/actions\/workflows\/" \+ WORKFLOW \+\s*"\/runs\?event=workflow_dispatch/);
  assert.match(app, /run\.status === "completed"/);
  assert.match(app, /run\.conclusion === "success"/);
  assert.match(app, /video\.src = "out\/video\.mp4\?t=" \+ Date\.now\(\)/);
  assert.match(app, /var POLL_MS = 10000/);
  assert.match(app, /var POLL_LIMIT_MS = 45 \* 60 \* 1000/);
});

test("studio: keeps the player, the releases gallery and the QR support", () => {
  assert.match(app, /<video\s+id="preview-video"\s+src="out\/video\.mp4"/);
  assert.match(app, /id="releases-dialog"/);
  assert.match(app, /id="support-dialog"/);
  assert.match(app, /assets\/gcash-qr\.png/);
  assert.match(app, /assets\/maya-qr\.png/);
  assert.ok(!/tel:|\+63|09\d{9}/.test(app), "support must stay QR-only: no phone numbers");
});
