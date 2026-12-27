import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { exportTranscript, transcriptToMarkdown } from "../src/export.ts";
import type { Message } from "../src/types.ts";

let workspace: string;
let outside: string;

beforeEach(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "kern-export-"));
  workspace = path.join(base, "workspace");
  outside = path.join(base, "outside");
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
});

afterEach(async () => {
  await fs.rm(path.dirname(workspace), { recursive: true, force: true });
});

function sampleMessages(): Message[] {
  return [
    { role: "user", content: "Fix the secret \x1b[31msk-test-secret-value\x07 leak" },
    {
      role: "assistant",
      content: "I will inspect ``` files.",
      toolCalls: [
        { id: "c1", name: "read", arguments: `{"path":"a.txt"}` },
        { id: "c2", name: "question", arguments: `{"questions":[{"question":"Use sk-test-secret-value?"}]}` },
      ],
    },
    { role: "tool", toolCallId: "c1", toolName: "read", content: "1| hello\n2| ```js\n3| code" },
    { role: "tool", toolCallId: "c2", toolName: "question", content: "boom", isError: true },
  ];
}

test("transcriptToMarkdown renders roles, tool calls/results, safe fences and redacts secrets", () => {
  const markdown = transcriptToMarkdown(sampleMessages(), {
    secrets: ["sk-test-secret-value"],
    sessionId: "ses_demo",
    provider: "openai",
    model: "mock",
    cwd: "/work",
    now: new Date("2026-12-28T03:04:05.000Z"),
  });
  expect(markdown).toContain("# Kern transcript");
  expect(markdown).toContain("- Exported: 2026-12-28T03:04:05.000Z");
  expect(markdown).toContain("- Session: ses_demo");
  expect(markdown).toContain("- Provider / model: openai / mock");
  expect(markdown).toContain("- Workspace: /work");
  expect(markdown).toContain("## User");
  expect(markdown).toContain("[REDACTED]");
  expect(markdown).not.toContain("sk-test-secret-value");
  expect(markdown).not.toContain("\x1b");
  expect(markdown).toContain('- Tool call `read`: `{"path":"a.txt"}`');
  expect(markdown).toContain("## Tool result: `read` (ok)");
  expect(markdown).toContain("## Tool result: `question` (error)");
  expect(markdown).toContain("````text\n1| hello\n2| ```js\n3| code\n````");
  expect(markdown).toContain("```text\nboom\n```");
});

test("exportTranscript writes a 0600 workspace markdown file and names it by session", async () => {
  const result = await exportTranscript({
    cwd: workspace,
    messages: sampleMessages(),
    secrets: ["sk-test-secret-value"],
    sessionId: "ses_demo/unsafe path",
    provider: "openai",
    model: "mock",
  });
  expect(result.path).toBe("kern-transcript-ses_demo-unsafe-path.md");
  expect(result.messages).toBe(4);
  expect(result.bytes).toBeGreaterThan(100);
  const content = await fs.readFile(result.fullPath, "utf8");
  expect(content).toContain("# Kern transcript");
  expect(content).not.toContain("sk-test-secret-value");
  if (process.platform !== "win32") {
    const stat = await fs.stat(result.fullPath);
    expect(stat.mode & 0o777).toBe(0o600);
  }
});

test("exportTranscript supports nested targets and enforces workspace/sensitive boundaries", async () => {
  const nested = await exportTranscript({
    cwd: workspace,
    messages: [{ role: "user", content: "hi" }],
    target: "exports/notes/run.md",
  });
  expect(nested.path).toBe("exports/notes/run.md");
  expect(await fs.readFile(path.join(workspace, "exports/notes/run.md"), "utf8")).toContain("hi");

  await expect(
    exportTranscript({
      cwd: workspace,
      messages: [],
      target: "../outside/leak.md",
    }),
  ).rejects.toThrow("outside the workspace");
  expect(await fs.readdir(outside)).toEqual([]);

  await expect(
    exportTranscript({
      cwd: workspace,
      messages: [{ role: "user", content: "secret" }],
      target: ".env",
    }),
  ).rejects.toThrow("sensitive credential path");

  const allowed = await exportTranscript({
    cwd: workspace,
    messages: [{ role: "user", content: "explicit" }],
    target: ".env.example",
  });
  expect(allowed.path).toBe(".env.example");
});
