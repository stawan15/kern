import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "..", "scripts", "install.sh");
let root: string;
let fakeBin: string;
let fixtureDir: string;
let installDir: string;

const fakeUnames = {
  darwinArm: `#!/bin/sh
case "$1" in
  -s) echo Darwin ;;
  -m) echo arm64 ;;
  *) echo unknown ;;
esac
`,
};

const fakeGh = `#!/bin/sh
if [ -n "\${GH_LOG:-}" ]; then
  printf '%s\n' "$*" >> "$GH_LOG"
fi
case "$1 $2" in
  "auth status") exit "\${GH_AUTH_EXIT:-0}" ;;
  "release view") echo "v0.1.0"; exit 0 ;;
  "release download")
    shift 2
    dir=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --dir) dir="$2"; shift 2 ;;
        --pattern) cp "$FIXTURE_DIR/$2" "$dir/$2" || exit 1; shift 2 ;;
        *) shift ;;
      esac
    done
    exit 0 ;;
esac
exit 1
`;

const fakeCurl = `#!/bin/sh
if [ "$1" = "-fsSLI" ]; then
  echo "https://github.com/stawan15/kern/releases/tag/v0.1.0"
  exit 0
fi
if [ "$1" = "-fsSL" ] && [ "$3" = "-o" ]; then
  name=$(basename "$2")
  cp "$FIXTURE_DIR/$name" "$4" || exit 1
  exit 0
fi
exit 1
`;

function writeExecutable(file: string, content: string): void {
  writeFileSync(file, content);
  chmodSync(file, 0o755);
}

function setup(options: { correctChecksum?: boolean } = {}): void {
  const asset = "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"kern 0.1.0\"; else echo ok; fi\n";
  const digest = createHash("sha256").update(asset).digest("hex");
  writeFileSync(path.join(fixtureDir, "kern-darwin-arm64"), asset);
  writeFileSync(
    path.join(fixtureDir, "SHA256SUMS"),
    `${options.correctChecksum === false ? "0".repeat(64) : digest}  kern-darwin-arm64\n`,
  );
  writeExecutable(path.join(fakeBin, "uname"), fakeUnames.darwinArm);
  writeExecutable(path.join(fakeBin, "gh"), fakeGh);
  writeExecutable(path.join(fakeBin, "curl"), fakeCurl);
}

function runInstaller(env: Record<string, string> = {}, args: string[] = []) {
  return spawnSync("sh", [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH}`,
      FIXTURE_DIR: fixtureDir,
      KERN_INSTALL_DIR: installDir,
      ...env,
    },
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "kern-install-test-"));
  fakeBin = path.join(root, "bin");
  fixtureDir = path.join(root, "fixture");
  installDir = path.join(root, "install");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(fixtureDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("install script downloads, verifies and installs the release binary via gh", () => {
  setup();
  const log = path.join(root, "gh.log");
  const result = runInstaller({ GH_LOG: log, KERN_VERSION: "latest" });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Verified kern-darwin-arm64");
  expect(result.stdout).toContain("Installed kern 0.1.0");
  expect(result.stdout).toContain("Add ");
  const dest = path.join(installDir, "kern");
  expect(existsSync(dest)).toBe(true);
  expect(statSync(dest).mode & 0o777).toBe(0o755);
  const version = spawnSync(dest, ["--version"], { encoding: "utf8" });
  expect(version.stdout.trim()).toBe("kern 0.1.0");
  const callLog = readFileSync(log, "utf8");
  expect(callLog).toContain("release view --repo stawan15/kern");
  expect(callLog).toContain("release download v0.1.0 --repo stawan15/kern");
});

test("install script normalizes a bare version and uses curl when gh is unavailable", () => {
  setup();
  const result = runInstaller({ KERN_VERSION: "0.1.0", GH_AUTH_EXIT: "1" }, ["0.1.0"]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Installed kern 0.1.0");
  const dest = path.join(installDir, "kern");
  expect(existsSync(dest)).toBe(true);
  const version = spawnSync(dest, ["--version"], { encoding: "utf8" });
  expect(version.stdout.trim()).toBe("kern 0.1.0");
});

test("install script rejects checksum mismatches and does not replace an existing binary", () => {
  setup({ correctChecksum: false });
  mkdirSync(installDir, { recursive: true });
  writeFileSync(path.join(installDir, "kern"), "old-binary");
  const result = runInstaller();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("SHA-256 mismatch");
  expect(readFileSync(path.join(installDir, "kern"), "utf8")).toBe("old-binary");
});

test("install script rejects invalid versions and unsupported platforms", () => {
  setup();
  const badVersion = runInstaller({}, ["not-a-version"]);
  expect(badVersion.status).not.toBe(0);
  expect(badVersion.stderr).toContain("invalid version");

  chmodSync(path.join(fakeBin, "uname"), 0o755);
  writeFileSync(
    path.join(fakeBin, "uname"),
    '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Plan9; else echo mips; fi\n',
  );
  const badPlatform = runInstaller();
  expect(badPlatform.status).not.toBe(0);
  expect(badPlatform.stderr).toContain("unsupported OS");
});
