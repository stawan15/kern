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

function canonicalPath(cwd: string): string {
  const resolved = path.resolve(cwd);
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
 * opt-in and restricts filesystem writes to the workspace plus temp files;
 * reads and network access remain available so normal builds/tests still work.
 */
export function createSandboxLaunch(
  command: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  findBinary: (name: string) => string | null = (name) => Bun.which(name),
): SandboxLaunch {
  const workspace = canonicalPath(cwd);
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
    const workspaceUnderTmp =
      workspace === "/tmp" ||
      workspace.startsWith("/tmp/") ||
      workspace === "/var/tmp" ||
      workspace.startsWith("/var/tmp/");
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
    if (!workspaceUnderTmp) args.push("--tmpfs", "/tmp");
    args.push(
      "--bind",
      workspace,
      workspace,
      "--chdir",
      workspace,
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
