import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sanitizeTerminalText } from "../../src/util/format.ts";
import { VERSION } from "../../src/version.ts";
import { MAX_TIMEOUT_MS, runProcess } from "../shared/process.ts";

export const LOCAL_SCENARIOS = ["text", "write", "tool-loop"] as const;
export type LocalScenario = (typeof LOCAL_SCENARIOS)[number];

export interface LocalBenchmarkOptions {
  trials?: number;
  warmup?: number;
  scenarios?: readonly LocalScenario[];
  binary?: string;
  timeoutMs?: number;
  out?: (text: string) => void;
}

export interface LocalScenarioSummary {
  scenario: LocalScenario;
  trials: number;
  successes: number;
  ok: boolean;
  timingMs: { min: number; median: number; mean: number; max: number };
  requestsMedian: number;
  tokens: { inputTokens: number; outputTokens: number };
  sampleError?: string;
}

export interface LocalBenchmarkResult {
  ok: boolean;
  version: string;
  trials: number;
  warmup: number;
  scenarios: LocalScenarioSummary[];
}

interface LocalJsonPayload {
  ok: boolean;
  text: string;
  usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };
  toolEvents: Array<{ name: string; ok?: boolean }>;
  errors: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Runtime validation for Kern's `--json` headless result object. */
export function validateLocalPayload(value: unknown): {
  payload?: LocalJsonPayload;
  error?: string;
} {
  if (!isPlainObject(value)) return { error: "Kern JSON result is not an object" };
  if (typeof value.ok !== "boolean") return { error: "Kern JSON result ok must be a boolean" };
  if (typeof value.text !== "string") return { error: "Kern JSON result text must be a string" };
  const usage: LocalJsonPayload["usage"] = {};
  if (value.usage !== undefined) {
    if (!isPlainObject(value.usage)) return { error: "Kern JSON result usage must be an object" };
    for (const key of ["inputTokens", "outputTokens", "cacheReadTokens"] as const) {
      const field = value.usage[key];
      if (field !== undefined && (typeof field !== "number" || !Number.isFinite(field))) {
        return { error: `Kern JSON result usage.${key} must be a finite number` };
      }
      if (typeof field === "number") usage[key] = field;
    }
  }
  const toolEvents: LocalJsonPayload["toolEvents"] = [];
  if (value.toolEvents !== undefined) {
    if (!Array.isArray(value.toolEvents)) {
      return { error: "Kern JSON result toolEvents must be an array" };
    }
    for (const event of value.toolEvents) {
      if (!isPlainObject(event)) return { error: "Kern JSON toolEvents entries must be objects" };
      if (typeof event.name !== "string") {
        return { error: "Kern JSON toolEvents[].name must be a string" };
      }
      if (event.ok !== undefined && typeof event.ok !== "boolean") {
        return { error: "Kern JSON toolEvents[].ok must be a boolean" };
      }
      toolEvents.push({ name: event.name, ...(typeof event.ok === "boolean" ? { ok: event.ok } : {}) });
    }
  }
  let errors: string[] = [];
  if (value.errors !== undefined) {
    if (!Array.isArray(value.errors) || !value.errors.every((entry) => typeof entry === "string")) {
      return { error: "Kern JSON result errors must be an array of strings" };
    }
    errors = [...value.errors];
  }
  return { payload: { ok: value.ok, text: value.text, usage, toolEvents, errors } };
}

