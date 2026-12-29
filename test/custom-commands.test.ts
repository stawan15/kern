import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  customCommandRows,
  expandCustomCommand,
  loadCustomCommands,
  parseCommandDocument,
  parseCommandInvocation,
  resolveCustomCommand,
} from "../src/custom-commands.ts";

test("custom command documents parse frontmatter and describe heading fallback", () => {
  const withFrontmatter = parseCommandDocument(
    '---\ndescription: "Review the diff"\n---\nCheck $ARGUMENTS carefully.\n',
  );
  expect(withFrontmatter.description).toBe("Review the diff");
  expect(withFrontmatter.template).toBe("Check $ARGUMENTS carefully.");

  const heading = parseCommandDocument("# Run tests\n\nRun the suite.\n");
  expect(heading.description).toBe("Run tests");
  expect(heading.template).toBe("# Run tests\n\nRun the suite.");

  const crlf = parseCommandDocument("---\r\ndescription: 'Fix bugs'\r\n---\r\nFix $ARGUMENTS.\r\n");
  expect(crlf.description).toBe("Fix bugs");
  expect(crlf.template).toBe("Fix $ARGUMENTS.");
});

test("custom command expansion and invocation resolve arguments", () => {
  const command = { template: "Review $ARGUMENTS and note $ARGUMENTS" };
  expect(expandCustomCommand(command, "src/a.ts")).toBe(
    "Review src/a.ts and note src/a.ts",
  );
  expect(expandCustomCommand(command, "  ")).toBe("Review  and note");
  const noPlaceholder = { template: "Run tests" };
  expect(expandCustomCommand(noPlaceholder, "vitest")).toBe("Run tests\n\nvitest");
  expect(expandCustomCommand(noPlaceholder, "")).toBe("Run tests");

  expect(parseCommandInvocation("/review src/a.ts extra")).toEqual({
    name: "review",
    args: "src/a.ts extra",
  });
  expect(parseCommandInvocation("/review")).toEqual({ name: "review", args: "" });
  expect(parseCommandInvocation("review")).toBeNull();
  expect(parseCommandInvocation("/")).toBeNull();

  const commands = [
    {
      name: "review",
      description: "Review code",
      template: "Review $ARGUMENTS",
      source: "project" as const,
    },
  ];
  expect(resolveCustomCommand("/review src/a.ts", commands)).toEqual({
    command: commands[0]!,
    prompt: "Review src/a.ts",
  });
  expect(resolveCustomCommand("/missing", commands)).toBeUndefined();
  expect(customCommandRows(commands)).toEqual([{ name: "/review", description: "Review code" }]);
});

