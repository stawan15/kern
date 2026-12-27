import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  formatLocalBenchmark,
  runLocalBenchmark,
  validateLocalPayload,
} from "../benchmarks/local/run.ts";
import { runProcess } from "../benchmarks/shared/process.ts";
import {
  buildDockerCaptureScript,
  describeSwebenchTaskErrors,
  parseSwebenchTasks,
  resolveDockerCapture,
  runSwebenchTasks,
  predictionModelName,
  validateDockerEnvNames,
  validateSwebenchJson,
  validateSwebenchOptions,
} from "../benchmarks/swebench/run.ts";
import { VERSION } from "../src/version.ts";

test("local harness benchmark runs mock scenarios and reports metrics", async () => {
  const result = await runLocalBenchmark({ trials: 1, warmup: 0, timeoutMs: 30_000 });
  expect(result.ok).toBe(true);
  expect(result.version).toBe(VERSION);
  expect(result.scenarios.map((summary) => summary.scenario)).toEqual([
    "text",
    "write",
    "tool-loop",
  ]);
  const [text, write, loop] = result.scenarios;
  expect(text).toMatchObject({
    ok: true,
    successes: 1,
    trials: 1,
    requestsMedian: 1,
    tokens: { inputTokens: 10, outputTokens: 2 },
  });
  expect(write).toMatchObject({
    ok: true,
    requestsMedian: 2,
    tokens: { inputTokens: 20, outputTokens: 4 },
  });
  expect(loop).toMatchObject({
    ok: true,
    requestsMedian: 3,
    tokens: { inputTokens: 30, outputTokens: 6 },
  });
  for (const summary of result.scenarios) {
    expect(summary.timingMs.median).toBeGreaterThan(0);
    expect(summary.sampleError).toBeUndefined();
  }
  const table = formatLocalBenchmark(result);
  expect(table).toContain("tool-loop");
  expect(table).not.toMatch(/[^\x20-\x7e\n]/);
});

test("local benchmark validates --json payload shape and option/timeout errors", async () => {
  expect(validateLocalPayload({ ok: true, text: "hi" })).toMatchObject({
    payload: { ok: true, text: "hi", toolEvents: [], errors: [] },
  });
  expect(validateLocalPayload(null).error).toContain("not an object");
  expect(validateLocalPayload([]).error).toContain("not an object");
  expect(validateLocalPayload({ ok: true, text: "x", toolEvents: {} }).error).toContain(
    "toolEvents must be an array",
  );
  expect(validateLocalPayload({ ok: true, text: "x", toolEvents: [null] }).error).toContain(
    "entries must be objects",
  );
  expect(validateLocalPayload({ ok: true, text: "x", errors: "boom" }).error).toContain(
    "errors must be an array of strings",
  );
  expect(
    validateLocalPayload({ ok: true, text: "x", usage: { inputTokens: "ten" } }).error,
  ).toContain("usage.inputTokens");
  expect(validateLocalPayload({ ok: "yes", text: "x" }).error).toContain("ok must be a boolean");

  await expect(runLocalBenchmark({ timeoutMs: 0 })).rejects.toThrow("timeoutMs");
  await expect(runLocalBenchmark({ timeoutMs: Number.NaN })).rejects.toThrow("timeoutMs");
  await expect(runLocalBenchmark({ timeoutMs: -5 })).rejects.toThrow("timeoutMs");
  const proc = Bun.spawn(
    [
      process.execPath,
      path.resolve(import.meta.dir, "../benchmarks/local/run.ts"),
      "--timeout-ms",
      "0",
      "--scenarios",
      "text",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  expect(code).toBe(2);
  expect(stderr).toContain("timeoutMs");
});

test("runProcess times out and escalates to kill even when child ignores SIGTERM", async () => {
  const script = [
    "process.on('SIGTERM', () => {});",
    "console.log('started');",
    "setInterval(() => {}, 1000);",
  ].join(" ");
  const result = await runProcess([process.execPath, "-e", script], {
    timeoutMs: 800,
    graceMs: 150,
  });
  expect(result.timedOut).toBe(true);
  expect(result.stdout).toContain("started");
  expect(result.durationMs).toBeLessThan(10_000);
  const missing = await runProcess(["definitely-not-a-real-command-kern"], { timeoutMs: 1_000 });
  expect(missing.error).toBeTruthy();
  expect(missing.exitCode).toBeNull();
  await expect(
    runProcess([process.execPath, "-e", ""], { timeoutMs: 2_147_483_647 }),
  ).rejects.toThrow("max 3600000");
});

test("runProcess kills descendant processes on timeout", async () => {
  if (process.platform === "win32") return;
  const script = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });",
    "child.unref();",
    "console.log(child.pid);",
    "process.on('SIGTERM', () => {});",
    "setInterval(() => {}, 1000);",
  ].join(" ");
  const result = await runProcess([process.execPath, "-e", script], {
    timeoutMs: 600,
    graceMs: 150,
  });
  expect(result.timedOut).toBe(true);
  const pid = Number(result.stdout.trim().split(/\s+/)[0]);
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  let alive = true;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      process.kill(pid, 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } catch {
      alive = false;
      break;
    }
  }
  if (alive) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
  expect(alive).toBe(false);
});

