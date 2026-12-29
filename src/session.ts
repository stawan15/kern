import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Message } from "./types.ts";

export interface SessionMeta {
  id: string;
  cwd: string;
  provider: string;
  model: string;
  created: string;
  name?: string;
}

type SessionLine =
  | ({ type: "meta" } & SessionMeta)
  | { type: "message"; message: Message }
  | { type: "compact"; messages: Message[] }
  | { type: "rename"; name: string };

export interface LoadedSession {
  meta: SessionMeta;
  messages: Message[];
}

export function configDir(env: Record<string, string | undefined> = process.env): string {
  return env.KERN_CONFIG_DIR || path.join(os.homedir(), ".config", "kern");
}

export function redactString(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

export function redactValue<T>(value: T, secrets: string[]): T {
  if (typeof value === "string") return redactString(value, secrets) as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(child, secrets);
    }
    return out as T;
  }
  return value;
}

function makeId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

function validId(id: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(id);
}

export class SessionWriter {
  private constructor(
    readonly id: string,
    readonly file: string,
    private readonly secrets: string[],
  ) {}

  static async create(
    root: string,
    meta: Omit<SessionMeta, "id" | "created">,
    secrets: string[] = [],
  ): Promise<SessionWriter> {
    const dir = path.join(root, "sessions");
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = makeId();
      const file = path.join(dir, `${id}.jsonl`);
      const fullMeta: SessionMeta = { ...meta, id, created: new Date().toISOString() };
      try {
        await fs.writeFile(file, JSON.stringify({ type: "meta", ...redactValue(fullMeta, secrets) }) + "\n", {
          encoding: "utf8",
          mode: 0o600,
          flag: "wx",
        });
        await fs.chmod(file, 0o600).catch(() => {});
        return new SessionWriter(id, file, secrets);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    throw new Error("could not allocate a session file");
  }

  static attach(root: string, id: string, secrets: string[] = []): SessionWriter {
    if (!validId(id)) throw new Error(`invalid session id: ${id}`);
    return new SessionWriter(id, path.join(root, "sessions", `${id}.jsonl`), secrets);
  }

  async append(message: Message): Promise<void> {
    const safe = redactValue(message, this.secrets);
    const line = JSON.stringify({ type: "message", message: safe } satisfies SessionLine) + "\n";
    await fs.appendFile(this.file, line, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(this.file, 0o600).catch(() => {});
  }

  /** Appends a compacted replacement conversation snapshot (append-only log). */
  async replace(messages: readonly Message[]): Promise<void> {
    const safe = redactValue([...messages], this.secrets);
    const line = JSON.stringify({ type: "compact", messages: safe } satisfies SessionLine) + "\n";
    await fs.appendFile(this.file, line, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(this.file, 0o600).catch(() => {});
  }
}

export interface SessionSummary {
  id: string;
  cwd: string;
  provider: string;
  model: string;
  created: string;
  name?: string;
  messages: number;
  updated: number;
  /** Short redacted preview of the last user/assistant text message. */
  preview?: string;
}

const sessionNameSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function sessionNameGraphemeLength(name: string): number {
  return Array.from(sessionNameSegmenter.segment(name)).length;
}

export function cleanSessionName(name: string): string {
  const clean = name
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) throw new Error("session name must not be empty");
  if (sessionNameGraphemeLength(clean) > 60) {
    throw new Error("session name is too long (limit 60 characters)");
  }
  return clean;
}

function isMessageObject(value: unknown): value is Message {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const MAX_PREVIEW_CHARS = 120;

function hasPreviewContent(message: Message): boolean {
  return (
    (message.role === "user" || message.role === "assistant") &&
    typeof message.content === "string" &&
    message.content.trim().length > 0
  );
}

function previewFromMessage(message: Message, secrets: string[]): string | undefined {
  if (message.role !== "user" && message.role !== "assistant") return undefined;
  if (typeof message.content !== "string") return undefined;
  const clean = redactString(message.content, secrets)
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean ? clean.slice(0, MAX_PREVIEW_CHARS) : undefined;
}

export class SessionStore {
  readonly root: string;
  readonly dir: string;

  constructor(root: string) {
    this.root = root;
    this.dir = path.join(root, "sessions");
  }

  async create(meta: Omit<SessionMeta, "id" | "created">, secrets: string[] = []): Promise<SessionWriter> {
    return SessionWriter.create(this.root, meta, secrets);
  }

  attach(id: string, secrets: string[] = []): SessionWriter {
    return SessionWriter.attach(this.root, id, secrets);
  }

  async list(limit = 20, secrets: string[] = []): Promise<SessionSummary[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const entries: { id: string; file: string; mtime: number }[] = [];
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -".jsonl".length);
      if (!validId(id)) continue;
      try {
        const stat = await fs.stat(path.join(this.dir, name));
        if (stat.isFile()) entries.push({ id, file: path.join(this.dir, name), mtime: stat.mtimeMs });
      } catch {
        // skip vanished entry
      }
    }
    entries.sort((a, b) => b.mtime - a.mtime);
    const summaries: SessionSummary[] = [];
    for (const entry of entries) {
      if (summaries.length >= limit) break;
      let text: string;
      try {
        text = await fs.readFile(entry.file, "utf8");
      } catch {
        continue;
      }
      let meta: Record<string, unknown> | undefined;
      let messages = 0;
      let previewSource: Message | undefined;
      let renamed: string | undefined;
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (parsed === null || typeof parsed !== "object") continue;
          const record = parsed as Record<string, unknown>;
          if (record.type === "meta" && !meta) meta = record;
          else if (record.type === "message" && isMessageObject(record.message)) {
            messages++;
            if (hasPreviewContent(record.message)) previewSource = record.message;
          } else if (record.type === "compact" && Array.isArray(record.messages)) {
            const compactMessages = record.messages.filter(isMessageObject);
            messages = compactMessages.length;
            previewSource = undefined;
            for (const message of compactMessages) {
              if (hasPreviewContent(message)) previewSource = message;
            }
          } else if (record.type === "rename" && meta && typeof record.name === "string") {
            const valid = cleanSessionNameSafe(redactString(record.name, secrets));
            if (valid) renamed = valid;
          }
        } catch {
          // ignore torn lines
        }
      }
      if (!meta) continue;
      const rawName =
        renamed ??
        (typeof meta.name === "string" && meta.name.trim() ? redactString(meta.name, secrets) : undefined);
      const name = rawName ? cleanSessionNameSafe(rawName) : undefined;
      const preview = previewSource ? previewFromMessage(previewSource, secrets) : undefined;
      summaries.push({
        id: entry.id,
        cwd: typeof meta.cwd === "string" ? meta.cwd : "",
        provider: typeof meta.provider === "string" ? meta.provider : "",
        model: typeof meta.model === "string" ? meta.model : "",
        created: typeof meta.created === "string" ? meta.created : "",
        ...(name ? { name } : {}),
        messages,
        updated: entry.mtime,
        ...(preview ? { preview } : {}),
      });
    }
    return summaries;
  }

  async rename(id: string, name: string, secrets: string[] = []): Promise<string> {
    if (!validId(id)) throw new Error(`invalid session id: ${id}`);
    const clean = cleanSessionName(redactString(name, secrets));
    const file = path.join(this.dir, `${id}.jsonl`);
    try {
      await fs.access(file);
    } catch {
      throw new Error(`session not found: ${id}`);
    }
    const line = JSON.stringify({ type: "rename", name: clean } satisfies SessionLine) + "\n";
    await fs.appendFile(file, line, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(file, 0o600).catch(() => {});
    return clean;
  }

  async delete(id: string): Promise<void> {
    if (!validId(id)) throw new Error(`invalid session id: ${id}`);
    try {
      await fs.unlink(path.join(this.dir, `${id}.jsonl`));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`session not found: ${id}`);
      }
      throw error;
    }
  }

  async load(id: string, secrets: string[] = []): Promise<LoadedSession | undefined> {
    if (!validId(id)) throw new Error(`invalid session id: ${id}`);
    const file = path.join(this.dir, `${id}.jsonl`);
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return parseSession(id, text, secrets);
  }

  async latest(cwd: string, secrets: string[] = []): Promise<LoadedSession | undefined> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const entries: { id: string; mtime: number }[] = [];
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -".jsonl".length);
      if (!validId(id)) continue;
      try {
        const stat = await fs.stat(path.join(this.dir, name));
        entries.push({ id, mtime: stat.mtimeMs });
      } catch {
        // disappeared or unreadable
      }
    }
    entries.sort((a, b) => b.mtime - a.mtime);
    for (const entry of entries) {
      const loaded = await this.load(entry.id, secrets).catch(() => undefined);
      if (loaded && loaded.meta.cwd === cwd) return loaded;
    }
    return undefined;
  }
}

