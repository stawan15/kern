import { expect, test } from "bun:test";
import type { SessionSummary } from "../src/session.ts";
import { displayWidth } from "../src/terminal/ansi.ts";
import { SessionMenu } from "../src/terminal/session-menu.ts";
import { createStyle } from "../src/terminal/style.ts";

const plain = createStyle(false);
const sessions: SessionSummary[] = [
  {
    id: "20261225-111111-aaa",
    cwd: "/work",
    provider: "opencode-go",
    model: "kimi-k3",
    created: "2026-12-25T00:00:00.000Z",
    messages: 4,
    updated: Date.parse("2026-12-25T01:00:00.000Z"),
  },
  {
    id: "20261225-222222-bbb",
    cwd: "/work",
    provider: "openai",
    model: "gpt",
    created: "2026-12-25T00:00:00.000Z",
    name: "my session",
    messages: 2,
    updated: Date.parse("2026-12-25T02:00:00.000Z"),
  },
];

test("SessionMenu lists, navigates, resumes and closes", () => {
  const menu = new SessionMenu({ currentId: sessions[0]!.id, loading: true });
  expect(menu.hint()).toContain("loading sessions");
  expect(menu.handleKey({ name: "down" })).toBeNull();
  menu.setSessions(sessions);
  expect(menu.loading).toBe(false);
  const panel = menu.renderPanel(70, plain);
  const text = panel.lines.join("\n");
  expect(text).toContain("Sessions");
  expect(text).toContain("20261225-111111-aaa");
  expect(text).toContain('"my session"');
  expect(panel.lines[panel.focus]).toContain(">");
  expect(panel.lines[panel.focus]).toContain("20261225-111111-aaa");
  for (const line of panel.lines) expect(displayWidth(line)).toBeLessThanOrEqual(70);

  expect(menu.handleKey({ name: "down" })).toBeNull();
  expect(menu.selected).toBe(1);
  expect(menu.handleKey({ name: "enter" })).toEqual({
    action: "resume",
    id: "20261225-222222-bbb",
  });
  expect(menu.handleKey({ name: "esc" })).toEqual({ action: "close" });
  expect(menu.handleKey({ name: "ctrl-c" })).toEqual({ action: "close" });
  menu.setSessions([]);
  expect(menu.renderPanel(40, plain).lines.join("\n")).toContain("(no saved sessions)");
});

test("SessionMenu renames with validation and deletes with confirmation", () => {
  const menu = new SessionMenu();
  menu.setSessions(sessions);
  expect(menu.handleKey({ name: "text", text: "r" })).toBeNull();
  expect(menu.mode).toBe("rename");
  expect(menu.handleKey({ name: "enter" })).toBeNull();
  expect(menu.error).toBe("session name must not be empty");
  menu.handleKey({ name: "text", text: "new\tname\n" });
  expect(menu.renameInput).toBe("new name ");
  expect(menu.handleKey({ name: "backspace" })).toBeNull();
  expect(menu.renameInput).toBe("new name");
  const renamePanel = menu.renderPanel(60, plain);
  expect(renamePanel.lines.join("\n")).toContain("new name");
  expect(menu.handleKey({ name: "enter" })).toEqual({
    action: "rename",
    id: sessions[0]!.id,
    name: "new name",
  });
  expect(menu.mode).toBe("list");
  expect(menu.handleKey({ name: "text", text: "r" })).toBeNull();
  expect(menu.handleKey({ name: "esc" })).toBeNull();
  expect(menu.mode).toBe("list");

  const thai = "น้ำ".repeat(40);
  expect(menu.handleKey({ name: "text", text: "r" })).toBeNull();
  menu.handleKey({ name: "paste", text: thai });
  expect(menu.handleKey({ name: "enter" })).toEqual({
    action: "rename",
    id: sessions[0]!.id,
    name: thai,
  });
  menu.mode = "rename";
  menu.renameInput = "😀".repeat(61);
  expect(menu.handleKey({ name: "enter" })).toBeNull();
  expect(menu.error).toContain("too long");
  menu.mode = "list";
  menu.error = undefined;

  expect(menu.handleKey({ name: "text", text: "d" })).toBeNull();
  expect(menu.confirmDeleteId).toBe(sessions[0]!.id);
  expect(menu.renderPanel(70, plain).lines.join("\n")).toContain("press d again");
  expect(menu.handleKey({ name: "esc" })).toBeNull();
  expect(menu.confirmDeleteId).toBeUndefined();
  expect(menu.handleKey({ name: "text", text: "d" })).toBeNull();
  expect(menu.handleKey({ name: "text", text: "d" })).toEqual({
    action: "delete",
    id: sessions[0]!.id,
  });
});
