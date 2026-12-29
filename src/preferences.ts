import fs from "node:fs";
import path from "node:path";
import { ConfigError } from "./providers/errors.ts";
import { THEME_NAMES, type ThemeName } from "./terminal/style.ts";

export interface Preferences {
  modelOverrides: Record<string, string>;
  autoUpdate?: boolean;
  theme?: ThemeName;
}

const PROVIDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_MODEL_LENGTH = 256;

export function preferencesPath(configDir: string): string {
  return path.join(configDir, "config.json");
}

function cleanModelName(value: unknown, context: string): string {
  if (typeof value !== "string") throw new ConfigError(`${context}: model must be a string`);
  const model = value.trim();
  if (!model) throw new ConfigError(`${context}: model must not be empty`);
  if (model.length > MAX_MODEL_LENGTH) {
    throw new ConfigError(`${context}: model is too long (limit ${MAX_MODEL_LENGTH})`);
  }
  if (/[\x00-\x1f\x7f]/.test(model)) {
    throw new ConfigError(`${context}: model contains control characters`);
  }
  return model;
}

/** Loads non-secret preferences (saved model overrides) from config.json. */
export function loadPreferences(configDir: string): Preferences {
  const file = preferencesPath(configDir);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { modelOverrides: Object.create(null) as Record<string, string> };
    }
    throw new ConfigError(`could not read config file ${file}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(
      `invalid JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError(`${file} must contain a JSON object`);
  }
  const value = parsed as Record<string, unknown>;
  const unknown = Object.keys(value).filter(
    (key) => key !== "modelOverrides" && key !== "autoUpdate" && key !== "theme",
  );
  if (unknown.length > 0) {
    throw new ConfigError(`${file}: unknown field(s): ${unknown.join(", ")}`);
  }
  const modelOverrides: Record<string, string> = Object.create(null) as Record<string, string>;
  if (Object.hasOwn(value, "modelOverrides")) {
    const raw = value.modelOverrides;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ConfigError(`${file}: modelOverrides must be an object`);
    }
    for (const [provider, model] of Object.entries(raw as Record<string, unknown>)) {
      if (!PROVIDER_NAME.test(provider)) {
        throw new ConfigError(`${file}: invalid provider name in modelOverrides`);
      }
      modelOverrides[provider] = cleanModelName(model, `${file}: modelOverrides.${provider}`);
    }
  }
  let autoUpdate: boolean | undefined;
  if (Object.hasOwn(value, "autoUpdate")) {
    if (typeof value.autoUpdate !== "boolean") {
      throw new ConfigError(`${file}: autoUpdate must be a boolean`);
    }
    autoUpdate = value.autoUpdate;
  }
  let theme: ThemeName | undefined;
  if (Object.hasOwn(value, "theme")) {
    if (typeof value.theme !== "string" || !(THEME_NAMES as readonly string[]).includes(value.theme)) {
      throw new ConfigError(`${file}: theme must be one of ${THEME_NAMES.join(", ")}`);
    }
    theme = value.theme as ThemeName;
  }
  return {
    modelOverrides,
    ...(autoUpdate !== undefined ? { autoUpdate } : {}),
    ...(theme !== undefined ? { theme } : {}),
  };
}

function writePreferences(configDir: string, prefs: Preferences): void {
  const file = preferencesPath(configDir);
  const modelOverrides: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(prefs.modelOverrides)) modelOverrides[name] = value;
  const data: Record<string, unknown> = { modelOverrides };
  if (prefs.autoUpdate !== undefined) data.autoUpdate = prefs.autoUpdate;
  if (prefs.theme !== undefined) data.theme = prefs.theme;
  const json = JSON.stringify(data, null, 2) + "\n";
  const temp = path.join(
    configDir,
    `.config-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, json, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      fs.chmodSync(temp, 0o600);
    } catch {
      // create mode already requested 0600; chmod is best-effort
    }
    fs.renameSync(temp, file);
  } catch (error) {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch {
      // ignore cleanup failure
    }
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`could not write config file ${file}: ${(error as Error).message}`);
  }
}

/** Atomically saves one provider's default model override (never secrets). */
export function saveDefaultModel(configDir: string, providerName: string, model: string): string {
  const provider = providerName.trim();
  if (!PROVIDER_NAME.test(provider)) {
    throw new ConfigError(`invalid provider name for saved model: "${provider}"`);
  }
  const clean = cleanModelName(model, `provider "${provider}"`);
  const existing = loadPreferences(configDir);
  const modelOverrides: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(existing.modelOverrides)) modelOverrides[name] = value;
  modelOverrides[provider] = clean;
  writePreferences(configDir, {
    modelOverrides,
    ...(existing.autoUpdate !== undefined ? { autoUpdate: existing.autoUpdate } : {}),
    ...(existing.theme !== undefined ? { theme: existing.theme } : {}),
  });
  return clean;
}

/** Saves the opt-in auto-update preference (non-secret) in config.json. */
export function saveAutoUpdate(configDir: string, enabled: boolean): boolean {
  const existing = loadPreferences(configDir);
  writePreferences(configDir, {
    modelOverrides: existing.modelOverrides,
    autoUpdate: enabled,
    ...(existing.theme !== undefined ? { theme: existing.theme } : {}),
  });
  return enabled;
}

/** Saves the TUI theme preference (non-secret) in config.json. */
export function saveTheme(configDir: string, theme: ThemeName): ThemeName {
  if (!(THEME_NAMES as readonly string[]).includes(theme)) {
    throw new ConfigError(`invalid theme: ${String(theme)}`);
  }
  const existing = loadPreferences(configDir);
  writePreferences(configDir, {
    modelOverrides: existing.modelOverrides,
    ...(existing.autoUpdate !== undefined ? { autoUpdate: existing.autoUpdate } : {}),
    theme,
  });
  return theme;
}
