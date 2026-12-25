import { isValidEnvVarName } from "./providers/index.ts";
import { ConfigError } from "./providers/errors.ts";

/**
 * In-memory provider keys entered from the TUI provider menu. They override
 * environment keys for this run only and are never written to disk.
 */
export class SessionKeyStore {
  private readonly keys = Object.create(null) as Record<string, string>;

  constructor(private readonly baseEnv: Record<string, string | undefined> = process.env) {}

  env(): Record<string, string | undefined> {
    return { ...this.baseEnv, ...this.keys };
  }

  get(envName: string): string | undefined {
    return Object.hasOwn(this.keys, envName) ? this.keys[envName] : undefined;
  }

  remove(envName: string): string | undefined {
    if (!Object.hasOwn(this.keys, envName)) return undefined;
    const value = this.keys[envName];
    delete this.keys[envName];
    return value;
  }

  set(envName: string, apiKey: string): string {
    if (!isValidEnvVarName(envName)) {
      throw new ConfigError("invalid API key environment variable name");
    }
    const value = apiKey.trim();
    if (!value) throw new ConfigError("API key is required");
    if (!/^[\x21-\x7e]+$/.test(value)) {
      throw new ConfigError("API key must contain visible ASCII characters without spaces");
    }
    this.keys[envName] = value;
    return value;
  }
}
