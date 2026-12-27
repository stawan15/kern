import { clipTextLength, sanitizeTerminalText } from "../util/format.ts";
import type { Tool, ToolResult } from "./types.ts";

const MAX_QUESTIONS = 10;
const MAX_OPTIONS = 20;
const MAX_HEADER_CHARS = 60;
const MAX_QUESTION_CHARS = 2000;
const MAX_LABEL_CHARS = 120;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_OUTPUT_CHARS = 16_000;

export interface QuestionOption {
  label: string;
  description: string;
}

export interface QuestionSpec {
  /** Very short label shown above the question. */
  header: string;
  question: string;
  options: QuestionOption[];
  /** Allow selecting more than one option. */
  multiple?: boolean;
}

/**
 * Asks the user a form of one or more questions and resolves with one list of
 * selected/custom answers per question. Rejects if the question is dismissed
 * or interrupted.
 */
export type AskUser = (questions: QuestionSpec[], signal?: AbortSignal) => Promise<string[][]>;

function requirePathString(record: Record<string, unknown>, key: string, path: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new Error(`${path}.${key} must be a string`);
  return value;
}

function normalizeText(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/g, " ").trim();
}

function clippedText(value: string, maxChars: number): string {
  return clipTextLength(normalizeText(value), maxChars);
}

function parseQuestions(args: Record<string, unknown>): QuestionSpec[] {
  const raw = args.questions;
  if (!Array.isArray(raw)) throw new Error("questions must be an array");
  if (raw.length === 0) throw new Error("questions must contain at least one question");
  if (raw.length > MAX_QUESTIONS) {
    throw new Error(`questions must contain at most ${MAX_QUESTIONS} questions`);
  }
  return raw.map((value, index) => {
    const path = `questions[${index}]`;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`${path} must be an object`);
    }
    const entry = value as Record<string, unknown>;
    const question = clippedText(requirePathString(entry, "question", path), MAX_QUESTION_CHARS);
    if (!question) throw new Error(`${path}.question must not be empty`);
    let header = "Question";
    if (entry.header !== undefined) {
      if (typeof entry.header !== "string") throw new Error(`${path}.header must be a string`);
      header = clippedText(entry.header, MAX_HEADER_CHARS) || "Question";
    }
    if (entry.options !== undefined && !Array.isArray(entry.options)) {
      throw new Error(`${path}.options must be an array`);
    }
    const rawOptions = (entry.options as unknown[] | undefined) ?? [];
    if (rawOptions.length > MAX_OPTIONS) {
      throw new Error(`${path}.options must contain at most ${MAX_OPTIONS} options`);
    }
    const seenLabels = new Set<string>();
    const options: QuestionOption[] = rawOptions.map((optionValue, optionIndex) => {
      const optionPath = `${path}.options[${optionIndex}]`;
      if (optionValue === null || typeof optionValue !== "object" || Array.isArray(optionValue)) {
        throw new Error(`${optionPath} must be an object`);
      }
      const option = optionValue as Record<string, unknown>;
      const label = clippedText(requirePathString(option, "label", optionPath), MAX_LABEL_CHARS);
      if (!label) throw new Error(`${optionPath}.label must not be empty`);
      if (seenLabels.has(label)) {
        throw new Error(`${optionPath}.label duplicates another option label (${JSON.stringify(label)})`);
      }
      seenLabels.add(label);
      let description = "";
      if (option.description !== undefined) {
        if (typeof option.description !== "string") {
          throw new Error(`${optionPath}.description must be a string`);
        }
        description = clippedText(option.description, MAX_DESCRIPTION_CHARS);
      }
      return { label, description };
    });
    if (entry.multiple !== undefined && typeof entry.multiple !== "boolean") {
      throw new Error(`${path}.multiple must be a boolean`);
    }
    return {
      header,
      question,
      options,
      ...(entry.multiple === true ? { multiple: true } : {}),
    };
  });
}

function normalizeAnswer(value: string): string {
  return normalizeText(value);
}

function formatAnswers(questions: QuestionSpec[], answers: string[][]): string {
  const pairs = questions.map((question, index) => {
    const selected = (answers[index] ?? []).map(normalizeAnswer).filter(Boolean);
    const text = selected.length > 0 ? selected.join(", ") : "Unanswered";
    return `${JSON.stringify(question.question)}=${JSON.stringify(text)}`;
  });
  let content = `User has answered your questions: ${pairs.join(", ")}. You can now continue with the user's answers in mind.`;
  if (content.length > MAX_OUTPUT_CHARS) {
    content = `${clipTextLength(content, MAX_OUTPUT_CHARS)}\n... output truncated (question/answer text too long)`;
  }
  return content;
}

export const questionTool: Tool = {
  definition: {
    name: "question",
    description:
      "Use this tool when you need to ask the user questions during execution. This allows you to: 1. Gather user preferences or requirements 2. Clarify ambiguous instructions 3. Get decisions on implementation choices as you work 4. Offer choices to the user about what direction to take. " +
      'Usage notes: - A "Type your own answer" option is added automatically; do not include a separate option for free-form answers - Set `multiple: true` to allow selecting more than one option - If you recommend a specific option, make that the first option in the list and append "(Recommended)" to its label - Do not use this tool for facts you can find by inspecting the workspace.',
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          maxItems: MAX_QUESTIONS,
          description: "Questions to ask",
          items: {
            type: "object",
            properties: {
              header: {
                type: "string",
                maxLength: MAX_HEADER_CHARS,
                description: `Very short label (max ${MAX_HEADER_CHARS} chars)`,
              },
              question: {
                type: "string",
                maxLength: MAX_QUESTION_CHARS,
                description: "Complete question",
              },
              options: {
                type: "array",
                maxItems: MAX_OPTIONS,
                description:
                  "Available choices; a free-form Type your own answer option is always added automatically",
                items: {
                  type: "object",
                  properties: {
                    label: {
                      type: "string",
                      maxLength: MAX_LABEL_CHARS,
                      description: "Display text (1-5 words, concise)",
                    },
                    description: {
                      type: "string",
                      maxLength: MAX_DESCRIPTION_CHARS,
                      description: "Explanation of choice",
                    },
                  },
                  required: ["label"],
                  additionalProperties: false,
                },
              },
              multiple: {
                type: "boolean",
                description: "Allow selecting multiple choices",
              },
            },
            required: ["question"],
            additionalProperties: false,
          },
        },
      },
      required: ["questions"],
      additionalProperties: false,
    },
  },
  async execute(args, ctx): Promise<ToolResult> {
    const questions = parseQuestions(args);
    if (!ctx.askUser) {
      return {
        content:
          "Asking the user is not available in this interface. Continue with a reasonable assumption or explain what you need in your final answer.",
        isError: true,
      };
    }
    const rawAnswers = await ctx.askUser(questions, ctx.signal);
    const answers = questions.map((_, index) => {
      const value = rawAnswers?.[index];
      return Array.isArray(value)
        ? value
            .filter((entry): entry is string => typeof entry === "string")
            .map(normalizeAnswer)
            .filter(Boolean)
        : [];
    });
    return {
      content: formatAnswers(questions, answers),
      meta: { answers },
    };
  },
};
