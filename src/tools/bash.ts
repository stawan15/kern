import { spawn } from "node:child_process";
import { clipLines } from "../util/format.ts";
import { optionalInteger, requireString, type Tool, type ToolResult } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_CAPTURE = 200_000;
const MAX_OUTPUT_LINES = 200;
const MAX_OUTPUT_BYTES = 32_000;

export const bashTool: Tool = {
  definition: {
    name: "bash",
    description:
      "Run a shell command in the workspace root. Returns exit code and captured stdout/stderr. Use for searching, building and testing.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run" },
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
    const started = Date.now();

    return await new Promise<ToolResult>((resolve, reject) => {
      const child = spawn(command, {
        cwd: ctx.cwd,
        shell: true,
        env: { ...process.env, KERN_WORKSPACE: ctx.cwd },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });

      let output = "";
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const finish = (code: number | null, signal: string | null, spawnError?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        const durationMs = Date.now() - started;
        if (spawnError) {
          reject(spawnError);
          return;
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
          meta: { exitCode, timedOut, aborted, durationMs, truncated: truncated || clipped },
        });
      };

      const kill = () => {
        if (child.pid && process.platform !== "win32") {
          try {
            process.kill(-child.pid, "SIGKILL");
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
            killer.on("error", () => {
              try {
                child.kill("SIGKILL");
              } catch {
                // already gone
              }
            });
            return;
          } catch {
            // fall through to direct kill
          }
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        kill();
      };
      if (ctx.signal?.aborted) onAbort();
      else ctx.signal?.addEventListener("abort", onAbort, { once: true });

      const capture = (chunk: Buffer) => {
        if (truncated) return;
        if (output.length + chunk.length > MAX_CAPTURE) {
          truncated = true;
          output += chunk.toString("utf8").slice(0, Math.max(0, MAX_CAPTURE - output.length));
          kill();
          return;
        }
        output += chunk.toString("utf8");
      };

      child.stdout?.on("data", capture);
      child.stderr?.on("data", capture);
      child.on("error", (error) => finish(null, null, error));
      child.on("close", (code, signal) => finish(code, signal));
    });
  },
};
