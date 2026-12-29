import { expect, test } from "bun:test";
import { displayWidth } from "../src/terminal/ansi.ts";
import {
  ApprovalHost,
  ApprovalPromptModel,
} from "../src/terminal/approval-prompt.ts";
import { createStyle } from "../src/terminal/style.ts";

const plain = createStyle(false);

test("ApprovalPromptModel maps keys and renders a compact borderless panel", () => {
  const request = {
    name: "bash",
    target: "bun test -- --runInBand",
    args: { command: "bun test -- --runInBand" },
  };
  const model = new ApprovalPromptModel(request);
  expect(model.handleKey({ name: "text", text: "y" })).toBe("approve");
  expect(model.handleKey({ name: "text", text: "Y" })).toBe("approve");
  expect(model.handleKey({ name: "enter" })).toBe("approve");
  expect(model.handleKey({ name: "text", text: "a" })).toBe("all");
  expect(model.handleKey({ name: "text", text: "n" })).toBe("deny");
  expect(model.handleKey({ name: "esc" })).toBe("deny");
  expect(model.handleKey({ name: "ctrl-c" })).toBe("interrupt");
  expect(model.handleKey({ name: "text", text: "?" })).toBe("update");
  expect(model.handleKey({ name: "down" })).toBe("update");

  const panel = model.renderPanel(80, plain);
  const text = panel.lines.join("\n");
  expect(text).toContain("Approve tool");
  expect(text).toContain("bash · bun test -- --runInBand");
  expect(panel.hint).toContain("approve all this turn");
  expect(panel.hint).toContain("ctrl+c interrupt");
  expect(panel.lines[panel.focus]).toContain("bash");
  expect(text).not.toContain("┌");
  expect(text).not.toContain("│");
  for (const line of panel.lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);

  const narrow = model.renderPanel(40, plain);
  expect(narrow.hint).toContain("n deny");
  expect(narrow.hint).toContain("ctrl+c");
  expect(displayWidth(narrow.hint)).toBeLessThanOrEqual(36);

  const long = new ApprovalPromptModel({
    name: "bash",
    target: "echo x",
    args: { command: `echo ${"a".repeat(500)}` },
  }).renderPanel(30, plain);
  for (const line of long.lines) expect(displayWidth(line)).toBeLessThanOrEqual(30);
  expect(long.lines.join("\n")).toContain("command truncated");
});

test("ApprovalHost resolves approve/deny/all, supports abort and resets per turn", async () => {
  const changes: number[] = [];
  const host = new ApprovalHost(() => changes.push(1));
  const request = { name: "write", target: "a.txt", args: { path: "a.txt" } };
  expect(host.active).toBe(false);
  expect(host.handleKey({ name: "text", text: "y" })).toBe("inactive");

  const approved = host.ask(request);
  expect(host.active).toBe(true);
  expect(host.handleKey({ name: "text", text: "y" })).toBe("approved");
  expect(await approved).toBe(true);
  expect(host.active).toBe(false);

  const denied = host.ask(request);
  expect(host.handleKey({ name: "esc" })).toBe("denied");
  expect(await denied).toBe(false);

  const all = host.ask(request);
  expect(host.handleKey({ name: "text", text: "a" })).toBe("approved");
  expect(await all).toBe(true);
  expect(host.allowAllThisTurn).toBe(true);
  expect(await host.ask(request)).toBe(true);
  host.resetTurn();
  expect(host.allowAllThisTurn).toBe(false);

  const interrupted = host.ask(request);
  expect(host.handleKey({ name: "ctrl-c" })).toBe("interrupted");
  await expect(interrupted).rejects.toThrow("approval interrupted");

  const controller = new AbortController();
  const aborted = host.ask(request, controller.signal);
  controller.abort();
  await expect(aborted).rejects.toThrow("approval interrupted");

  const disposed = host.ask(request);
  expect(host.dispose()).toBe(true);
  await expect(disposed).rejects.toThrow("approval cancelled");
  expect(host.active).toBe(false);
  expect(changes.length).toBeGreaterThan(0);
});
