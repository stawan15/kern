import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const ciWorkflow = readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8").replace(
  /\r\n/g,
  "\n",
);
const macosWorkflow = readFileSync(path.join(root, ".github/workflows/macos.yml"), "utf8").replace(
  /\r\n/g,
  "\n",
);
const releaseWorkflow = readFileSync(
  path.join(root, ".github/workflows/release.yml"),
  "utf8",
).replace(/\r\n/g, "\n");

test("CI cancels superseded branch runs while keeping main runs", () => {
  expect(ciWorkflow).toContain("permissions:\n  contents: read");
  expect(ciWorkflow).toContain("concurrency:\n  group: ci-${{ github.ref }}");
  expect(ciWorkflow).toContain(
    "cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}",
  );
  expect(ciWorkflow).toContain("os: [ubuntu-latest, windows-latest]");
  expect(ciWorkflow).not.toContain("macos-latest");
  expect(ciWorkflow).not.toContain("pull_request_target");
});

test("macOS checks stay manual and releases cross-compile macOS on Ubuntu", () => {
  expect(macosWorkflow).toContain("on:\n  workflow_dispatch:");
  expect(macosWorkflow).not.toContain("push:");
  expect(macosWorkflow).not.toContain("pull_request");
  expect(macosWorkflow).toContain("runs-on: macos-latest");
  expect(macosWorkflow).toContain("bun run typecheck");
  expect(macosWorkflow).toContain("bun test");
  expect(macosWorkflow).toContain("bun run build");
  // Release builds darwin targets on Ubuntu so tagged releases cannot hang on
  // unavailable macOS runners.
  expect(releaseWorkflow).toContain("os: ubuntu-latest\n            target: bun-darwin-arm64");
  expect(releaseWorkflow).toContain("os: ubuntu-latest\n            target: bun-darwin-x64");
  expect(releaseWorkflow).toContain("target: bun-windows-x64");
  expect(releaseWorkflow).not.toContain("os: macos-latest");
  expect(releaseWorkflow).not.toContain("bun-darwin-arm64:macOS");
  expect(releaseWorkflow).not.toContain("bun-darwin-x64:macOS");
  expect((releaseWorkflow.match(/os: ubuntu-latest/g) ?? []).length).toBeGreaterThanOrEqual(4);
  expect(macosWorkflow).toContain("bun install --frozen-lockfile");
  expect(macosWorkflow).toContain("bun run src/cli.ts --version");
});
