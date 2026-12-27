import { expect, test } from "bun:test";
import { extractReleaseNotes, normalizeVersion } from "../scripts/release-notes.ts";
import { RELEASE_TARGETS, verifyPackageVersion } from "../scripts/build-release.ts";
import { VERSION } from "../src/version.ts";

test("package and changelog versions are consistent", async () => {
  const packageJson = (await Bun.file("package.json").json()) as { version?: string };
  verifyPackageVersion(packageJson.version);
  expect(packageJson.version).toBe(VERSION);

  const changelog = await Bun.file("CHANGELOG.md").text();
  expect(changelog).toContain(`## [${VERSION}]`);
  const notes = extractReleaseNotes(changelog, `v${VERSION}`);
  expect(notes).toContain("Kern");
  expect(notes).toContain("Validation notes");
  expect(notes).not.toContain("## [Unreleased]");
  expect(normalizeVersion("v0.1.0")).toBe("0.1.0");
  expect(() => extractReleaseNotes(changelog, "9.9.9")).toThrow("not found");
  expect(() => verifyPackageVersion("9.9.9")).toThrow("does not match");
});

test("release targets cover all supported standalone platforms", () => {
  expect(RELEASE_TARGETS.map((target) => target.target)).toEqual([
    "bun-linux-x64",
    "bun-linux-arm64",
    "bun-darwin-arm64",
    "bun-darwin-x64",
    "bun-windows-x64",
  ]);
  expect(RELEASE_TARGETS.every((target) => target.name.length > 0)).toBe(true);
  expect(new Set(RELEASE_TARGETS.map((target) => target.name)).size).toBe(RELEASE_TARGETS.length);
});
