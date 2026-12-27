import { expect, test } from "bun:test";
import type { QuestionSpec } from "../src/tools/question.ts";
import { QuestionPromptModel } from "../src/terminal/question-prompt.ts";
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
  expect(panel.hint).toBe("up/down move · enter select · type for custom answer · esc dismiss");
  expect(panel.focus).toBeGreaterThanOrEqual(0);

  prompt.handleKey({ name: "text", text: "x" });
  const custom = prompt.renderPanel(80, plain);
  expect(custom.lines.join("\n")).toContain("Type below and press Enter to submit");
  expect(custom.hint).toBe("type your answer · enter submit · esc dismiss");

  prompt.handleKey({ name: "esc" });
  const multiple = new QuestionPromptModel([multiQuestions[1]!]);
  multiple.handleKey({ name: "text", text: " " });
  const mp = multiple.renderPanel(80, plain);
  expect(mp.lines.join("\n")).toContain("> [x] Dev");
  expect(mp.hint).toContain("space toggle");
});
