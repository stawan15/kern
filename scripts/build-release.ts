import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { VERSION } from "../src/version.ts";

export const RELEASE_TARGETS = [
  { target: "bun-linux-x64", name: "kern-linux-x64" },
  { target: "bun-linux-arm64", name: "kern-linux-arm64" },
  { target: "bun-darwin-arm64", name: "kern-darwin-arm64" },
  { target: "bun-darwin-x64", name: "kern-darwin-x64" },
  { target: "bun-windows-x64", name: "kern-windows-x64.exe" },
] as const;

export function verifyPackageVersion(packageVersion: unknown): void {
  if (packageVersion !== VERSION) {
    throw new Error(
      `package.json version (${String(packageVersion)}) does not match src/version.ts (${VERSION})`,
    );
  }
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function main(): Promise<void> {
  const root = path.resolve(import.meta.dir, "..");
  const packageJson = (await Bun.file(path.join(root, "package.json")).json()) as {
    version?: string;
  };
  verifyPackageVersion(packageJson.version);
  const outDir = path.join(root, "dist", "release");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const checksumLines: string[] = [];
  for (const target of RELEASE_TARGETS) {
    const outfile = path.join(outDir, target.name);
    console.log(`Building ${target.name} (${target.target})...`);
    const result = spawnSync(
      process.execPath,
      [
        "build",
        path.join(root, "src", "cli.ts"),
        "--compile",
        `--target=${target.target}`,
        `--outfile=${outfile}`,
      ],
      { cwd: root, stdio: "inherit" },
    );
    if (result.status !== 0) {
      throw new Error(`build failed for ${target.target} (exit ${String(result.status)})`);
    }
    if (!existsSync(outfile) || statSync(outfile).size === 0) {
      throw new Error(`build produced no output for ${target.target}`);
    }
    chmodSync(outfile, 0o755);
    const digest = await sha256File(outfile);
    checksumLines.push(`${digest}  ${target.name}`);
    console.log(`  sha256 ${digest}`);
  }
  const sumsFile = path.join(outDir, "SHA256SUMS");
  writeFileSync(sumsFile, `${checksumLines.join("\n")}\n`);
  console.log(`\nWrote ${RELEASE_TARGETS.length} artifacts and ${path.relative(root, sumsFile)}`);
}

if (import.meta.main) {
  await main();
}
