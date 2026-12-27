import { expect, test } from "bun:test";
import type { QuestionSpec } from "../src/tools/question.ts";
import { QuestionHost, QuestionPromptModel } from "../src/terminal/question-prompt.ts";
import { createStyle } from "../src/terminal/style.ts";

const plain = createStyle(false);

const singleQuestion: QuestionSpec[] = [
  {
    header: "Action",
    question: "What should happen?",
    options: [
      { label: "Build", description: "Build it" },
      { label: "Skip", description: "Do nothing" },
    ],
  },
];

const multiQuestions: QuestionSpec[] = [
  {
    header: "Action",
    question: "What should happen?",
    options: [
      { label: "Build", description: "Build it" },
      { label: "Skip", description: "Do nothing" },
    ],
  },
  {
    header: "Environment",
    question: "Which environments?",
    options: [
      { label: "Dev", description: "Development" },
      { label: "Prod", description: "Production" },
    ],
    multiple: true,
  },
];

test("QuestionPromptModel selects options and advances through questions", () => {
  const prompt = new QuestionPromptModel(multiQuestions);
  expect(prompt.handleKey({ name: "down" })).toEqual({ action: "update" });
  expect(prompt.optionIndex).toBe(1);
  expect(prompt.handleKey({ name: "up" })).toEqual({ action: "update" });
  expect(prompt.handleKey({ name: "enter" })).toEqual({ action: "update" });
  expect(prompt.index).toBe(1);
  // Multiple: space toggles; enter confirms selected labels in option order.
  expect(prompt.handleKey({ name: "text", text: " " })).toEqual({ action: "update" });
  expect(prompt.checked.has("Dev")).toBe(true);
  expect(prompt.handleKey({ name: "down" })).toEqual({ action: "update" });
  expect(prompt.handleKey({ name: "space" })).toEqual({ action: "update" });
  expect(prompt.checked.has("Prod")).toBe(true);
  expect(prompt.handleKey({ name: "enter" })).toEqual({
    action: "submit",
    answers: [["Build"], ["Dev", "Prod"]],
  });
});

test("QuestionPromptModel multiple confirm selects focused option when none checked", () => {
  const prompt = new QuestionPromptModel([
    { ...multiQuestions[1]!, question: "Pick", multiple: true },
  ]);
  expect(prompt.handleKey({ name: "down" })).toEqual({ action: "update" });
  expect(prompt.handleKey({ name: "enter" })).toEqual({
    action: "submit",
    answers: [["Prod"]],
  });
});

test("QuestionPromptModel supports custom typed answers and editing", () => {
  const prompt = new QuestionPromptModel(singleQuestion);
  // Typing a printable key jumps into the free-form answer row.
  expect(prompt.handleKey({ name: "text", text: "Use Postgres" })).toEqual({ action: "update" });
  expect(prompt.customMode).toBe(true);
  expect(prompt.customInput()).toEqual({ text: "Use Postgres", cursor: 12 });
  expect(prompt.handleKey({ name: "left" })).toEqual({ action: "update" });
  expect(prompt.handleKey({ name: "backspace" })).toEqual({ action: "update" });
  expect(prompt.customInput()).toEqual({ text: "Use Postgrs", cursor: 10 });
  expect(prompt.handleKey({ name: "text", text: "e" })).toEqual({ action: "update" });
  expect(prompt.handleKey({ name: "enter" })).toEqual({
    action: "submit",
    answers: [["Use Postgres"]],
  });
});

test("QuestionPromptModel can choose the custom row and dismiss questions", () => {
  const prompt = new QuestionPromptModel(singleQuestion);
  expect(prompt.customMode).toBe(false);
  expect(prompt.customInput()).toBeUndefined();
  expect(prompt.handleKey({ name: "enter" })).toEqual({
    action: "submit",
    answers: [["Build"]],
  });

  const setCustom = new QuestionPromptModel(singleQuestion);
  expect(setCustom.handleKey({ name: "up" })).toEqual({ action: "update" });
  expect(setCustom.isCustomFocused()).toBe(true);
  expect(setCustom.handleKey({ name: "enter" })).toEqual({ action: "update" });
  expect(setCustom.customMode).toBe(true);
  expect(setCustom.customInput()).toEqual({ text: "", cursor: 0 });
  expect(setCustom.handleKey({ name: "enter" })).toEqual({ action: "update" });
  expect(setCustom.handleKey({ name: "text", text: "line1\nline2\tend" })).toEqual({
    action: "update",
  });
  expect(setCustom.customInput()).toEqual({ text: "line1 line2 end", cursor: 15 });
  expect(setCustom.handleKey({ name: "esc" })).toEqual({ action: "cancel" });

  const dismiss = new QuestionPromptModel(singleQuestion);
  expect(dismiss.handleKey({ name: "esc" })).toEqual({ action: "cancel" });
});

