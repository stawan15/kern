import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sanitizeTerminalText } from "../../src/util/format.ts";
import type { Usage } from "../../src/types.ts";
import { MAX_TIMEOUT_MS, runProcess } from "../shared/process.ts";

export interface SwebenchTask {
  instance_id: string;
  problem_statement: string;
  repo_dir?: string;
  image?: string;
}

export interface SwebenchTaskMetric {
  instance_id: string;
  mode: "local" | "docker";
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  usage: Usage | null;
  steps: number | null;
  tools: number | null;
  errors: string[];
  patchBytes: number;
  error?: string;
}

export interface SwebenchAdapterOptions {
  predictionsPath: string;
  metricsPath?: string;
  modelName?: string;
  kernBinary?: string;
  provider?: string;
  model?: string;
  baseUrl?: string;
  effort?: string;
  mode?: string;
  maxSteps?: number;
  allowSensitive?: boolean;
  timeoutMs?: number;
  docker?: boolean;
  platform?: string;
  imageTemplate?: string;
  dockerEnv?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  out?: (text: string) => void;
}

export interface SwebenchAdapterResult {
  predictionsPath: string;
  metricsPath?: string;
  tasks: number;
  failed: number;
  timedOut: number;
  metrics: SwebenchTaskMetric[];
}

interface KernJsonResult {
  ok?: boolean;
  exitCode?: number;
  text?: string;
  usage?: Usage;
  steps?: number;
  tools?: number;
  errors?: string[];
  toolEvents?: Array<{ name?: string }>;
}

interface CapturedRun {
  stdout: string;
  stderr?: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  patch: string;
  parseError?: string;
  infrastructureError?: string;
}

const DEFAULT_TIMEOUT_MS = 600_000;
const ENV_VAR = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");