function parseLocalPayload(stdout: string): { payload?: LocalJsonPayload; error?: string } {
  const lines = stdout.trim().split("\n").filter(Boolean);
  if (lines.length === 0) return { error: "Kern produced no JSON output" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(lines.at(-1) ?? "");
  } catch (error) {
    return {
      error: `invalid JSON output: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return validateLocalPayload(parsed);
}

function cleanLine(value: string): string {
  return sanitizeTerminalText(value).replace(/[\r\n\t]+/g, " ").trim();
}

interface MockResponse {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  requests: number;
  usage: { inputTokens?: number; outputTokens?: number };
  tools: string[];
  stdout: string;
  stderr: string;
  error?: string;
}

const PROMPTS: Record<LocalScenario, string> = {
  text: "Reply with benchmark ok",
  write: "Write hello to bench.txt",
  "tool-loop": "Write bench.txt then read it back",
};

function sse(events: Array<string | Record<string, unknown>>): Response {
  const payload = events
    .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

function textResponse(text: string): Response {
  return sse([
    { choices: [{ delta: { content: text } }] },
    { usage: { prompt_tokens: 10, completion_tokens: 2 } },
    "[DONE]",
  ]);
}

function toolCallResponse(id: string, name: string, args: Record<string, unknown>): Response {
  return sse([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id, function: { name, arguments: JSON.stringify(args) } },
            ],
          },
        },
      ],
    },
    { usage: { prompt_tokens: 10, completion_tokens: 2 } },
    "[DONE]",
  ]);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function childEnv(configDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  const keep = [
    "PATH",
    "HOME",
    "SystemRoot",
    "SystemDrive",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "WINDIR",
  ];
  for (const key of keep) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.KERN_CONFIG_DIR = configDir;
  env.KERN_API_KEY = "benchmark-local-key";
  env.KERN_USAGE = "0";
  env.NO_COLOR = "1";
  return env;
}

function processCommand(binary?: string): string[] {
  if (binary) return [path.resolve(binary)];
  return [process.execPath, path.resolve(import.meta.dir, "..", "..", "src", "cli.ts")];
}

async function runTrial(opts: {
  scenario: LocalScenario;
  baseUrl: string;
  root: string;
  configDir: string;
  command: string[];
  timeoutMs: number;
  currentScenario: (scenario: LocalScenario) => void;
  resetRequests: () => void;
  requestCount: () => number;
}): Promise<MockResponse> {
  const workspace = await fs.mkdtemp(path.join(opts.root, `ws-${opts.scenario}-`));
  opts.currentScenario(opts.scenario);
  opts.resetRequests();
  const args = [
    "--provider",
    "custom",
    "--base-url",
    opts.baseUrl,
    "--model",
    "benchmark-model",
    "--no-session",
    "--json",
    "--mode",
    "auto",
    "-p",
    PROMPTS[opts.scenario],
  ];
  try {
    const result = await runProcess([...opts.command, ...args], {
      cwd: workspace,
      env: childEnv(opts.configDir),
      timeoutMs: opts.timeoutMs,
    });
    const durationMs = result.durationMs;
    let payload: LocalJsonPayload | undefined;
    let error: string | undefined;
    if (result.timedOut) {
      error = "timed out";
    } else if (result.error) {
      error = result.error;
    } else {
      const parsed = parseLocalPayload(result.stdout);
      if (parsed.error) {
        error = parsed.error;
      } else {
        payload = parsed.payload!;
        const tools = payload.toolEvents.map((event) => event.name);
        const toolOk = payload.toolEvents.every((event) => event.ok !== false);
        if (result.exitCode !== 0) {
          error = `exit code ${String(result.exitCode)}`;
        } else if (!payload.ok) {
          error = payload.errors.join("; ") || "agent reported failure";
        } else if (opts.scenario === "text" && payload.text !== "benchmark ok") {
          error = `unexpected text: ${String(payload.text)}`;
        } else if (opts.scenario === "write") {
          const content = await fs
            .readFile(path.join(workspace, "bench.txt"), "utf8")
            .catch(() => "");
          if (tools.join(",") !== "write" || !toolOk || content !== "hello\n") {
            error = `write scenario check failed (tools=${tools.join(",")} content=${JSON.stringify(content)})`;
          }
        } else if (opts.scenario === "tool-loop") {
          if (tools.join(",") !== "write,read" || !toolOk) {
            error = `tool-loop scenario check failed (tools=${tools.join(",")})`;
          }
        }
      }
    }
    const toolEvents = payload?.toolEvents ?? [];
    return {
      ok: error === undefined,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs,
      requests: opts.requestCount(),
      usage: payload?.usage ?? {},
      tools: toolEvents.map((event) => event.name),
      stdout: result.stdout,
      stderr: result.stderr,
      ...(error ? { error } : {}),
    };
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

export async function runLocalBenchmark(
  options: LocalBenchmarkOptions = {},
): Promise<LocalBenchmarkResult> {
  const trials = options.trials ?? 3;
  const warmup = options.warmup ?? 1;
  if (!Number.isInteger(trials) || trials < 1 || trials > 100) {
    throw new Error("trials must be an integer between 1 and 100");
  }
  if (!Number.isInteger(warmup) || warmup < 0 || warmup > 20) {
    throw new Error("warmup must be an integer between 0 and 20");
  }
  const scenarios = [...(options.scenarios ?? LOCAL_SCENARIOS)];
  for (const scenario of scenarios) {
    if (!LOCAL_SCENARIOS.includes(scenario)) throw new Error(`unknown scenario: ${scenario}`);
  }
  const command = processCommand(options.binary);
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be a positive integer (max ${MAX_TIMEOUT_MS})`);
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kern-local-bench-"));
  const configDir = path.join(root, "config");
  await fs.mkdir(configDir, { recursive: true });

  let current: LocalScenario = "text";
  let requestCount = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "benchmark-model" }] }), {
          headers: { "content-type": "application/json" },
        });
      }
      requestCount++;
      const body = (await request.json()) as {
        messages?: Array<{ role?: string; content?: unknown }>;
      };
      const messages = body.messages ?? [];
      const toolMessages = messages.filter((message) => message.role === "tool").length;
      if (current === "text") return textResponse("benchmark ok");
      if (current === "write") {
        if (toolMessages === 0) {
          return toolCallResponse("call_1", "write", { path: "bench.txt", content: "hello\n" });
        }
        return textResponse("wrote bench.txt");
      }
      if (toolMessages === 0) {
        return toolCallResponse("call_1", "write", { path: "bench.txt", content: "one\n" });
      }
      if (toolMessages === 1) {
        return toolCallResponse("call_2", "read", { path: "bench.txt" });
      }
      return textResponse("tool loop done");
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}/v1`;

  try {
    const summaries: LocalScenarioSummary[] = [];
    for (const scenario of scenarios) {
      for (let index = 0; index < warmup; index++) {
        await runTrial({
          scenario,
          baseUrl,
          root,
          configDir,
          command,
          timeoutMs,
          currentScenario: (value) => {
            current = value;
          },
          resetRequests: () => {
            requestCount = 0;
          },
          requestCount: () => requestCount,
        });
      }
      const results: MockResponse[] = [];
      for (let index = 0; index < trials; index++) {
        results.push(
          await runTrial({
            scenario,
            baseUrl,
            root,
            configDir,
            command,
            timeoutMs,
            currentScenario: (value) => {
              current = value;
            },
            resetRequests: () => {
              requestCount = 0;
            },
            requestCount: () => requestCount,
          }),
        );
      }
      const timings = results.map((result) => result.durationMs);
      const successes = results.filter((result) => result.ok).length;
      const failed = results.find((result) => !result.ok);
      summaries.push({
        scenario,
        trials,
        successes,
        ok: successes === trials,
        timingMs: {
          min: round(Math.min(...timings)),
          median: round(median(timings)),
          mean: round(timings.reduce((sum, value) => sum + value, 0) / timings.length),
          max: round(Math.max(...timings)),
        },
        requestsMedian: round(median(results.map((result) => result.requests))),
        tokens: {
          inputTokens: results.reduce((sum, result) => sum + (result.usage.inputTokens ?? 0), 0),
          outputTokens: results.reduce((sum, result) => sum + (result.usage.outputTokens ?? 0), 0),
        },
        ...(failed?.error ? { sampleError: failed.error } : {}),
      });
    }
    return {
      ok: summaries.every((summary) => summary.ok),
      version: VERSION,
      trials,
      warmup,
      scenarios: summaries,
    };
  } finally {
    server.stop(true);
    await fs.rm(root, { recursive: true, force: true });
  }
}

export function formatLocalBenchmark(result: LocalBenchmarkResult): string {
  const lines = [
    `Kern local harness benchmark (v${result.version}) | trials=${result.trials} warmup=${result.warmup}`,
    "scenario   ok   ok/trials  median ms  min ms  max ms  requests  input tok  output tok",
  ];
  for (const summary of result.scenarios) {
    lines.push(
      [
        summary.scenario.padEnd(10),
        summary.ok ? "yes" : "no ",
        `${summary.successes}/${summary.trials}`.padEnd(9),
        String(summary.timingMs.median).padEnd(10),
        String(summary.timingMs.min).padEnd(7),
        String(summary.timingMs.max).padEnd(7),
        String(summary.requestsMedian).padEnd(9),
        String(summary.tokens.inputTokens).padEnd(10),
        String(summary.tokens.outputTokens).padEnd(10),
      ].join("  "),
    );
    if (summary.sampleError) lines.push(`  error: ${cleanLine(summary.sampleError)}`);
  }
  return lines.join("\n") + "\n";
}

function parseCliArgs(argv: string[]): { options: LocalBenchmarkOptions; json: boolean; help: boolean } {
  const options: LocalBenchmarkOptions = {};
  let json = false;
  let help = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    const take = (flag: string): string => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${flag} needs a value`);
      return value;
    };
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--json") json = true;
    else if (arg === "--trials") options.trials = Number(take(arg));
    else if (arg === "--warmup") options.warmup = Number(take(arg));
    else if (arg === "--timeout-ms") options.timeoutMs = Number(take(arg));
    else if (arg === "--binary") options.binary = take(arg);
    else if (arg === "--scenarios") {
      const values = take(arg).split(",").map((value) => value.trim()).filter(Boolean);
      for (const value of values) {
        if (!LOCAL_SCENARIOS.includes(value as LocalScenario)) {
          throw new Error(`unknown scenario: ${value} (choose ${LOCAL_SCENARIOS.join(", ")})`);
        }
      }
      options.scenarios = values as LocalScenario[];
    } else throw new Error(`unknown option: ${arg}`);
  }
  return { options, json, help };
}

if (import.meta.main) {
  try {
    const { options, json, help } = parseCliArgs(process.argv.slice(2));
    if (help) {
      process.stdout.write(
        [
          "Usage: bun benchmarks/local/run.ts [options]",
          "",
          "Options:",
          "  --trials <n>          trials per scenario (default 3, max 100)",
          "  --warmup <n>          warmup runs per scenario (default 1, max 20)",
          "  --scenarios <list>    comma-separated: text,write,tool-loop",
          "  --binary <path>       run a compiled Kern binary instead of src/cli.ts",
          "  --timeout-ms <ms>     per-trial timeout (default 60000)",
          "  --json                print the raw JSON result only",
          "  --help                show this help",
          "",
        ].join("\n"),
      );
    } else {
      const result = await runLocalBenchmark(options);
      process.stdout.write(json ? `${JSON.stringify(result)}\n` : formatLocalBenchmark(result));
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    const message = cleanLine(error instanceof Error ? error.message : String(error));
    process.stderr.write(`error: ${message}\n`);
    process.exitCode = 2;
  }
}
