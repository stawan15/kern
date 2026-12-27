import fs from "node:fs";
import path from "node:path";

export interface SandboxLaunch {
  file: string;
  args: string[];
  /** Human-readable explanation shown in errors/help. */
  kind: "sandbox-exec" | "bwrap";
}

function profilePath(value: string): string {
  return JSON.stringify(value);
}

function canonicalPath(cwd: string, platform: NodeJS.Platform): string {
  const windowsAbs = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith("\\\\");
  const resolved =
    platform === "linux" && !windowsAbs ? path.posix.resolve(cwd) : path.resolve(cwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

const SANDBOX_DISABLED_HINT =
  "set KERN_BASH_SANDBOX=0, pass --no-bash-sandbox, or use /sandbox off to run unsandboxed";

/**
 * Builds the platform sandbox wrapper for a bash command. The sandbox is
 * opt-in and restricts filesystem writes while keeping reads and network
 * access available so normal builds/tests still work:
 * - macOS: workspace plus `/tmp`, `/var/tmp` (including `/private` aliases)
 *   and `/dev/null`;
 * - Linux bwrap: workspace bind plus `/tmp` and `/var/tmp` writable
 *   (bind-mounted when the workspace lives under them, otherwise private
 *   tmpfs).
 *
 * `runCwd` must be an absolute directory inside `cwd` (the bash tool validates
 * this). It only controls Linux's bwrap `--chdir`; the workspace write
 * allowance is derived from `cwd`. On macOS callers must spawn the returned
 * `sandbox-exec` wrapper with the desired working directory because the launch
 * args do not carry one.
 */
export function createSandboxLaunch(
  command: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  findBinary: (name: string) => string | null = (name) => Bun.which(name),
  runCwd: string = cwd,
): SandboxLaunch {
  const workspace = canonicalPath(cwd, platform);
  const runtimeCwd = canonicalPath(runCwd, platform);
  if (platform === "darwin") {
    const exec = findBinary("sandbox-exec");
    if (!exec) {
      throw new Error(`bash sandbox requested but sandbox-exec was not found; ${SANDBOX_DISABLED_HINT}`);
    }
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      "(allow file-write*",
      `(subpath ${profilePath(workspace)})`,
      '(subpath "/private/tmp")',
      '(subpath "/tmp")',
      '(subpath "/private/var/tmp")',
      '(subpath "/var/tmp")',
      '(literal "/dev/null"))',
    ].join(" ");
    return {
      file: exec,
      args: ["-p", profile, "/bin/sh", "-c", command],
      kind: "sandbox-exec",
    };
  }
  if (platform === "linux") {
    const exec = findBinary("bwrap");
    if (!exec) {
      throw new Error(`bash sandbox requested but bwrap was not found; install bubblewrap or ${SANDBOX_DISABLED_HINT}`);
    }
    const inside = (base: string) => workspace === base || workspace.startsWith(`${base}/`);
    const workspaceUnderTmp = inside("/tmp");
    const workspaceUnderVarTmp = inside("/var/tmp");
    const args = [
      "--die-with-parent",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
    ];
    // Keep temp dirs writable without shadowing a workspace that lives inside
    // /tmp or /var/tmp: bind those trees writable in place instead of tmpfs.
    if (workspaceUnderTmp) args.push("--bind", "/tmp", "/tmp");
    else args.push("--tmpfs", "/tmp");
    if (workspaceUnderVarTmp) args.push("--bind", "/var/tmp", "/var/tmp");
    else args.push("--tmpfs", "/var/tmp");
    args.push(
      "--bind",
      workspace,
      workspace,
      "--chdir",
      runtimeCwd,
      "--setenv",
      "KERN_SANDBOXED",
      "1",
      "/bin/sh",
      "-c",
      command,
    );
    return { file: exec, args, kind: "bwrap" };
  }
  throw new Error(`bash sandbox is not supported on ${platform}; ${SANDBOX_DISABLED_HINT}`);
}
