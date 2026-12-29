import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { executeTool, describeTool, describeToolTarget, TOOLS } from "../src/tools/index.ts";
import { grepTool } from "../src/tools/grep.ts";
import { createSandboxLaunch } from "../src/tools/sandbox.ts";
import { formatSearchOutput, OUTPUT_MAX_LINES } from "../src/tools/search.ts";
import { isWithin, resolveWorkspacePath } from "../src/util/paths.ts";
import { isSensitivePath } from "../src/util/sensitive.ts";

const RUN_IN_WORKSPACE = `bun -e "console.log('hello'); console.log(process.cwd())"`;
const LONG_TREE_COMMAND = `bun -e "Bun.spawn([process.execPath, '-e', 'setTimeout(function(){}, 5000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); setTimeout(function(){}, 5000)"`;

let workspace: string;
let outside: string;

beforeEach(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "kern-tools-"));
  workspace = path.join(base, "workspace");
  outside = path.join(base, "outside");
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
});

afterEach(async () => {
  await fs.rm(path.dirname(workspace), { recursive: true, force: true });
});

describe("workspace paths", () => {
  test("isWithin accepts root and descendants, rejects siblings and parents", () => {
    const root = path.resolve("/tmp/work");
    expect(isWithin(root, root)).toBe(true);
    expect(isWithin(root, path.join(root, "a", "b"))).toBe(true);
    expect(isWithin(root, path.resolve("/tmp/work-other"))).toBe(false);
    expect(isWithin(root, path.resolve("/tmp"))).toBe(false);
  });

  test("resolves relative paths and rejects traversal or absolute escapes", async () => {
    const resolved = await resolveWorkspacePath(workspace, "a/b.txt");
    expect(resolved).toBe(path.join(await fs.realpath(workspace), "a", "b.txt"));
    await expect(resolveWorkspacePath(workspace, "../outside/x.txt")).rejects.toThrow("outside the workspace");
    await expect(resolveWorkspacePath(workspace, path.join(outside, "file.txt"))).rejects.toThrow("outside the workspace");
    await expect(resolveWorkspacePath(workspace, "")).rejects.toThrow("path is required");
  });

  test("rejects symlinks that point outside the workspace", async () => {
    if (process.platform === "win32") return;
    await fs.symlink(outside, path.join(workspace, "link"));
    await expect(resolveWorkspacePath(workspace, "link/secret.txt")).rejects.toThrow("outside the workspace");
    await expect(resolveWorkspacePath(workspace, "link/new-dir/new-file.txt")).rejects.toThrow(
      "outside the workspace",
    );
  });

  test("allows symlinks that stay inside the workspace", async () => {
    if (process.platform === "win32") return;
    await fs.mkdir(path.join(workspace, "real"));
    await fs.symlink(path.join(workspace, "real"), path.join(workspace, "alias"));
    const resolved = await resolveWorkspacePath(workspace, "alias/file.txt");
    expect(resolved.endsWith(path.join("real", "file.txt"))).toBe(true);
  });
});

