import { requireString, type Tool, type ToolResult } from "./types.ts";

const MAX_QUESTIONS = 10;
const MAX_OPTIONS = 20;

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

function parseQuestions(args: Record<string, unknown>): QuestionSpec[] {
  const raw = args.questions;
  if (!Array.isArray(raw)) throw new Error("questions must be an array");
  if (raw.length === 0) throw new Error("questions must contain at least one question");
  if (raw.length > MAX_QUESTIONS) {
    throw new Error(`questions must contain at most ${MAX_QUESTIONS} questions`);
  }
  return raw.map((value, index) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`questions[${index}] must be an object`);
    }
    const entry = value as Record<string, unknown>;
    const question = requireString(entry, "question").trim();
    if (!question) throw new Error(`questions[${index}].question must not be empty`);
    if (entry.header !== undefined && typeof entry.header !== "string") {
      throw new Error(`questions[${index}].header must be a string`);
    }
    const header = (typeof entry.header === "string" ? entry.header.trim() : "") || "Question";
    if (entry.options !== undefined && !Array.isArray(entry.options)) {
      throw new Error(`questions[${index}].options must be an array`);
    }
    const rawOptions = (entry.options as unknown[] | undefined) ?? [];
    if (rawOptions.length > MAX_OPTIONS) {
      throw new Error(`questions[${index}].options must contain at most ${MAX_OPTIONS} options`);
    }
    const options: QuestionOption[] = rawOptions.map((optionValue, optionIndex) => {
      if (optionValue === null || typeof optionValue !== "object" || Array.isArray(optionValue)) {
        throw new Error(`questions[${index}].options[${optionIndex}] must be an object`);
      }
      const option = optionValue as Record<string, unknown>;
      const label = requireString(option, "label").trim();
      if (!label) {
        throw new Error(`questions[${index}].options[${optionIndex}].label must not be empty`);
      }
      if (option.description !== undefined && typeof option.description !== "string") {
        throw new Error(
          `questions[${index}].options[${optionIndex}].description must be a string`,
        );
      }
      return { label, description: typeof option.description === "string" ? option.description.trim() : "" };
    });
    if (entry.multiple !== undefined && typeof entry.multiple !== "boolean") {
      throw new Error(`questions[${index}].multiple must be a boolean`);
    }
    return {
      header,
      question,
      options,
      ...(entry.multiple === true ? { multiple: true } : {}),
    };
  });
}

function formatAnswers(questions: QuestionSpec[], answers: string[][]): string {
  const pairs = questions.map((question, index) => {
    const selected = answers[index] ?? [];
    const text = selected.length > 0 ? selected.join(", ") : "Unanswered";
    return `"${question.question}"="${text}"`;
  });
  return `User has answered your questions: ${pairs.join(", ")}. You can now continue with the user's answers in mind.`;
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
                description: "Very short label (max 30 chars)",
              },
              question: {
                type: "string",
                description: "Complete question",
              },
              options: {
                type: "array",
                description:
                  "Available choices; a free-form Type your own answer option is always added automatically",
                items: {
                  type: "object",
                  properties: {
                    label: {
                      type: "string",
                      description: "Display text (1-5 words, concise)",
                    },
                    description: {
                      type: "string",
                      description: "Explanation of choice",
                    },
                  },
                  required: ["label", "description"],
                  additionalProperties: false,
                },
              },
              multiple: {
                type: "boolean",
                description: "Allow selecting multiple choices",
              },
            },
            required: ["header", "question", "options"],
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
        ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
        : [];
    });
    return {
      content: formatAnswers(questions, answers),
      meta: { answers },
    };
  },
};
