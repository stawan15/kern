import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HELP } from "../src/args.ts";
import { TUI_COMMANDS } from "../src/terminal/tui.ts";
import { VERSION } from "../src/version.ts";

const CLI = path.resolve(import.meta.dir, "../src/cli.ts");

interface MockRequest {
  path: string;
  auth: string;
  session: string;
  userAgent: string;
  body: Record<string, unknown>;
}

let server: ReturnType<typeof Bun.serve>;
let requests: MockRequest[] = [];
let mode: "text" | "tool" | "env" | "echo-auth" | "multi" = "text";
let transientFailures = 0;
let baseUrl = "";
let tmpRoot = "";

function sse(events: Array<string | Record<string, unknown>>): Response {
  const payload = events
    .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "kern-cli-"));
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "mock-model" }] }), {
          headers: { "content-type": "application/json" },
        });
      }
      const body = (await request.json()) as Record<string, unknown>;
      requests.push({
        path: url.pathname,
        auth: request.headers.get("authorization") ?? "",
        session: request.headers.get("x-opencode-session") ?? "",
        userAgent: request.headers.get("user-agent") ?? "",
        body,
      });
      if (transientFailures > 0) {
        transientFailures--;
        return new Response("busy", { status: 503 });
      }
      const messages = (body.messages ?? []) as Array<Record<string, unknown>>;
      const isAnthropic = url.pathname.endsWith("/messages");

      if (mode === "echo-auth") {
        return sse([
          {
            choices: [
              { delta: { content: `AUTH:${request.headers.get("authorization") ?? ""}` } },
            ],
          },
          "[DONE]",
        ]);
      }

      if (mode === "multi" && messages.at(-1)?.role === "user") {
        return sse([
          { choices: [{ delta: { content: "Working on two files..." } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "multi_1",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({ path: "one.txt", content: "one\n" }),
                      },
                    },
                    {
                      index: 1,
                      id: "multi_2",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({ path: "two.txt", content: "two\n" }),
                      },
                    },
                  ],
                },
              },
            ],
          },
          "[DONE]",
        ]);
      }

      if (mode === "env") {
        const last = messages.at(-1);
        if (last?.role === "user") {
          return sse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_env",
                        function: {
                          name: "bash",
                          arguments: JSON.stringify({
                            command: `bun -e "console.log(process.env.INACTIVE_CUSTOM_KEY ?? 'NO_INACTIVE_KEY')"`,
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
            "[DONE]",
          ]);
        }
        if (last?.role === "tool") {
          return sse([
            { choices: [{ delta: { content: `TOOL:${String(last.content ?? "")}` } }] },
            "[DONE]",
          ]);
        }
      }

      if (mode === "tool" && messages.at(-1)?.role === "user") {
        if (isAnthropic) {
          return sse([
            { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "write" } },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "note.txt", content: "from model\n" }) },
            },
            { type: "message_delta", usage: { output_tokens: 7 } },
          ]);
        }
        return sse([
          { choices: [{ delta: { content: "Working on it..." } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "write", arguments: JSON.stringify({ path: "note.txt", content: "from model\n" }) } }] } }] },
          "[DONE]",
        ]);
      }

      if (isAnthropic) {
        return sse([
          { type: "message_start", message: { usage: { input_tokens: 9 } } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK from anthropic" } },
          { type: "message_delta", usage: { output_tokens: 3 } },
        ]);
      }
      return sse([
        { choices: [{ delta: { content: "OK from " } }] },
        { choices: [{ delta: { content: `mock${mode === "tool" ? " after tool" : ""}` } }] },
        { usage: { prompt_tokens: 11, completion_tokens: 4 } },
        "[DONE]",
      ]);
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}/v1`;
});

afterAll(async () => {
  server.stop(true);
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], opts: { cwd?: string; env?: Record<string, string | undefined>; stdin?: string } = {}): Promise<RunResult> {
  const env: Record<string, string> = {};
  const inheritedKeys = [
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
  for (const key of inheritedKeys) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.KERN_CONFIG_DIR = path.join(tmpRoot, "config");
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: opts.cwd ?? tmpRoot,
    env,
    stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function baseArgs(): string[] {
  return ["--provider", "custom", "--base-url", baseUrl, "--model", "mock-model", "--no-session"];
}

describe("CLI", () => {
  test("prints help and version", async () => {
    const help = await runCli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("  >_  kern - a small, clean coding harness");
    expect(help.stdout).toContain("Usage:");
    expect(help.stdout).toContain("Modes:");
    expect(help.stdout).toContain("Examples:");
    expect(help.stdout).toContain("--mode <mode>");
    for (const hint of [
      "--provider <name>",
      "--model <id>",
      "--effort <level>",
      "--base-url <url>",
      "-p, --print <text>",
      "--session <id>",
      "--max-steps <n>",
    ]) {
      expect(help.stdout).toContain(hint);
    }
    expect(help.stdout).toContain("--no-tui");
    expect(help.stdout).toContain("--allow-sensitive");
    expect(help.stdout).toContain("--bash-sandbox");
    expect(help.stdout).toContain("--effort");
    expect(help.stdout).toContain("--no-usage");
    expect(help.stdout).toContain("providers.json");
    expect(help.stdout).toContain("opencode-go");
    expect(help.stdout).toContain("KERN_TIMEOUT_MS");
    expect(help.stdout).toContain("KERN_HEADER_TIMEOUT_MS");
    expect(help.stdout).toContain("KERN_CHUNK_TIMEOUT_MS");
    expect(help.stdout).toContain("KERN_BASH_PASS_SECRETS");
    expect(help.stdout).toContain("KERN_BASH_SANDBOX");
    expect(help.stdout).toContain("--doctor");
    expect(help.stdout).toContain("--update");
    expect(help.stdout).toContain("--auto-update");
    expect(help.stdout).toContain("--no-auto-update");
    expect(help.stdout).toContain("KERN_AUTO_COMPACT=0");
    expect(help.stdout).toContain("KERN_AUTO_UPDATE=1/0");
    expect(help.stdout).toContain("--json");
    expect(help.stdout).toContain("--keychain");
    expect(help.stdout).toContain("TUI commands: /help, /provider");
    expect(help.stdout).toContain("/export [path]");
    expect(help.stdout).toContain("\nScrollback commands:");
    expect(help.stdout).toContain("\nEnd a line with");
    expect(help.stdout).toContain("\nTUI commands:");
    expect(help.stdout).toContain("--brain");
    const normalizedHelp = help.stdout.replace(/\s+/g, " ");
    expect(normalizedHelp).toContain("shows a setup prompt when no provider key is configured");
    expect(normalizedHelp).toContain("press Enter or /provider to open the provider list");
    expect(normalizedHelp).not.toContain("starts the provider menu when no provider key");
    expect(help.stdout).not.toMatch(/[^\x20-\x7e\n]/);
    const commandTokens = (section: string) =>
      [
        ...section
          .replace(/\[[^\]]*\]/g, "")
          .matchAll(/(?:^|[\s,])\/([a-z][a-z0-9-]*)(?=[\s,)]|$)/gm),
      ].map((match) => `/${match[1]}`);
    const tuiSection = help.stdout.slice(
      help.stdout.indexOf("TUI commands:"),
      help.stdout.indexOf("Scrollback commands:"),
    );
    const tuiTokens = commandTokens(tuiSection);
    expect(new Set(tuiTokens).size).toBe(tuiTokens.length);
    expect(tuiTokens.sort()).toEqual(
      [...new Set([...TUI_COMMANDS.map((command) => command.name), "/quit"])].sort(),
    );
    const scrollbackSection = help.stdout.slice(
      help.stdout.indexOf("Scrollback commands:"),
      help.stdout.indexOf("End a line with"),
    );
    const scrollbackTokens = commandTokens(scrollbackSection);
    expect(new Set(scrollbackTokens).size).toBe(scrollbackTokens.length);
    expect(scrollbackTokens.sort()).toEqual([
      "/brain",
      "/clear",
      "/compact",
      "/diff",
      "/exit",
      "/export",
      "/fallback",
      "/help",
      "/mode",
      "/quit",
      "/redo",
      "/status",
      "/undo",
      "/update",
    ]);
    expect(HELP).toContain("TUI commands:");

    const version = await runCli(["--version"]);
    expect(version.code).toBe(0);
    expect(version.stdout).toBe(`kern ${VERSION}\n`);
  });

  test("--auto-update persists the preference and source --update refuses safely", async () => {
    const configDir = path.join(tmpRoot, "config-auto-update");
    const enabled = await runCli(["--auto-update"], { env: { KERN_CONFIG_DIR: configDir } });
    expect(enabled.code).toBe(0);
    expect(enabled.stdout).toContain("auto-update enabled");
    expect(JSON.parse(await fs.readFile(path.join(configDir, "config.json"), "utf8"))).toEqual({
      modelOverrides: {},
      autoUpdate: true,
    });
    const disabled = await runCli(["--no-auto-update"], { env: { KERN_CONFIG_DIR: configDir } });
    expect(disabled.code).toBe(0);
    expect(disabled.stdout).toContain("auto-update disabled");
    expect(JSON.parse(await fs.readFile(path.join(configDir, "config.json"), "utf8"))).toEqual({
      modelOverrides: {},
      autoUpdate: false,
    });
    const update = await runCli(["--update"], { env: { KERN_CONFIG_DIR: configDir } });
    expect(update.code).toBe(1);
    expect(update.stderr).toContain("self-update requires the compiled kern binary");
  });

  test("--doctor reports provider/model-list diagnostics without leaking keys", async () => {
    const ok = await runCli(
      ["--doctor", "--provider", "custom", "--base-url", baseUrl, "--model", "mock-model"],
      {
        env: {
          KERN_API_KEY: "doctor-secret-key",
          KERN_CONFIG_DIR: path.join(tmpRoot, "config-doctor"),
        },
      },
    );
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("ok   provider:");
    expect(ok.stdout).toContain("model list:");
    expect(ok.stdout).toContain("doctor passed");
    expect(ok.stdout).not.toContain("doctor-secret-key");

    const missing = await runCli(["--doctor"], {
      env: { KERN_CONFIG_DIR: path.join(tmpRoot, "config-doctor-missing") },
    });
    expect(missing.code).toBe(1);
    expect(missing.stdout).toContain("fail provider:");
    expect(missing.stdout).toContain("doctor found");
  });

  test("reports argument errors with exit code 2", async () => {
    const result = await runCli(["--bogus"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown option: --bogus");
  });

  test("reports missing provider configuration with exit code 1", async () => {
    const result = await runCli(["-p", "hi"], { env: { KERN_CONFIG_DIR: path.join(tmpRoot, "config") } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no provider configured");
  });

  test("headless -p streams the answer to stdout and keeps tool activity on stderr", async () => {
    requests = [];
    mode = "text";
    const result = await runCli(["-p", "hello", ...baseArgs()], {
      env: { KERN_API_KEY: "kern-secret-key" },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("OK from mock\n");
    expect(result.stderr).toBe("");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.auth).toBe("Bearer kern-secret-key");
    expect(requests[0]?.path).toBe("/v1/chat/completions");
  });

  test("headless -p runs tools and reports them on stderr", async () => {
    requests = [];
    mode = "tool";
    const workspace = path.join(tmpRoot, "ws-tool");
    await fs.mkdir(workspace, { recursive: true });
    const result = await runCli(["-p", "write a note", ...baseArgs()], {
      cwd: workspace,
      env: { KERN_API_KEY: "kern-secret-key", NO_COLOR: "1" },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("OK from mock after tool\n");
    expect(result.stdout).not.toContain("Working on it");
    expect(result.stderr).toContain("write");
    expect(result.stderr).toContain("note.txt");
    expect(await fs.readFile(path.join(workspace, "note.txt"), "utf8")).toBe("from model\n");
    expect(requests).toHaveLength(2);
  });

  test("headless -p --json returns machine-readable result with usage and tool events", async () => {
    requests = [];
    mode = "tool";
    const workspace = path.join(tmpRoot, "ws-json");
    await fs.mkdir(workspace, { recursive: true });
    const result = await runCli(["-p", "write a note", "--json", ...baseArgs()], {
      cwd: workspace,
      env: { KERN_API_KEY: "kern-secret-key", NO_COLOR: "1" },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0]!) as {
      ok: boolean;
      exitCode: number;
      text: string;
      usage: { inputTokens?: number; outputTokens?: number };
      durationMs: number;
      steps: number;
      tools: number;
      toolEvents: Array<{ name: string; target: string; ok: boolean }>;
      errors: string[];
      retries: unknown[];
    };
    expect(payload).toMatchObject({
      ok: true,
      exitCode: 0,
      text: "OK from mock after tool",
      usage: { inputTokens: 11, outputTokens: 4 },
      steps: 2,
      tools: 1,
      errors: [],
      retries: [],
    });
    expect(payload.durationMs).toBeGreaterThanOrEqual(0);
    expect(payload.toolEvents).toHaveLength(1);
    expect(payload.toolEvents[0]).toMatchObject({ name: "write", target: "note.txt", ok: true });
    expect(await fs.readFile(path.join(workspace, "note.txt"), "utf8")).toBe("from model\n");
    expect(result.stdout).not.toContain("kern-secret-key");
  });

  test("headless -p --json reports retries and configuration errors as JSON", async () => {
    requests = [];
    mode = "text";
    transientFailures = 1;
    try {
      const retried = await runCli(["-p", "retry", "--json", ...baseArgs()], {
        env: {
          KERN_API_KEY: "kern-secret-key",
          KERN_RETRY_DELAY_MS: "1",
          KERN_MAX_RETRIES: "1",
          KERN_HEADER_TIMEOUT_MS: "2000",
          KERN_CHUNK_TIMEOUT_MS: "2000",
        },
      });
      expect(retried.code).toBe(0);
      expect(retried.stderr).toBe("");
      const payload = JSON.parse(retried.stdout.trim()) as {
        ok: boolean;
        errors: string[];
        retries: Array<{ attempt: number; reason: string }>;
      };
      expect(payload.ok).toBe(true);
      expect(payload.errors).toEqual([]);
      expect(payload.retries).toHaveLength(1);
      expect(payload.retries[0]).toMatchObject({ attempt: 1 });
      expect(payload.retries[0]?.reason).toContain("503");
    } finally {
      transientFailures = 0;
    }

    const missing = await runCli(["-p", "hi", "--json"], {
      env: { KERN_CONFIG_DIR: path.join(tmpRoot, "config-json-missing") },
    });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toBe("");
    const payload = JSON.parse(missing.stdout.trim()) as {
      ok: boolean;
      exitCode: number;
      errors: string[];
    };
    expect(payload.ok).toBe(false);
    expect(payload.exitCode).toBe(1);
    expect(payload.errors[0]).toContain("no provider configured");
  });

  test("headless -p sends --effort and resolves custom providers.json entries", async () => {
    requests = [];
    mode = "text";
    const effortResult = await runCli(["-p", "hello", "--effort", "high", ...baseArgs()], {
      env: { KERN_API_KEY: "kern-secret-key" },
    });
    expect(effortResult.code).toBe(0);
    expect(effortResult.stdout).toBe("OK from mock\n");
    expect(requests[0]?.body.reasoning_effort).toBe("high");

    const configDir = path.join(tmpRoot, "config-custom-provider");
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, "providers.json"),
      JSON.stringify({
        acme: {
          protocol: "openai",
          baseUrl,
          apiKeyEnv: "ACME_KEY",
          defaultModel: "mock-model",
        },
      }),
    );
    requests = [];
    const customResult = await runCli(["-p", "hello", "--provider", "acme", "--no-session"], {
      env: { ACME_KEY: "acme-secret-key", KERN_CONFIG_DIR: configDir },
    });
    expect(customResult.code).toBe(0);
    expect(customResult.stdout).toBe("OK from mock\n");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.auth).toBe("Bearer acme-secret-key");
    expect(requests[0]?.body.model).toBe("mock-model");
  });

  test("inactive custom provider keys are stripped from bash and session redaction", async () => {
    const configDir = path.join(tmpRoot, "config-inactive-custom");
    await fs.mkdir(configDir, { recursive: true });
    const secret = "inactive-custom-secret-value";
    await fs.writeFile(
      path.join(configDir, "providers.json"),
      JSON.stringify({
        inactive: {
          protocol: "openai",
          baseUrl,
          apiKeyEnv: "INACTIVE_CUSTOM_KEY",
          defaultModel: "mock-model",
        },
      }),
    );
    requests = [];
    mode = "env";
    try {
      const envResult = await runCli(
        [
          "-p",
          "check env",
          "--provider",
          "openai",
          "--base-url",
          baseUrl,
          "--model",
          "mock-model",
          "--no-session",
        ],
        {
          env: {
            OPENAI_API_KEY: "sk-active-provider-key",
            INACTIVE_CUSTOM_KEY: secret,
            KERN_CONFIG_DIR: configDir,
            NO_COLOR: "1",
          },
        },
      );
      expect(envResult.code).toBe(0);
      expect(envResult.stdout).toContain("NO_INACTIVE_KEY");
      expect(envResult.stdout).not.toContain(secret);

      requests = [];
      mode = "text";
      const sessionResult = await runCli(
        ["-p", `remember ${secret}`, "--provider", "openai", "--base-url", baseUrl, "--model", "mock-model"],
        {
          env: {
            OPENAI_API_KEY: "sk-active-provider-key",
            INACTIVE_CUSTOM_KEY: secret,
            KERN_CONFIG_DIR: configDir,
          },
        },
      );
      expect(sessionResult.code).toBe(0);
      const sessionsDir = path.join(configDir, "sessions");
      const files = (await fs.readdir(sessionsDir)).filter((name) => name.endsWith(".jsonl"));
      expect(files).toHaveLength(1);
      const raw = await fs.readFile(path.join(sessionsDir, files[0]!), "utf8");
      expect(raw).not.toContain(secret);
      expect(raw).toContain("[REDACTED]");
    } finally {
      mode = "text";
    }
  });

  test("headless -p reports retry waits on stderr and still prints the answer", async () => {
    requests = [];
    mode = "text";
    transientFailures = 1;
    try {
      const result = await runCli(["-p", "retry please", ...baseArgs()], {
        env: {
          KERN_API_KEY: "kern-secret-key",
          KERN_RETRY_DELAY_MS: "1",
          KERN_MAX_RETRIES: "1",
          KERN_HEADER_TIMEOUT_MS: "2000",
          KERN_CHUNK_TIMEOUT_MS: "2000",
        },
      });
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("OK from mock\n");
      expect(result.stderr).toContain("retry 1/1 in 1ms (HTTP 503)");
      expect(requests).toHaveLength(2);
    } finally {
      transientFailures = 0;
    }
  });

  test("scrollback REPL shows retry waits and still answers", async () => {
    requests = [];
    mode = "text";
    transientFailures = 1;
    try {
      const result = await runCli(baseArgs(), {
        env: {
          KERN_API_KEY: "kern-secret-key",
          NO_COLOR: "1",
          KERN_RETRY_DELAY_MS: "1",
          KERN_MAX_RETRIES: "1",
          KERN_HEADER_TIMEOUT_MS: "2000",
          KERN_CHUNK_TIMEOUT_MS: "2000",
        },
        stdin: "hello\n/exit\n",
      });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("retry 1/1 in 1ms (HTTP 503)");
      expect(result.stdout).toContain("OK from mock");
      expect(requests).toHaveLength(2);
    } finally {
      transientFailures = 0;
    }
  });

  test("plan mode blocks mutating tools in headless mode", async () => {
    requests = [];
    mode = "tool";
    const workspace = path.join(tmpRoot, "ws-plan");
    await fs.mkdir(workspace, { recursive: true });
    const result = await runCli(["-p", "write a note", "--mode", "plan", ...baseArgs()], {
      cwd: workspace,
      env: { KERN_API_KEY: "kern-secret-key" },
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("failed");
    await expect(fs.stat(path.join(workspace, "note.txt"))).rejects.toThrow();
    const toolMessage = ((requests[1]?.body.messages ?? []) as Array<Record<string, unknown>>).at(-1);
    expect(String(toolMessage?.content)).toContain("Plan mode is read-only");
  });

  test("headless run fails over to configured fallback provider after primary failure", async () => {
    requests = [];
    mode = "text";
    let primaryHits = 0;
    const failing = Bun.serve({
      port: 0,
      fetch() {
        primaryHits++;
        return new Response("primary down", { status: 503 });
      },
    });
    try {
      const configDir = path.join(tmpRoot, "config-fallback");
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(
        path.join(configDir, "providers.json"),
        JSON.stringify({
          backup: {
            baseUrl,
            apiKeyEnv: "BACKUP_KEY",
            defaultModel: "mock-model",
          },
        }),
      );
      const result = await runCli(
        [
          "-p",
          "hello",
          "--provider",
          "custom",
          "--base-url",
          `http://127.0.0.1:${failing.port}/v1`,
          "--model",
          "mock-model",
          "--fallback",
          "backup",
          "--no-session",
        ],
        {
          env: {
            KERN_API_KEY: "primary-key",
            BACKUP_KEY: "backup-key",
            KERN_MAX_RETRIES: "0",
            NO_COLOR: "1",
            KERN_CONFIG_DIR: configDir,
          },
        },
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("OK from mock\n");
      expect(result.stderr).toContain("fallback -> backup/mock-model");
      expect(primaryHits).toBe(1);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.auth).toBe("Bearer backup-key");
    } finally {
      failing.stop(true);
    }
  });

  test("startup fallback key joins session redaction", async () => {
    requests = [];
    mode = "echo-auth";
    let primaryHits = 0;
    const failing = Bun.serve({
      port: 0,
      fetch() {
        primaryHits++;
        return new Response("primary down", { status: 503 });
      },
    });
    try {
      const configDir = path.join(tmpRoot, "config-fallback-redaction");
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(
        path.join(configDir, "providers.json"),
        JSON.stringify({
          backup: {
            baseUrl,
            apiKeyEnv: "BACKUP_KEY",
            defaultModel: "mock-model",
          },
        }),
      );
      const result = await runCli(
        [
          "-p",
          "hello",
          "--provider",
          "custom",
          "--base-url",
          `http://127.0.0.1:${failing.port}/v1`,
          "--model",
          "mock-model",
          "--fallback",
          "backup",
        ],
        {
          env: {
            KERN_API_KEY: "primary-key",
            BACKUP_KEY: "backup-key",
            KERN_MAX_RETRIES: "0",
            NO_COLOR: "1",
            KERN_CONFIG_DIR: configDir,
          },
        },
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("AUTH:Bearer backup-key");
      expect(primaryHits).toBe(1);
      const sessionDir = path.join(configDir, "sessions");
      const files = (await fs.readdir(sessionDir)).filter((name) => name.endsWith(".jsonl"));
      expect(files).toHaveLength(1);
      const text = await fs.readFile(path.join(sessionDir, files[0]!), "utf8");
      expect(text).not.toContain("backup-key");
      expect(text).toContain("[REDACTED]");
    } finally {
      failing.stop(true);
    }
  });

  test("Omarchy sessions load shared instructions and skills into the system prompt", async () => {
    requests = [];
    mode = "text";
    const omarchyHome = path.join(tmpRoot, "omarchy-home");
    const agents = path.join(omarchyHome, ".agents");
    await fs.mkdir(path.join(agents, "skills", "omarchy"), { recursive: true });
    await fs.mkdir(path.join(agents, "skills", "omarchy-make-app"), { recursive: true });
    await fs.writeFile(path.join(agents, "skills", "omarchy", "SKILL.md"), "# Omarchy\n");
    await fs.writeFile(
      path.join(agents, "skills", "omarchy-make-app", "SKILL.md"),
      "# Make app\n",
    );
    await fs.writeFile(path.join(agents, "AGENTS.md"), "Shared Omarchy agent instructions.\n");
    const result = await runCli(["-p", "hi", ...baseArgs()], {
      env: {
        KERN_API_KEY: "kern-secret-key",
        HOME: omarchyHome,
        OMARCHY_PATH: "/usr/share/omarchy",
        NO_COLOR: "1",
        KERN_CONFIG_DIR: path.join(tmpRoot, "config-omarchy"),
      },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("OK from mock\n");
    expect(requests).toHaveLength(1);
    const system = String(
      ((requests[0]?.body.messages ?? []) as Array<Record<string, unknown>>)[0]?.content ?? "",
    );
    expect(system).toContain("Environment: Omarchy Linux");
    expect(system).toContain("Global instructions (Omarchy ~/.agents/AGENTS.md):");
    expect(system).toContain("Shared Omarchy agent instructions.");
    expect(system).toContain("omarchy, omarchy-make-app");
  });

  test("anthropic provider streams via native messages API", async () => {
    requests = [];
    mode = "text";
    const result = await runCli(
      ["-p", "hi", "--provider", "anthropic", "--base-url", baseUrl, "--model", "claude-mock", "--no-session"],
      { env: { ANTHROPIC_API_KEY: "anthropic-secret-key" } },
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("OK from anthropic\n");
    expect(requests[0]?.path).toBe("/v1/messages");
    expect(requests[0]?.body.model).toBe("claude-mock");
  });

  test("opencode-go preset sends key, user-agent and stable session header", async () => {
    requests = [];
    mode = "text";
    const workspace = path.join(tmpRoot, "ws-opencode-go");
    await fs.mkdir(workspace, { recursive: true });
    const configDir = path.join(tmpRoot, "config-opencode-go");
    const env = { OPENCODE_API_KEY: "oc_sk_test_key", KERN_CONFIG_DIR: configDir };
    const args = [
      "--provider",
      "opencode-go",
      "--base-url",
      baseUrl,
      "--model",
      "deepseek-v4.1-flash",
    ];

    const first = await runCli(["-p", "hello", ...args], { cwd: workspace, env });
    expect(first.code).toBe(0);
    expect(first.stdout).toBe("OK from mock\n");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe("/v1/chat/completions");
    expect(requests[0]?.auth).toBe("Bearer oc_sk_test_key");
    expect(requests[0]?.userAgent).toBe(`kern/${VERSION}`);
    const firstSession = requests[0]?.session ?? "";
    expect(firstSession).toMatch(/^ses_[A-Za-z0-9]+$/);

    requests = [];
    const second = await runCli(["-p", "again", "--continue", ...args], { cwd: workspace, env });
    expect(second.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.session).toBe(firstSession);
  });

  test("sessions are saved with 0600 perms, redact keys, and resume with --session and --continue", async () => {
    requests = [];
    mode = "text";
    const workspace = path.join(tmpRoot, "ws-session");
    await fs.mkdir(workspace, { recursive: true });
    const configDir = path.join(tmpRoot, "config-session");
    const secret = "super-secret-api-key-123";
    const shortSecret = "k-1";
    const first = await runCli(
      ["-p", `remember ${secret} and ${shortSecret}`, "--provider", "custom", "--base-url", baseUrl, "--model", "mock-model"],
      {
        cwd: workspace,
        env: { KERN_API_KEY: secret, OPENAI_API_KEY: shortSecret, KERN_CONFIG_DIR: configDir },
      },
    );
    expect(first.code).toBe(0);

    const sessionsDir = path.join(configDir, "sessions");
    const files = (await fs.readdir(sessionsDir)).filter((name) => name.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const file = path.join(sessionsDir, files[0]!);
    const raw = await fs.readFile(file, "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(shortSecret);
    expect(raw).toContain("[REDACTED]");
    if (process.platform !== "win32") {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    }
    const id = files[0]!.replace(/\.jsonl$/, "");

    const byId = await runCli(
      ["-p", "second", "--session", id, "--provider", "custom", "--base-url", baseUrl, "--model", "mock-model"],
      { cwd: workspace, env: { KERN_API_KEY: secret, KERN_CONFIG_DIR: configDir } },
    );
    expect(byId.code).toBe(0);
    const secondMessages = (requests.at(-1)?.body.messages ?? []) as Array<Record<string, unknown>>;
    expect(secondMessages.some((m) => m.role === "user" && String(m.content).includes("remember"))).toBe(true);

    const continued = await runCli(
      ["-p", "third", "--continue", "--provider", "custom", "--base-url", baseUrl, "--model", "mock-model"],
      { cwd: workspace, env: { KERN_API_KEY: secret, KERN_CONFIG_DIR: configDir } },
    );
    expect(continued.code).toBe(0);
    expect((await fs.readFile(file, "utf8")).match(/"role":"user"/g)?.length).toBe(3);
  });

  test("--continue fails clearly when there is no session", async () => {
    const workspace = path.join(tmpRoot, "ws-none");
    await fs.mkdir(workspace, { recursive: true });
    const result = await runCli(
      ["--continue", "--provider", "custom", "--base-url", baseUrl, "--model", "mock-model"],
      {
        cwd: workspace,
        env: { KERN_API_KEY: "key-12345678", KERN_CONFIG_DIR: path.join(tmpRoot, "empty-config") },
      },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no previous session");
  });

  test("interactive REPL rotates opencode-go session header on /clear with --no-session", async () => {
    requests = [];
    mode = "text";
    const workspace = path.join(tmpRoot, "ws-opencode-go-repl");
    await fs.mkdir(workspace, { recursive: true });
    const result = await runCli(
      [
        "--provider",
        "opencode-go",
        "--base-url",
        baseUrl,
        "--model",
        "deepseek-v4.1-flash",
        "--no-session",
      ],
      {
        cwd: workspace,
        env: {
          OPENCODE_API_KEY: "oc_sk_test_key",
          NO_COLOR: "1",
          KERN_CONFIG_DIR: path.join(tmpRoot, "config-opencode-go-repl"),
        },
        stdin: "first\n/clear\nsecond\n/exit\n",
      },
    );
    expect(result.code).toBe(0);
    expect(requests).toHaveLength(2);
    const first = requests[0]?.session ?? "";
    const second = requests[1]?.session ?? "";
    expect(first).toMatch(/^ses_[0-9a-f]{24}$/);
    expect(second).toMatch(/^ses_[0-9a-f]{24}$/);
    expect(second).not.toBe(first);
  });

  test("plain REPL supports mode/status/diff/undo/compact commands", async () => {
    requests = [];
    mode = "text";
    const workspace = path.join(tmpRoot, "ws-repl-commands");
    await fs.mkdir(workspace, { recursive: true });
    const result = await runCli(baseArgs(), {
      cwd: workspace,
      env: { KERN_API_KEY: "kern-secret-key", NO_COLOR: "1", KERN_CONFIG_DIR: path.join(tmpRoot, "config-repl-commands") },
      stdin: "/status\n/diff\n/mode plan\n/mode\n/undo 0\n/undo\n/compact\n/exit\n",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("mode: auto (use /mode auto|plan|ask)");
    expect(result.stdout).toContain("model: custom/mock-model");
    expect(result.stdout).toContain("No files changed in this session yet.");
    expect(result.stdout).toContain("mode set to plan (read-only: read, grep and glob)");
    expect(result.stdout).toContain("mode: plan (use /mode auto|plan|ask)");
    expect(result.stderr).toContain("usage: /undo [count 1..50]");
    expect(result.stderr).toContain("undo failed: undo is not available in plan mode");
    expect(result.stderr).toContain("compact failed: not enough conversation to compact");
    expect(requests).toHaveLength(0);
  });

  test("plain REPL expands project custom slash commands as normal prompts", async () => {
    requests = [];
    mode = "text";
    const workspace = path.join(tmpRoot, "ws-repl-custom-command");
    const commandsDir = path.join(workspace, ".kern", "commands");
    await fs.mkdir(commandsDir, { recursive: true });
    await fs.writeFile(
      path.join(commandsDir, "review.md"),
      "---\ndescription: Review a file\n---\nReview $ARGUMENTS carefully.\n",
    );
    await fs.writeFile(path.join(commandsDir, "onlyargs.md"), "$ARGUMENTS\n");
    const result = await runCli(baseArgs(), {
      cwd: workspace,
      env: {
        KERN_API_KEY: "kern-secret-key",
        NO_COLOR: "1",
        KERN_CONFIG_DIR: path.join(tmpRoot, "config-repl-custom-command"),
      },
      stdin: "/help\n/review src/a.ts\n/onlyargs\n/exit\n",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("/review");
    expect(result.stdout).toContain("Review a file");
    expect(result.stdout).toContain("OK from mock");
    expect(result.stderr).toContain("/onlyargs expanded to an empty prompt");
    expect(requests).toHaveLength(1);
    const messages = (requests[0]?.body.messages ?? []) as Array<Record<string, unknown>>;
    const lastUser = messages.filter((message) => message.role === "user").at(-1);
    expect(String(lastUser?.content)).toContain("Review src/a.ts carefully.");
  });

  test("plain REPL ask mode approves or denies writes and headless ask is rejected", async () => {
    requests = [];
    mode = "tool";
    const approvedWorkspace = path.join(tmpRoot, "ws-repl-ask-approved");
    await fs.mkdir(approvedWorkspace, { recursive: true });
    const approved = await runCli([...baseArgs(), "--mode", "ask"], {
      cwd: approvedWorkspace,
      env: {
        KERN_API_KEY: "kern-secret-key",
        NO_COLOR: "1",
        KERN_CONFIG_DIR: path.join(tmpRoot, "config-repl-ask-approved"),
      },
      stdin: "write a note\ny\n/exit\n",
    });
    expect(approved.code).toBe(0);
    expect(approved.stdout).toContain("allow write: note.txt?");
    expect(approved.stdout).not.toContain("Permission denied");
    expect(await fs.readFile(path.join(approvedWorkspace, "note.txt"), "utf8")).toBe(
      "from model\n",
    );
    expect(requests).toHaveLength(2);

    requests = [];
    mode = "tool";
    const deniedWorkspace = path.join(tmpRoot, "ws-repl-ask-denied");
    await fs.mkdir(deniedWorkspace, { recursive: true });
    const denied = await runCli([...baseArgs(), "--mode", "ask"], {
      cwd: deniedWorkspace,
      env: {
        KERN_API_KEY: "kern-secret-key",
        NO_COLOR: "1",
        KERN_CONFIG_DIR: path.join(tmpRoot, "config-repl-ask-denied"),
      },
      stdin: "write a note\nn\n/exit\n",
    });
    expect(denied.code).toBe(0);
    expect(denied.stdout).toContain("allow write: note.txt?");
    expect(denied.stdout).toContain("Permission denied");
    await expect(fs.stat(path.join(deniedWorkspace, "note.txt"))).rejects.toThrow();
    expect(requests).toHaveLength(2);

    requests = [];
    mode = "multi";
    const multiWorkspace = path.join(tmpRoot, "ws-repl-ask-multi");
    await fs.mkdir(multiWorkspace, { recursive: true });
    const multi = await runCli([...baseArgs(), "--mode", "ask"], {
      cwd: multiWorkspace,
      env: {
        KERN_API_KEY: "kern-secret-key",
        NO_COLOR: "1",
        KERN_CONFIG_DIR: path.join(tmpRoot, "config-repl-ask-multi"),
      },
      stdin: "write two files\na\n/exit\n",
    });
    expect(multi.code).toBe(0);
    expect(multi.stdout.split("allow write:").length - 1).toBe(1);
    expect(await fs.readFile(path.join(multiWorkspace, "one.txt"), "utf8")).toBe("one\n");
    expect(await fs.readFile(path.join(multiWorkspace, "two.txt"), "utf8")).toBe("two\n");
    expect(multi.stdout).not.toMatch(/[^\x20-\x7e\n]/);

    const headless = await runCli(["-p", "hi", "--mode", "ask", ...baseArgs()], {
      env: { KERN_API_KEY: "kern-secret-key", NO_COLOR: "1" },
    });
    expect(headless.code).toBe(2);
    expect(headless.stderr).toContain("--mode ask requires an interactive TUI or REPL");
  });

  test("interactive REPL handles /help, a prompt, /clear and /exit", async () => {
    requests = [];
    mode = "text";
    const workspace = path.join(tmpRoot, "ws-repl");
    await fs.mkdir(workspace, { recursive: true });
    const result = await runCli(baseArgs(), {
      cwd: workspace,
      env: { KERN_API_KEY: "kern-secret-key", NO_COLOR: "1", KERN_CONFIG_DIR: path.join(tmpRoot, "config-repl") },
      stdin: "/help\nhello\n/clear\n/exit\n",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`  >_  kern ${VERSION}`);
    expect(result.stdout).toContain("      terminal coding harness");
    expect(result.stdout).toContain("      model  custom/mock-model");
    expect(result.stdout).toContain("      mode   auto");
    expect(result.stdout).toContain("  enter send  |  /help commands  |  ctrl+c interrupt");
    expect(result.stdout).toContain("Commands:");
    expect(result.stdout).toContain("OK from mock");
    expect(result.stdout).toContain("conversation cleared");
    expect(result.stdout).toContain("ok  ");
    expect(requests).toHaveLength(1);
  });
});