test("read aborts cleanly when the signal is already aborted", async () => {
  const abort = new AbortController();
  abort.abort();
  await fs.writeFile(path.join(workspace, "a.txt"), "alpha\n");
  const result = await executeTool(
    "read",
    { path: "a.txt" },
    { cwd: workspace, mode: "auto", signal: abort.signal },
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("Aborted before execution.");
});

describe("read / write / edit tools", () => {
  test("write creates parent directories, read returns numbered lines", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const written = await executeTool("write", { path: "src/a.txt", content: "one\ntwo\nthree\n" }, ctx);
    expect(written.isError).toBeFalsy();
    expect(written.content).toBe("Wrote src/a.txt (3 lines).");

    const read = await executeTool("read", { path: "src/a.txt" }, ctx);
    expect(read.content).toBe("1| one\n2| two\n3| three");

    const slice = await executeTool("read", { path: "src/a.txt", offset: 2, limit: 1 }, ctx);
    expect(slice.content).toBe("2| two");
    expect(slice.meta).toMatchObject({ lines: 3, shown: 1 });

    const beyond = await executeTool("read", { path: "src/a.txt", offset: 99 }, ctx);
    expect(beyond.content).toContain("no lines at offset 99");
  });

  test("read caps very long lines to bound context", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(path.join(workspace, "long.txt"), "x".repeat(100_000));
    const result = await executeTool("read", { path: "long.txt" }, ctx);
    expect(result.content.length).toBeLessThan(65_000);
    expect(result.content).toContain("output truncated");
  });

  test("read truncation never splits grapheme clusters or surrogate pairs", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(path.join(workspace, "emoji.txt"), "😀".repeat(40_000));
    const emoji = await executeTool("read", { path: "emoji.txt" }, ctx);
    expect(emoji.content).toContain("output truncated");
    const emojiLine = emoji.content.split("\n")[0] ?? "";
    expect(emojiLine.length).toBeLessThanOrEqual(64_000);
    expect(emoji.content.length).toBeLessThan(64_200);
    expect(emojiLine.endsWith("😀")).toBe(true);
    expect(emojiLine).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);

    await fs.writeFile(path.join(workspace, "thai.txt"), "น้ำ".repeat(40_000));
    const thai = await executeTool("read", { path: "thai.txt" }, ctx);
    expect(thai.content).toContain("output truncated");
    const thaiLine = thai.content.split("\n")[0] ?? "";
    expect(thaiLine.length).toBeLessThanOrEqual(64_000);
    expect(thai.content.length).toBeLessThan(64_200);
    expect(thaiLine.endsWith("น้ำ")).toBe(true);
    expect(thai.content).not.toContain("\uFFFD");

    await fs.writeFile(path.join(workspace, "below.txt"), "😀".repeat(30_000));
    const below = await executeTool("read", { path: "below.txt" }, ctx);
    expect(below.content).not.toContain("output truncated");
    expect(below.content).toBe(`1| ${"😀".repeat(30_000)}`);
  });

  test("read handles empty files, binary and directories", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(path.join(workspace, "empty.txt"), "");
    expect((await executeTool("read", { path: "empty.txt" }, ctx)).content).toBe("(empty file)");
    await fs.writeFile(path.join(workspace, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    expect((await executeTool("read", { path: "bin.dat" }, ctx)).content).toContain("binary");
    await fs.mkdir(path.join(workspace, "dir"));
    expect((await executeTool("read", { path: "dir" }, ctx)).content).toContain("(empty directory: dir)");
  });

  test("read normalizes CRLF and edit matches CRLF files transparently", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(path.join(workspace, "windows.txt"), "alpha\r\nbeta\r\ngamma\r\n");
    const read = await executeTool("read", { path: "windows.txt" }, ctx);
    expect(read.isError).toBeFalsy();
    expect(read.content).toBe("1| alpha\n2| beta\n3| gamma");
    expect(read.content).not.toContain("\r");

    const edited = await executeTool(
      "edit",
      { path: "windows.txt", old_string: "alpha\nbeta", new_string: "alpha\nBETA" },
      ctx,
    );
    expect(edited.isError).toBeFalsy();
    expect(edited.content).toContain("Matched CRLF line endings");
    expect(edited.meta).toMatchObject({ crlfAdjusted: true, replaced: 1 });
    expect(await fs.readFile(path.join(workspace, "windows.txt"), "utf8")).toBe(
      "alpha\r\nBETA\r\ngamma\r\n",
    );

    const missing = await executeTool(
      "edit",
      { path: "windows.txt", old_string: "nope", new_string: "x" },
      ctx,
    );
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain("CRLF line endings");

    await fs.writeFile(path.join(workspace, "unix.txt"), "one\ntwo\n");
    const fromCrlf = await executeTool(
      "edit",
      { path: "unix.txt", old_string: "one\r\ntwo", new_string: "one\r\nTWO" },
      ctx,
    );
    expect(fromCrlf.isError).toBeFalsy();
    expect(fromCrlf.meta).toMatchObject({ crlfAdjusted: true });
    expect(await fs.readFile(path.join(workspace, "unix.txt"), "utf8")).toBe("one\nTWO\n");
  });

  test("edit preserves file EOL for multiline replacements and avoids splitting CRLF pairs", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(path.join(workspace, "single.txt"), "a\r\nb\r\n");
    const crlfMulti = await executeTool(
      "edit",
      { path: "single.txt", old_string: "b", new_string: "b\nc" },
      ctx,
    );
    expect(crlfMulti.isError).toBeFalsy();
    expect(crlfMulti.content).toContain("Matched CRLF line endings");
    expect(await fs.readFile(path.join(workspace, "single.txt"), "utf8")).toBe("a\r\nb\r\nc\r\n");

    await fs.writeFile(path.join(workspace, "unix-single.txt"), "a\nb\n");
    const lfMulti = await executeTool(
      "edit",
      { path: "unix-single.txt", old_string: "b", new_string: "b\r\nc" },
      ctx,
    );
    expect(lfMulti.isError).toBeFalsy();
    expect(lfMulti.content).toContain("Matched LF line endings");
    expect(await fs.readFile(path.join(workspace, "unix-single.txt"), "utf8")).toBe("a\nb\nc\n");

    await fs.writeFile(path.join(workspace, "pair.txt"), "a\r\nb\r\n");
    const pairEdit = await executeTool(
      "edit",
      { path: "pair.txt", old_string: "\nb", new_string: "c" },
      ctx,
    );
    expect(pairEdit.isError).toBeFalsy();
    expect(await fs.readFile(path.join(workspace, "pair.txt"), "utf8")).toBe("ac\r\n");

    await fs.writeFile(path.join(workspace, "mixed.txt"), "a\nb\r\na\r\nb\n");
    const duplicate = await executeTool(
      "edit",
      { path: "mixed.txt", old_string: "a\nb", new_string: "x" },
      ctx,
    );
    expect(duplicate.isError).toBe(true);
    expect(duplicate.content).toContain("occurs 2 times");
    const all = await executeTool(
      "edit",
      { path: "mixed.txt", old_string: "a\nb", new_string: "x", replace_all: true },
      ctx,
    );
    expect(all.isError).toBeFalsy();
    expect(all.meta).toMatchObject({ replaced: 2 });
    expect(await fs.readFile(path.join(workspace, "mixed.txt"), "utf8")).toBe("x\r\nx\n");
  });

  test("edit and write tools attach side-by-side diff metadata", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(
      path.join(workspace, "retry.ts"),
      "const delay = 1000;\nawait sleep(delay);\nreturn retry(fn, left - 1);\n",
    );
    const edited = await executeTool(
      "edit",
      {
        path: "retry.ts",
        old_string: "const delay = 1000;",
        new_string: "const base = Math.min(cap, 200 << k);\nconst delay = base + jitter(120);",
      },
      ctx,
    );
    expect(edited.isError).toBeFalsy();
    const editDiff = edited.meta?.diff as {
      path: string;
      added: number;
      removed: number;
      rows: Array<{ left?: { no: number; text: string; kind: string }; right?: { no: number; text: string; kind: string } }>;
    };
    expect(editDiff).toMatchObject({ path: "retry.ts", added: 2, removed: 1, truncated: false });
    expect(editDiff.rows.some((row) => row.left?.kind === "del" && row.left.text.includes("const delay = 1000;"))).toBe(true);
    expect(editDiff.rows.some((row) => row.right?.kind === "add" && row.right.text.includes("const base = Math.min"))).toBe(true);
    expect(editDiff.rows.some((row) => row.left?.kind === "context" && row.left.text.includes("await sleep(delay);"))).toBe(true);

    const written = await executeTool("write", { path: "fresh.ts", content: "alpha\nbeta\n" }, ctx);
    expect(written.isError).toBeFalsy();
    expect(written.meta?.diff).toMatchObject({ path: "fresh.ts", added: 2, removed: 0 });
    const overwritten = await executeTool("write", { path: "fresh.ts", content: "alpha\nBETA\n" }, ctx);
    expect(overwritten.meta?.diff).toMatchObject({ path: "fresh.ts", added: 1, removed: 1 });
  });

  test("read lists directories sorted, paged and skips sensitive entries", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(path.join(workspace, "b.txt"), "b");
    await fs.writeFile(path.join(workspace, "a.txt"), "a");
    await fs.writeFile(path.join(workspace, ".env"), "SECRET=1");
    await fs.writeFile(path.join(workspace, ".env.example"), "EXAMPLE=1");
    await fs.mkdir(path.join(workspace, "zdir"));

    const listing = await executeTool("read", { path: "." }, ctx);
    expect(listing.isError).toBeFalsy();
    expect(listing.content).toContain("directory . (4 entries):");
    expect(listing.content).toContain(".env.example\na.txt\nb.txt\nzdir/");
    expect(listing.content).not.toContain("\n.env\n");
    expect(listing.content).toContain("skipped 1 sensitive credential entry");
    expect(listing.meta).toMatchObject({ entries: 4, shown: 4, skippedSensitive: 1 });

    const paged = await executeTool("read", { path: ".", offset: 2, limit: 1 }, ctx);
    expect(paged.isError).toBeFalsy();
    expect(paged.content).toContain("directory . (4 entries):\na.txt");
    expect(paged.content).toContain("showing 1 of 4 entries");
    expect(paged.meta).toMatchObject({ entries: 4, shown: 1 });

    const beyond = await executeTool("read", { path: ".", offset: 99 }, ctx);
    expect(beyond.content).toContain("no entries at offset 99");

    const allowed = await executeTool("read", { path: "." }, { ...ctx, allowSensitive: true });
    expect(allowed.content).toContain(".env\n");
    expect(allowed.meta).toMatchObject({ entries: 5, shown: 5 });

    const display = describeTool("read", { path: "." }, listing, 4);
    expect(display.detail).toBe("4 entries");
  });

  test("validates tool arguments against advertised JSON schemas", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const unknown = await executeTool("read", { path: "a.txt", extra: true }, ctx);
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toContain("extra is not allowed");

    const missing = await executeTool("glob", {}, ctx);
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain("pattern is required");

    const wrongType = await executeTool("grep", { pattern: "x", literal: "yes" }, ctx);
    expect(wrongType.isError).toBe(true);
    expect(wrongType.content).toContain("literal must be a boolean");

    const nested = await executeTool(
      "question",
      { questions: [{ question: "Q", bogus: true }] },
      ctx,
    );
    expect(nested.isError).toBe(true);
    expect(nested.content).toContain("questions[0].bogus is not allowed");

    const badArrayItem = await executeTool(
      "question",
      { questions: [{ question: "Q", options: [{ label: 4 }] }] },
      ctx,
    );
    expect(badArrayItem.isError).toBe(true);
    expect(badArrayItem.content).toContain("questions[0].options[0].label must be a string");

    const nullItem = await executeTool("question", { questions: [null] }, ctx);
    expect(nullItem.isError).toBe(true);
    expect(nullItem.content).toContain("questions[0] must be an object");

    const missingNested = await executeTool(
      "question",
      { questions: [{ question: "Q", options: [{ description: "no label" }] }] },
      ctx,
    );
    expect(missingNested.isError).toBe(true);
    expect(missingNested.content).toContain("questions[0].options[0].label is required");

    // Prototype-named keys must not satisfy required/allowed checks.
    const ctorKey = await executeTool("read", JSON.parse('{"path":"a.txt","constructor":1}'), ctx);
    expect(ctorKey.isError).toBe(true);
    expect(ctorKey.content).toContain("constructor is not allowed");
    const protoKey = await executeTool("read", JSON.parse('{"path":"a.txt","__proto__":{}}'), ctx);
    expect(protoKey.isError).toBe(true);
    expect(protoKey.content).toContain("__proto__ is not allowed");
    const inheritedRequired = await executeTool(
      "read",
      Object.create({ path: "a.txt" }) as Record<string, unknown>,
      ctx,
    );
    expect(inheritedRequired.isError).toBe(true);
    expect(inheritedRequired.content).toContain("path is required");

    // Schema caps mirror the tool-specific limits.
    const questionSchema = TOOLS.find((tool) => tool.definition.name === "question")!.definition.parameters;
    const questionItems = (questionSchema.properties as Record<string, any>).questions.items;
    expect(questionItems.properties.options.maxItems).toBe(20);
    const readSchema = TOOLS.find((tool) => tool.definition.name === "read")!.definition.parameters;
    expect((readSchema.properties as Record<string, any>).offset.maximum).toBe(1_000_000);
  });

  test("read directory listings skip nested sensitive entries and keep paging notes when clipped", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const nested = path.join(workspace, "nested");
    await fs.mkdir(nested);
    await fs.writeFile(path.join(nested, ".env"), "SECRET=1\n");
    await fs.mkdir(path.join(nested, ".ssh"));
    await fs.writeFile(path.join(nested, "visible.txt"), "ok\n");
    const nestedListing = await executeTool("read", { path: "nested" }, ctx);
    expect(nestedListing.isError).toBeFalsy();
    expect(nestedListing.content).toContain("visible.txt");
    expect(nestedListing.content).not.toContain(".env");
    expect(nestedListing.content).not.toContain(".ssh");
    expect(nestedListing.content).toContain("skipped 2 sensitive credential entries");
    expect(nestedListing.meta).toMatchObject({ skippedSensitive: 2 });

    const many = path.join(workspace, "many");
    await fs.mkdir(many);
    // Keep names short enough for Windows MAX_PATH while still exceeding the
    // 64k output cap with 450 shown entries.
    for (let index = 0; index < 451; index++) {
      const name = `${String(index).padStart(3, "0")}-${"x".repeat(140)}.txt`;
      await fs.writeFile(path.join(many, name), "");
    }
    await fs.writeFile(path.join(many, ".env"), "SECRET=1\n");
    const clipped = await executeTool("read", { path: "many", limit: 450 }, ctx);
    expect(clipped.isError).toBeFalsy();
    expect(clipped.content.length).toBeLessThanOrEqual(64_000 + 80);
    expect(clipped.content).toContain("... output truncated (narrow with offset/limit)");
    expect(clipped.content).toContain("... showing 450 of 451 entries");
    expect(clipped.content).toContain("... skipped 1 sensitive credential entry");
    expect(clipped.meta).toMatchObject({ entries: 451, shown: 450, skippedSensitive: 1 });
  });

  test("edit replaces a unique occurrence and reports counts", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(path.join(workspace, "f.txt"), "alpha\nbeta\nalpha\n");
    const ok = await executeTool("edit", { path: "f.txt", old_string: "beta", new_string: "BETA" }, ctx);
    expect(ok.isError).toBeFalsy();
    expect(ok.content).toContain("replaced 1 occurrence");
    expect(ok.meta).toMatchObject({ added: 1, removed: 1, replaced: 1 });
    expect(await fs.readFile(path.join(workspace, "f.txt"), "utf8")).toBe("alpha\nBETA\nalpha\n");

    const duplicate = await executeTool("edit", { path: "f.txt", old_string: "alpha", new_string: "x" }, ctx);
    expect(duplicate.isError).toBe(true);
    expect(duplicate.content).toContain("occurs 2 times");

    const missing = await executeTool("edit", { path: "f.txt", old_string: "nope", new_string: "x" }, ctx);
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain("was not found");

    const all = await executeTool(
      "edit",
      { path: "f.txt", old_string: "alpha", new_string: "a", replace_all: true },
      ctx,
    );
    expect(all.isError).toBeFalsy();
    expect(all.meta).toMatchObject({ replaced: 2 });
    expect(await fs.readFile(path.join(workspace, "f.txt"), "utf8")).toBe("a\nBETA\na\n");
  });

  test("rejects edits outside the workspace and invalid argument types", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const escaped = await executeTool("write", { path: "../outside/x.txt", content: "no" }, ctx);
    expect(escaped.isError).toBe(true);
    expect(escaped.content).toContain("outside the workspace");
    await expect(fs.stat(path.join(outside, "x.txt"))).rejects.toThrow();

    const badType = await executeTool("read", { path: 42 }, ctx);
    expect(badType.isError).toBe(true);
    expect(badType.content).toContain("path must be a string");

    const badLimit = await executeTool("read", { path: "x", limit: 999999 }, ctx);
    expect(badLimit.isError).toBe(true);
    expect(badLimit.content).toContain("between");
  });

  test("edit rejects files larger than the size cap", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(path.join(workspace, "big.txt"), Buffer.alloc(2 * 1024 * 1024 + 1, "a"));
    const result = await executeTool("edit", { path: "big.txt", old_string: "a", new_string: "b" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("too large");
  });

  test("aborted signal prevents mutating tools from running", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await executeTool(
      "write",
      { path: "aborted.txt", content: "should not exist" },
      { cwd: workspace, mode: "auto", signal: controller.signal },
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Aborted");
    await expect(fs.stat(path.join(workspace, "aborted.txt"))).rejects.toThrow();
  });

  test("rejects unknown tools", async () => {
    const result = await executeTool("nope", {}, { cwd: workspace, mode: "auto" });
    expect(result.isError).toBe(true);
    expect(result.content).toBe("Unknown tool: nope");
  });
});