export function parseSwebenchTasks(content: string): SwebenchTask[] {
  const tasks: SwebenchTask[] = [];
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]?.trim() ?? "";
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(
        `invalid task JSON on line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`task on line ${index + 1} must be a JSON object`);
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.instance_id !== "string" || !record.instance_id.trim()) {
      throw new Error(`task on line ${index + 1} is missing instance_id`);
    }
    if (typeof record.problem_statement !== "string" || !record.problem_statement.trim()) {
      throw new Error(`task on line ${index + 1} is missing problem_statement`);
    }
    const task: SwebenchTask = {
      instance_id: record.instance_id.trim(),
      problem_statement: record.problem_statement,
    };
    if (typeof record.repo_dir === "string" && record.repo_dir.trim()) {
      task.repo_dir = record.repo_dir;
    }
    if (typeof record.image === "string" && record.image.trim()) {
      task.image = record.image;
    }
    tasks.push(task);
  }
  if (tasks.length === 0) throw new Error("no tasks found in tasks file");
  const ids = new Set<string>();
  for (const task of tasks) {
    if (ids.has(task.instance_id)) throw new Error(`duplicate instance_id: ${task.instance_id}`);
    ids.add(task.instance_id);
  }
  return tasks;
}

const EFFORT_VALUES = new Set(["low", "medium", "high", "off"]);

export function validateSwebenchOptions(opts: SwebenchAdapterOptions): {
  mode: "auto" | "plan";
  maxSteps: number;
  effort?: string;
  timeoutMs: number;
} {
  const mode = (opts.mode ?? "auto").trim();
  if (mode !== "auto" && mode !== "plan") throw new Error("--mode must be auto or plan");
  const maxSteps = opts.maxSteps ?? 100;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 500) {
    throw new Error("--max-steps must be an integer between 1 and 500");
  }
  let effort: string | undefined;
  if (opts.effort !== undefined) {
    const normalized = opts.effort.trim().toLowerCase();
    if (!EFFORT_VALUES.has(normalized)) {
      throw new Error("--effort must be low, medium, high or off");
    }
    effort = normalized;
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`--timeout-ms must be a positive integer (max ${MAX_TIMEOUT_MS})`);
  }
  if (opts.platform !== undefined && !/^[A-Za-z0-9._/-]+$/.test(opts.platform.trim())) {
    throw new Error("--platform must be a Docker platform such as linux/amd64");
  }
  return { mode, maxSteps, ...(effort ? { effort } : {}), timeoutMs };
}

export function buildDockerCaptureScript(kernCall: string): string {
  return [
    "set +e",
    "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_EXTERNAL_DIFF GIT_PAGER GIT_DIFF_OPTS GIT_CONFIG GIT_CONFIG_GLOBAL GIT_CONFIG_SYSTEM GIT_CONFIG_COUNT GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "for kern_git_var in $(env | sed -n -e 's/^\\(GIT_CONFIG_KEY_[0-9][0-9]*\\)=.*/\\1/p' -e 's/^\\(GIT_CONFIG_VALUE_[0-9][0-9]*\\)=.*/\\1/p'); do unset \"$kern_git_var\" 2>/dev/null || true; done",
    `${kernCall} -p "$(cat /benchmark/prompt.txt)" > /benchmark/kern.json 2> /benchmark/kern.stderr`,
    "code=$?",
    'printf "%s" "$code" > /benchmark/exit.txt',
    "cd /testbed 2> /benchmark/git.stderr",
    "cd_code=$?",
    'printf "%s" "$cd_code" > /benchmark/cd.status',
    'if [ "$cd_code" -eq 0 ]; then',
    "  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null XDG_CONFIG_HOME=/tmp/kern-empty-xdg git --no-pager -c core.fsmonitor=false add -N . >/dev/null 2> /benchmark/git-add.stderr",
    "  add_code=$?",
    '  printf "%s" "$add_code" > /benchmark/git-add.status',
    "  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null XDG_CONFIG_HOME=/tmp/kern-empty-xdg git --no-pager -c core.fsmonitor=false diff --no-color --no-ext-diff --no-textconv > /benchmark/patch.diff 2> /benchmark/git-diff.stderr",
    "  diff_code=$?",
    '  printf "%s" "$diff_code" > /benchmark/git-diff.status',
    "else",
    "  printf '%s' 1 > /benchmark/git-add.status",
    "  printf '%s' 1 > /benchmark/git-diff.status",
    "fi",
    "exit 0",
  ].join("\n");
}

function buildArgs(opts: SwebenchAdapterOptions, prompt: string): string[] {
  const validated = validateSwebenchOptions(opts);
  const args: string[] = [];
  if (opts.provider) args.push("--provider", opts.provider);
  if (opts.baseUrl) args.push("--base-url", opts.baseUrl);
  if (opts.model) args.push("--model", opts.model);
  if (validated.effort) args.push("--effort", validated.effort);
  args.push("--mode", validated.mode, "--max-steps", String(validated.maxSteps), "--no-session");
  if (opts.allowSensitive) args.push("--allow-sensitive");
  args.push("--json", "-p", prompt);
  return args;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateSwebenchJson(value: unknown): {
  payload?: KernJsonResult;
  error?: string;
} {
  if (!isPlainObject(value)) return { error: "Kern JSON result is not an object" };
  if (typeof value.ok !== "boolean") return { error: "Kern JSON result ok must be a boolean" };
  if (typeof value.text !== "string") return { error: "Kern JSON result text must be a string" };
  if (value.errors !== undefined) {
    if (!Array.isArray(value.errors) || !value.errors.every((entry) => typeof entry === "string")) {
      return { error: "Kern JSON result errors must be an array of strings" };
    }
  }
  if (value.usage !== undefined) {
    if (!isPlainObject(value.usage)) return { error: "Kern JSON result usage must be an object" };
    for (const key of ["inputTokens", "outputTokens", "cacheReadTokens"] as const) {
      const field = value.usage[key];
      if (field !== undefined && (typeof field !== "number" || !Number.isFinite(field))) {
        return { error: `Kern JSON result usage.${key} must be a finite number` };
      }
    }
  }
  for (const key of ["steps", "tools"] as const) {
    const field = value[key];
    if (
      field !== undefined &&
      (typeof field !== "number" || !Number.isInteger(field) || field < 0)
    ) {
      return { error: `Kern JSON result ${key} must be a non-negative integer` };
    }
  }
  if (value.toolEvents !== undefined) {
    if (!Array.isArray(value.toolEvents)) {
      return { error: "Kern JSON result toolEvents must be an array" };
    }
    for (const event of value.toolEvents) {
      if (!isPlainObject(event) || typeof event.name !== "string") {
        return { error: "Kern JSON result toolEvents entries must be objects with a string name" };
      }
      if (event.ok !== undefined && typeof event.ok !== "boolean") {
        return { error: "Kern JSON result toolEvents[].ok must be a boolean" };
      }
    }
  }
  return { payload: value as KernJsonResult };
}

function parseJsonResult(stdout: string): { payload?: KernJsonResult; error?: string } {
  const lines = stdout.trim().split("\n").filter(Boolean);
  if (lines.length === 0) return { error: "Kern produced no JSON output" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(lines.at(-1) ?? "");
  } catch (error) {
    return {
      error: `invalid Kern JSON output: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return validateSwebenchJson(parsed);
}

