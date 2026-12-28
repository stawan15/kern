import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { VERSION } from "./version.ts";

export const UPDATE_REPO = "stawan15/kern";
export const MAX_UPDATE_BYTES = 200 * 1024 * 1024;

const DEFAULT_CHECK_TIMEOUT_MS = 5_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;

export type UpdateFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface UpdateSmokeResult {
  ok: boolean;
  output: string;
}

export interface UpdateRunOptions {
  currentVersion?: string;
  repo?: string;
  platform?: string;
  arch?: string;
  fetchImpl?: UpdateFetch;
  executablePath?: string;
  smokeTest?: (file: string, expectedVersion: string) => UpdateSmokeResult;
  onProgress?: (message: string) => void;
  checkTimeoutMs?: number;
  downloadTimeoutMs?: number;
  maxAssetBytes?: number;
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

function normalizeTag(value: string): string {
  return `v${normalizeVersion(value)}`;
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

/** True when this process is a compiled standalone executable (not `bun run`). */
export function isCompiledExecutable(
  execPath: string = process.execPath,
  argv0: string = process.argv[0] ?? "",
): boolean {
  if (!execPath) return false;
  const base = path.basename(execPath).toLowerCase();
  if (base === "bun" || base === "bun.exe") return false;
  if (!path.isAbsolute(execPath)) return false;
  return path.resolve(argv0) !== path.resolve(execPath);
}

function defaultExecutablePath(): string {
  try {
    return fs.realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}

async function fetchWithTimeout(
  fetchImpl: UpdateFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`update request timed out after ${timeoutMs}ms`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new Error(`update asset is too large (${bytes.byteLength} bytes)`);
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
        throw new Error(`update asset is too large (${total} bytes)`);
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
} = {}): Promise<string> {
  const repo = opts.repo ?? UPDATE_REPO;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const url = `https://github.com/${repo}/releases/latest`;
  const response = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      redirect: "manual",
      headers: { "User-Agent": `kern/${opts.currentVersion ?? VERSION}` },
    },
    timeoutMs,
  );
  const candidates = [response.headers.get("location") ?? "", response.url ?? ""];
  for (const candidate of candidates) {
    const tag = tagFromUrl(candidate);
    if (tag) return tag;
  }
  if (!response.ok && response.status < 300) {
    throw new Error(`could not resolve latest release tag (${response.status})`);
  }
  throw new Error(`could not resolve latest release tag from ${url}`);
}

function defaultSmokeTest(file: string, expectedVersion: string): UpdateSmokeResult {
  const result = spawnSync(file, ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
  const output = (result.stdout ?? "").trim();
  return {
    ok: result.status === 0 && output === `kern ${expectedVersion}`,
    output,
  };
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

  opts.onProgress?.("checking for updates...");
  const latestTag = await fetchLatestReleaseTag({
    repo,
    currentVersion: current,
    fetchImpl,
    timeoutMs: checkTimeoutMs,
  });
  const latest = normalizeVersion(latestTag);
  if (compareVersions(latest, current) <= 0) {
    return { status: "up-to-date", current, latest };
  }

  const asset = releaseAssetName(platform, arch);
  if (!asset) {
    return { status: "skipped", reason: `no update asset for ${platform}/${arch}` };
  }
  if (platform === "win32") {
    return {
      status: "skipped",
      reason: "automatic updates are not supported on Windows; download the latest release manually",
    };
  }
  if (!opts.executablePath && !isCompiledExecutable()) {
    return { status: "skipped", reason: "self-update requires the compiled kern binary" };
  }
  const executable = opts.executablePath ?? defaultExecutablePath();
  const root = `https://github.com/${repo}/releases/download/${latestTag}`;
  const headers = { "User-Agent": `kern/${current}` };

  opts.onProgress?.(`downloading kern ${latest} (${asset})...`);
  const sumsResponse = await fetchWithTimeout(
    fetchImpl,
    `${root}/SHA256SUMS`,
    { headers },
    downloadTimeoutMs,
  );
  if (!sumsResponse.ok) {
    throw new Error(`could not download SHA256SUMS (HTTP ${sumsResponse.status})`);
  }
  const sums = await sumsResponse.text();
  const expectedHash = parseSha256Sums(sums, asset);
  if (!expectedHash) throw new Error(`SHA256SUMS has no entry for ${asset}`);

  const assetResponse = await fetchWithTimeout(fetchImpl, `${root}/${asset}`, { headers }, downloadTimeoutMs);
  if (!assetResponse.ok) {
    throw new Error(`could not download ${asset} (HTTP ${assetResponse.status})`);
  }
  const contentLength = Number(assetResponse.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`update asset is too large (${contentLength} bytes)`);
  }
  const bytes = await readCapped(assetResponse, maxBytes);
  opts.onProgress?.("verifying SHA-256...");
  const actualHash = createHash("sha256").update(bytes).digest("hex");
  if (actualHash !== expectedHash) {
    throw new Error(`SHA-256 mismatch for ${asset} (expected ${expectedHash}, got ${actualHash})`);
  }

  opts.onProgress?.("installing...");
  const dir = path.dirname(executable);
  const staged = path.join(
    dir,
    `.kern-update-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
  );
  let installed = false;
  try {
    fs.writeFileSync(staged, bytes, { mode: 0o755, flag: "wx" });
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
    if (!installed) {
      try {
        fs.rmSync(staged, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }
  return { status: "updated", from: current, to: latest, path: executable };
}

export function formatUpdateResult(result: UpdateResult): string {
  switch (result.status) {
    case "up-to-date":
      return `kern ${result.current} is up to date`;
    case "updated":
      return `updated kern ${result.from} → ${result.to} (${result.path}); restart to use it`;
    case "skipped":
      return result.reason;
  }
}

export function updateResultLines(result: UpdateResult): string[] {
  switch (result.status) {
    case "up-to-date":
      return [`kern ${result.current} is up to date`];
    case "updated":
      return [`updated kern ${result.from} → ${result.to}`, "restart kern to use the new version"];
    case "skipped":
      return [`update skipped: ${result.reason}`];
  }
}