describe("plan mode", () => {
  test("allows read, grep and glob; write, edit and bash are refused", async () => {
    const ctx = { cwd: workspace, mode: "plan" as const };
    await fs.writeFile(path.join(workspace, "a.txt"), "hello\nworld\n");

    const read = await executeTool("read", { path: "a.txt" }, ctx);
    expect(read.isError).toBeFalsy();
    expect(read.content).toBe("1| hello\n2| world");

    const grepped = await executeTool("grep", { pattern: "world" }, ctx);
    expect(grepped.isError).toBeFalsy();
    expect(grepped.content).toBe("a.txt:2: world");

    const globbed = await executeTool("glob", { pattern: "*.txt" }, ctx);
    expect(globbed.isError).toBeFalsy();
    expect(globbed.content).toBe("a.txt");

    for (const [name, args] of [
      ["write", { path: "new.txt", content: "x" }],
      ["edit", { path: "a.txt", old_string: "hello", new_string: "bye" }],
      ["bash", { command: "echo hi" }],
    ] as const) {
      const result = await executeTool(name, args as Record<string, unknown>, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Plan mode is read-only");
    }
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("hello\nworld\n");
    await expect(fs.stat(path.join(workspace, "new.txt"))).rejects.toThrow();
  });
});

describe("bash tool", () => {
  test("runs in the workspace and reports output and exit code", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const ok = await executeTool("bash", { command: RUN_IN_WORKSPACE }, ctx);
    expect(ok.isError).toBeFalsy();
    const parentBase = path.basename(path.dirname(workspace));
    expect(ok.content).toContain("exit code 0");
    expect(ok.content).toContain("hello");
    expect(ok.content.replace(/\\/g, "/")).toContain(`${parentBase}/workspace`);
    expect(ok.meta?.exitCode).toBe(0);

    const fail = await executeTool(
      "bash",
      { command: `bun -e "process.stderr.write('bad'); process.exit(3)"` },
      ctx,
    );
    expect(fail.isError).toBe(true);
    expect(fail.content).toContain("exit code 3");
    expect(fail.content).toContain("bad");
  });

  test("times out long commands including piped children", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const started = Date.now();
    const result = await executeTool("bash", { command: LONG_TREE_COMMAND, timeout_ms: 1000 }, ctx);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("timed out after 1000ms");
    expect(result.meta?.timedOut).toBe(true);
  }, 15_000);

  test("abort kills a running command promptly", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    const result = await executeTool(
      "bash",
      { command: LONG_TREE_COMMAND },
      { cwd: workspace, mode: "auto", signal: controller.signal },
    );
    expect(Date.now() - started).toBeLessThan(4000);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("aborted");
  }, 15_000);

  test("strips provider secrets from the child environment unless explicitly allowed", async () => {
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevLeak = process.env.KERN_TEST_LEAK_VALUE;
    const prevPass = process.env.KERN_BASH_PASS_SECRETS;
    process.env.OPENAI_API_KEY = "sk-test-provider-secret";
    process.env.KERN_TEST_LEAK_VALUE = "custom-secret-value";
    delete process.env.KERN_BASH_PASS_SECRETS;
    try {
      const command = `bun -e "console.log(process.env.OPENAI_API_KEY ?? 'NO_OPENAI'); console.log(process.env.KERN_TEST_LEAK_VALUE ?? 'NO_LEAK')"`;
      const filtered = await executeTool(
        "bash",
        { command },
        { cwd: workspace, mode: "auto", secrets: ["custom-secret-value"] },
      );
      expect(filtered.content).not.toContain("sk-test-provider-secret");
      expect(filtered.content).not.toContain("custom-secret-value");
      expect(filtered.content.match(/NO_OPENAI/g)?.length).toBe(1);
      expect(filtered.content.match(/NO_LEAK/g)?.length).toBe(1);

      process.env.KERN_BASH_PASS_SECRETS = "1";
      const passthrough = await executeTool(
        "bash",
        { command },
        { cwd: workspace, mode: "auto", secrets: ["custom-secret-value"] },
      );
      expect(passthrough.content).toContain("sk-test-provider-secret");
      expect(passthrough.content).toContain("custom-secret-value");
    } finally {
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevLeak === undefined) delete process.env.KERN_TEST_LEAK_VALUE;
      else process.env.KERN_TEST_LEAK_VALUE = prevLeak;
      if (prevPass === undefined) delete process.env.KERN_BASH_PASS_SECRETS;
      else process.env.KERN_BASH_PASS_SECRETS = prevPass;
    }
  });

  test("strips lowercase secret names and embedded secret values from bash env", async () => {
    const prevLower = process.env.openai_api_key;
    const prevEmbedded = process.env.KERN_TEST_EMBEDDED;
    const prevKeep = process.env.KERN_TEST_KEEP;
    process.env.openai_api_key = "lowercase-secret-key";
    process.env.KERN_TEST_EMBEDDED = "http://user:embedded-secret-123@proxy";
    process.env.KERN_TEST_KEEP = "keep-me";
    try {
      const result = await executeTool(
        "bash",
        {
          command:
            'bun -e "console.log(process.env.openai_api_key ?? \'NO_LOWER\'); console.log(process.env.KERN_TEST_EMBEDDED ?? \'NO_EMBEDDED\'); console.log(process.env.KERN_TEST_KEEP ?? \'NO_KEEP\')"',
        },
        { cwd: workspace, mode: "auto", secrets: ["embedded-secret-123"] },
      );
      expect(result.content).toContain("NO_LOWER");
      expect(result.content).toContain("NO_EMBEDDED");
      expect(result.content).toContain("keep-me");
      expect(result.content).not.toContain("lowercase-secret-key");
      expect(result.content).not.toContain("embedded-secret-123");
    } finally {
      if (prevLower === undefined) delete process.env.openai_api_key;
      else process.env.openai_api_key = prevLower;
      if (prevEmbedded === undefined) delete process.env.KERN_TEST_EMBEDDED;
      else process.env.KERN_TEST_EMBEDDED = prevEmbedded;
      if (prevKeep === undefined) delete process.env.KERN_TEST_KEEP;
      else process.env.KERN_TEST_KEEP = prevKeep;
    }
  });

  test("decodes multi-byte UTF-8 split across chunks without corruption", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const command = `bun -e "process.stdout.write(Buffer.from([0xe0,0xb8])); setTimeout(function(){ process.stdout.write(Buffer.from([0x81])); }, 100)"`;
    const result = await executeTool("bash", { command }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("ก");
    expect(result.content).not.toContain("\uFFFD");
  });

  test("validates command and timeout arguments", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    expect((await executeTool("bash", { command: "   " }, ctx)).isError).toBe(true);
    const bad = await executeTool("bash", { command: "echo hi", timeout_ms: 10 }, ctx);
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("between");
  });

  test("bash supports a workspace-confined workdir and preserves KERN_WORKSPACE", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.mkdir(path.join(workspace, "sub"));
    await fs.writeFile(path.join(workspace, "sub", "marker.txt"), "sub-marker\n");
    const result = await executeTool(
      "bash",
      {
        command: `bun -e "console.log(await Bun.file('marker.txt').text()); console.log(process.env.KERN_WORKSPACE)"`,
        workdir: "sub",
      },
      ctx,
    );
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("sub-marker");
    expect(result.content).toContain(workspace);

    const escaped = await executeTool("bash", { command: "echo hi", workdir: "../outside" }, ctx);
    expect(escaped.isError).toBe(true);
    expect(escaped.content).toContain("outside the workspace");

    await fs.writeFile(path.join(workspace, "file.txt"), "x");
    const notDir = await executeTool("bash", { command: "echo hi", workdir: "file.txt" }, ctx);
    expect(notDir.isError).toBe(true);
    expect(notDir.content).toContain("not a directory");

    const blank = await executeTool("bash", { command: "echo hi", workdir: "   " }, ctx);
    expect(blank.isError).toBe(true);
    expect(blank.content).toContain("must not be empty");
  });

  test("caps very large output", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const result = await executeTool("bash", { command: `bun -e "console.log('abcdefghij\\n'.repeat(5000))"` }, ctx);
    expect(result.meta?.truncated).toBe(true);
    expect(result.content.length).toBeLessThan(40_000);
  });
});

