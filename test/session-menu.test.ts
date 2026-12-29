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
  expect(menu.handleKey({ name: "text", text: "R" })).toBeNull();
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
  expect(menu.handleKey({ name: "text", text: "R" })).toBeNull();
  expect(menu.handleKey({ name: "esc" })).toBeNull();
  expect(menu.mode).toBe("list");

  const thai = "น้ำ".repeat(40);
  expect(menu.handleKey({ name: "text", text: "R" })).toBeNull();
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

  expect(menu.handleKey({ name: "text", text: "D" })).toBeNull();
  expect(menu.confirmDeleteId).toBe(sessions[0]!.id);
  expect(menu.renderPanel(70, plain).lines.join("\n")).toContain("press D again");
  expect(menu.handleKey({ name: "esc" })).toBeNull();
  expect(menu.confirmDeleteId).toBeUndefined();
  expect(menu.handleKey({ name: "text", text: "D" })).toBeNull();
  expect(menu.handleKey({ name: "text", text: "D" })).toEqual({
    action: "delete",
    id: sessions[0]!.id,
  });
});

test("SessionMenu searches names, metadata and previews with scope filters", () => {
  const now = Date.parse("2026-12-30T12:00:00.000Z");
  const items: SessionSummary[] = [
    {
      id: "20261229-111111-aaa",
      cwd: "/work",
      provider: "openai",
      model: "gpt",
      created: "2026-12-29T00:00:00.000Z",
      messages: 4,
      updated: Date.parse("2026-12-29T11:00:00.000Z"),
      preview: "refactor provider setup",
    },
    {
      id: "20261201-222222-bbb",
      cwd: "/other",
      provider: "anthropic",
      model: "claude",
      created: "2026-12-01T00:00:00.000Z",
      name: "release notes",
      messages: 2,
      updated: Date.parse("2026-12-01T02:00:00.000Z"),
      preview: "ship the patch",
    },
    {
      id: "20261230-333333-ccc",
      cwd: "/work",
      provider: "opencode-go",
      model: "kimi-k3",
      created: "2026-12-30T08:00:00.000Z",
      messages: 1,
      updated: Date.parse("2026-12-30T09:00:00.000Z"),
      preview: "latest working notes",
    },
  ];
  const menu = new SessionMenu({ cwd: "/work", now: () => now });
  menu.setSessions(items);
  const rendered = menu.renderPanel(76, plain);
  expect(rendered.lines.join("\n")).toContain("preview: refactor provider setup");

  // Typing searches across names, workspace/date metadata and previews.
  menu.handleKey({ name: "text", text: "claude" });
  expect(menu.searching).toBe(true);
  expect(menu.visibleSessions().map((session) => session.id)).toEqual(["20261201-222222-bbb"]);
  expect(menu.renderPanel(76, plain).lines.join("\n")).toContain("preview: ship the patch");
  expect(menu.handleKey({ name: "enter" })).toEqual({
    action: "resume",
    id: "20261201-222222-bbb",
  });

  menu.handleKey({ name: "esc" });
  expect(menu.query).toBe("");
  // Pressing / enters search mode so r/d are query text rather than actions.
  menu.handleKey({ name: "text", text: "/" });
  menu.handleKey({ name: "text", text: "r" });
  expect(menu.mode).toBe("list");
  expect(menu.query).toBe("r");
  expect(menu.visibleSessions().length).toBeGreaterThan(0);
  menu.handleKey({ name: "esc" });
  expect(menu.searching).toBe(false);

  // tab cycles scope: all -> workspace -> recent -> all.
  expect(menu.scope).toBe("all");
  menu.handleKey({ name: "tab" });
  expect(menu.scope).toBe("workspace");
  expect(menu.visibleSessions().map((session) => session.id)).toEqual([
    "20261229-111111-aaa",
    "20261230-333333-ccc",
  ]);
  menu.handleKey({ name: "tab" });
  expect(menu.scope).toBe("recent");
  expect(menu.visibleSessions().map((session) => session.id)).toEqual([
    "20261229-111111-aaa",
    "20261230-333333-ccc",
  ]);
  menu.handleKey({ name: "tab" });
  expect(menu.scope).toBe("all");
  expect(menu.visibleSessions()).toHaveLength(3);

  expect(menu.handleKey({ name: "text", text: "missing-query" })).toBeNull();
  expect(menu.visibleSessions()).toHaveLength(0);
  expect(menu.renderPanel(76, plain).lines.join("\n")).toContain("(no matching sessions)");
  menu.handleKey({ name: "esc" });
  expect(menu.visibleSessions()).toHaveLength(3);
});

test("SessionMenu accepts an initial query and keyboard navigation stays within filtered rows", () => {
  const menu = new SessionMenu({ query: "session", cwd: "/work" });
  menu.setSessions(sessions);
  const panel = menu.renderPanel(70, plain);
  expect(panel.lines.join("\n")).toContain('filter: all · "session"');
  expect(menu.visibleSessions().map((session) => session.id)).toEqual(["20261225-222222-bbb"]);
  expect(menu.handleKey({ name: "down" })).toBeNull();
  expect(menu.selected).toBe(0);
  expect(menu.handleKey({ name: "enter" })).toEqual({
    action: "resume",
    id: "20261225-222222-bbb",
  });
});

test("SessionMenu search handles single-character r/d queries without triggering shortcuts", () => {
  const menu = new SessionMenu();
  menu.setSessions(sessions);
  for (const char of "refactor") {
    expect(menu.handleKey({ name: "text", text: char })).toBeNull();
  }
  expect(menu.mode).toBe("list");
  expect(menu.searching).toBe(true);
  expect(menu.query).toBe("refactor");
  expect(menu.visibleSessions()).toHaveLength(0);
  menu.handleKey({ name: "esc" });
  expect(menu.query).toBe("");
  for (const char of "decode") {
    menu.handleKey({ name: "text", text: char });
  }
  expect(menu.mode).toBe("list");
  expect(menu.query).toBe("decode");
  menu.handleKey({ name: "esc" });

  // Uppercase R/D remain available as actions when not searching.
  expect(menu.handleKey({ name: "text", text: "R" })).toBeNull();
  expect(menu.mode).toBe("rename");
  menu.handleKey({ name: "esc" });
  expect(menu.mode).toBe("list");
  expect(menu.handleKey({ name: "text", text: "D" })).toBeNull();
  expect(menu.confirmDeleteId).toBe(sessions[0]!.id);
});

test("SessionMenu renders the selected preview directly beneath its row and anchors scrolling on it", () => {
  const many: SessionSummary[] = Array.from({ length: 30 }, (_, index) => ({
    id: `20261230-000000-${String(index).padStart(3, "0")}`,
    cwd: "/work",
    provider: "openai",
    model: "gpt",
    created: "2026-12-30T00:00:00.000Z",
    messages: 2,
    updated: Date.parse("2026-12-30T00:00:00.000Z") - index * 1000,
    preview: `preview number ${index}`,
  }));
  const menu = new SessionMenu({ cwd: "/work" });
  menu.setSessions(many);
  const panel = menu.renderPanel(70, plain);
  const selectedRow = panel.lines.findIndex((line) => line.includes("20261230-000000-000"));
  expect(selectedRow).toBeGreaterThan(0);
  expect(panel.lines[selectedRow + 1]).toContain("preview number 0");
  expect(panel.focus).toBe(selectedRow + 1);
  for (const line of panel.lines) expect(displayWidth(line)).toBeLessThanOrEqual(70);
});
