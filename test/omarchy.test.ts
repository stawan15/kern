import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSystemPrompt } from "../src/agent/prompt.ts";
import { VERSION } from "../src/version.ts";
import {
  isOmarchyEnvironment,
  loadOmarchyIntegration,
} from "../src/omarchy.ts";

test("isOmarchyEnvironment detects OMARCHY_PATH and Linux Omarchy paths only", () => {
  expect(isOmarchyEnvironment({ OMARCHY_PATH: "/usr/share/omarchy" }, "darwin")).toBe(true);
  expect(isOmarchyEnvironment({ OMARCHY_PATH: " " }, "darwin")).toBe(false);
  expect(isOmarchyEnvironment({}, "darwin", () => true)).toBe(false);
  expect(isOmarchyEnvironment({}, "linux", (target) => target === "/usr/share/omarchy")).toBe(true);
  expect(isOmarchyEnvironment({}, "linux", (target) => target === "/usr/bin/omarchy")).toBe(true);
  expect(isOmarchyEnvironment({}, "linux", () => false)).toBe(false);
});

test("loadOmarchyIntegration reads shared instructions and skills from ~/.agents", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kern-omarchy-"));
  try {
    const home = path.join(root, "home");
    const agents = path.join(home, ".agents");
    const skills = path.join(agents, "skills");
    await fs.mkdir(path.join(skills, "omarchy"), { recursive: true });
    await fs.mkdir(path.join(skills, "omarchy-make-app"), { recursive: true });
    await fs.mkdir(path.join(skills, "not-a-skill"), { recursive: true });
    await fs.mkdir(path.join(skills, "bad name"), { recursive: true });
    await fs.writeFile(path.join(skills, "omarchy", "SKILL.md"), "# Omarchy\n");
    await fs.writeFile(path.join(skills, "omarchy-make-app", "SKILL.md"), "# Make app\n");
    await fs.writeFile(path.join(skills, "bad name", "SKILL.md"), "# Bad\n");
    await fs.writeFile(path.join(agents, "AGENTS.md"), "  Shared Omarchy rules.  \n");

    const integration = await loadOmarchyIntegration({
      env: { HOME: home, OMARCHY_PATH: "/usr/share/omarchy" },
    });
    expect(integration.detected).toBe(true);
    expect(integration.instructions).toBe("Shared Omarchy rules.");
    expect(integration.instructionsPath).toBe(path.join(agents, "AGENTS.md"));
    expect(integration.skills).toEqual(["omarchy", "omarchy-make-app"]);

    const notOmarchy = await loadOmarchyIntegration({
      env: { HOME: home },
      platform: "darwin",
      pathExists: () => false,
    });
    expect(notOmarchy).toEqual({ detected: false, skills: [] });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("loadOmarchyIntegration caps shared instructions and tolerates missing files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kern-omarchy-cap-"));
  try {
    const agents = path.join(root, ".agents");
    await fs.mkdir(agents, { recursive: true });
    await fs.writeFile(path.join(agents, "AGENTS.md"), "x".repeat(13_000));
    const capped = await loadOmarchyIntegration({
      env: { HOME: root, OMARCHY_PATH: "/usr/share/omarchy" },
    });
    expect(capped.instructions?.length).toBeLessThan(12_100);
    expect(capped.instructions).toContain("... (global instructions truncated)");
    expect(capped.skills).toEqual([]);

    await fs.rm(path.join(agents, "AGENTS.md"));
    const missing = await loadOmarchyIntegration({
      env: { HOME: root, OMARCHY_PATH: "/usr/share/omarchy" },
    });
    expect(missing.detected).toBe(true);
    expect(missing.instructions).toBeUndefined();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("loadOmarchyIntegration caps skills deterministically and ignores non-file SKILL.md", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kern-omarchy-skills-"));
  try {
    const skills = path.join(root, ".agents", "skills");
    for (let index = 0; index < 55; index++) {
      const dir = path.join(skills, `skill-${String(index).padStart(2, "0")}`);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "SKILL.md"), "# Skill\n");
    }
    await fs.mkdir(path.join(skills, "skill-file", "SKILL.md"), { recursive: true });
    const integration = await loadOmarchyIntegration({
      env: { HOME: root, OMARCHY_PATH: "/usr/share/omarchy" },
    });
    expect(integration.skills).toHaveLength(50);
    expect(integration.skills[0]).toBe("skill-00");
    expect(integration.skills[49]).toBe("skill-49");
    expect(integration.skills).not.toContain("skill-file");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("buildSystemPrompt includes Omarchy environment, skills and global instructions", () => {
  const prompt = buildSystemPrompt({
    cwd: "/work",
    mode: "auto",
    omarchy: true,
    omarchySkills: ["omarchy", "omarchy-make-app"],
    globalInstructions: "Always check Omarchy docs first.",
    projectInstructions: "Project rules.",
  });
  expect(prompt).toContain("Environment: Omarchy Linux");
  expect(prompt).toContain("~/.agents/skills");
  expect(prompt).toContain("omarchy, omarchy-make-app");
  expect(prompt).toContain("Global instructions (Omarchy ~/.agents/AGENTS.md):");
  expect(prompt).toContain("Always check Omarchy docs first.");
  expect(prompt.indexOf("Global instructions")).toBeLessThan(
    prompt.indexOf("Project instructions (AGENTS.md):"),
  );
  const plan = buildSystemPrompt({
    cwd: "/work",
    mode: "plan",
    omarchy: true,
    omarchySkills: ["omarchy"],
  });
  expect(plan).toContain("not readable in plan mode");
  expect(plan).not.toContain("read ~/.agents/skills/<name>/SKILL.md with bash");
  const ask = buildSystemPrompt({
    cwd: "/work",
    mode: "ask",
    omarchy: true,
    omarchySkills: ["omarchy"],
  });
  expect(ask).toContain("bash may require approval");
  const plain = buildSystemPrompt({ cwd: "/work", mode: "auto" });
  expect(plain).not.toContain("Environment: Omarchy");
  expect(plain).not.toContain("Global instructions");
});

function posixTest(name: string, fn: () => void): void {
  test(name, () => {
    if (process.platform === "win32") return;
    fn();
  });
}

posixTest("omarchy-pkg.sh generates a valid PKGBUILD and package metadata", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "kern-omarchy-pkg-"));
  try {
    const fakeBin = path.join(root, "bin");
    const fixtureDir = path.join(root, "fixture");
    const out = path.join(root, "kern-out");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(fixtureDir, { recursive: true });
    const fixtureSums = [
      `${"a".repeat(64)}  kern-linux-x64`,
      `${"b".repeat(64)}  kern-linux-arm64`,
      `${"c".repeat(64)}  kern-darwin-arm64`,
      "",
    ].join("\n");
    writeFileSync(path.join(fixtureDir, "SHA256SUMS"), fixtureSums);
    const fakeCurl = `#!/bin/sh
if [ "$1" = "-fsSL" ]; then
  case "$2" in
    */SHA256SUMS) cp "$FIXTURE_DIR/SHA256SUMS" "$4"; exit 0 ;;
  esac
fi
exit 1
`;
    writeFileSync(path.join(fakeBin, "curl"), fakeCurl);
    chmodSync(path.join(fakeBin, "curl"), 0o755);
    const script = path.resolve(import.meta.dir, "..", "scripts", "omarchy-pkg.sh");
    const result = spawnSync("sh", [script, "v0.1.0", out], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
        FIXTURE_DIR: fixtureDir,
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Wrote");
    expect(result.stdout).toContain("omarchy-pkgs/pkgbuilds/kern");
    const pkgbuildPath = path.join(out, "PKGBUILD");
    const pkgbuild = readFileSync(pkgbuildPath, "utf8");
    expect(pkgbuild).toContain("pkgname=kern");
    expect(pkgbuild).toContain("pkgver=0.1.0");
    expect(pkgbuild).toContain("arch=('x86_64' 'aarch64')");
    expect(pkgbuild).toContain("releases/download/v${pkgver}/kern-linux-x64");
    expect(pkgbuild).toContain("sha256sums_x86_64=('a".concat("a".repeat(63)));
    expect(pkgbuild).toContain("sha256sums_aarch64=('b".concat("b".repeat(63)));
    expect(pkgbuild).toContain("xdg-terminal-exec --app-id=TUI.tile -e /usr/bin/kern");
    expect(pkgbuild).not.toContain(`pkgver=${VERSION}`);
    const metadata = JSON.parse(readFileSync(path.join(out, ".omarchy", "package.json"), "utf8"));
    expect(metadata).toEqual({
      source: "local",
      auto_merge: true,
      release_ring: "fast",
      upstream: {
        watch: {
          github: "stawan15/kern",
          pattern: "v(?P<version>[0-9]+(?:\\.[0-9]+)*)",
        },
      },
    });
    const licenseHash = createHash("sha256")
      .update(readFileSync(path.resolve(import.meta.dir, "..", "LICENSE")))
      .digest("hex");
    expect(pkgbuild).toContain(licenseHash);
    expect(existsSync(path.join(out, "LICENSE"))).toBe(true);
    expect(existsSync(path.join(out, "kern.png"))).toBe(true);
    const syntax = spawnSync("bash", ["-n", pkgbuildPath], { encoding: "utf8" });
    expect(syntax.status).toBe(0);

    const missing = path.join(root, "missing");
    const badFixture = path.join(root, "bad-fixture");
    mkdirSync(badFixture, { recursive: true });
    writeFileSync(path.join(badFixture, "SHA256SUMS"), "bad  kern-linux-x64\n");
    const failed = spawnSync("sh", [script, "v0.1.0", missing], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
        FIXTURE_DIR: badFixture,
      },
    });
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("missing or invalid SHA-256");

    const customOut = path.join(root, "custom-out");
    const localSums = path.join(root, "local-SHA256SUMS");
    writeFileSync(localSums, fixtureSums);
    const custom = spawnSync("sh", [script, "v0.1.0", customOut], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
        KERN_REPO: "fork-owner/kern-fork",
        KERN_SHA256SUMS: localSums,
      },
    });
    expect(custom.status).toBe(0);
    const customPkgbuild = readFileSync(path.join(customOut, "PKGBUILD"), "utf8");
    expect(customPkgbuild).toContain("https://github.com/fork-owner/kern-fork/releases");
    expect(customPkgbuild).not.toContain("stawan15/kern");
    const customMetadata = JSON.parse(
      readFileSync(path.join(customOut, ".omarchy", "package.json"), "utf8"),
    );
    expect(customMetadata.upstream.watch.github).toBe("fork-owner/kern-fork");

    const invalidRepo = spawnSync("sh", [script, "v0.1.0", path.join(root, "bad-repo")], {
      encoding: "utf8",
      env: {
        ...process.env,
        KERN_REPO: "bad/repo;echo pwned",
        KERN_SHA256SUMS: localSums,
      },
    });
    expect(invalidRepo.status).not.toBe(0);
    expect(invalidRepo.stderr).toContain("KERN_REPO must be owner/repo");

    const customUrlFailed = spawnSync(
      "sh",
      [script, "v0.1.0", path.join(root, "bad-local-sums")],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          KERN_SHA256SUMS: path.join(root, "no-such-sums"),
        },
      },
    );
    expect(customUrlFailed.status).not.toBe(0);
    expect(customUrlFailed.stderr).toContain("SHA256SUMS file not found");

    const latestOut = path.join(root, "latest-local");
    const latestWithLocal = spawnSync("sh", [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        KERN_SHA256SUMS: localSums,
        KERN_OMARCHY_PKG_OUT: latestOut,
      },
    });
    expect(latestWithLocal.status).not.toBe(0);
    expect(latestWithLocal.stderr).toContain("pass an explicit version when using KERN_SHA256SUMS");
    expect(existsSync(latestOut)).toBe(false);

    const newlineOut = path.join(root, "newline-repo");
    const newlineRepo = spawnSync("sh", [script, "v0.1.0", newlineOut], {
      encoding: "utf8",
      env: {
        ...process.env,
        KERN_REPO: "owner/repo\nsecond",
        KERN_SHA256SUMS: localSums,
      },
    });
    expect(newlineRepo.status).not.toBe(0);
    expect(newlineRepo.stderr).toContain("KERN_REPO must be owner/repo");
    expect(existsSync(newlineOut)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