test("registry exposes seven tools with object schemas", () => {
  expect(TOOLS.map((tool) => tool.definition.name)).toEqual([
    "read",
    "write",
    "edit",
    "bash",
    "grep",
    "glob",
    "question",
  ]);
  for (const tool of TOOLS) {
    expect(tool.definition.parameters.type).toBe("object");
  }
});

describe("question tool", () => {
  test("asks the user, normalizes arguments and formats answers", async () => {
    const seen: unknown[] = [];
    const ctx = {
      cwd: workspace,
      mode: "auto" as const,
      askUser: async (questions: Array<{ header: string; question: string; options: Array<{ label: string; description: string }>; multiple?: boolean }>) => {
        seen.push(questions);
        return [["Build"], ["Dev", "Prod"], []];
      },
    };
    const result = await executeTool(
      "question",
      {
        questions: [
          {
            header: "Action",
            question: "What should happen?",
            options: [{ label: "Build", description: "Build it" }],
          },
          {
            header: "Environment",
            question: "Which environments?",
            options: [
              { label: "Dev", description: "Development" },
              { label: "Prod" },
            ],
            multiple: true,
          },
          { question: "Anything else?", options: [] },
        ],
      },
      ctx,
    );
    expect(result.isError).toBeFalsy();
    expect(seen).toEqual([
      [
        {
          header: "Action",
          question: "What should happen?",
          options: [{ label: "Build", description: "Build it" }],
        },
        {
          header: "Environment",
          question: "Which environments?",
          options: [
            { label: "Dev", description: "Development" },
            { label: "Prod", description: "" },
          ],
          multiple: true,
        },
        { header: "Question", question: "Anything else?", options: [] },
      ],
    ]);
    expect(result.content).toBe(
      'User has answered your questions: "What should happen?"="Build", "Which environments?"="Dev, Prod", "Anything else?"="Unanswered". You can now continue with the user\'s answers in mind.',
    );
    expect(result.meta?.answers).toEqual([["Build"], ["Dev", "Prod"], []]);
  });

  test("is unavailable without an interactive callback and validates arguments", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const unavailable = await executeTool(
      "question",
      {
        questions: [
          { header: "Action", question: "Continue?", options: [{ label: "Yes", description: "" }] },
        ],
      },
      ctx,
    );
    expect(unavailable.isError).toBe(true);
    expect(unavailable.content).toContain("not available");

    let called = false;
    const askCtx = {
      cwd: workspace,
      mode: "auto" as const,
      askUser: async () => {
        called = true;
        return [];
      },
    };
    for (const args of [
      { questions: [] },
      { questions: "bad" },
      { questions: [{ header: "A", question: " ", options: [] }] },
      { questions: [{ header: "A", question: "Q", options: [{ label: "" }] }] },
      { questions: [{ header: "A", question: "Q", options: [], multiple: "yes" }] },
    ]) {
      const invalid = await executeTool("question", args as Record<string, unknown>, askCtx);
      expect(invalid.isError).toBe(true);
    }
    expect(called).toBe(false);
  });

  test("reports dismissal as a tool error and is allowed in plan mode", async () => {
    const ctx = {
      cwd: workspace,
      mode: "plan" as const,
      askUser: async () => {
        throw new Error("The user dismissed the question");
      },
    };
    const args = {
      questions: [
        { header: "Plan", question: "Proceed?", options: [{ label: "Yes", description: "" }] },
      ],
    };
    const result = await executeTool("question", args, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toBe("The user dismissed the question");
  });

  test("rejects duplicate option labels", async () => {
    let called = false;
    const ctx = {
      cwd: workspace,
      mode: "auto" as const,
      askUser: async () => {
        called = true;
        return [];
      },
    };
    const result = await executeTool(
      "question",
      {
        questions: [
          {
            header: "Pick",
            question: "Which?",
            options: [
              { label: "Yes", description: "one" },
              { label: " Yes ", description: "two" },
            ],
          },
        ],
      },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("duplicates another option label");
    expect(called).toBe(false);
  });

  test("normalizes and caps long fields, escapes quotes and caps tool output", async () => {
    let seen: unknown;
    const ctx = {
      cwd: workspace,
      mode: "auto" as const,
      askUser: async (questions: unknown) => {
        seen = questions;
        return [
          ['say "hi"\nnow'],
          ...Array.from({ length: 9 }, () => ["x".repeat(2000)]),
        ];
      },
    };
    const longQuestion = `Question "with" quotes\nand newline ${"q".repeat(2500)}`;
    const questions = [
      {
        header: `H${"e".repeat(100)}`,
        question: longQuestion,
        options: [
          { label: `L${"a".repeat(150)}`, description: `D${"b".repeat(600)}` },
        ],
      },
      ...Array.from({ length: 9 }, (_, index) => ({
        header: `Q${index + 2}`,
        question: `Question ${index + 2} ${"z".repeat(2000)}`,
        options: [],
      })),
    ];
    const result = await executeTool("question", { questions }, ctx);
    const normalized = seen as Array<{
      header: string;
      question: string;
      options: Array<{ label: string; description: string }>;
    }>;
    expect(normalized[0]!.header.length).toBe(60);
    expect(normalized[0]!.question.length).toBe(2000);
    expect(normalized[0]!.question).not.toContain("\n");
    expect(normalized[0]!.options[0]!.label.length).toBe(120);
    expect(normalized[0]!.options[0]!.description.length).toBe(500);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('\\"with\\" quotes');
    expect(result.content).toContain('say \\"hi\\" now');
    expect(result.content.length).toBeLessThan(16_200);
    expect(result.content).toContain("output truncated");
    expect((result.meta?.answers as string[][])[0]).toEqual(['say "hi" now']);
  });

  test("reports indexed validation errors and count limits", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { questions: [{ header: 1, question: "Q", options: [] }] },
        "questions[0].header must be a string",
      ],
      [
        { questions: [{ header: "H", question: 1, options: [] }] },
        "questions[0].question must be a string",
      ],
      [
        {
          questions: [
            { header: "H", question: "Q", options: [{ label: 1, description: "" }] },
          ],
        },
        "questions[0].options[0].label must be a string",
      ],
      [
        {
          questions: [
            { header: "H", question: "Q", options: [{ label: "A", description: 1 }] },
          ],
        },
        "questions[0].options[0].description must be a string",
      ],
      [
        {
          questions: Array.from({ length: 11 }, () => ({
            header: "H",
            question: "Q",
            options: [],
          })),
        },
        "at most 10 questions",
      ],
      [
        {
          questions: [
            {
              header: "H",
              question: "Q",
              options: Array.from({ length: 21 }, (_, index) => ({
                label: `L${index}`,
                description: "",
              })),
            },
          ],
        },
        "at most 20 options",
      ],
    ];
    for (const [args, expected] of cases) {
      const result = await executeTool("question", args, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain(expected);
    }
  });

  test("describes question targets and answer counts", () => {
    const args = {
      questions: [
        { header: "Action", question: "What should happen?", options: [] },
        { header: "Other", question: "Anything else?", options: [] },
      ],
    };
    expect(describeToolTarget("question", args)).toBe("Action: What should happen? (+1 more)");
    const display = describeTool(
      "question",
      args,
      { content: "ok", meta: { answers: [["Build"], []] } },
      5,
    );
    expect(display).toMatchObject({
      name: "question",
      target: "Action: What should happen? (+1 more)",
      detail: "1/2 answered",
      ok: true,
    });
  });
});

