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

test("transcriptToMarkdown preserves blank lines, redacts split secrets and fences backtick args", () => {
  const markdown = transcriptToMarkdown(
    [
      { role: "user", content: "secret sk-\x1b[31mtest-secret\x1b[0m here" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "c1", name: "write", arguments: '{"content":"```js\\ncode\\n```"}' },
        ],
      },
      {
        role: "tool",
        toolCallId: "c1",
        toolName: "write",
        content: "line1\n\n\nline3",
      },
    ],
    { secrets: ["sk-test-secret"] },
  );
  expect(markdown).toContain("[REDACTED]");
  expect(markdown).not.toContain("sk-test-secret");
  expect(markdown).not.toContain("\x1b");
  expect(markdown).toContain("```text\nline1\n\n\nline3\n```");
  expect(markdown).toContain('````{"content":"```js\\ncode\\n```"}````');

  const secretWithAnsi = transcriptToMarkdown(
    [{ role: "user", content: "value sk-secret-value here" }],
    { secrets: ["sk-\x1b[31msecret-value"] },
  );
  expect(secretWithAnsi).toContain("[REDACTED]");
  expect(secretWithAnsi).not.toContain("sk-secret-value");

  const edgeArgs = transcriptToMarkdown([
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "c1", name: "write", arguments: '{\n  "path": "a.txt"\n}' },
        { id: "c2", name: "bash", arguments: "" },
        { id: "c3", name: "edge", arguments: "`edge`" },
        { id: "c4", name: "pad", arguments: " spaced " },
      ],
    },
  ]);
  const writeLine = edgeArgs.split("\n").find((line) => line.startsWith("- Tool call `write`:"));
  expect(writeLine).toContain('"path": "a.txt"');
  expect(writeLine).toContain("{");
  expect(writeLine).toContain("}");
  expect(edgeArgs).toContain('- Tool call `bash`: `""`');
  expect(edgeArgs).toContain("- Tool call `edge`: `` `edge` ``");
  expect(edgeArgs).toContain("- Tool call `pad`: `  spaced  `");
});

test("exportTranscript enforces 0600 on overwrite, ..filenames, sensitive opt-in and path boundaries", async () => {
  const existing = path.join(workspace, "notes.md");
  await fs.writeFile(existing, "old", { mode: 0o644 });
  if (process.platform !== "win32") await fs.chmod(existing, 0o644);
  const overwritten = await exportTranscript({
    cwd: workspace,
    messages: [{ role: "user", content: "new" }],
    target: "notes.md",
  });
  expect(await fs.readFile(overwritten.fullPath, "utf8")).toContain("new");
  if (process.platform !== "win32") {
    expect((await fs.stat(overwritten.fullPath)).mode & 0o777).toBe(0o600);
  }

  const dotted = await exportTranscript({
    cwd: workspace,
    messages: [{ role: "user", content: "dots" }],
    target: "..notes.md",
  });
  expect(dotted.path).toBe("..notes.md");

  await expect(
    exportTranscript({ cwd: workspace, messages: [], target: "." }),
  ).rejects.toThrow("workspace root");

  const sensitive = await exportTranscript({
    cwd: workspace,
    messages: [{ role: "user", content: "allowed" }],
    target: ".env",
    allowSensitive: true,
  });
  expect(sensitive.path).toBe(".env");

  if (process.platform !== "win32") {
    const outsideFile = path.join(outside, "leak.md");
    await fs.writeFile(outsideFile, "outside");
    await fs.symlink(outsideFile, path.join(workspace, "escape.md"));
    await expect(
      exportTranscript({
        cwd: workspace,
        messages: [{ role: "user", content: "nope" }],
        target: "escape.md",
      }),
    ).rejects.toThrow("outside the workspace");
    expect(await fs.readFile(outsideFile, "utf8")).toBe("outside");
  }
});