export function describeSwebenchTaskErrors(input: {
  timedOut: boolean;
  infrastructureError?: string;
  exitCode: number | null;
  parseError?: string;
  payload?: KernJsonResult;
}): string | undefined {
  const parts: string[] = [];
  if (input.timedOut) parts.push("timed out");
  if (input.infrastructureError) parts.push(input.infrastructureError);
  if (!input.timedOut && input.parseError) parts.push(input.parseError);
  if (!input.timedOut && input.exitCode === null) parts.push("process did not start");
  else if (!input.timedOut && input.exitCode !== 0) {
    parts.push(`exit code ${String(input.exitCode)}`);
  }
  const payloadErrors = input.payload?.errors ?? [];
  if (input.payload && input.payload.ok !== true) {
    parts.push(
      payloadErrors.length > 0
        ? `agent reported failure: ${payloadErrors.join("; ")}`
        : "agent reported failure (ok=false)",
    );
  } else if (payloadErrors.length > 0) {
    parts.push(payloadErrors.join("; "));
  }
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function childEnv(base: Record<string, string | undefined>, configDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...base })) {
    if (typeof value === "string") env[key] = value;
  }
  env.KERN_CONFIG_DIR = configDir;
  env.NO_COLOR = "1";
  env.KERN_USAGE = "0";
  return env;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function gitSafeEnv(
  env: Record<string, string>,
  emptyConfigPath: string,
): Record<string, string> {
  const safe = { ...env };
  for (const key of Object.keys(safe)) {
    if (
      key === "GIT_DIR" ||
      key === "GIT_WORK_TREE" ||
      key === "GIT_INDEX_FILE" ||
      key === "GIT_EXTERNAL_DIFF" ||
      key === "GIT_PAGER" ||
      key === "GIT_DIFF_OPTS" ||
      key === "GIT_CONFIG" ||
      key === "GIT_CONFIG_GLOBAL" ||
      key === "GIT_CONFIG_SYSTEM" ||
      key === "GIT_CONFIG_COUNT" ||
      key.startsWith("GIT_CONFIG_KEY_") ||
      key.startsWith("GIT_CONFIG_VALUE_") ||
      key === "GIT_OBJECT_DIRECTORY" ||
      key === "GIT_ALTERNATE_OBJECT_DIRECTORIES"
    ) {
      delete safe[key];
    }
  }
  safe.GIT_CONFIG_NOSYSTEM = "1";
  safe.GIT_CONFIG_GLOBAL = emptyConfigPath;
  safe.GIT_CONFIG_SYSTEM = emptyConfigPath;
  safe.XDG_CONFIG_HOME = path.dirname(emptyConfigPath);
  safe.GIT_TERMINAL_PROMPT = "0";
  return safe;
}