describe("sensitive credential paths", () => {
  test("read, write and edit block .env, keys and PEM files unless explicitly allowed", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(path.join(workspace, ".env"), "SECRET=one\n");
    await fs.writeFile(path.join(workspace, "id_rsa"), "KEY\n");
    await fs.writeFile(path.join(workspace, "cert.pem"), "PEM\n");
    await fs.mkdir(path.join(workspace, ".ssh"), { recursive: true });
    await fs.writeFile(path.join(workspace, ".ssh", "config"), "Host *\n");
    await fs.mkdir(path.join(workspace, "config", ".env"), { recursive: true });
    await fs.writeFile(path.join(workspace, "config", ".env", "secret.txt"), "inside env dir\n");
    await fs.writeFile(path.join(workspace, ".ssh", ".env.example"), "EXAMPLE=inside ssh\n");
    await fs.writeFile(path.join(workspace, ".env.example"), "EXAMPLE=ok\n");

    for (const file of [
      ".env",
      "id_rsa",
      "cert.pem",
      ".ssh/config",
      ".ssh/.env.example",
      "config/.env/secret.txt",
    ]) {
      const result = await executeTool("read", { path: file }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain("sensitive credential path");
    }
    expect((await executeTool("read", { path: ".env.example" }, ctx)).content).toBe("1| EXAMPLE=ok");
    const blockedWrite = await executeTool("write", { path: ".env.local", content: "X=1\n" }, ctx);
    expect(blockedWrite.isError).toBe(true);
    expect(blockedWrite.content).toContain("--allow-sensitive");
    await expect(fs.stat(path.join(workspace, ".env.local"))).rejects.toThrow();
    const blockedEdit = await executeTool(
      "edit",
      { path: ".env", old_string: "one", new_string: "two" },
      ctx,
    );
    expect(blockedEdit.isError).toBe(true);
    expect(await fs.readFile(path.join(workspace, ".env"), "utf8")).toBe("SECRET=one\n");

    const allowed = { ...ctx, allowSensitive: true };
    expect((await executeTool("read", { path: ".env" }, allowed)).content).toBe("1| SECRET=one");
    expect((await executeTool("read", { path: ".ssh/.env.example" }, allowed)).content).toBe(
      "1| EXAMPLE=inside ssh",
    );
    expect((await executeTool("write", { path: ".env.local", content: "X=1\n" }, allowed)).isError).toBeFalsy();
    expect((await executeTool("read", { path: ".env.local" }, allowed)).content).toBe("1| X=1");
    const edited = await executeTool("edit", { path: ".env", old_string: "one", new_string: "two" }, allowed);
    expect(edited.isError).toBeFalsy();
    expect(await fs.readFile(path.join(workspace, ".env"), "utf8")).toBe("SECRET=two\n");
  });
});

