import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SystemAppearance } from "./style.ts";

export type SystemThemeRunner = (
  command: string,
  args: string[],
  env: Record<string, string>,
) => string | null;

const PROBE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_MESSAGES",
  "TERM",
  "SystemRoot",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "XDG_CURRENT_DESKTOP",
  "DESKTOP_SESSION",
  "WAYLAND_DISPLAY",
  "DISPLAY",
  "GSETTINGS_BACKEND",
]);

/** Minimal environment passed to local appearance probes (never provider keys). */
export function buildProbeEnv(
  source: Record<string, string | undefined>,
  _platform: string = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string" && PROBE_ENV_KEYS.has(key)) env[key] = value;
  }
  if (!env.PATH) env.PATH = "/usr/bin:/bin";
  return env;
}

function systemCommand(name: "defaults"): string {
  return `/usr/bin/${name}`;
}

/** Picks an absolute gsettings path (supports NixOS/Guix) or sanitized-PATH fallback. */
export function resolveGsettingsCommand(exists: (candidate: string) => boolean = fs.existsSync): string {
  for (const candidate of [
    "/usr/bin/gsettings",
    "/run/current-system/sw/bin/gsettings",
    "/usr/local/bin/gsettings",
  ]) {
    if (exists(candidate)) return candidate;
  }
  return "gsettings";
}

function windowsRegCommand(env: Record<string, string | undefined>): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
  return path.win32.join(root, "System32", "reg.exe");
}

/** Runs a short local appearance probe; any failure returns null. */
export function runSystemProbe(
  command: string,
  args: string[],
  env: Record<string, string> = buildProbeEnv(process.env),
): string | null {
  try {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      timeout: 500,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== "string") return null;
    return result.stdout;
  } catch {
    return null;
  }
}

export function parseAppleInterfaceStyle(output: string | null): SystemAppearance {
  return output?.trim().toLowerCase() === "dark" ? "dark" : "light";
}

export function parseWindowsTheme(output: string | null): SystemAppearance {
  const match = output?.match(/AppsUseLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i);
  if (!match) return "dark";
  const value = Number.parseInt(match[1] ?? "", 16);
  if (!Number.isFinite(value)) return "dark";
  return value === 0 ? "dark" : "light";
}

export function parseGtkColorScheme(output: string | null): SystemAppearance | null {
  if (!output) return null;
  const value = output.trim().toLowerCase();
  if (!value || value === "''" || value === '""') return null;
  if (value.includes("prefer-dark") || value.includes("dark")) return "dark";
  if (value.includes("prefer-light") || value.includes("light")) return "light";
  return null;
}

export function parseGtkTheme(output: string | null): SystemAppearance | null {
  if (!output) return null;
  const value = output.trim().toLowerCase();
  if (!value || value === "''" || value === '""') return null;
  if (value.includes("dark")) return "dark";
  if (value.includes("light")) return "light";
  // Existing theme names without a dark suffix (Adwaita, Yaru, ...) are light.
  return "light";
}

export function appearanceOverride(
  env: Record<string, string | undefined>,
): SystemAppearance | undefined {
  const override = env.KERN_SYSTEM_THEME?.trim().toLowerCase();
  if (override === "dark" || override === "light") return override;
  return undefined;
}

/**
 * Detects the OS dark/light appearance locally (no network). `KERN_SYSTEM_THEME`
 * overrides detection for tests or manual control. Falls back to dark.
 */
export function detectSystemAppearance(
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
  run: SystemThemeRunner = runSystemProbe,
): SystemAppearance {
  const override = appearanceOverride(env);
  if (override) return override;

  const probeEnv = buildProbeEnv(env, platform);
  try {
    if (platform === "darwin") {
      return parseAppleInterfaceStyle(
        run(systemCommand("defaults"), ["read", "-g", "AppleInterfaceStyle"], probeEnv),
      );
    }
    if (platform === "win32") {
      return parseWindowsTheme(
        run(
          windowsRegCommand(env),
          [
            "query",
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
            "/v",
            "AppsUseLightTheme",
          ],
          probeEnv,
        ),
      );
    }
    if (platform === "linux") {
      const gsettings = resolveGsettingsCommand();
      const scheme = parseGtkColorScheme(
        run(gsettings, ["get", "org.gnome.desktop.interface", "color-scheme"], probeEnv),
      );
      if (scheme) return scheme;
      const theme = parseGtkTheme(
        run(gsettings, ["get", "org.gnome.desktop.interface", "gtk-theme"], probeEnv),
      );
      if (theme) return theme;
    }
  } catch {
    // fall through to environment/default heuristics
  }

  const background = env.COLORFGBG?.split(";").pop()?.trim();
  if (background && /^\d+$/.test(background)) {
    const value = Number(background);
    if (value >= 0 && value <= 15) return value === 7 || value === 15 ? "light" : "dark";
  }
  return "dark";
}
