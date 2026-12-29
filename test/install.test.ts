import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "..", "scripts", "install.sh");
let root: string;
let fakeBin: string;
let fixtureDir: string;
let installDir: string;

function posixTest(name: string, fn: () => void): void {
  test(name, () => {
    if (process.platform === "win32") return;
    fn();
  });
}

function fakeUname(osName: string, arch: string): string {
  return `#!/bin/sh
case "$1" in
  -s) echo ${osName} ;;
  -m) echo ${arch} ;;
  *) echo unknown ;;
esac
`;
}

const fakeGh = `#!/bin/sh
if [ -n "\${GH_LOG:-}" ]; then
  printf '%s\n' "$*" >> "$GH_LOG"
fi
case "$1 $2" in
  "auth status") exit "\${GH_AUTH_EXIT:-0}" ;;
  "release view")
    [ "\${GH_AUTH_EXIT:-0}" = "0" ] || exit 1
    echo "\${GH_LATEST_TAG:-v0.1.0}"
    exit 0 ;;
  "release download")
    [ "\${GH_AUTH_EXIT:-0}" = "0" ] || exit 1
    [ "\${GH_DOWNLOAD_FAIL:-0}" = "0" ] || exit 1
    shift 2
    dir=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --dir) dir="$2"; shift 2 ;;
        --pattern)
          case "$2" in
            SHA256SUMS | kern-*) cp "$FIXTURE_DIR/$2" "$dir/$2" || exit 1 ;;
          esac
          shift 2 ;;
        *) shift ;;
      esac
    done
    exit 0 ;;
esac
exit 1
`;

const fakeCurl = `#!/bin/sh
if [ -n "\${CURL_LOG:-}" ]; then
  printf '%s\n' "$*" >> "$CURL_LOG"
fi
if [ "$1" = "-fsSLI" ]; then
  [ "\${CURL_LATEST_FAIL:-0}" = "0" ] || exit 1
  echo "https://github.com/stawan15/kern/releases/tag/\${CURL_LATEST_TAG:-v0.1.0}"
  exit 0
fi
if [ "$1" = "-fsSL" ] && [ "$3" = "-o" ]; then
  [ "\${CURL_DOWNLOAD_FAIL:-0}" = "0" ] || exit 1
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

function setup(
  options: {
    correctChecksum?: boolean;
    assetContent?: string;
    osName?: string;
    arch?: string;
  } = {},
): void {
  const osName = options.osName ?? "Darwin";
  const arch = options.arch ?? "arm64";
  const archName = arch === "arm64" || arch === "aarch64" ? "arm64" : "x64";
  const assetName = `kern-${osName === "Linux" ? "linux" : "darwin"}-${archName}`;
  const asset =
    options.assetContent ??
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "kern 0.1.0"; else echo ok; fi\n';
  const digest = createHash("sha256").update(asset).digest("hex");
  writeFileSync(path.join(fixtureDir, assetName), asset);
  writeFileSync(
    path.join(fixtureDir, "SHA256SUMS"),
    `${options.correctChecksum === false ? "0".repeat(64) : digest}  ${assetName}\n`,
  );
  writeExecutable(path.join(fakeBin, "uname"), fakeUname(osName, arch));
  writeExecutable(path.join(fakeBin, "gh"), fakeGh);
  writeExecutable(path.join(fakeBin, "curl"), fakeCurl);
}

function fakeOmarchy(exitCode = 0): string {
  const log = path.join(root, "omarchy.log");
  writeExecutable(
    path.join(fakeBin, "omarchy"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$OMARCHY_LOG"
exit ${exitCode}
`,
  );
  return log;
}