test("loadCustomCommands loads project and user files with safety filters and precedence", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kern-custom-commands-"));
  try {
    const workspace = path.join(root, "workspace");
    const configDir = path.join(root, "config");
    const projectDir = path.join(workspace, ".kern", "commands");
    const userDir = path.join(configDir, "commands");
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(userDir, { recursive: true });
    await fs.writeFile(path.join(userDir, "review.md"), "User review $ARGUMENTS\n");
    await fs.writeFile(path.join(userDir, "global.md"), "Global prompt\n");
    await fs.writeFile(
      path.join(projectDir, "review.md"),
      '---\ndescription: Project review\n---\nProject review $ARGUMENTS\n',
    );
    await fs.writeFile(path.join(projectDir, "test.md"), "# Run tests\nRun all tests.\n");
    await fs.writeFile(path.join(projectDir, "help.md"), "Shadowed built-in\n");
    await fs.writeFile(path.join(projectDir, "bad name.md"), "Invalid name\n");
    await fs.writeFile(path.join(projectDir, "notes.txt"), "Not markdown\n");
    await fs.writeFile(path.join(projectDir, "empty.md"), "   \n");
    await fs.writeFile(path.join(projectDir, "huge.md"), "x".repeat(70 * 1024));
    await fs.mkdir(path.join(projectDir, "folder.md"));

    const commands = await loadCustomCommands(workspace, configDir);
    expect(commands.map((command) => command.name)).toEqual(["global", "review", "test"]);
    const review = commands.find((command) => command.name === "review");
    expect(review).toMatchObject({
      name: "review",
      description: "Project review",
      template: "Project review $ARGUMENTS",
      source: "project",
    });
    expect(commands.find((command) => command.name === "global")?.source).toBe("user");
    expect(commands.find((command) => command.name === "test")).toMatchObject({
      description: "Run tests",
      source: "project",
    });

    expect(await loadCustomCommands(path.join(root, "missing"), configDir)).toEqual([
      expect.objectContaining({ name: "global", source: "user" }),
      expect.objectContaining({ name: "review", source: "user" }),
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("loadCustomCommands rejects symlinks, sensitive targets and oversized files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kern-custom-commands-sec-"));
  try {
    const workspace = path.join(root, "workspace");
    const configDir = path.join(root, "config");
    const commandsDir = path.join(workspace, ".kern", "commands");
    await fs.mkdir(commandsDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    const outside = path.join(root, "outside.md");
    await fs.writeFile(outside, "Outside $ARGUMENTS\n");
    if (process.platform !== "win32") {
      await fs.symlink(outside, path.join(commandsDir, "linked.md"));
    }
    await fs.writeFile(path.join(commandsDir, "v1.2.md"), "Dotted command\n");
    await fs.writeFile(path.join(commandsDir, "exact.md"), "x".repeat(64 * 1024));
    await fs.writeFile(path.join(commandsDir, "too-big.md"), "x".repeat(64 * 1024 + 1));
    const loaded = await loadCustomCommands(workspace, configDir);
    expect(loaded.map((command) => command.name)).toEqual(["exact", "v1.2"]);
    expect(loaded.find((command) => command.name === "linked")).toBeUndefined();
    expect(loaded.find((command) => command.name === "too-big")).toBeUndefined();

    if (process.platform !== "win32") {
      const escape = path.join(root, "escape");
      const outsideCommands = path.join(escape, "commands");
      await fs.mkdir(outsideCommands, { recursive: true });
      await fs.writeFile(path.join(outsideCommands, "stolen.md"), "Stolen\n");
      const escapeWorkspace = path.join(root, "escape-workspace");
      await fs.mkdir(escapeWorkspace, { recursive: true });
      await fs.symlink(escape, path.join(escapeWorkspace, ".kern"));
      expect(await loadCustomCommands(escapeWorkspace)).toEqual([]);

      const sensitiveWorkspace = path.join(root, "sensitive-workspace");
      await fs.mkdir(path.join(sensitiveWorkspace, ".ssh", "commands"), { recursive: true });
      await fs.writeFile(path.join(sensitiveWorkspace, ".ssh", "commands", "secret.md"), "Secret\n");
      await fs.symlink(path.join(sensitiveWorkspace, ".ssh"), path.join(sensitiveWorkspace, ".kern"));
      expect(await loadCustomCommands(sensitiveWorkspace)).toEqual([]);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("loadCustomCommands keeps project commands when merging past the cap", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kern-custom-commands-cap-"));
  try {
    const workspace = path.join(root, "workspace");
    const configDir = path.join(root, "config");
    const projectDir = path.join(workspace, ".kern", "commands");
    const userDir = path.join(configDir, "commands");
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(userDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 101 }, (_, index) =>
        fs.writeFile(
          path.join(userDir, `user${String(index).padStart(3, "0")}.md`),
          `User command ${index}\n`,
        ),
      ),
    );
    await fs.writeFile(path.join(projectDir, "zzz.md"), "Project command\n");
    const loaded = await loadCustomCommands(workspace, configDir);
    expect(loaded).toHaveLength(100);
    expect(loaded.some((command) => command.name === "zzz" && command.source === "project")).toBe(true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