test("runProcess still kills a detached descendant that traps SIGTERM when root exits", async () => {
  if (process.platform === "win32") return;
  const script = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"] , { stdio: 'ignore', detached: true });",
    "child.unref();",
    "console.log(child.pid);",
    "process.on('SIGTERM', () => process.exit(0));",
    "setInterval(() => {}, 1000);",
  ].join(" ");
  const result = await runProcess([process.execPath, "-e", script], {
    timeoutMs: 500,
    graceMs: 200,
  });
  expect(result.timedOut).toBe(true);
  const pid = Number(result.stdout.trim().split(/\s+/)[0]);
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  let alive = true;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      process.kill(pid, 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } catch {
      alive = false;
      break;
    }
  }
  if (alive) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
  expect(alive).toBe(false);
});

test("parseSwebenchTasks validates JSONL tasks", () => {
  const tasks = parseSwebenchTasks(
    [
      JSON.stringify({ instance_id: "a__b-1", problem_statement: "fix it", repo_dir: "/tmp/x" }),
      "",
      JSON.stringify({ instance_id: "c__d-2", problem_statement: "test it", image: "img" }),
    ].join("\n"),
  );
  expect(tasks).toEqual([
    { instance_id: "a__b-1", problem_statement: "fix it", repo_dir: "/tmp/x" },
    { instance_id: "c__d-2", problem_statement: "test it", image: "img" },
  ]);
  expect(() => parseSwebenchTasks("")).toThrow("no tasks");
  expect(() => parseSwebenchTasks("{bad")).toThrow("invalid task JSON on line 1");
  expect(() => parseSwebenchTasks(JSON.stringify({ instance_id: "x" }))).toThrow(
    "missing problem_statement",
  );
  expect(() =>
    parseSwebenchTasks(
      [
        JSON.stringify({ instance_id: "x", problem_statement: "a" }),
        JSON.stringify({ instance_id: "x", problem_statement: "b" }),
      ].join("\n"),
    ),
  ).toThrow("duplicate instance_id");
  expect(validateDockerEnvNames(["OPENAI_API_KEY", "OPENAI_API_KEY", "KERN_API_KEY"])).toEqual([
    "OPENAI_API_KEY",
    "KERN_API_KEY",
  ]);
  expect(() => validateDockerEnvNames(["bad-name"])).toThrow("invalid docker env variable");
});