test("QuestionPromptModel multiple with custom answer preserves checked options", () => {
  const prompt = new QuestionPromptModel([
    {
      header: "Targets",
      question: "Where?",
      options: [
        { label: "Dev", description: "" },
        { label: "Prod", description: "" },
      ],
      multiple: true,
    },
  ]);
  prompt.handleKey({ name: "space" });
  prompt.handleKey({ name: "text", text: "Staging" });
  expect(prompt.customMode).toBe(true);
  expect(prompt.handleKey({ name: "enter" })).toEqual({
    action: "submit",
    answers: [["Dev", "Staging"]],
  });
});

test("QuestionPromptModel supports custom answer for a question with no options", () => {
  const prompt = new QuestionPromptModel([
    { header: "Notes", question: "Anything else?", options: [] },
  ]);
  expect(prompt.isCustomFocused()).toBe(true);
  expect(prompt.handleKey({ name: "enter" })).toEqual({ action: "update" });
  expect(prompt.handleKey({ name: "text", text: "No" })).toEqual({ action: "update" });
  expect(prompt.handleKey({ name: "enter" })).toEqual({
    action: "submit",
    answers: [["No"]],
  });
});

test("QuestionPromptModel renders a focusable panel with titles, options and hints", () => {
  const prompt = new QuestionPromptModel(multiQuestions);
  const panel = prompt.renderPanel(80, plain);
  const text = panel.lines.join("\n");
  expect(text).toContain("Question 1/2 · Action");
  expect(text).toContain("What should happen?");
  expect(text).toContain("> Build");
  expect(text).toContain("Build it");
  expect(text).toContain("Type your own answer");
  expect(panel.hint).toContain("enter select");
  expect(panel.hint).toContain("type custom");
  expect(panel.hint).toContain("esc dismiss");
  expect(panel.hint).toContain("ctrl+c");
  expect(panel.focus).toBeGreaterThanOrEqual(0);

  prompt.handleKey({ name: "text", text: "x" });
  const custom = prompt.renderPanel(80, plain);
  expect(custom.lines.join("\n")).toContain("Type below and press Enter to submit");
  expect(custom.hint).toContain("enter submit");
  expect(custom.hint).toContain("ctrl+c");

  prompt.handleKey({ name: "esc" });
  const multiple = new QuestionPromptModel([multiQuestions[1]!]);
  multiple.handleKey({ name: "text", text: " " });
  const mp = multiple.renderPanel(80, plain);
  expect(mp.lines.join("\n")).toContain("> [x] Dev");
  expect(mp.hint).toContain("space toggle");
});

test("QuestionPromptModel uses compact hints at narrow widths and keeps controls visible", () => {
  const prompt = new QuestionPromptModel(multiQuestions);
  const panel = prompt.renderPanel(40, plain);
  expect(panel.hint.length).toBeLessThanOrEqual(36);
  expect(panel.hint).toContain("esc");
  expect(panel.hint).toContain("ctrl+c");
  expect(panel.lines.every((line) => line.length > 0)).toBe(true);

  const custom = new QuestionPromptModel(singleQuestion);
  custom.handleKey({ name: "text", text: "x" });
  const customPanel = custom.renderPanel(40, plain);
  expect(customPanel.hint.length).toBeLessThanOrEqual(36);
  expect(customPanel.hint).toContain("enter submit");
  expect(customPanel.hint).toContain("ctrl+c");
});