function runInstaller(
  env: Record<string, string> = {},
  args: string[] = [],
  options: { umask?: string } = {},
) {
  const command = options.umask
    ? ["-c", `umask ${options.umask}; exec sh "$@"`, "sh", script, ...args]
    : [script, ...args];
  return spawnSync("sh", command, {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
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

posixTest("install script downloads, verifies and installs the release binary via gh", () => {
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

posixTest("install script normalizes a bare version and uses curl when gh is unavailable", () => {
  setup();
  const ghLog = path.join(root, "gh.log");
  const curlLog = path.join(root, "curl.log");
  const result = runInstaller(
    { GH_AUTH_EXIT: "1", GH_LOG: ghLog, CURL_LOG: curlLog },
    ["0.1.0"],
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Installed kern 0.1.0");
  const dest = path.join(installDir, "kern");
  expect(existsSync(dest)).toBe(true);
  const version = spawnSync(dest, ["--version"], { encoding: "utf8" });
  expect(version.stdout.trim()).toBe("kern 0.1.0");
  expect(readFileSync(curlLog, "utf8")).toContain(
    "https://github.com/stawan15/kern/releases/download/v0.1.0/kern-darwin-arm64",
  );
  expect(readFileSync(curlLog, "utf8")).toContain(
    "https://github.com/stawan15/kern/releases/download/v0.1.0/SHA256SUMS",
  );
  expect(existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "").not.toContain(
    "release download",
  );
});

posixTest("install script resolves the latest tag through curl when gh is unavailable", () => {
  setup();
  const curlLog = path.join(root, "curl.log");
  const result = runInstaller({
    GH_AUTH_EXIT: "1",
    CURL_LOG: curlLog,
    CURL_LATEST_TAG: "v0.1.0",
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Installed kern 0.1.0");
  const log = readFileSync(curlLog, "utf8");
  expect(log).toContain("-fsSLI");
  expect(log).toContain("/releases/latest");
  expect(log).toContain("/releases/download/v0.1.0/kern-darwin-arm64");
});

posixTest("install script falls back to curl when gh can authenticate but download fails", () => {
  setup();
  const ghLog = path.join(root, "gh.log");
  const curlLog = path.join(root, "curl.log");
  const result = runInstaller({
    GH_DOWNLOAD_FAIL: "1",
    GH_LOG: ghLog,
    CURL_LOG: curlLog,
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Installed kern 0.1.0");
  expect(readFileSync(ghLog, "utf8")).toContain("release download v0.1.0");
  expect(readFileSync(curlLog, "utf8")).toContain(
    "/releases/download/v0.1.0/kern-darwin-arm64",
  );
});

posixTest("install script respects caller umask for a fresh install directory", () => {
  setup();
  const freshDir = path.join(root, "fresh", "bin");
  const result = runInstaller({ KERN_INSTALL_DIR: freshDir }, ["v0.1.0"], {
    umask: "022",
  });
  expect(result.status).toBe(0);
  expect(statSync(freshDir).mode & 0o777).toBe(0o755);
  expect(statSync(path.dirname(freshDir)).mode & 0o777).toBe(0o755);
  expect(existsSync(path.join(freshDir, "kern"))).toBe(true);
});

posixTest("install script rejects checksum mismatches and does not replace an existing binary", () => {
  setup({ correctChecksum: false });
  mkdirSync(installDir, { recursive: true });
  writeFileSync(path.join(installDir, "kern"), "old-binary");
  const result = runInstaller();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("SHA-256 mismatch");
  expect(readFileSync(path.join(installDir, "kern"), "utf8")).toBe("old-binary");
});

posixTest("install script smoke-tests the staged binary and preserves an existing install", () => {
  mkdirSync(installDir, { recursive: true });
  writeFileSync(path.join(installDir, "kern"), "old-binary");

  setup({
    assetContent:
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "kern 9.9.9"; else exit 0; fi\n',
  });
  const wrongVersion = runInstaller();
  expect(wrongVersion.status).not.toBe(0);
  expect(wrongVersion.stderr).toContain("version mismatch");
  expect(wrongVersion.stderr).toContain("kern 0.1.0");
  expect(readFileSync(path.join(installDir, "kern"), "utf8")).toBe("old-binary");
  expect(readdirSync(installDir)).toEqual(["kern"]);

  setup({ assetContent: "#!/bin/sh\nexit 1\n" });
  const broken = runInstaller();
  expect(broken.status).not.toBe(0);
  expect(broken.stderr).toContain("failed smoke test");
  expect(readFileSync(path.join(installDir, "kern"), "utf8")).toBe("old-binary");
  expect(readdirSync(installDir)).toEqual(["kern"]);
});

posixTest("install script rejects bad versions and unsupported platforms", () => {
  setup();
  for (const bad of [
    "not-a-version",
    "vfoo",
    "v1.2.3/../../x",
    "1.2",
    "v1.2.3-rc.1",
    "v0.1.0\nv0.1.0",
  ]) {
    const result = runInstaller({}, [bad]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("invalid version");
  }

  writeExecutable(path.join(fakeBin, "uname"), fakeUname("Plan9", "mips"));
  const badOs = runInstaller();
  expect(badOs.status).not.toBe(0);
  expect(badOs.stderr).toContain("unsupported OS");

  writeExecutable(path.join(fakeBin, "uname"), fakeUname("Linux", "mips"));
  const badArch = runInstaller();
  expect(badArch.status).not.toBe(0);
  expect(badArch.stderr).toContain("unsupported architecture");
});

posixTest("install script reports clear errors when both download paths fail", () => {
  setup();
  const ghLog = path.join(root, "gh.log");
  const result = runInstaller({
    GH_AUTH_EXIT: "0",
    GH_DOWNLOAD_FAIL: "1",
    CURL_DOWNLOAD_FAIL: "1",
    GH_LOG: ghLog,
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("failed to download v0.1.0");
  expect(result.stderr).toContain("gh auth login");
  expect(readFileSync(ghLog, "utf8")).toContain("release download v0.1.0");
});

posixTest("install script reports latest-resolution failure when curl cannot resolve", () => {
  setup();
  const result = runInstaller({
    GH_AUTH_EXIT: "1",
    CURL_LATEST_FAIL: "1",
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("could not determine the latest release");
});

posixTest("install script adds an Omarchy TUI launcher on Linux when Omarchy is detected", () => {
  setup({ osName: "Linux", arch: "x86_64" });
  const log = fakeOmarchy();
  const result = runInstaller({ OMARCHY_LOG: log });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Installed kern 0.1.0");
  expect(result.stdout).toContain("Added Omarchy launcher: Kern");
  const calls = readFileSync(log, "utf8");
  expect(calls).toContain(
    `tui install Kern ${path.join(installDir, "kern")} tile utilities-terminal`,
  );
});

posixTest("install script skips the Omarchy launcher when disabled or unavailable", () => {
  setup({ osName: "Linux", arch: "x86_64" });
  const log = fakeOmarchy();
  const disabled = runInstaller({ OMARCHY_LOG: log, KERN_OMARCHY_LAUNCHER: "0" });
  expect(disabled.status).toBe(0);
  expect(disabled.stdout).not.toContain("Omarchy launcher");
  expect(existsSync(log)).toBe(false);

  const failing = fakeOmarchy(1);
  const result = runInstaller({ OMARCHY_LOG: failing, KERN_OMARCHY_LAUNCHER: "1" });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Could not add an Omarchy launcher automatically");
  expect(result.stdout).toContain("omarchy tui install Kern");
});

posixTest("install script auto mode skips the Omarchy launcher on non-Linux even with omarchy on PATH", () => {
  setup();
  const log = fakeOmarchy();
  const auto = runInstaller({ OMARCHY_LOG: log });
  expect(auto.status).toBe(0);
  expect(auto.stdout).not.toContain("Omarchy launcher");
  expect(existsSync(log)).toBe(false);

  const forced = runInstaller({ OMARCHY_LOG: log, KERN_OMARCHY_LAUNCHER: "1" });
  expect(forced.status).toBe(0);
  expect(forced.stdout).toContain("Added Omarchy launcher: Kern");
  expect(readFileSync(log, "utf8")).toContain("tui install Kern");
});

posixTest("install script normalizes launcher opt-out and unknown values", () => {
  setup({ osName: "Linux", arch: "x86_64" });
  const log = fakeOmarchy();
  const off = runInstaller({ OMARCHY_LOG: log, KERN_OMARCHY_LAUNCHER: " Off " });
  expect(off.status).toBe(0);
  expect(off.stdout).not.toContain("Omarchy launcher");
  expect(existsSync(log)).toBe(false);

  const unknown = runInstaller({ OMARCHY_LOG: log, KERN_OMARCHY_LAUNCHER: "maybe" });
  expect(unknown.status).toBe(0);
  expect(unknown.stdout).toContain("Unknown KERN_OMARCHY_LAUNCHER value; using auto");
  expect(unknown.stdout).toContain("Added Omarchy launcher: Kern");

  const blankLog = path.join(root, "blank.log");
  const blankPath = runInstaller({
    OMARCHY_LOG: blankLog,
    OMARCHY_PATH: "   ",
    KERN_OMARCHY_LAUNCHER: "auto",
  });
  // Linux + omarchy binary on PATH still counts as Omarchy.
  expect(blankPath.status).toBe(0);
  expect(readFileSync(blankLog, "utf8")).toContain("tui install Kern");
});