function sse(events: Array<string | Record<string, unknown>>): Response {
  const payload = events
    .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

let server: ReturnType<typeof Bun.serve>;
let baseUrl = "";
let root = "";

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "kern-bench-swebench-"));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as {
        messages?: Array<{ role?: string }>;
      };
      const lastRole = body.messages?.at(-1)?.role;
      if (lastRole === "user") {
        return sse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({ path: "answer.txt", content: "42\n" }),
                      },
                    },
                  ],
                },
              },
            ],
          },
          { usage: { prompt_tokens: 11, completion_tokens: 3 } },
          "[DONE]",
        ]);
      }
      return sse([
        { choices: [{ delta: { content: "done" } }] },
        { usage: { prompt_tokens: 13, completion_tokens: 2 } },
        "[DONE]",
      ]);
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}/v1`;
});

afterAll(async () => {
  server.stop(true);
  await fs.rm(root, { recursive: true, force: true });
});

test("Docker capture script passes POSIX sh syntax check", () => {
  if (process.platform === "win32") return;
  const sh = Bun.which("sh");
  if (!sh) return;
  const script = buildDockerCaptureScript("/usr/local/bin/kern --json");
  const result = spawnSync(sh, ["-n"], { input: script, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
});

test("SWE-bench option validation fails upfront and Docker capture script reports git failures", async () => {
  expect(validateSwebenchOptions({ predictionsPath: "x" })).toMatchObject({
    mode: "auto",
    maxSteps: 100,
    timeoutMs: 600_000,
  });
  expect(() => validateSwebenchOptions({ predictionsPath: "x", mode: "fast" })).toThrow("--mode");
  expect(() => validateSwebenchOptions({ predictionsPath: "x", effort: "max" })).toThrow("--effort");
  expect(() => validateSwebenchOptions({ predictionsPath: "x", maxSteps: 0 })).toThrow("--max-steps");
  expect(() => validateSwebenchOptions({ predictionsPath: "x", timeoutMs: 0 })).toThrow("--timeout-ms");
  expect(() => validateSwebenchOptions({ predictionsPath: "x", timeoutMs: 2_147_483_647 })).toThrow(
    "max 3600000",
  );
  expect(() => validateSwebenchOptions({ predictionsPath: "x", platform: "bad platform" })).toThrow(
    "--platform",
  );
  expect(predictionModelName({ predictionsPath: "x" })).toBe("kern/auto/unknown");
  expect(
    predictionModelName({ predictionsPath: "x", provider: "opencode-go", model: "deepseek-v4.1-flash" }),
  ).toBe("kern/opencode-go/deepseek-v4.1-flash");
  expect(predictionModelName({ predictionsPath: "x", modelName: "custom/name" })).toBe("custom/name");
  await expect(
    runSwebenchTasks(
      [{ instance_id: "missing__repo-1", problem_statement: "fix" }],
      { predictionsPath: path.join(root, "invalid.jsonl"), mode: "fast" },
    ),
  ).rejects.toThrow("--mode");

  const script = buildDockerCaptureScript("/usr/local/bin/kern --json");
  expect(script).toContain("cd /testbed");
  expect(script).toContain("git-add.status");
  expect(script).toContain("git-diff.status");
  expect(script).toContain("--no-ext-diff");
  expect(script).toContain("--no-textconv");
  expect(script).toContain("GIT_CONFIG_GLOBAL=/dev/null");
  expect(script).toContain("unset GIT_DIR");
  expect(script).toContain("GIT_CONFIG_KEY_");
  // Docker platform is passed as a run flag when configured.
  expect(script).toContain("core.fsmonitor=false");
  expect(script).toContain("exit 0");

  const failedAdd = resolveDockerCapture({
    kernExit: 0,
    patch: "partial diff",
    cdStatus: 0,
    addStatus: 1,
    diffStatus: 0,
    cdStderr: "",
    addStderr: "add failed",
    diffStderr: "",
    timedOut: false,
  });
  expect(failedAdd.patch).toBe("");
  expect(failedAdd.error).toContain("git add -N failed: add failed");
  const failedDiff = resolveDockerCapture({
    kernExit: 0,
    patch: "partial diff",
    cdStatus: 0,
    addStatus: 0,
    diffStatus: 2,
    cdStderr: "",
    addStderr: "",
    diffStderr: "diff failed\x1b[31m",
    timedOut: false,
  });
  expect(failedDiff.patch).toBe("");
  expect(failedDiff.error).toContain("git diff failed: diff failed");
  expect(failedDiff.error).not.toContain("\x1b");
  expect(
    resolveDockerCapture({
      kernExit: 0,
      patch: "diff --git a/x b/x",
      cdStatus: 0,
      addStatus: 0,
      diffStatus: 0,
      cdStderr: "",
      addStderr: "",
      diffStderr: "",
      timedOut: false,
    }),
  ).toEqual({ patch: "diff --git a/x b/x" });
  expect(
    resolveDockerCapture({
      kernExit: 0,
      patch: "partial",
      cdStatus: 0,
      addStatus: 0,
      diffStatus: 0,
      cdStderr: "",
      addStderr: "",
      diffStderr: "",
      timedOut: true,
    }).patch,
  ).toBe("");
  const missingExit = resolveDockerCapture({
    kernExit: null,
    patch: "partial",
    cdStatus: null,
    addStatus: null,
    diffStatus: null,
    cdStderr: "",
    addStderr: "",
    diffStderr: "",
    timedOut: false,
  });
  expect(missingExit.patch).toBe("");
  expect(missingExit.error).toContain("exit status missing");

  expect(validateSwebenchJson({}).error).toContain("ok must be a boolean");
  expect(validateSwebenchJson({ ok: false, errors: ["boom"] }).error).toContain(
    "text must be a string",
  );
  expect(validateSwebenchJson({ ok: false, text: "x", errors: ["boom"] }).payload).toEqual({
    ok: false,
    text: "x",
    errors: ["boom"],
  });
  expect(
    describeSwebenchTaskErrors({
      timedOut: true,
      exitCode: 1,
      parseError: "invalid",
      payload: { ok: false, errors: ["boom"] },
    }),
  ).toBe("timed out; agent reported failure: boom");
  expect(
    describeSwebenchTaskErrors({
      timedOut: false,
      exitCode: 0,
      payload: { ok: false, errors: ["boom"] },
    }),
  ).toBe("agent reported failure: boom");
  expect(
    describeSwebenchTaskErrors({
      timedOut: false,
      exitCode: 0,
      parseError: "Kern JSON result ok must be a boolean",
    }),
  ).toContain("ok must be a boolean");
});

test("SWE-bench adapter runs a local checkout and writes predictions/metrics", async () => {
  const repo = path.join(root, "repo");
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(path.join(repo, "README.md"), "base\n");
  const git = (args: string[]) => {
    const result = spawnSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.error?.message ?? result.stderr}`);
    }
  };
  git(["init", "-q"]);
  git(["config", "user.email", "bench@example.test"]);
  git(["config", "user.name", "Benchmark Test"]);
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "initial"]);

  const fakeHome = path.join(root, "fake-home");
  await fs.mkdir(fakeHome, { recursive: true });
  await fs.writeFile(
    path.join(fakeHome, ".gitconfig"),
    "[diff]\n\texternal = /bin/false\n[core]\n\tfsmonitor = /bin/false\n",
  );
  const predictionsPath = path.join(root, "out", "predictions.jsonl");
  const metricsPath = path.join(root, "out", "metrics.jsonl");
  const progress: string[] = [];
  const result = await runSwebenchTasks(
    [
      {
        instance_id: "demo__task-1",
        problem_statement: "Write 42 to answer.txt",
        repo_dir: repo,
      },
    ],
    {
      predictionsPath,
      metricsPath,
      provider: "custom",
      model: "mock-model",
      baseUrl,
      env: {
        KERN_API_KEY: "benchmark-secret",
        GIT_DIR: "/nonexistent-git-dir",
        GIT_INDEX_FILE: "/nonexistent-index",
        GIT_EXTERNAL_DIFF: "/bin/false",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "diff.external",
        GIT_CONFIG_VALUE_0: "/bin/false",
        HOME: fakeHome,
      },
      timeoutMs: 30_000,
      out: (text) => progress.push(text),
    },
  );
  expect(result).toMatchObject({ tasks: 1, failed: 0, timedOut: 0 });
  expect(progress.join("")).toContain("demo__task-1: ok");
  const metric = result.metrics[0]!;
  expect(metric).toMatchObject({
    instance_id: "demo__task-1",
    mode: "local",
    ok: true,
    exitCode: 0,
    timedOut: false,
    usage: { inputTokens: 24, outputTokens: 5 },
    steps: 2,
    tools: 1,
    errors: [],
  });
  expect(metric.patchBytes).toBeGreaterThan(0);

  const predictions = (await fs.readFile(predictionsPath, "utf8"))
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          instance_id: string;
          model_name_or_path: string;
          model_patch: string;
        },
    );
  expect(predictions).toHaveLength(1);
  expect(predictions[0]?.instance_id).toBe("demo__task-1");
  expect(predictions[0]?.model_name_or_path).toBe("kern/custom/mock-model");
  expect(predictions[0]?.model_patch).toContain("diff --git a/answer.txt b/answer.txt");
  expect(predictions[0]?.model_patch).toContain("+42");
  expect(await fs.readFile(path.join(repo, "answer.txt"), "utf8")).toBe("42\n");
  const metricLines = (await fs.readFile(metricsPath, "utf8")).trim().split("\n");
  expect(metricLines).toHaveLength(1);
});