function captureGitPatch(
  repoDir: string,
  env: Record<string, string>,
  emptyConfigPath: string,
): { patch: string; error?: string } {
  const safeEnv = gitSafeEnv(env, emptyConfigPath);
  const add = spawnSync(
    "git",
    ["--no-pager", "-c", "core.fsmonitor=false", "add", "-N", "."],
    {
      cwd: repoDir,
      env: safeEnv,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (add.error || add.status !== 0) {
    const detail = add.error?.message || add.stderr.trim() || `exit ${String(add.status)}`;
    return { patch: "", error: `git add -N failed: ${detail}` };
  }
  const diff = spawnSync(
    "git",
    [
      "--no-pager",
      "-c",
      "core.fsmonitor=false",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
    ],
    {
      cwd: repoDir,
      env: safeEnv,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (diff.error || diff.status !== 0) {
    const detail = diff.error?.message || diff.stderr.trim() || `exit ${String(diff.status)}`;
    return { patch: "", error: `git diff failed: ${detail}` };
  }
  return { patch: diff.stdout };
}

function cleanLine(value: string): string {
  return sanitizeTerminalText(value).replace(/[\r\n\t]+/g, " ").trim();
}

function cleanErrorDetail(value: string, maxLength = 200): string {
  return cleanLine(value).slice(0, maxLength);
}

function parseExitText(text: string | undefined): number | null {
  const value = text?.trim() ?? "";
  if (!/^-?\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

function makeCommand(opts: SwebenchAdapterOptions, prompt: string): string[] {
  const args = buildArgs(opts, prompt);
  if (opts.docker) {
    const binary = path.resolve(
      opts.cwd ?? process.cwd(),
      opts.kernBinary ?? path.join(REPO_ROOT, "dist", "release", "kern-linux-x64"),
    );
    return [binary, ...args];
  }
  if (opts.kernBinary) {
    return [path.resolve(opts.cwd ?? process.cwd(), opts.kernBinary), ...args];
  }
  return [process.execPath, path.join(REPO_ROOT, "src", "cli.ts"), ...args];
}

async function runLocalTask(
  task: SwebenchTask,
  opts: SwebenchAdapterOptions,
  env: Record<string, string>,
  emptyGitConfig: string,
): Promise<CapturedRun> {
  const repoDir = path.resolve(opts.cwd ?? process.cwd(), task.repo_dir ?? "");
  if (!task.repo_dir) {
    return {
      stdout: "",
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      patch: "",
      infrastructureError: "local task is missing repo_dir",
    };
  }
  if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) {
    return {
      stdout: "",
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      patch: "",
      infrastructureError: `repo_dir not found: ${repoDir}`,
    };
  }
  const timeoutMs = validateSwebenchOptions(opts).timeoutMs;
  const command = makeCommand(opts, task.problem_statement);
  const result = await runProcess(command, { cwd: repoDir, env, timeoutMs });
  const patch = captureGitPatch(repoDir, env, emptyGitConfig);
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    patch: patch.patch,
    ...(patch.error ? { infrastructureError: patch.error } : {}),
    ...(result.error && !result.timedOut ? { infrastructureError: result.error } : {}),
  };
}

export interface DockerCaptureInput {
  kernExit: number | null;
  patch: string;
  cdStatus: number | null;
  addStatus: number | null;
  diffStatus: number | null;
  cdStderr: string;
  addStderr: string;
  diffStderr: string;
  timedOut: boolean;
  baseError?: string;
}

export function resolveDockerCapture(input: DockerCaptureInput): {
  patch: string;
  error?: string;
} {
  const parts: string[] = [];
  if (input.baseError) parts.push(input.baseError);
  if (input.kernExit === null && !input.baseError && !input.timedOut) {
    parts.push("Kern exit status missing");
  }
  if (input.kernExit !== null) {
    if (input.cdStatus !== 0) {
      const detail = cleanErrorDetail(input.cdStderr);
      parts.push(`cd /testbed failed${detail ? `: ${detail}` : ""}`);
    }
    if (input.addStatus !== 0) {
      const detail = cleanErrorDetail(input.addStderr);
      parts.push(`git add -N failed${detail ? `: ${detail}` : ""}`);
    }
    if (input.diffStatus !== 0) {
      const detail = cleanErrorDetail(input.diffStderr);
      parts.push(`git diff failed${detail ? `: ${detail}` : ""}`);
    }
  }
  const error = parts.length > 0 ? parts.join("; ") : undefined;
  const clearPatch =
    input.timedOut ||
    input.kernExit === null ||
    input.baseError !== undefined ||
    input.cdStatus !== 0 ||
    input.addStatus !== 0 ||
    input.diffStatus !== 0;
  return { patch: clearPatch ? "" : input.patch, ...(error ? { error } : {}) };
}

async function runDockerTask(
  task: SwebenchTask,
  index: number,
  opts: SwebenchAdapterOptions,
  env: Record<string, string>,
  dockerEnv: string[],
): Promise<CapturedRun> {
  const imageTemplate = opts.imageTemplate;
  const image =
    task.image ??
    imageTemplate
      ?.replaceAll("{instance_id}", task.instance_id)
      .replaceAll("{instance_id_sanitized}", task.instance_id.replaceAll("__", "_1776_"));
  if (!image) {
    return {
      stdout: "",
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      patch: "",
      infrastructureError: "docker task has no image and --image-template was not provided",
    };
  }
  const binary = path.resolve(
    opts.cwd ?? process.cwd(),
    opts.kernBinary ?? path.join(REPO_ROOT, "dist", "release", "kern-linux-x64"),
  );
  if (!fs.existsSync(binary)) {
    return {
      stdout: "",
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      patch: "",
      infrastructureError: `Kern Linux binary not found: ${binary}`,
    };
  }
  const hostDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kern-swebench-docker-"));
  const containerName = `kern-swebench-${process.pid}-${index}-${Date.now().toString(36)}`;
  let result: Awaited<ReturnType<typeof runProcess>> | undefined;
  try {
    await fsp.writeFile(path.join(hostDir, "prompt.txt"), task.problem_statement, "utf8");
    const args = buildArgs(opts, task.problem_statement);
    const containerArgs = args.slice(0, -2);
    const kernCall = ["/usr/local/bin/kern", ...containerArgs.map(shellQuote)].join(" ");
    const script = buildDockerCaptureScript(kernCall);
    const dockerArgs = [
      "run",
      "--rm",
      "--name",
      containerName,
      ...(opts.platform ? ["--platform", opts.platform.trim()] : []),
      "-v",
      `${binary}:/usr/local/bin/kern:ro`,
      "-v",
      `${hostDir}:/benchmark:rw`,
      "-w",
      "/testbed",
      "-e",
      "KERN_CONFIG_DIR=/tmp/kern-config",
      "-e",
      "NO_COLOR=1",
      ...dockerEnv.flatMap((key) => ["-e", key]),
      image,
      "sh",
      "-lc",
      script,
    ];
    const timeoutMs = validateSwebenchOptions(opts).timeoutMs;
    result = await runProcess(["docker", ...dockerArgs], { env, timeoutMs });
    const readHost = (name: string) =>
      fsp.readFile(path.join(hostDir, name), "utf8").catch(() => "");
    const stdout = await readHost("kern.json");
    const stderr = await readHost("kern.stderr");
    const patch = await readHost("patch.diff");
    const exitText = await readHost("exit.txt");
    const kernExit = parseExitText(exitText);
    const exitCode = kernExit ?? result.exitCode;
    let baseError: string | undefined;
    if (result.error && !result.timedOut) baseError = result.error;
    else if (!result.timedOut && result.exitCode !== 0 && kernExit === null) {
      baseError = `docker run failed (exit ${String(result.exitCode)}): ${cleanErrorDetail(result.stderr)}`;
    }
    const resolved = resolveDockerCapture({
      kernExit,
      patch,
      cdStatus: await readHost("cd.status").then(parseExitText),
      addStatus: await readHost("git-add.status").then(parseExitText),
      diffStatus: await readHost("git-diff.status").then(parseExitText),
      cdStderr: await readHost("git.stderr"),
      addStderr: await readHost("git-add.stderr"),
      diffStderr: await readHost("git-diff.stderr"),
      timedOut: result.timedOut,
      ...(baseError ? { baseError } : {}),
    });
    return {
      stdout,
      stderr,
      exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      patch: resolved.patch,
      ...(resolved.error ? { infrastructureError: resolved.error } : {}),
    };
  } finally {
    if (!result || result.timedOut || result.error || result.exitCode !== 0) {
      spawnSync("docker", ["rm", "-f", containerName], {
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
    }
    await fsp.rm(hostDir, { recursive: true, force: true });
  }
}

export function predictionModelName(opts: SwebenchAdapterOptions): string {
  if (opts.modelName?.trim()) return opts.modelName.trim();
  return `kern/${opts.provider?.trim() || "auto"}/${opts.model?.trim() || "unknown"}`;
}

export function validateDockerEnvNames(names: readonly string[] | undefined): string[] {
  const result: string[] = [];
  for (const name of names ?? []) {
    const trimmed = name.trim();
    if (!ENV_VAR.test(trimmed) || trimmed === "__proto__") {
      throw new Error(`invalid docker env variable name: ${name}`);
    }
    if (!result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

export async function runSwebenchTasks(
  tasks: readonly SwebenchTask[],
  opts: SwebenchAdapterOptions,
): Promise<SwebenchAdapterResult> {
  const validated = validateSwebenchOptions(opts);
  if (tasks.length === 0) throw new Error("no tasks to run");
  const mode = opts.docker ? "docker" : "local";
  const dockerEnv = validateDockerEnvNames(opts.dockerEnv);
  const timeoutMs = validated.timeoutMs;
  if (mode === "docker") {
    if (opts.kernBinary) {
      const binary = path.resolve(opts.cwd ?? process.cwd(), opts.kernBinary);
      if (!fs.existsSync(binary)) throw new Error(`Kern Linux binary not found: ${binary}`);
    }
    for (const key of dockerEnv) {
      const value = opts.env?.[key] ?? process.env[key];
      if (typeof value !== "string" || value.length === 0) {
        throw new Error(`missing value for docker env variable: ${key}`);
      }
    }
  }
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "kern-swebench-"));
  const configDir = path.join(root, "config");
  await fsp.mkdir(configDir, { recursive: true });
  const emptyGitConfig = path.join(configDir, "empty-gitconfig");
  await fsp.writeFile(emptyGitConfig, "", "utf8");
  const env = childEnv(opts.env ?? {}, configDir);
  const modelName = predictionModelName(opts);
  const predictions: Array<{
    instance_id: string;
    model_name_or_path: string;
    model_patch: string;
  }> = [];
  const metrics: SwebenchTaskMetric[] = [];
  try {
    for (let index = 0; index < tasks.length; index++) {
      const task = tasks[index]!;
      const run =
        mode === "docker"
          ? await runDockerTask(task, index, opts, env, dockerEnv)
          : await runLocalTask(task, opts, env, emptyGitConfig);
      const parsed = parseJsonResult(run.stdout);
      const payload = parsed.payload;
      const errors = Array.isArray(payload?.errors)
        ? payload.errors.map((value) => String(value))
        : [];
      const error = describeSwebenchTaskErrors({
        timedOut: run.timedOut,
        ...(run.infrastructureError ? { infrastructureError: run.infrastructureError } : {}),
        exitCode: run.exitCode,
        ...(parsed.error ? { parseError: parsed.error } : {}),
        ...(payload ? { payload } : {}),
      });
      const ok =
        error === undefined &&
        !run.timedOut &&
        run.exitCode === 0 &&
        payload?.ok === true;
      const metric: SwebenchTaskMetric = {
        instance_id: task.instance_id,
        mode,
        ok,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        durationMs: run.durationMs,
        usage: payload?.usage ?? null,
        steps: typeof payload?.steps === "number" ? payload.steps : null,
        tools: typeof payload?.tools === "number" ? payload.tools : null,
        errors,
        patchBytes: Buffer.byteLength(run.patch, "utf8"),
        ...(error ? { error } : {}),
      };
      predictions.push({
        instance_id: task.instance_id,
        model_name_or_path: modelName,
        model_patch: run.patch,
      });
      metrics.push(metric);
      opts.out?.(
        `${cleanLine(task.instance_id)}: ${ok ? "ok" : "failed"}${
          error ? ` (${cleanLine(error)})` : ""
        } | ${run.durationMs}ms | patch ${metric.patchBytes}B\n`,
      );
    }
    const predictionsPath = path.resolve(opts.cwd ?? process.cwd(), opts.predictionsPath);
    await fsp.mkdir(path.dirname(predictionsPath), { recursive: true });
    await fsp.writeFile(
      predictionsPath,
      predictions.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      "utf8",
    );
    let metricsPath: string | undefined;
    if (opts.metricsPath) {
      metricsPath = path.resolve(opts.cwd ?? process.cwd(), opts.metricsPath);
      await fsp.mkdir(path.dirname(metricsPath), { recursive: true });
      await fsp.writeFile(
        metricsPath,
        metrics.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
        "utf8",
      );
    }
    return {
      predictionsPath,
      ...(metricsPath ? { metricsPath } : {}),
      tasks: tasks.length,
      failed: metrics.filter((metric) => !metric.ok).length,
      timedOut: metrics.filter((metric) => metric.timedOut).length,
      metrics,
    };
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

interface CliOptions {
  tasksPath: string;
  adapter: SwebenchAdapterOptions;
  help: boolean;
}

function parseCli(argv: string[]): CliOptions {
  let tasksPath = "";
  let predictionsPath = "";
  const adapter: SwebenchAdapterOptions = { predictionsPath: "" };
  let help = false;
  const dockerEnv: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    const take = (flag: string): string => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${flag} needs a value`);
      return value;
    };
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--tasks") tasksPath = take(arg);
    else if (arg === "--predictions") predictionsPath = take(arg);
    else if (arg === "--metrics") adapter.metricsPath = take(arg);
    else if (arg === "--model-name") adapter.modelName = take(arg);
    else if (arg === "--platform") adapter.platform = take(arg);
    else if (arg === "--binary") adapter.kernBinary = take(arg);
    else if (arg === "--provider") adapter.provider = take(arg);
    else if (arg === "--model") adapter.model = take(arg);
    else if (arg === "--base-url") adapter.baseUrl = take(arg);
    else if (arg === "--effort") adapter.effort = take(arg);
    else if (arg === "--mode") adapter.mode = take(arg);
    else if (arg === "--max-steps") adapter.maxSteps = Number(take(arg));
    else if (arg === "--timeout-ms") adapter.timeoutMs = Number(take(arg));
    else if (arg === "--allow-sensitive") adapter.allowSensitive = true;
    else if (arg === "--docker") adapter.docker = true;
    else if (arg === "--image-template") adapter.imageTemplate = take(arg);
    else if (arg === "--docker-env") dockerEnv.push(take(arg));
    else throw new Error(`unknown option: ${arg}`);
  }
  if (dockerEnv.length > 0) adapter.dockerEnv = dockerEnv;
  adapter.predictionsPath = predictionsPath;
  return { tasksPath, adapter, help };
}

if (import.meta.main) {
  try {
    const parsed = parseCli(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(
        [
          "Usage: bun benchmarks/swebench/run.ts --tasks <tasks.jsonl> --predictions <out.jsonl> [options]",
          "",
          "Task JSONL fields: instance_id, problem_statement; local mode needs repo_dir;",
          "docker mode needs image or --image-template.",
          "",
          "Options:",
          "  --tasks <file>           JSONL task list",
          "  --predictions <file>     output SWE-bench predictions JSONL",
          "  --metrics <file>         optional JSONL per-task metrics",
          "  --model-name <name>      model_name_or_path written to predictions (default kern/<provider>/<model>)",
          "  --platform <platform>    Docker platform for --docker (e.g. linux/amd64 for x86-only images)",
          "  --binary <path>          Kern binary (default: bun src/cli.ts locally; dist/release/kern-linux-x64 for --docker)",
          "  --provider <name>        Kern provider flag",
          "  --model <id>             Kern model flag",
          "  --base-url <url>         Kern --base-url flag",
          "  --effort <level>         low, medium, high or off",
          "  --mode <mode>            auto (default) or plan",
          "  --max-steps <n>          max model steps per task (default 100)",
          "  --allow-sensitive        pass --allow-sensitive to Kern",
          "  --timeout-ms <ms>        per-task timeout (default 600000)",
          "  --docker                 run each task in a Docker image at /testbed",
          "  --image-template <tpl>   image template with {instance_id} or {instance_id_sanitized}",
          "  --docker-env <NAME>      pass a host env var value into the container (repeatable)",
          "  --help                   show this help",
          "",
        ].join("\n"),
      );
    } else {
      if (!parsed.tasksPath) throw new Error("--tasks is required");
      if (!parsed.adapter.predictionsPath) throw new Error("--predictions is required");
      const tasks = parseSwebenchTasks(await fsp.readFile(path.resolve(parsed.tasksPath), "utf8"));
      const result = await runSwebenchTasks(tasks, {
        ...parsed.adapter,
        out: (text) => process.stderr.write(text),
      });
      process.stdout.write(
        `Wrote ${result.tasks} prediction(s) to ${cleanLine(result.predictionsPath)}` +
          (result.metricsPath ? ` and metrics to ${cleanLine(result.metricsPath)}` : "") +
          ` (${result.failed} task error(s), ${result.timedOut} timeout(s))\n`,
      );
    }
  } catch (error) {
    const message = cleanLine(error instanceof Error ? error.message : String(error));
    process.stderr.write(`error: ${message}\n`);
    process.exitCode = 2;
  }
}
