import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VERSION } from "../src/version.ts";
import {
  compareVersions,
  fetchLatestReleaseTag,
  formatUpdateResult,
  isCompiledExecutable,
  parseSha256Sums,
  parseVersionTag,
  releaseAssetName,
  runUpdate,
  updateResultLines,
  type UpdateFetch,
} from "../src/update.ts";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function redirectTo(tag: string): Response {
  return new Response(null, {
    status: 302,
    headers: { location: `https://github.com/stawan15/kern/releases/tag/${tag}` },
  });
}

test("version helpers parse, compare and map release assets", () => {
  expect(parseVersionTag("v0.2.0")).toEqual({ major: 0, minor: 2, patch: 0 });
  expect(parseVersionTag("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
  expect(parseVersionTag("v1.2")).toBeNull();
  expect(parseVersionTag("latest")).toBeNull();
  expect(compareVersions("0.2.0", "0.1.9")).toBeGreaterThan(0);
  expect(compareVersions("0.1.0", "0.1.0")).toBe(0);
  expect(compareVersions("0.1.0", "0.2.0")).toBeLessThan(0);
  expect(() => compareVersions("bad", "0.1.0")).toThrow("invalid version");
  expect(releaseAssetName("darwin", "arm64")).toBe("kern-darwin-arm64");
  expect(releaseAssetName("darwin", "x64")).toBe("kern-darwin-x64");
  expect(releaseAssetName("linux", "aarch64")).toBe("kern-linux-arm64");
  expect(releaseAssetName("linux", "amd64")).toBe("kern-linux-x64");
  expect(releaseAssetName("win32", "x64")).toBe("kern-windows-x64.exe");
  expect(releaseAssetName("freebsd", "x64")).toBeNull();
  expect(releaseAssetName("win32", "arm64")).toBeNull();
});

test("SHA256SUMS parsing finds the matching asset hash", () => {
  const h1 = "a".repeat(64);
  const h2 = "b".repeat(64);
  const sums = `# comment\n${h1}  kern-darwin-arm64\r\n${h2} *kern-linux-x64\nbad  kern-darwin-x64\n`;
  expect(parseSha256Sums(sums, "kern-darwin-arm64")).toBe(h1);
  expect(parseSha256Sums(sums, "kern-linux-x64")).toBe(h2);
  expect(parseSha256Sums(sums, "kern-darwin-x64")).toBeNull();
  expect(parseSha256Sums(sums, "missing")).toBeNull();
});

test("compiled executable detection distinguishes standalone binaries from bun run", () => {
  expect(isCompiledExecutable("/Users/me/.local/bin/kern", "bun")).toBe(true);
  expect(isCompiledExecutable("/Users/me/project/dist/kern", "/Users/me/project/dist/kern")).toBe(false);
  expect(isCompiledExecutable("/usr/local/bin/bun", "/usr/local/bin/bun")).toBe(false);
  expect(isCompiledExecutable("/usr/local/bin/bun", "bun")).toBe(false);
  expect(isCompiledExecutable("relative/kern", "bun")).toBe(false);
});

test("fetchLatestReleaseTag follows the latest-release redirect and validates tags", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: UpdateFetch = async (url, init) => {
    calls.push({ url, init });
    return redirectTo("v0.2.0");
  };
  expect(await fetchLatestReleaseTag({ fetchImpl })).toBe("v0.2.0");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("https://github.com/stawan15/kern/releases/latest");
  expect(calls[0]?.init?.redirect).toBe("manual");
  expect((calls[0]?.init?.headers as Record<string, string>)["User-Agent"]).toBe(`kern/${VERSION}`);

  const relative: UpdateFetch = async () =>
    new Response(null, {
      status: 301,
      headers: { location: "/stawan15/kern/releases/tag/v0.3.1" },
    });
  expect(await fetchLatestReleaseTag({ fetchImpl: relative })).toBe("v0.3.1");

  const bad: UpdateFetch = async () =>
    new Response("ok", { status: 200, headers: { location: "https://github.com/stawan15/kern/releases/tag/nope" } });
  await expect(fetchLatestReleaseTag({ fetchImpl: bad })).rejects.toThrow(
    "could not resolve latest release tag",
  );
  const httpError: UpdateFetch = async () => new Response("down", { status: 503 });
  await expect(fetchLatestReleaseTag({ fetchImpl: httpError })).rejects.toThrow(
    "could not resolve latest release tag",
  );
});

test("update request timeouts abort cleanly", async () => {
  const hanging: UpdateFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  await expect(
    fetchLatestReleaseTag({ fetchImpl: hanging, timeoutMs: 10 }),
  ).rejects.toThrow("timed out after 10ms");
});

test("runUpdate reports up to date without downloading assets", async () => {
  const calls: string[] = [];
  const fetchImpl: UpdateFetch = async (url) => {
    calls.push(url);
    return redirectTo(`v${VERSION}`);
  };
  const result = await runUpdate({
    currentVersion: VERSION,
    fetchImpl,
    platform: "darwin",
    arch: "arm64",
    executablePath: "/tmp/unused-kern",
  });
  expect(result).toEqual({ status: "up-to-date", current: VERSION, latest: VERSION });
  expect(calls).toEqual(["https://github.com/stawan15/kern/releases/latest"]);
  expect(formatUpdateResult(result)).toBe(`kern ${VERSION} is up to date`);
  expect(updateResultLines(result)).toEqual([`kern ${VERSION} is up to date`]);
});

test("runUpdate downloads, verifies, smoke-tests and atomically replaces the binary", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-update-"));
  try {
    const executable = path.join(dir, "kern");
    await fs.writeFile(executable, "old-binary", { mode: 0o755 });
    const assetBytes = new TextEncoder().encode("new-binary");
    const digest = sha256(assetBytes);
    const calls: string[] = [];
    const progress: string[] = [];
    let smokeSeen = "";
    const fetchImpl: UpdateFetch = async (url) => {
      calls.push(url);
      if (url.endsWith("/releases/latest")) return redirectTo("v0.2.0");
      if (url.endsWith("/SHA256SUMS")) {
        return new Response(`${"0".repeat(64)}  kern-linux-x64\n${digest}  kern-darwin-arm64\n`, {
          status: 200,
        });
      }
      if (url.endsWith("/kern-darwin-arm64")) {
        return new Response(assetBytes, {
          status: 200,
          headers: { "content-length": String(assetBytes.length) },
        });
      }
      return new Response("missing", { status: 404 });
    };
    const result = await runUpdate({
      currentVersion: VERSION,
      fetchImpl,
      platform: "darwin",
      arch: "arm64",
      executablePath: executable,
      onProgress: (message) => progress.push(message),
      smokeTest: (file, expectedVersion) => {
        smokeSeen = `${file}:${expectedVersion}`;
        return { ok: true, output: `kern ${expectedVersion}` };
      },
    });
    expect(result).toEqual({ status: "updated", from: VERSION, to: "0.2.0", path: executable });
    expect(calls).toEqual([
      "https://github.com/stawan15/kern/releases/latest",
      "https://github.com/stawan15/kern/releases/download/v0.2.0/SHA256SUMS",
      "https://github.com/stawan15/kern/releases/download/v0.2.0/kern-darwin-arm64",
    ]);
    expect(progress).toEqual([
      "checking for updates...",
      "downloading kern 0.2.0 (kern-darwin-arm64)...",
      "verifying SHA-256...",
      "installing...",
    ]);
    expect(await fs.readFile(executable, "utf8")).toBe("new-binary");
    if (process.platform !== "win32") {
      expect((await fs.stat(executable)).mode & 0o777).toBe(0o755);
    }
    expect(smokeSeen.startsWith(dir)).toBe(true);
    expect(smokeSeen.endsWith(":0.2.0")).toBe(true);
    expect(await fs.readdir(dir)).toEqual(["kern"]);
    expect(formatUpdateResult(result)).toContain("updated kern 0.1.0 → 0.2.0");
    expect(updateResultLines(result)).toEqual([
      "updated kern 0.1.0 → 0.2.0",
      "restart kern to use the new version",
    ]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runUpdate rejects checksum mismatches, smoke-test failures and oversized assets without touching the binary", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-update-bad-"));
  try {
    const executable = path.join(dir, "kern");
    const assetBytes = new TextEncoder().encode("tampered");
    const goodHash = sha256(assetBytes);
    const makeFetch = (asset: Uint8Array, sumsHash: string): UpdateFetch => async (url) => {
      if (url.endsWith("/releases/latest")) return redirectTo("v0.2.0");
      if (url.endsWith("/SHA256SUMS")) {
        return new Response(`${sumsHash}  kern-darwin-arm64\n`, { status: 200 });
      }
      return new Response(asset, { status: 200 });
    };
    const base = {
      currentVersion: VERSION,
      platform: "darwin",
      arch: "arm64",
      executablePath: executable,
      smokeTest: (_file: string, expected: string) => ({ ok: true, output: `kern ${expected}` }),
    };

    await fs.writeFile(executable, "old-binary", { mode: 0o755 });
    await expect(
      runUpdate({ ...base, fetchImpl: makeFetch(assetBytes, "f".repeat(64)) }),
    ).rejects.toThrow("SHA-256 mismatch");
    expect(await fs.readFile(executable, "utf8")).toBe("old-binary");
    expect(await fs.readdir(dir)).toEqual(["kern"]);

    await expect(
      runUpdate({
        ...base,
        fetchImpl: makeFetch(assetBytes, goodHash),
        smokeTest: () => ({ ok: false, output: "kern 0.1.0" }),
      }),
    ).rejects.toThrow("failed smoke test");
    expect(await fs.readFile(executable, "utf8")).toBe("old-binary");
    expect(await fs.readdir(dir)).toEqual(["kern"]);

    await expect(
      runUpdate({ ...base, fetchImpl: makeFetch(assetBytes, goodHash), maxAssetBytes: 3 }),
    ).rejects.toThrow("too large");
    expect(await fs.readFile(executable, "utf8")).toBe("old-binary");
    expect(await fs.readdir(dir)).toEqual(["kern"]);

    const missingSums: UpdateFetch = async (url) => {
      if (url.endsWith("/releases/latest")) return redirectTo("v0.2.0");
      if (url.endsWith("/SHA256SUMS")) return new Response("bad  other-asset\n", { status: 200 });
      return new Response(assetBytes, { status: 200 });
    };
    await expect(runUpdate({ ...base, fetchImpl: missingSums })).rejects.toThrow(
      "SHA256SUMS has no entry",
    );
    const notFound: UpdateFetch = async (url) => {
      if (url.endsWith("/releases/latest")) return redirectTo("v0.2.0");
      return new Response("missing", { status: 404 });
    };
    await expect(runUpdate({ ...base, fetchImpl: notFound })).rejects.toThrow("HTTP 404");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runUpdate skips unsupported platforms and source runs", async () => {
  const fetchImpl: UpdateFetch = async (url) => {
    if (url.endsWith("/releases/latest")) return redirectTo("v0.2.0");
    return new Response("unexpected", { status: 500 });
  };
  expect(
    await runUpdate({ currentVersion: VERSION, fetchImpl, platform: "freebsd", arch: "x64" }),
  ).toMatchObject({ status: "skipped", reason: "no update asset for freebsd/x64" });
  expect(
    await runUpdate({ currentVersion: VERSION, fetchImpl, platform: "win32", arch: "x64" }),
  ).toMatchObject({ status: "skipped", reason: expect.stringContaining("Windows") });
  const sourceSkip = await runUpdate({
    currentVersion: VERSION,
    fetchImpl,
    platform: "darwin",
    arch: "arm64",
  });
  expect(sourceSkip).toEqual({
    status: "skipped",
    reason: "self-update requires the compiled kern binary",
  });
});