test("SWE-bench adapter records missing repo and docker env failures without crashing", async () => {
  const predictionsPath = path.join(root, "out", "failed-predictions.jsonl");
  const result = await runSwebenchTasks(
    [{ instance_id: "missing__repo-1", problem_statement: "fix" }],
    {
      predictionsPath,
      provider: "custom",
      model: "mock-model",
      baseUrl,
      env: { KERN_API_KEY: "benchmark-secret" },
      timeoutMs: 5_000,
    },
  );
  expect(result.failed).toBe(1);
  expect(result.metrics[0]?.ok).toBe(false);
  expect(result.metrics[0]?.error).toContain("missing repo_dir");
  expect(await fs.readFile(predictionsPath, "utf8")).toContain("missing__repo-1");

  await expect(
    runSwebenchTasks(
      [{ instance_id: "docker__task-1", problem_statement: "fix", image: "img" }],
      {
        predictionsPath,
        docker: true,
        provider: "custom",
        model: "mock-model",
        dockerEnv: ["KERN_TEST_MISSING_ENV"],
      },
    ),
  ).rejects.toThrow("missing value for docker env variable");
});

test("SWE-bench adapter reports git capture failures and sanitizes progress output", async () => {
  const nonGit = path.join(root, "not-a-git-repo");
  await fs.mkdir(nonGit, { recursive: true });
  const predictionsPath = path.join(root, "out", "git-failure.jsonl");
  const progress: string[] = [];
  const result = await runSwebenchTasks(
    [{ instance_id: "bad\x1b[31m\nforged", problem_statement: "write", repo_dir: nonGit }],
    {
      predictionsPath,
      provider: "custom",
      model: "mock-model",
      baseUrl,
      env: { KERN_API_KEY: "benchmark-secret" },
      timeoutMs: 30_000,
      out: (text) => progress.push(text),
    },
  );
  expect(result.failed).toBe(1);
  expect(result.metrics[0]?.ok).toBe(false);
  expect(result.metrics[0]?.error).toContain("git add -N failed");
  expect(result.metrics[0]?.patchBytes).toBe(0);
  const output = progress.join("");
  expect(output).not.toContain("\x1b");
  expect(output.trimEnd().split("\n")).toHaveLength(1);
  expect(output).toContain("bad forged");
  const predictions = (await fs.readFile(predictionsPath, "utf8")).trim().split("\n");
  expect(predictions).toHaveLength(1);
  expect(JSON.parse(predictions[0]!)).toMatchObject({
    instance_id: "bad\x1b[31m\nforged",
    model_name_or_path: "kern/custom/mock-model",
    model_patch: "",
  });
});
