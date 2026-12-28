import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeTerminalText } from "./util/format.ts";
import { VERSION } from "./version.ts";

export const UPDATE_REPO = "stawan15/kern";
export const MAX_UPDATE_BYTES = 200 * 1024 * 1024;
const MAX_SHA256SUMS_BYTES = 256 * 1024;

const DEFAULT_CHECK_TIMEOUT_MS = 5_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const AUTO_CHECK_TIMEOUT_MS = 2_500;
const AUTO_DOWNLOAD_TIMEOUT_MS = 30_000;

export type UpdateFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface UpdateActionOptions {
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface UpdateRunOptions extends UpdateActionOptions {
  currentVersion?: string;
  repo?: string;
  platform?: string;
  arch?: string;
  fetchImpl?: UpdateFetch;
  executablePath?: string;
  smokeTest?: (file: string, expectedVersion: string) => UpdateSmokeResult;
  checkTimeoutMs?: number;
  downloadTimeoutMs?: number;
  maxAssetBytes?: number;
}

export interface UpdateSmokeResult {
  ok: boolean;
  output: string;
}

export type UpdateResult =
  | { status: "up-to-date"; current: string; latest: string }
  | { status: "updated"; from: string; to: string; path: string }
  | { status: "skipped"; reason: string };

interface Semver {
  major: number;
  minor: number;
  patch: number;
}

/** Parses vMAJOR.MINOR.PATCH (or MAJOR.MINOR.PATCH) into numeric parts. */
export function parseVersionTag(value: string): Semver | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function compareVersions(a: string, b: string): number {
  const left = parseVersionTag(a);
  const right = parseVersionTag(b);
  if (!left || !right) throw new Error(`invalid version: ${!left ? a : b}`);
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

function normalizeVersion(value: string): string {
  const parsed = parseVersionTag(value);
  if (!parsed) throw new Error(`invalid version: ${value}`);
  return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

/** Maps Node/Bun platform and arch to the release asset name. */
export function releaseAssetName(platform: string, arch: string): string | null {
  const normalizedArch = arch === "aarch64" ? "arm64" : arch === "amd64" ? "x64" : arch;
  if (platform === "darwin" && (normalizedArch === "arm64" || normalizedArch === "x64")) {
    return `kern-darwin-${normalizedArch}`;
  }
  if (platform === "linux" && (normalizedArch === "arm64" || normalizedArch === "x64")) {
    return `kern-linux-${normalizedArch}`;
  }
  if (platform === "win32" && normalizedArch === "x64") return "kern-windows-x64.exe";
  return null;
}

/** Extracts the expected SHA-256 hash for an asset from SHA256SUMS text. */
export function parseSha256Sums(text: string, asset: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const name = match[2]!.trim().replace(/^\.\//, "");
    if (name === asset) return hash;
  }
  return null;
}

/**
 * True when this process is a compiled standalone executable (not `bun run`).
 * `Bun.isStandaloneExecutable` is authoritative; the fallbacks cover runtimes
 * without that flag and allow deterministic tests.
 */
export function isCompiledExecutable(
  execPath: string = process.execPath,
  options: { argv1?: string; standalone?: boolean } = {},
): boolean {
  if (!execPath) return false;
  const normalized = execPath.replace(/\\/g, "/");
  const absolute =
    path.isAbsolute(execPath) ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.startsWith("//");
  if (!absolute) return false;
  // Never treat the Bun runtime as a self-updatable binary, even when
  // Bun.isStandaloneExecutable is true (for example --no-compile-runtime).
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  if (base === "bun" || base === "bun.exe") return false;
  const standalone =
    options.standalone ??
    (typeof Bun !== "undefined" && typeof Bun.isStandaloneExecutable === "boolean"
      ? Bun.isStandaloneExecutable
      : undefined);
  if (standalone === true) return true;
  const argv1 = options.argv1 ?? process.argv[1] ?? "";
  // Fallback for runtimes without isStandaloneExecutable: compiled binaries
  // expose their embedded entry through a virtual Bun path.
  return argv1.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/i.test(argv1);
}

function defaultExecutablePath(): string {
  try {
    return fs.realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("update cancelled");
}

async function fetchWithTimeoutBody<T>(
  fetchImpl: UpdateFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  consume: (response: Response) => Promise<T>,
  externalSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    return await consume(response);
  } catch (error) {
    if (externalSignal?.aborted) throw new Error("update cancelled");
    if (timedOut || controller.signal.aborted) {
      throw new Error(`update request timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onAbort);
  }
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // best-effort cancellation on early rejection
  }
}

async function readCapped(
  response: Response,
  maxBytes: number,
  tooLargeContext = "update asset",
): Promise<Uint8Array> {
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new Error(`${tooLargeContext} is too large (${bytes.byteLength} bytes)`);
    }
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`${tooLargeContext} is too large (${total} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function tagFromUrl(value: string): string | null {
  const match = /\/releases\/tag\/(v?\d+\.\d+\.\d+)(?:[?#].*)?$/.exec(value);
  if (!match) return null;
  const parsed = parseVersionTag(match[1]!);
  return parsed ? `v${parsed.major}.${parsed.minor}.${parsed.patch}` : null;
}

export async function fetchLatestReleaseTag(opts: {
  repo?: string;
  currentVersion?: string;
  fetchImpl?: UpdateFetch;
  timeoutMs?: number;
  signal?: AbortSignal;
} = {}): Promise<string> {
  const repo = opts.repo ?? UPDATE_REPO;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const url = `https://github.com/${repo}/releases/latest`;
  return await fetchWithTimeoutBody(
    fetchImpl,
    url,
    {
      redirect: "manual",
      headers: { "User-Agent": `kern/${opts.currentVersion ?? VERSION}` },
    },
    timeoutMs,
    async (response) => {
      const candidates = [response.headers.get("location") ?? "", response.url ?? ""];
      for (const candidate of candidates) {
        const tag = tagFromUrl(candidate);
        if (tag) {
          await cancelBody(response);
          return tag;
        }
      }
      await cancelBody(response);
      if (response.status >= 400) {
        throw new Error(`could not resolve latest release tag (HTTP ${response.status})`);
      }
      throw new Error(`could not resolve latest release tag from ${url}`);
    },
    opts.signal,
  );
}

function defaultSmokeTest(file: string, expectedVersion: string): UpdateSmokeResult {
  const result = spawnSync(file, ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
  const output = (result.stdout ?? "").trim();
  return {
    ok: !result.error && result.status === 0 && output === `kern ${expectedVersion}`,
    output,
  };
}

function updateSummary(result: UpdateResult): string {
  switch (result.status) {
    case "up-to-date":
      return `kern ${result.current} is up to date`;
    case "updated":
      return `updated kern ${result.from} -> ${result.to}`;
    case "skipped":
      return `update skipped: ${result.reason}`;
  }
}

export function formatUpdateResult(result: UpdateResult): string {
  if (result.status === "updated") {
    return `${updateSummary(result)} (${sanitizeTerminalText(result.path)}); restart to use it`;
  }
  return updateSummary(result);
}

export function updateResultLines(result: UpdateResult): string[] {
  if (result.status === "updated") {
    return [updateSummary(result), "restart kern to use the new version"];
  }
  return [updateSummary(result)];
}

export async function runUpdate(opts: UpdateRunOptions = {}): Promise<UpdateResult> {
  const current = normalizeVersion(opts.currentVersion ?? VERSION);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const repo = opts.repo ?? UPDATE_REPO;
  const checkTimeoutMs = opts.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const downloadTimeoutMs = opts.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = opts.maxAssetBytes ?? MAX_UPDATE_BYTES;
  const signal = opts.signal;

  // Skip before any network request when this platform/install cannot update.
  const asset = releaseAssetName(platform, arch);
  if (!asset) {
    return { status: "skipped", reason: `no update asset for ${platform}/${arch}` };
  }
  if (platform === "win32") {
    return {
      status: "skipped",
      reason: "self-update is not supported on Windows; download the latest release manually",
    };
  }
  if (!opts.executablePath && !isCompiledExecutable()) {
    return { status: "skipped", reason: "self-update requires the compiled kern binary" };
  }
  const executable = opts.executablePath ?? defaultExecutablePath();

  throwIfAborted(signal);
  opts.onProgress?.("checking for updates...");
  const latestTag = await fetchLatestReleaseTag({
    repo,
    currentVersion: current,
    fetchImpl,
    timeoutMs: checkTimeoutMs,
    ...(signal ? { signal } : {}),
  });
  const latest = normalizeVersion(latestTag);
  if (compareVersions(latest, current) <= 0) {
    return { status: "up-to-date", current, latest };
  }
  throwIfAborted(signal);

  const root = `https://github.com/${repo}/releases/download/${latestTag}`;
  const headers = { "User-Agent": `kern/${current}` };

  opts.onProgress?.(`downloading kern ${latest} (${asset})...`);
  const sums = await fetchWithTimeoutBody(
    fetchImpl,
    `${root}/SHA256SUMS`,
    { headers },
    downloadTimeoutMs,
    async (response) => {
      if (!response.ok) {
        await cancelBody(response);
        throw new Error(`could not download SHA256SUMS (HTTP ${response.status})`);
      }
      const bytes = await readCapped(response, MAX_SHA256SUMS_BYTES, "SHA256SUMS");
      return new TextDecoder().decode(bytes);
    },
    signal,
  );
  const expectedHash = parseSha256Sums(sums, asset);
  if (!expectedHash) throw new Error(`SHA256SUMS has no entry for ${asset}`);
  throwIfAborted(signal);

  const bytes = await fetchWithTimeoutBody(
    fetchImpl,
    `${root}/${asset}`,
    { headers },
    downloadTimeoutMs,
    async (response) => {
      if (!response.ok) {
        await cancelBody(response);
        throw new Error(`could not download ${asset} (HTTP ${response.status})`);
      }
      const contentLength = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await cancelBody(response);
        throw new Error(`update asset is too large (${contentLength} bytes)`);
      }
      return await readCapped(response, maxBytes);
    },
    signal,
  );
  throwIfAborted(signal);
  opts.onProgress?.("verifying SHA-256...");
  const actualHash = createHash("sha256").update(bytes).digest("hex");
  if (actualHash !== expectedHash) {
    throw new Error(`SHA-256 mismatch for ${asset} (expected ${expectedHash}, got ${actualHash})`);
  }
  throwIfAborted(signal);

  opts.onProgress?.("installing...");
  const dir = path.dirname(executable);
  const staged = path.join(
    dir,
    `.kern-update-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`,
  );
  let created = false;
  let installed = false;
  try {
    const fd = fs.openSync(staged, "wx", 0o755);
    created = true;
    try {
      fs.writeFileSync(fd, bytes);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(staged, 0o755);
    } catch {
      // mode already requested at creation; chmod is best-effort
    }
    const expectedOutput = `kern ${latest}`;
    const smoke = (opts.smokeTest ?? defaultSmokeTest)(staged, latest);
    if (!smoke.ok || smoke.output.trim() !== expectedOutput) {
      const got = smoke.output.trim();
      throw new Error(
        `downloaded binary failed smoke test (expected "${expectedOutput}", got "${got || "empty"}")`,
      );
    }
    fs.renameSync(staged, executable);
    installed = true;
  } finally {
    if (created && !installed) {
      try {
        fs.rmSync(staged, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }
  return { status: "updated", from: current, to: latest, path: executable };
}

export interface StartupUpdateOptions {
  enabled: boolean;
  currentVersion?: string;
  env?: Record<string, string | undefined>;
  argv?: string[];
  isCompiled?: () => boolean;
  runUpdateImpl?: (options: UpdateRunOptions) => Promise<UpdateResult>;
  spawnChild?: (
    command: string[],
    env: Record<string, string | undefined>,
  ) => Promise<number>;
  onRestartHint?: (message: string) => void;
}

export type StartupUpdateOutcome =
  | { status: "skipped"; reason: string }
  | { status: "up-to-date" }
  | { status: "updated"; path: string; restarted: boolean; exitCode?: number };

/**
 * Runs the opt-in startup self-update and re-execs the new binary. Failures are
 * swallowed so auto-update can never block startup.
 */
export async function maybeRunStartupUpdate(
  options: StartupUpdateOptions,
): Promise<StartupUpdateOutcome> {
  if (!options.enabled) return { status: "skipped", reason: "disabled" };
  const env = options.env ?? process.env;
  if (env.KERN_UPDATE_REEXEC === "1") {
    return { status: "skipped", reason: "already re-executed" };
  }
  const compiled = options.isCompiled ?? (() => isCompiledExecutable());
  if (!compiled()) return { status: "skipped", reason: "not a compiled binary" };
  const runner = options.runUpdateImpl ?? runUpdate;
  let result: UpdateResult;
  try {
    result = await runner({
      currentVersion: options.currentVersion ?? VERSION,
      repo: UPDATE_REPO,
      checkTimeoutMs: AUTO_CHECK_TIMEOUT_MS,
      downloadTimeoutMs: AUTO_DOWNLOAD_TIMEOUT_MS,
    });
  } catch {
    return { status: "skipped", reason: "update check failed" };
  }
  if (result.status === "up-to-date") return { status: "up-to-date" };
  if (result.status === "skipped") return { status: "skipped", reason: result.reason };
  const command = [result.path, ...(options.argv ?? process.argv.slice(2))];
  const childEnv = { ...env, KERN_UPDATE_REEXEC: "1" };
  try {
    const spawnChild =
      options.spawnChild ??
      ((cmd: string[], childEnvironment: Record<string, string | undefined>) =>
        Bun.spawn(cmd, {
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
          env: childEnvironment,
        }).exited);
    const exitCode = await spawnChild(command, childEnv);
    return { status: "updated", path: result.path, restarted: true, exitCode };
  } catch {
    const message = `updated kern ${result.from} -> ${result.to}; restart kern to use it`;
    (options.onRestartHint ?? ((value: string) => process.stderr.write(`${value}\n`)))(message);
    return { status: "updated", path: result.path, restarted: false };
  }
}
