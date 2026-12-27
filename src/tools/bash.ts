import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { isSecretEnvName } from "../session.ts";
import { clipLines } from "../util/format.ts";
import { resolveWorkspacePath } from "../util/paths.ts";
import { assertWorkspaceFileAllowed } from "../util/sensitive.ts";
import { createSandboxLaunch } from "./sandbox.ts";
import { optionalInteger, requireString, type Tool, type ToolResult } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_CAPTURE_BYTES = 200_000;
const MAX_OUTPUT_LINES = 200;
const MAX_OUTPUT_BYTES = 32_000;
const KILL_FALLBACK_MS = 1500;

function buildChildEnv(
  cwd: string,
  secrets: string[] = [],
  sandboxed = false,
  workspaceRoot = cwd,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, KERN_WORKSPACE: workspaceRoot };
  if (sandboxed) env.KERN_SANDBOXED = "1";
  if (process.env.KERN_BASH_PASS_SECRETS === "1") return env;
  const secretValues = new Set(secrets.filter((value) => value.length > 0));
  const embeddedSecrets = secrets.filter((value) => value.length >= 8);
  for (const key of Object.keys(env)) {
    if (key === "KERN_WORKSPACE") continue;
    const value = env[key];
    const containsSecret =
      typeof value === "string" &&
      (secretValues.has(value) || embeddedSecrets.some((secret) => value.includes(secret)));
    if (isSecretEnvName(key) || containsSecret) delete env[key];
  }
  return env;
}

export const bashTool: Tool = {
  definition: {
    name: "bash",
    description:
      "Run a non-interactive command via the system shell in the workspace root (or workdir). Returns exit code and captured stdout/stderr. Use for builds, tests, git and other commands; use read/write/edit/grep/glob for file work. Pass timeout_ms for long-running commands (default 30000, max 300000).",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run" },
        workdir: {
          type: "string",
          description: "Optional working directory relative to the workspace root",
        },
        timeout_ms: {
          type: "integer",
          minimum: 1000,
          maximum: 300000,
          description: "Timeout in milliseconds (default 30000)",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  async execute(args, ctx): Promise<ToolResult> {
    const command = requireString(args, "command");
    if (command.trim() === "") throw new Error("command must not be empty");
    const timeoutMs = optionalInteger(args, "timeout_ms", 1000, 300_000) ?? DEFAULT_TIMEOUT_MS;
    let workDir = ctx.cwd;
    if (args.workdir !== undefined) {
      if (typeof args.workdir !== "string") throw new Error("workdir must be a string");
      const requested = args.workdir.trim();
      if (!requested) throw new Error("workdir must not be empty");
      workDir = await resolveWorkspacePath(ctx.cwd, requested);
      await assertWorkspaceFileAllowed(ctx.cwd, workDir, ctx, "bash");
      const workStat = await fs.stat(workDir);
      if (!workStat.isDirectory()) throw new Error(`workdir is not a directory: ${args.workdir}`);
    }
    const started = Date.now();
    const launch = ctx.sandbox
      ? createSandboxLaunch(command, ctx.cwd, process.platform, undefined, workDir)
      : undefined;

    return await new Promise<ToolResult>((resolve, reject) => {
      const child = launch
        ? spawn(launch.file, launch.args, {
            cwd: ctx.cwd,
            env: buildChildEnv(ctx.cwd, ctx.secrets, true),
            stdio: ["ignore", "pipe", "pipe"],
            detached: process.platform !== "win32",
            windowsHide: true,
          })
        : spawn(command, {
            cwd: workDir,
            shell: true,
            env: buildChildEnv(workDir, ctx.secrets, false, ctx.cwd),
            stdio: ["ignore", "pipe", "pipe"],
            detached: process.platform !== "win32",
            windowsHide: true,
          });

      let output = "";
      let capturedBytes = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let killFallback: ReturnType<typeof setTimeout> | undefined;
      const outDecoder = new StringDecoder("utf8");
      const errDecoder = new StringDecoder("utf8");

      const finish = (code: number | null, signal: string | null, spawnError?: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (killFallback) clearTimeout(killFallback);
        ctx.signal?.removeEventListener("abort", onAbort);
        const durationMs = Date.now() - started;
        if (spawnError) {
          reject(spawnError);
          return;
        }
        if (!truncated) {
          output += outDecoder.end();
          output += errDecoder.end();
        }
        const cleanRaw = output.replace(/\s+$/, "");
        const clean = clipLines(cleanRaw, MAX_OUTPUT_LINES, MAX_OUTPUT_BYTES);
        const clipped = clean !== cleanRaw;
        const exitCode = code ?? (timedOut ? 124 : aborted ? 130 : 1);
        const flags: string[] = [];
        if (timedOut) flags.push(`timed out after ${timeoutMs}ms`);
        if (aborted) flags.push("aborted");
        if (truncated || clipped) flags.push("output truncated");
        if (signal) flags.push(`signal ${signal}`);
        const header = `exit code ${exitCode}${flags.length ? ` (${flags.join(", ")})` : ""}`;
        const content = clean ? `${header}\n${clean}` : header;
        resolve({
          content,
          isError: exitCode !== 0 || timedOut || aborted,
          meta: {
            exitCode,
            timedOut,
            aborted,
            durationMs,
            truncated: truncated || clipped,
            ...(launch ? { sandboxed: true, sandbox: launch.kind } : {}),
          },
        });
      };

      const directKill = () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      };

      const scheduleFallback = () => {
        if (killFallback) return;
        killFallback = setTimeout(() => {
          directKill();
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null, "SIGKILL");
        }, KILL_FALLBACK_MS);
      };

      const kill = () => {
        if (child.pid && process.platform !== "win32") {
          try {
            process.kill(-child.pid, "SIGKILL");
            scheduleFallback();
            return;
          } catch {
            // fall through to direct kill
          }
        }
        if (child.pid && process.platform === "win32") {
          try {
            const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
              stdio: "ignore",
              windowsHide: true,
            });
            killer.on("error", directKill);
            killer.on("close", (code) => {
              if (code !== 0) directKill();
            });
            scheduleFallback();
            return;
          } catch {
            // fall through to direct kill
          }
        }
        directKill();
        scheduleFallback();
      };

      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        kill();
      };
      if (ctx.signal?.aborted) onAbort();
      else ctx.signal?.addEventListener("abort", onAbort, { once: true });

      const capture = (chunk: Buffer, decoder: StringDecoder) => {
        if (settled || truncated) return;
        const remaining = MAX_CAPTURE_BYTES - capturedBytes;
        if (chunk.length > remaining) {
          if (remaining > 0) {
            capturedBytes += remaining;
            output += decoder.write(chunk.subarray(0, remaining));
          }
          truncated = true;
          kill();
          return;
        }
        capturedBytes += chunk.length;
        output += decoder.write(chunk);
      };

      child.stdout?.on("data", (chunk: Buffer) => capture(chunk, outDecoder));
      child.stderr?.on("data", (chunk: Buffer) => capture(chunk, errDecoder));
      child.on("error", (error) => finish(null, null, error));
      child.on("close", (code, signal) => finish(code, signal));
    });
  },
};
