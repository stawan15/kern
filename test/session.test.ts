import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  cleanSessionName,
  ephemeralProviderSessionId,
  providerSessionId,
  redactString,
  redactValue,
  secretsFromEnv,
  SessionStore,
  SessionWriter,
} from "../src/session.ts";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "kern-session-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const meta = { cwd: "/work", provider: "openai", model: "m" };

describe("session store", () => {
  test("creates session files with 0600 permissions and append preserves them", async () => {
    const store = new SessionStore(root);
    const writer = await store.create(meta);
    expect(writer.id).toMatch(/^[A-Za-z0-9_-]+$/);
    const stat = await fs.stat(writer.file);
    if (process.platform !== "win32") {
      expect(stat.mode & 0o777).toBe(0o600);
      const dirStat = await fs.stat(path.join(root, "sessions"));
      expect(dirStat.mode & 0o777).toBe(0o700);
    }

    await writer.append({ role: "user", content: "hello" });
    await writer.append({ role: "assistant", content: "hi" });
    if (process.platform !== "win32") {
      expect((await fs.stat(writer.file)).mode & 0o777).toBe(0o600);
    }

    const loaded = await store.load(writer.id);
    expect(loaded?.meta).toMatchObject({ id: writer.id, ...meta });
    expect(loaded?.messages).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
  });

  test("redacts secrets from metadata, messages and nested tool call arguments", async () => {
    const secret = "sk-super-secret-value";
    const store = new SessionStore(root);
    const writer = await store.create(meta, [secret]);
    await writer.append({ role: "user", content: `use ${secret} please` });
    await writer.append({
      role: "assistant",
      content: "running",
      toolCalls: [{ id: "1", name: "bash", arguments: JSON.stringify({ command: `echo ${secret}` }) }],
    });
    await writer.append({ role: "tool", toolCallId: "1", content: `key=${secret}` });

    const raw = await fs.readFile(writer.file, "utf8");
    expect(raw).not.toContain(secret);
    expect(raw.match(/\[REDACTED\]/g)?.length).toBe(3);

    const loaded = await store.load(writer.id, [secret]);
    expect(loaded?.messages[0]).toEqual({ role: "user", content: "use [REDACTED] please" });
    const assistant = loaded?.messages[1];
    expect(assistant?.role === "assistant" ? assistant.toolCalls?.[0]?.arguments : "").toContain("[REDACTED]");
  });

  test("redacts short API keys as well", async () => {
    const store = new SessionStore(root);
    const writer = await store.create(meta, ["k-1"]);
    await writer.append({ role: "user", content: "key is k-1" });
    expect(await fs.readFile(writer.file, "utf8")).not.toContain("key is k-1");
  });

  test("redaction helpers redact short and skip empty secrets, leave non-string values alone", () => {
    expect(redactString("a sk-123 b", ["sk-123"])).toBe("a [REDACTED] b");
    expect(redactString("unchanged", ["", "missing"])).toBe("unchanged");
    expect(redactString("a sk-12345678 b", ["sk-12345678"])).toBe("a [REDACTED] b");
    expect(redactValue({ n: 1, b: true, list: ["sk-12345678"] }, ["sk-12345678"])).toEqual({
      n: 1,
      b: true,
      list: ["[REDACTED]"],
    });
  });

  test("secretsFromEnv collects known and *_API_KEY variables including short values", () => {
    const secrets = secretsFromEnv({
      OPENAI_API_KEY: "sk-12345678",
      CUSTOM_API_KEY: "abcdefgh",
      KERN_API_KEY: "kern-12345678",
      KERN_FOO_KEY: "foo-12345678",
      OTHER_TOKEN: "not-collected-1234",
      OPENROUTER_API_KEY: "short",
      EMPTY_API_KEY: "",
      OPENCODE_API_KEY: "oc_sk_12345678",
      OPENCODE_GO_API_KEY: "oc_sk_go_12345678",
      WHITESPACE_API_KEY: "   ",
      TRIMMED_API_KEY: "  sk-trimmed  ",
      KERN_KEYCHAIN: "1",
    });
    expect(secrets).toEqual([
      "sk-12345678",
      "abcdefgh",
      "kern-12345678",
      "foo-12345678",
      "short",
      "oc_sk_12345678",
      "oc_sk_go_12345678",
      "sk-trimmed",
    ]);
  });

  test("providerSessionId helpers build stable ses_ ids", () => {
    expect(providerSessionId("20261224-123456-abc")).toBe("ses_20261224123456abc");
    expect(ephemeralProviderSessionId()).toMatch(/^ses_[0-9a-f]{24}$/);
  });

  test("latest picks the most recent session for the same cwd", async () => {
    const store = new SessionStore(root);
    const a = await store.create({ ...meta, cwd: "/a" });
    const b = await store.create({ ...meta, cwd: "/b" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const b2 = await store.create({ ...meta, cwd: "/b" });

    expect((await store.latest("/a"))?.meta.id).toBe(a.id);
    expect((await store.latest("/b"))?.meta.id).toBe(b2.id);
    expect(await store.latest("/missing")).toBeUndefined();
    expect(await store.latest("/b")).toBeDefined();
    expect(b.id).not.toBe(b2.id);

    const attached = store.attach(b2.id);
    await attached.append({ role: "user", content: "resumed" });
    expect((await store.load(b2.id))?.messages).toEqual([{ role: "user", content: "resumed" }]);
  });

  test("tolerates torn final JSONL lines and rejects invalid ids", async () => {
    const store = new SessionStore(root);
    const writer = await store.create(meta);
    await writer.append({ role: "user", content: "ok" });
    await fs.appendFile(writer.file, '{"type":"message","message":{"role":"user","cont');
    const loaded = await store.load(writer.id);
    expect(loaded?.messages).toEqual([{ role: "user", content: "ok" }]);
    await expect(store.load("../escape")).rejects.toThrow("invalid session id");
    expect(await store.load("does-not-exist")).toBeUndefined();
    expect(() => SessionWriter.attach(root, "../escape")).toThrow("invalid session id");
  });

  test("missing sessions directory returns no latest session or list entries", async () => {
    const store = new SessionStore(path.join(root, "nothing-here"));
    expect(await store.latest("/x")).toBeUndefined();
    expect(await store.list()).toEqual([]);
  });

  test("compact snapshots replace loaded messages and update list counts", async () => {
    const store = new SessionStore(root);
    const writer = await store.create(meta);
    await writer.append({ role: "user", content: "old one" });
    await writer.append({ role: "assistant", content: "old two" });
    await writer.replace([
      { role: "user", content: "summary of earlier conversation" },
      { role: "assistant", content: "kept answer" },
    ]);
    await writer.append({ role: "user", content: "new message" });
    const loaded = await store.load(writer.id);
    expect(loaded?.messages).toEqual([
      { role: "user", content: "summary of earlier conversation" },
      { role: "assistant", content: "kept answer" },
      { role: "user", content: "new message" },
    ]);
    expect((await store.list(1))[0]?.messages).toBe(3);
    const raw = await fs.readFile(writer.file, "utf8");
    expect(raw).toContain('"type":"compact"');
  });

  test("renames and deletes sessions safely and lists names", async () => {
    const store = new SessionStore(root);
    const writer = await store.create(meta);
    await writer.append({ role: "user", content: "hello" });
    expect(await store.rename(writer.id, "  My   Session  ")).toBe("My Session");
    expect((await store.load(writer.id))?.meta.name).toBe("My Session");
    expect((await store.list())[0]?.name).toBe("My Session");
    expect(await store.list(1)).toBeDefined();
    await expect(store.rename("../bad", "x")).rejects.toThrow("invalid session id");
    await expect(store.rename(writer.id, "   ")).rejects.toThrow("name must not be empty");
    await expect(store.rename(writer.id, "x".repeat(61))).rejects.toThrow("too long");
    await expect(store.rename("missing-id", "x")).rejects.toThrow("session not found");
    await store.delete(writer.id);
    expect(await store.load(writer.id)).toBeUndefined();
    expect((await store.list()).length).toBe(0);
    await expect(store.delete(writer.id)).rejects.toThrow("session not found");
    await expect(store.delete("../bad")).rejects.toThrow("invalid session id");
  });

  test("rename redacts secrets in files, load and list, and list ignores malformed messages", async () => {
    const store = new SessionStore(root);
    const writer = await store.create(meta);
    const secret = "sk-session-name-secret";
    await store.rename(writer.id, `my key ${secret}`, [secret]);
    const raw = await fs.readFile(writer.file, "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).toContain("[REDACTED]");
    expect((await store.load(writer.id, [secret]))?.meta.name).toBe("my key [REDACTED]");
    expect((await store.list(5, [secret]))[0]?.name).toBe("my key [REDACTED]");
    expect((await store.list(5))[0]?.name).toBe("my key [REDACTED]");
    await fs.appendFile(
      writer.file,
      JSON.stringify({ type: "rename", name: `legacy raw ${secret}` }) + "\n",
    );
    expect((await store.load(writer.id, [secret]))?.meta.name).toBe("legacy raw [REDACTED]");
    expect((await store.list(5, [secret]))[0]?.name).toBe("legacy raw [REDACTED]");
    expect(await fs.readFile(writer.file, "utf8")).toContain(secret); // legacy line remains raw on disk

    await fs.appendFile(
      writer.file,
      JSON.stringify({ type: "message", message: null }) + "\n" +
        JSON.stringify({ type: "message", message: "bad" }) + "\n" +
        JSON.stringify({ type: "message", message: { role: "user", content: "good" } }) + "\n",
    );
    expect((await store.load(writer.id, [secret]))?.messages).toEqual([
      { role: "user", content: "good" },
    ]);
    expect((await store.list(5, [secret]))[0]?.messages).toBe(1);
  });

  test("validates rename/compact records consistently in list and load", async () => {
    const store = new SessionStore(root);
    const writer = await store.create(meta);
    await writer.append({ role: "user", content: "hello" });
    const file = writer.file;
    await fs.appendFile(
      file,
      JSON.stringify({ type: "rename", name: "x".repeat(100) }) + "\n" +
        JSON.stringify({ type: "rename", name: "bad\u0007name" }) + "\n" +
        JSON.stringify({ type: "compact", messages: [{ role: "user", content: "summary" }, null, "bad", 5, []] }) + "\n" +
        JSON.stringify({ type: "rename", name: "  Good   Name  " }) + "\n",
    );
    const loaded = await store.load(writer.id);
    expect(loaded?.meta.name).toBe("Good Name");
    expect(loaded?.messages).toEqual([{ role: "user", content: "summary" }]);
    const listed = await store.list(5);
    expect(listed[0]?.name).toBe("Good Name");
    expect(listed[0]?.messages).toBe(1);

    const earlyId = "early-rename";
    await fs.writeFile(
      path.join(store.dir, `${earlyId}.jsonl`),
      [
        JSON.stringify({ type: "rename", name: "too early" }),
        JSON.stringify({ type: "meta", id: earlyId, ...meta, created: "2026-01-01T00:00:00.000Z" }),
        JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
        "",
      ].join("\n"),
    );
    const early = await store.load(earlyId);
    expect(early?.meta.name).toBeUndefined();
    const listedEarly = (await store.list(10)).find((entry) => entry.id === earlyId);
    expect(listedEarly?.name).toBeUndefined();
    expect(listedEarly?.messages).toBe(1);
  });

  test("session names count graphemes for Thai and emoji", async () => {
    const store = new SessionStore(root);
    const writer = await store.create(meta);
    const thai = "น้ำ".repeat(40);
    const emoji = "😀".repeat(40);
    expect(cleanSessionName(thai)).toBe(thai);
    expect(cleanSessionName(emoji)).toBe(emoji);
    expect(await store.rename(writer.id, emoji)).toBe(emoji);
    expect(() => cleanSessionName("😀".repeat(61))).toThrow("limit 60");
    await expect(store.rename(writer.id, "😀".repeat(61))).rejects.toThrow("limit 60");
  });

  test("list returns recent sessions newest first with message counts", async () => {
    const store = new SessionStore(root);
    const first = await store.create({ ...meta, cwd: "/first" });
    await first.append({ role: "user", content: "one" });
    await first.append({ role: "assistant", content: "two" });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await store.create({ ...meta, cwd: "/second", model: "m2" });
    await second.append({ role: "user", content: "three" });

    const listed = await store.list(10);
    expect(listed.map((entry) => entry.id)).toEqual([second.id, first.id]);
    expect(listed[0]).toMatchObject({ id: second.id, cwd: "/second", model: "m2", messages: 1 });
    expect(listed[1]).toMatchObject({ id: first.id, cwd: "/first", messages: 2 });
    expect(listed[0]?.updated).toBeGreaterThanOrEqual(listed[1]?.updated ?? 0);
    expect((await store.list(1)).map((entry) => entry.id)).toEqual([second.id]);
    expect(listed[0]?.preview).toBe("three");
    expect(listed[1]?.preview).toBe("two");
  });

  test("session previews track compact snapshots and redact secrets", async () => {
    const store = new SessionStore(root);
    const writer = await store.create({ ...meta, cwd: "/preview" }, ["top-secret"]);
    await writer.append({ role: "user", content: "first\nsecond" });
    await writer.append({ role: "assistant", content: "answer with top-secret token" });
    await writer.append({ role: "tool", toolCallId: "t1", toolName: "read", content: "tool output" });
    let listed = (await store.list(10, ["top-secret"])).find((entry) => entry.id === writer.id);
    expect(listed?.preview).toBe("answer with [REDACTED] token");

    await writer.replace([
      { role: "user", content: "summary prompt" },
      { role: "assistant", content: "  compacted\nsummary  " },
    ]);
    listed = (await store.list(10, ["top-secret"])).find((entry) => entry.id === writer.id);
    expect(listed?.messages).toBe(2);
    expect(listed?.preview).toBe("compacted summary");
  });
});