describe("expanded sensitive credential paths", () => {
  test("classifies documented names, directories, extensions and case variants", () => {
    const blocked = [
      ".env",
      ".ENV",
      ".env.local",
      ".env.production",
      ".envrc",
      ".ENVRC",
      "config/.env/secret.txt",
      "id_rsa",
      "id_ed25519_sk",
      "id_ecdsa-sk",
      "ID_DSA.pub",
      ".netrc",
      ".npmrc",
      ".pypirc",
      ".git-credentials",
      "nested/.git-credentials",
      ".htpasswd",
      ".pgpass",
      ".dockercfg",
      ".vault-token",
      ".s3cfg",
      "credentials",
      "credentials.json",
      "Credentials.json",
      "application_default_credentials.json",
      "gcp-prod-credentials.json",
      "foo.credentials.json",
      "mycredentials.json",
      "cert.pem",
      "private.key",
      "bundle.p12",
      "cert.pfx",
      "apple.p8",
      "APPLE.P8",
      "release.jks",
      "signing.keystore",
      "putty.ppk",
      ".ssh/config",
      ".SSH/config",
      ".aws/credentials",
      ".gnupg/secring.gpg",
      ".docker/config.json",
      ".kube/config",
      ".azure/accessTokens.json",
      ".gcloud/credentials.db",
    ];
    for (const path of blocked) expect(isSensitivePath(path)).toBe(true);
    const allowed = [
      ".env.example",
      ".env.sample",
      ".env.template",
      "docs/.env.example",
      "src/config.ts",
      "notes.md",
      "notes-id_rsa.txt",
      "credentials-guide.md",
    ];
    for (const path of allowed) expect(isSensitivePath(path)).toBe(false);
    // Sensitive directories and .env* directories override public-example names.
    expect(isSensitivePath(".ssh/.env.example")).toBe(true);
    expect(isSensitivePath("config/.env/.env.example")).toBe(true);
  });

  test("blocks common credential stores and private key formats unless allowed", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const blocked = [
      ".git-credentials",
      ".htpasswd",
      ".envrc",
      ".pgpass",
      "credentials.json",
      "application_default_credentials.json",
      ".docker/config.json",
      ".kube/config",
      ".azure/accessTokens.json",
      ".gcloud/credentials.db",
      "apple.p8",
      "release.jks",
      "signing.keystore",
      "putty.ppk",
      "nested/.git-credentials",
    ];
    for (const file of blocked) {
      const result = await executeTool("write", { path: file, content: "secret\n" }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain("sensitive credential path");
    }
    expect((await executeTool("write", { path: "notes.md", content: "ok\n" }, ctx)).isError).toBeFalsy();
    const allowed = await executeTool(
      "write",
      { path: ".git-credentials", content: "https://user:token@example.com\n" },
      { ...ctx, allowSensitive: true },
    );
    expect(allowed.isError).toBeFalsy();
    const readAllowed = await executeTool(
      "read",
      { path: ".git-credentials" },
      { ...ctx, allowSensitive: true },
    );
    expect(readAllowed.isError).toBeFalsy();
    expect(readAllowed.content).toContain("https://user:token@example.com");
  });

  test("read, grep and glob skip new sensitive directories and key extensions", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.mkdir(path.join(workspace, ".docker"), { recursive: true });
    await fs.writeFile(path.join(workspace, ".docker", "config.json"), "token alpha-secret\n");
    await fs.writeFile(path.join(workspace, "apple.p8"), "alpha-secret\n");
    await fs.writeFile(path.join(workspace, "notes.md"), "alpha-secret visible\n");

    for (const file of [".docker/config.json", "apple.p8"]) {
      const result = await executeTool("read", { path: file }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain("sensitive credential path");
    }
    const grepped = await executeTool("grep", { pattern: "alpha-secret" }, ctx);
    expect(grepped.content).toContain("notes.md:1: alpha-secret visible");
    expect(grepped.content).not.toContain("alpha-secret\n");
    expect(grepped.content).toContain("skipped 2 sensitive credential paths");
    expect(grepped.meta).toMatchObject({ matches: 1, skippedSensitive: 2 });
    const globbed = await executeTool("glob", { pattern: "**/*" }, ctx);
    expect(globbed.content).toContain("notes.md");
    expect(globbed.content).not.toContain("apple.p8");
    expect(globbed.content).not.toContain(".docker");
    expect(globbed.meta).toMatchObject({ skippedSensitive: 2 });
  });
});