test("QuestionPromptModel windows tall panels and scrolls with pgup/pgdn/wheel", () => {
  const prompt = new QuestionPromptModel([
    {
      header: "Big",
      question: "Pick one",
      options: Array.from({ length: 12 }, (_, index) => ({
        label: `Option ${index}`,
        description: `Description ${index}`,
      })),
    },
  ]);
  const first = prompt.renderPanel(80, plain, 6);
  expect(first.lines).toHaveLength(6);
  expect(first.lines.join("\n")).toContain("> Option 0");
  expect(first.lines[first.focus]).toContain("Option 0");

  expect(prompt.handleKey({ name: "end" })).toEqual({ action: "update" });
  const bottom = prompt.renderPanel(80, plain, 6);
  expect(bottom.lines).toHaveLength(6);
  expect(bottom.lines.join("\n")).toContain("Type your own answer");
  expect(bottom.lines[bottom.focus]).toContain("Type your own answer");
  expect(prompt.scrollOffset).toBeGreaterThan(0);

  const before = prompt.scrollOffset;
  expect(prompt.handleKey({ name: "pageup" })).toEqual({ action: "update" });
  const scrolledUp = prompt.renderPanel(80, plain, 6);
  expect(prompt.scrollOffset).toBeLessThan(before);
  expect(scrolledUp.lines).toHaveLength(6);
  expect(prompt.handleKey({ name: "pagedown" })).toEqual({ action: "update" });
  prompt.renderPanel(80, plain, 6);
  expect(prompt.scrollOffset).toBeGreaterThanOrEqual(0);
  expect(prompt.handleKey({ name: "wheelup" })).toEqual({ action: "update" });
  prompt.renderPanel(80, plain, 6);
  expect(prompt.handleKey({ name: "wheeldown" })).toEqual({ action: "update" });
  prompt.renderPanel(80, plain, 6);
  // Any navigation key returns to focus-following mode.
  prompt.handleKey({ name: "up" });
  const followed = prompt.renderPanel(80, plain, 6);
  expect(followed.lines[followed.focus]).toContain("Option 11");
});

test("QuestionPromptModel covers custom editing shortcuts", () => {
  const prompt = new QuestionPromptModel(singleQuestion);
  prompt.handleKey({ name: "text", text: "one two three" });
  prompt.handleKey({ name: "ctrl-w" });
  expect(prompt.customInput()).toEqual({ text: "one two ", cursor: 8 });
  prompt.handleKey({ name: "home" });
  prompt.handleKey({ name: "delete" });
  expect(prompt.customInput()).toEqual({ text: "ne two ", cursor: 0 });
  prompt.handleKey({ name: "end" });
  prompt.handleKey({ name: "ctrl-u" });
  expect(prompt.customInput()).toEqual({ text: "", cursor: 0 });
  prompt.handleKey({ name: "text", text: "abc def" });
  prompt.handleKey({ name: "left" });
  prompt.handleKey({ name: "left" });
  prompt.handleKey({ name: "left" });
  prompt.handleKey({ name: "left" });
  prompt.handleKey({ name: "ctrl-k" });
  expect(prompt.customInput()).toEqual({ text: "abc", cursor: 3 });
});

test("QuestionHost resolves answers, dismisses, interrupts and cleans up listeners", async () => {
  let changes = 0;
  const host = new QuestionHost(() => changes++);
  const resolved = host.ask(singleQuestion);
  expect(host.active).toBe(true);
  expect(changes).toBe(1);
  expect(host.handleKey({ name: "enter" })).toBe("submitted");
  expect(host.active).toBe(false);
  expect(await resolved).toEqual([["Build"]]);
  expect(host.handleKey({ name: "enter" })).toBe("inactive");
  expect(host.dispose()).toBe(false);

  const dismissed = host.ask(singleQuestion).then(
    () => null,
    (error: Error) => error,
  );
  expect(host.handleKey({ name: "esc" })).toBe("dismissed");
  expect((await dismissed)?.message).toBe("The user dismissed the question");

  const interrupted = host.ask(singleQuestion).then(
    () => null,
    (error: Error) => error,
  );
  expect(host.handleKey({ name: "ctrl-c" })).toBe("interrupted");
  expect((await interrupted)?.message).toBe("question interrupted");

  const controller = new AbortController();
  const aborted = host.ask(singleQuestion, controller.signal).then(
    () => null,
    (error: Error) => error,
  );
  expect(host.active).toBe(true);
  controller.abort();
  expect((await aborted)?.message).toBe("question interrupted");
  expect(host.active).toBe(false);
  expect(changes).toBeGreaterThan(0);

  const disposed = host.ask(singleQuestion).then(
    () => null,
    (error: Error) => error,
  );
  expect(host.dispose()).toBe(true);
  expect(host.dispose()).toBe(false);
  expect((await disposed)?.message).toBe("question cancelled");

  const preAborted = new AbortController();
  preAborted.abort();
  await expect(host.ask(singleQuestion, preAborted.signal)).rejects.toThrow(
    "question interrupted",
  );
  expect(host.active).toBe(false);
});

test("QuestionHost rejects concurrent asks and keeps the original active", async () => {
  const host = new QuestionHost();
  const first = host.ask(singleQuestion);
  await expect(host.ask(singleQuestion)).rejects.toThrow("another question is already active");
  expect(host.active).toBe(true);
  expect(host.handleKey({ name: "enter" })).toBe("submitted");
  expect(await first).toEqual([["Build"]]);
});
