import { spawn, spawnSync } from "node:child_process";

export const MAX_TIMEOUT_MS = 3_600_000;

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  error?: string;
}

export interface ProcessOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs: number;
  graceMs?: number;
  maxOutputBytes?: number;
}

function listDescendants(rootPid: number): number[] {
  if (process.platform === "win32") return [];
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid="], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
  if (ps.status !== 0 || !ps.stdout) return [];
  const children = new Map<number, number[]>();
  for (const line of ps.stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    const list = children.get(ppid) ?? [];
    list.push(pid);
    children.set(ppid, list);
  }
  const out: number[] = [];
  const walk = (pid: number) => {
    for (const child of children.get(pid) ?? []) {
      out.push(child);
      walk(child);
    }
  };
  walk(rootPid);
  return out;
}

function collectTree(rootPid: number, tracked: Set<number>): Set<number> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return tracked;
  tracked.add(rootPid);
  for (const pid of listDescendants(rootPid)) tracked.add(pid);
  return tracked;
}

function signalTree(rootPid: number, pids: Set<number>, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(rootPid), "/T", "/F"], {
      stdio: "ignore",
      timeout: 5_000,
      windowsHide: true,
    });
    return;
  }
  try {
    // The direct child is spawned detached, so it leads its own process group.
    process.kill(-rootPid, signal);
  } catch {
    // Group may already be gone.
  }
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited.
    }
    try {
      // Detached grandchildren (for example Kern's bash tool) lead their own group.
      process.kill(-pid, signal);
    } catch {
      // Not a group leader or already gone.
    }
  }
}

/** Runs a process with timeout escalation and process-tree termination. */
export function runProcess(
  command: readonly string[],
  options: ProcessOptions,
): Promise<ProcessResult> {
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > MAX_TIMEOUT_MS) {
    return Promise.reject(
      new Error(`timeoutMs must be a positive integer (max ${MAX_TIMEOUT_MS})`),
    );
  }
  const graceMs = options.graceMs ?? 500;
  if (!Number.isInteger(graceMs) || graceMs < 0) {
    return Promise.reject(new Error("graceMs must be a non-negative integer"));
  }
  const maxOutputBytes = options.maxOutputBytes ?? 64 * 1024 * 1024;
  const started = Date.now();
  return new Promise<ProcessResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let spawnError: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const tracked = new Set<number>();

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command[0]!, command.slice(1), {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let pendingClose: { exitCode: number | null; signal: string | null } | undefined;
    let killComplete = false;

    const finalize = (exitCode: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (hardTimer) clearTimeout(hardTimer);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
        signal,
        timedOut,
        durationMs: Date.now() - started,
        ...(spawnError ? { error: spawnError } : {}),
      });
    };

    const maybeFinish = () => {
      if (settled || !pendingClose) return;
      if (timedOut && !killComplete) return;
      finalize(pendingClose.exitCode, pendingClose.signal);
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (stdoutBytes >= maxOutputBytes) return;
      const slice = buffer.subarray(0, maxOutputBytes - stdoutBytes);
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (stderrBytes >= maxOutputBytes) return;
      const slice = buffer.subarray(0, maxOutputBytes - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.on("error", (error) => {
      spawnError = error.message;
      if (!child.pid) {
        pendingClose = { exitCode: null, signal: null };
        killComplete = true;
        maybeFinish();
      }
    });
    child.on("close", (code, signal) => {
      pendingClose = { exitCode: code, signal };
      maybeFinish();
    });

    const pid = child.pid;
    if (pid) {
      timer = setTimeout(() => {
        timedOut = true;
        collectTree(pid, tracked);
        signalTree(pid, tracked, "SIGTERM");
        graceTimer = setTimeout(() => {
          // Even if the root already exited, tracked descendants still need escalation.
          if (!pendingClose) collectTree(pid, tracked);
          signalTree(pid, tracked, "SIGKILL");
          killComplete = true;
          hardTimer = setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            if (!pendingClose) pendingClose = { exitCode: null, signal: "SIGKILL" };
            finalize(pendingClose.exitCode, pendingClose.signal);
          }, 1_000);
          maybeFinish();
        }, graceMs);
      }, options.timeoutMs);
    }
  });
}