describe("grep and glob search tools", () => {
  beforeEach(async () => {
    await fs.mkdir(path.join(workspace, "src"), { recursive: true });
    await fs.mkdir(path.join(workspace, "node_modules", "pkg"), { recursive: true });
    await fs.mkdir(path.join(workspace, ".git"), { recursive: true });
    await fs.mkdir(path.join(workspace, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(workspace, "src", "a.ts"),
      "const alpha = 1;\nalpha();\nconst Beta = 2;\n",
    );
    await fs.writeFile(path.join(workspace, "src", "b.js"), "function alpha() {}\n");
    await fs.writeFile(path.join(workspace, "src", "nested.txt"), "alpha text\n");
    await fs.writeFile(path.join(workspace, "src", ".env.local"), "alpha secret\n");
    await fs.writeFile(path.join(workspace, ".env"), "SECRET=alpha\n");
    await fs.writeFile(path.join(workspace, "cert.pem"), "alpha pem\n");
    await fs.writeFile(path.join(workspace, "node_modules", "pkg", "index.ts"), "alpha dependency\n");
    await fs.writeFile(path.join(workspace, ".git", "config"), "alpha git\n");
    await fs.writeFile(path.join(workspace, "dist", "out.js"), "alpha dist\n");
    await fs.writeFile(path.join(workspace, "binary.bin"), Buffer.from([0, 97, 108, 112, 104, 97]));
  });

  test("grep finds lines, skips ignored, binary and sensitive paths, and supports options", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const result = await executeTool("grep", { pattern: "alpha" }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("src/a.ts:1: const alpha = 1;");
    expect(result.content).toContain("src/a.ts:2: alpha();");
    expect(result.content).toContain("src/b.js:1: function alpha() {}");
    expect(result.content).toContain("src/nested.txt:1: alpha text");
    expect(result.content).not.toContain("node_modules");
    expect(result.content).not.toContain(".git/config");
    expect(result.content).not.toContain("dist/out.js");
    expect(result.content).not.toContain("binary.bin");
    expect(result.content).not.toContain("SECRET=alpha");
    expect(result.content).not.toContain("alpha secret");
    expect(result.content).not.toContain("alpha pem");
    expect(result.content).toContain("skipped 3 sensitive credential paths");
    expect(result.meta).toMatchObject({ matches: 4, skippedSensitive: 3 });

    const caseInsensitive = await executeTool("grep", { pattern: "beta", ignore_case: true }, ctx);
    expect(caseInsensitive.content).toContain("src/a.ts:3: const Beta = 2;");

    const pathScoped = await executeTool("grep", { pattern: "alpha", path: "src", glob: "*.ts" }, ctx);
    expect(pathScoped.content).toBe("src/a.ts:1: const alpha = 1;\nsrc/a.ts:2: alpha();");

    const capped = await executeTool("grep", { pattern: "alpha", max_results: 1 }, ctx);
    expect(capped.content).toContain("src/a.ts:1: const alpha = 1;");
    expect(capped.content).toContain("stopped after 1 matches");
    expect(capped.meta).toMatchObject({ matches: 1, truncated: true });

    const sensitivePath = await executeTool("grep", { pattern: "SECRET", path: ".env" }, ctx);
    expect(sensitivePath.isError).toBe(true);
    expect(sensitivePath.content).toContain("sensitive credential path");
    const allowed = await executeTool(
      "grep",
      { pattern: "SECRET", path: ".env" },
      { ...ctx, allowSensitive: true },
    );
    expect(allowed.content).toBe(".env:1: SECRET=alpha");
  });

  test("grep reports validation errors and no matches", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    expect((await executeTool("grep", { pattern: "" }, ctx)).isError).toBe(true);
    expect((await executeTool("grep", { pattern: "(" }, ctx)).content).toContain("invalid regex");
    expect((await executeTool("grep", { pattern: "alpha", path: "missing" }, ctx)).isError).toBe(true);
    expect((await executeTool("grep", { pattern: "alpha", path: "../outside" }, ctx)).content).toContain(
      "outside the workspace",
    );
    expect((await executeTool("grep", { pattern: "alpha", path: 42 }, ctx)).content).toContain(
      "path must be a string",
    );
    expect((await executeTool("grep", { pattern: "alpha", glob: 42 }, ctx)).content).toContain(
      "glob must be a string",
    );
    expect((await executeTool("grep", { pattern: "alpha", ignore_case: "yes" }, ctx)).content).toContain(
      "ignore_case must be a boolean",
    );
    expect((await executeTool("grep", { pattern: "zzz-not-here" }, ctx)).content).toContain("No matches found.");
  });

  test("grep handles CRLF, exact result limits, abort and notes after clipping", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(path.join(workspace, "crlf.txt"), "hello line\r\nbeta\r\n");
    const crlf = await executeTool("grep", { pattern: "^hello line$" }, ctx);
    expect(crlf.isError).toBeFalsy();
    expect(crlf.content).toContain("crlf.txt:1: hello line");
    expect(crlf.content).not.toContain("\r");

    const exact = await executeTool("grep", { pattern: "const Beta", max_results: 1 }, ctx);
    expect(exact.content).toContain("src/a.ts:3: const Beta = 2;");
    expect(exact.content).not.toContain("stopped after");
    expect(exact.meta).toMatchObject({ matches: 1, truncated: false });

    const many = path.join(workspace, "many.txt");
    await fs.writeFile(many, Array.from({ length: 450 }, () => "alpha many").join("\n"));
    const clipped = await executeTool("grep", { pattern: "alpha", max_results: 500 }, ctx);
    expect(clipped.content).toContain("... 56 more lines");
    expect(clipped.content).toContain("skipped 3 sensitive credential paths");
    expect(Buffer.byteLength(clipped.content, "utf8")).toBeLessThanOrEqual(32_000);
    expect(clipped.content.split("\n").length).toBeLessThanOrEqual(400);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      grepTool.execute({ pattern: "alpha", max_results: 1 }, { cwd: workspace, mode: "auto", signal: aborted.signal }),
    ).rejects.toThrow("aborted");
  });

  test("grep supports files and count modes with caps, notes and tool display", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const files = await executeTool("grep", { pattern: "alpha", mode: "files" }, ctx);
    expect(files.isError).toBeFalsy();
    expect(files.content.split("\n")).toEqual([
      "src/a.ts",
      "src/b.js",
      "src/nested.txt",
      "... skipped 3 sensitive credential paths (pass --allow-sensitive to include them)",
    ]);
    expect(files.meta).toMatchObject({ mode: "files", matches: 3, truncated: false, skippedSensitive: 3 });
    expect(describeTool("grep", { pattern: "alpha", mode: "files" }, files, 1).detail).toBe("3 files");

    const count = await executeTool("grep", { pattern: "alpha", mode: "count" }, ctx);
    expect(count.isError).toBeFalsy();
    expect(count.content).toContain("src/a.ts: 2");
    expect(count.content).toContain("src/b.js: 1");
    expect(count.content).toContain("src/nested.txt: 1");
    expect(count.meta).toMatchObject({ mode: "count", matches: 3, truncated: false });
    expect(describeTool("grep", { pattern: "alpha", mode: "count" }, count, 1).detail).toBe("3 files");

    const limited = await executeTool("grep", { pattern: "alpha", mode: "files", max_results: 2 }, ctx);
    expect(limited.content).toContain("src/a.ts\nsrc/b.js");
    expect(limited.content).not.toContain("src/nested.txt");
    expect(limited.content).toContain("... stopped after 2 files");
    expect(limited.meta).toMatchObject({ matches: 2, truncated: true });

    const scoped = await executeTool(
      "grep",
      { pattern: "alpha", mode: "count", path: "src", glob: "*.ts" },
      ctx,
    );
    expect(scoped.content).toBe("src/a.ts: 2");
    expect((await executeTool("grep", { pattern: "alpha", mode: "bad" }, ctx)).isError).toBe(true);
    expect((await executeTool("grep", { pattern: "alpha", mode: 1 }, ctx)).isError).toBe(true);
  });

  test("grep handles exact caps without false truncation across batches", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const content = await executeTool("grep", { pattern: "alpha", max_results: 4 }, ctx);
    expect(content.isError).toBeFalsy();
    expect(content.meta).toMatchObject({ mode: "content", matches: 4, files: 3, truncated: false });
    expect(content.content).not.toContain("stopped after");

    const over = await executeTool("grep", { pattern: "alpha", max_results: 3 }, ctx);
    expect(over.meta).toMatchObject({ mode: "content", matches: 3, files: 2, truncated: true });
    expect(over.content).toContain("... stopped after 3 matches");

    const dir = path.join(workspace, "batchcap");
    await fs.mkdir(dir);
    for (let i = 0; i < 12; i++) {
      await fs.writeFile(
        path.join(dir, `file-${String(i).padStart(2, "0")}.txt`),
        `hit\nsecond hit\n`,
      );
    }
    const exactFiles = await executeTool(
      "grep",
      { pattern: "hit", path: "batchcap", mode: "files", max_results: 12 },
      ctx,
    );
    expect(exactFiles.meta).toMatchObject({ matches: 12, files: 12, truncated: false });
    const cappedContent = await executeTool(
      "grep",
      { pattern: "hit", path: "batchcap", mode: "content", max_results: 5 },
      ctx,
    );
    expect(cappedContent.content.split("\n").filter((line) => line.startsWith("batchcap/"))).toHaveLength(5);
    expect(cappedContent.meta).toMatchObject({ matches: 5, files: 3, truncated: true });
  });

  test("grep scans large batches in deterministic order", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const dir = path.join(workspace, "many");
    await fs.mkdir(dir);
    for (let i = 0; i < 20; i++) {
      await fs.writeFile(
        path.join(dir, `${String(i).padStart(2, "0")}.txt`),
        `needle ${i}\nother\n`,
      );
    }
    const result = await executeTool("grep", { pattern: "needle", path: "many", mode: "files" }, ctx);
    expect(result.content).toBe(
      Array.from({ length: 20 }, (_, i) => `many/${String(i).padStart(2, "0")}.txt`).join("\n"),
    );
    const capped = await executeTool(
      "grep",
      { pattern: "needle", path: "many", mode: "count", max_results: 5 },
      ctx,
    );
    expect(capped.content).toContain("many/00.txt: 1");
    expect(capped.content).toContain("... stopped after 5 files");
    expect(capped.meta).toMatchObject({ matches: 5, truncated: true });
  });

  test("formatSearchOutput and grep respect line/byte caps without notes", async () => {
    const lines = Array.from({ length: 450 }, (_, index) => `line-${index + 1}`);
    const formatted = formatSearchOutput(lines, "empty", []);
    expect(formatted.split("\n")).toHaveLength(OUTPUT_MAX_LINES);
    expect(formatted).toContain("... 51 more lines");
    expect(Buffer.byteLength(formatted, "utf8")).toBeLessThanOrEqual(32_000);
    const byteHeavy = formatSearchOutput(Array.from({ length: 10 }, () => "x".repeat(5000)), "empty", []);
    expect(Buffer.byteLength(byteHeavy, "utf8")).toBeLessThanOrEqual(32_000);
    expect(byteHeavy.split("\n").length).toBeLessThanOrEqual(OUTPUT_MAX_LINES);

    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.mkdir(path.join(workspace, "clean"), { recursive: true });
    await fs.writeFile(
      path.join(workspace, "clean", "needles.txt"),
      Array.from({ length: 450 }, (_, index) => `needle ${index + 1}`).join("\n"),
    );
    const result = await executeTool("grep", { pattern: "needle", path: "clean", max_results: 500 }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.content.split("\n")).toHaveLength(OUTPUT_MAX_LINES);
    expect(result.content).toContain("... 51 more lines");
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(32_000);
    expect(result.content).not.toContain("sensitive credential");
  });

  test("glob lists matching workspace files sorted, scoped and capped", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const allTs = await executeTool("glob", { pattern: "**/*.ts" }, ctx);
    expect(allTs.isError).toBeFalsy();
    expect(allTs.content).toBe("src/a.ts");
    expect(allTs.meta).toMatchObject({ count: 1, shown: 1, truncated: false });

    const scoped = await executeTool("glob", { pattern: "*.js", path: "src" }, ctx);
    expect(scoped.content).toBe("src/b.js");

    const capped = await executeTool("glob", { pattern: "**/*.ts", limit: 1 }, ctx);
    expect(capped.content).toBe("src/a.ts");

    const allFiles = await executeTool("glob", { pattern: "**/*", limit: 100 }, ctx);
    expect(allFiles.content).toContain("src/a.ts");
    expect(allFiles.content).toContain("src/b.js");
    expect(allFiles.content).toContain("binary.bin");
    expect(allFiles.content).not.toContain("cert.pem");
    expect(allFiles.content).not.toContain("node_modules");
    expect(allFiles.content).not.toContain(".git/config");
    expect(allFiles.content).not.toContain("dist/out.js");
    expect(allFiles.content).not.toContain(".env");
    expect(allFiles.content).toContain("skipped");
    const grepBinary = await executeTool("grep", { pattern: "alpha", path: "binary.bin" }, ctx);
    expect(grepBinary.content).toBe("No matches found.");

    await fs.writeFile(path.join(workspace, "a-first.txt"), "a\n");
    await fs.writeFile(path.join(workspace, "b-mid.txt"), "b\n");
    await fs.writeFile(path.join(workspace, "z-last.txt"), "z\n");
    const bounded = await executeTool("glob", { pattern: "*.txt", limit: 2 }, ctx);
    expect(bounded.content).toBe("a-first.txt\nb-mid.txt\n... truncated to 2 of 3 matches");
    expect(bounded.meta).toMatchObject({ count: 3, shown: 2, truncated: true });

    const pemOnly = await executeTool("glob", { pattern: "*.pem" }, ctx);
    expect(pemOnly.content).toContain("No files found.");
    expect(pemOnly.content).toContain("skipped 1 sensitive credential path");

    const allowed = await executeTool(
      "glob",
      { pattern: ".env" },
      { cwd: workspace, mode: "auto", allowSensitive: true },
    );
    expect(allowed.content).toBe(".env");

    const limited = await executeTool("glob", { pattern: "**/*", limit: 1 }, ctx);
    expect(limited.meta).toMatchObject({ count: expect.any(Number), shown: 1, truncated: true });
    expect(limited.content).toContain("truncated to 1 of");
  });

  test("glob validates patterns, paths and skips symlinks", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    expect((await executeTool("glob", { pattern: "" }, ctx)).content).toContain("must not be empty");
    expect((await executeTool("glob", { pattern: "*", path: 42 }, ctx)).content).toContain(
      "path must be a string",
    );
    expect((await executeTool("glob", { pattern: "*", path: "src/a.ts" }, ctx)).content).toContain(
      "not a directory",
    );
    expect((await executeTool("glob", { pattern: "*", path: "../outside" }, ctx)).content).toContain(
      "outside the workspace",
    );
    if (process.platform !== "win32") {
      await fs.writeFile(path.join(outside, "outside.txt"), "alpha\n");
      await fs.symlink(path.join(outside, "outside.txt"), path.join(workspace, "link.txt"));
      const globbed = await executeTool("glob", { pattern: "**/*" }, ctx);
      expect(globbed.content).not.toContain("link.txt");
      const grepped = await executeTool("grep", { pattern: "alpha" }, ctx);
      expect(grepped.content).not.toContain("link.txt");
    }
  });
});

  test("grep literal mode treats regex characters as plain text", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    await fs.writeFile(path.join(workspace, "ops.txt"), "a+b=1\nC++ compiler\nvalue.2\n");
    const literal = await executeTool("grep", { pattern: "a+b", literal: true }, ctx);
    expect(literal.isError).toBeFalsy();
    expect(literal.content).toBe("ops.txt:1: a+b=1");
    expect(literal.meta).toMatchObject({ literal: true, matches: 1 });

    const special = await executeTool("grep", { pattern: "C++", literal: true }, ctx);
    expect(special.isError).toBeFalsy();
    expect(special.content).toContain("C++ compiler");

    const regex = await executeTool("grep", { pattern: "value.2" }, ctx);
    expect(regex.isError).toBeFalsy();
    expect(regex.meta).toMatchObject({ literal: false });

    const invalid = await executeTool("grep", { pattern: "C++" }, ctx);
    expect(invalid.isError).toBe(true);
    expect(invalid.content).toContain("invalid regex");

    const ignoreCase = await executeTool("grep", { pattern: "c++", literal: true, ignore_case: true }, ctx);
    expect(ignoreCase.content).toContain("C++ compiler");

    await fs.writeFile(path.join(workspace, "dots.txt"), "axb\na.b\n(a)[b]{c}|d\\e\n");
    const literalDot = await executeTool("grep", { pattern: "a.b", literal: true }, ctx);
    expect(literalDot.isError).toBeFalsy();
    expect(literalDot.content).toBe("dots.txt:2: a.b");
    const regexDot = await executeTool("grep", { pattern: "a.b" }, ctx);
    expect(regexDot.meta).toMatchObject({ matches: 3 });
    const metaChars = await executeTool("grep", { pattern: "(a)[b]{c}|d\\e", literal: true }, ctx);
    expect(metaChars.isError).toBeFalsy();
    expect(metaChars.content).toContain("(a)[b]{c}|d\\e");
  });

