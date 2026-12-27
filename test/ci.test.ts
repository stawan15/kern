import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const ciWorkflow = readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8").replace(
  /\r\n/g,
  "\n",
);

test("CI cancels superseded branch runs while keeping main runs", () => {
  expect(ciWorkflow).toContain("permissions:\n  contents: read");
  expect(ciWorkflow).toContain("concurrency:\n  group: ci-${{ github.ref }}");
  expect(ciWorkflow).toContain(
    "cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}",
  );
  expect(ciWorkflow).toContain("os: [ubuntu-latest, macos-latest, windows-latest]");
  expect(ciWorkflow).not.toContain("pull_request_target");
});