function cleanSessionNameSafe(name: string): string | undefined {
  try {
    return cleanSessionName(name);
  } catch {
    return undefined;
  }
}

function parseSession(id: string, text: string, secrets: string[]): LoadedSession | undefined {
  let meta: SessionMeta | undefined;
  const messages: Message[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // tolerate a torn final line
    }
    if (parsed === null || typeof parsed !== "object") continue;
    const record = parsed as Record<string, unknown>;
    if (record.type === "meta" && !meta) {
      const restored = redactValue(record, secrets) as Record<string, unknown>;
      const rawName = typeof restored.name === "string" ? redactString(restored.name, secrets) : undefined;
      const name = rawName ? cleanSessionNameSafe(rawName) : undefined;
      meta = {
        id,
        cwd: typeof restored.cwd === "string" ? restored.cwd : "",
        provider: typeof restored.provider === "string" ? restored.provider : "",
        model: typeof restored.model === "string" ? restored.model : "",
        created: typeof restored.created === "string" ? restored.created : "",
        ...(name ? { name } : {}),
      };
    } else if (record.type === "message" && record.message && typeof record.message === "object") {
      messages.push(redactValue(record.message as Message, secrets));
    } else if (record.type === "compact" && Array.isArray(record.messages)) {
      messages.length = 0;
      for (const message of record.messages) {
        if (isMessageObject(message)) {
          messages.push(redactValue(message, secrets));
        }
      }
    } else if (record.type === "rename" && meta && typeof record.name === "string") {
      const name = cleanSessionNameSafe(redactString(record.name, secrets));
      if (name) meta = { ...meta, name };
    }
  }
  return meta ? { meta, messages } : undefined;
}

export function providerSessionId(sessionId: string): string {
  return `ses_${sessionId.replace(/[^A-Za-z0-9]/g, "")}`;
}

export function ephemeralProviderSessionId(): string {
  return `ses_${crypto.randomBytes(12).toString("hex")}`;
}

export function isSecretEnvName(key: string): boolean {
  const name = key.toUpperCase();
  if (name === "KERN_KEYCHAIN") return false;
  if (name === "KERN_BRAIN_PIN") return true;
  return (
    name === "KERN_API_KEY" ||
    /^(?:OPENAI|ANTHROPIC|OPENROUTER|GROQ|DEEPSEEK|XAI|MISTRAL|GEMINI|OPENCODE|OPENCODE_GO)_API_KEY$/.test(name) ||
    (name.startsWith("KERN_") && name.includes("KEY")) ||
    /_API_KEY$/.test(name)
  );
}

export function secretsFromEnv(env: Record<string, string | undefined> = process.env): string[] {
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    if (isSecretEnvName(key)) secrets.push(trimmed);
  }
  return secrets;
}