describe("bash sandbox wrapper", () => {
  test("builds sandbox-exec and bwrap launches and errors clearly when unavailable", async () => {
    const workspaceReal = realpathSync(workspace);
    const darwin = createSandboxLaunch("echo hi", workspace, "darwin", () => "/usr/bin/sandbox-exec");
    expect(darwin).toMatchObject({ file: "/usr/bin/sandbox-exec", kind: "sandbox-exec" });
    expect(darwin.args.slice(0, 2)).toEqual(["-p", expect.any(String)]);
    const profile = darwin.args[1] ?? "";
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain(JSON.stringify(workspaceReal));
    expect(darwin.args.slice(2)).toEqual(["/bin/sh", "-c", "echo hi"]);

    const linux = createSandboxLaunch("bun test", workspace, "linux", () => "/usr/bin/bwrap");
    expect(linux).toMatchObject({ file: "/usr/bin/bwrap", kind: "bwrap" });
    expect(linux.args).toContain("--ro-bind");
    expect(linux.args).toContain("--bind");
    expect(linux.args).toContain("KERN_SANDBOXED");
    expect(linux.args.slice(-3)).toEqual(["/bin/sh", "-c", "bun test"]);
    expect(linux.args).toContain(workspaceReal);

    const subCwd = path.join(workspace, "sub");
    await fs.mkdir(subCwd, { recursive: true });
    const subReal = realpathSync(subCwd);
    const subLaunch = createSandboxLaunch("bun test", workspace, "linux", () => "/usr/bin/bwrap", subCwd);
    expect(subLaunch.args[subLaunch.args.indexOf("--chdir") + 1]).toBe(subReal);
    expect(subLaunch.args).toContain(workspaceReal);

    expect(() => createSandboxLaunch("x", workspace, "darwin", () => null)).toThrow("sandbox-exec");
    expect(() => createSandboxLaunch("x", workspace, "linux", () => null)).toThrow("bwrap");
    expect(() => createSandboxLaunch("x", workspace, "win32", () => null)).toThrow("not supported");
    expect(() => createSandboxLaunch("x", workspace, "darwin", () => null)).toThrow("--no-bash-sandbox");
  });

  test("bwrap keeps temp dirs writable without shadowing temp-based workspaces", () => {
    const tmpWorkspace = createSandboxLaunch("echo hi", "/tmp/ws", "linux", () => "/usr/bin/bwrap");
    expect(tmpWorkspace.args).toContain("--bind");
    expect(tmpWorkspace.args).toContain("/tmp");
    const tmpJoined = tmpWorkspace.args.join(" ");
    expect(tmpJoined).not.toContain("--tmpfs /tmp");
    expect(tmpJoined).toContain("--tmpfs /var/tmp");
    expect(tmpJoined).toContain("--bind /tmp/ws /tmp/ws");

    const varTmpWorkspace = createSandboxLaunch("echo hi", "/var/tmp/ws", "linux", () => "/usr/bin/bwrap");
    const varTmpJoined = varTmpWorkspace.args.join(" ");
    expect(varTmpJoined).not.toContain("--tmpfs /var/tmp");
    expect(varTmpJoined).toContain("--bind /var/tmp /var/tmp");
    expect(varTmpJoined).toContain("--tmpfs /tmp");

    const homeWorkspace = createSandboxLaunch("echo hi", "/home/user/project", "linux", () => "/usr/bin/bwrap");
    const homeJoined = homeWorkspace.args.join(" ");
    expect(homeJoined).toContain("--tmpfs /tmp");
    expect(homeJoined).toContain("--tmpfs /var/tmp");
    expect(homeJoined).not.toMatch(/--bind \/(?:var\/)?tmp /);
  });

  test("bash uses the opt-in sandbox on macOS when available and unsandboxed by default", async () => {
    const ctx = { cwd: workspace, mode: "auto" as const };
    const plain = await executeTool("bash", { command: "echo plain-ok" }, ctx);
    expect(plain.isError).toBeFalsy();
    expect(plain.content).toContain("plain-ok");
    expect(plain.meta?.sandboxed).toBeUndefined();

    if (process.platform !== "darwin" || !Bun.which("sandbox-exec")) return;
    const sandboxed = await executeTool(
      "bash",
      { command: "echo sandbox-ok; echo hi > inside.txt" },
      { ...ctx, sandbox: true },
    );
    expect(sandboxed.isError).toBeFalsy();
    expect(sandboxed.content).toContain("sandbox-ok");
    expect(sandboxed.meta).toMatchObject({ sandboxed: true, sandbox: "sandbox-exec" });
    expect(await fs.readFile(path.join(workspace, "inside.txt"), "utf8")).toBe("hi\n");

    await fs.mkdir(path.join(workspace, "sub"), { recursive: true });
    const inSub = await executeTool(
      "bash",
      { command: "echo sub-ok; echo hi > marker.txt", workdir: "sub" },
      { ...ctx, sandbox: true },
    );
    expect(inSub.isError).toBeFalsy();
    expect(inSub.content).toContain("sub-ok");
    expect(await fs.readFile(path.join(workspace, "sub", "marker.txt"), "utf8")).toBe("hi\n");
    await expect(fs.stat(path.join(workspace, "marker.txt"))).rejects.toThrow();
  });
});
