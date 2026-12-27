import { describe, expect, test } from "bun:test";
import path from "node:path";
import { validateToolArguments } from "../src/tools/validate.ts";
import { displayPath } from "../src/util/paths.ts";

describe("displayPath", () => {
  test("formats workspace root, nested paths and outside paths", () => {
    const cwd = path.resolve("/tmp/work");
    expect(displayPath(cwd, cwd)).toBe(".");
    expect(displayPath(cwd, path.join(cwd, "src", "a.ts"))).toBe("src/a.ts");
    const outside = path.resolve("/tmp/other/a.ts");
    expect(displayPath(cwd, outside)).toBe(outside);
  });
});

describe("validateToolArguments primitive and array types", () => {
  const schema = {
    type: "object",
    properties: {
      count: { type: "number" },
      retries: { type: "integer" },
      enabled: { type: "boolean" },
      tags: { type: "array", items: { type: "string" } },
      nested: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
    },
    required: ["count"],
    additionalProperties: false,
  };

  test("accepts valid primitive and array values", () => {
    expect(
      validateToolArguments(schema, { count: 1.5, retries: 2, enabled: true, tags: ["a", "b"] }),
    ).toBeUndefined();
  });

  test("reports type errors for number, boolean and array items", () => {
    expect(validateToolArguments(schema, { count: "1" })).toContain("count must be a number");
    expect(validateToolArguments(schema, { count: Number.POSITIVE_INFINITY })).toContain(
      "count must be a number",
    );
    expect(validateToolArguments(schema, { count: 1, retries: 1.5 })).toContain(
      "retries must be an integer",
    );
    expect(validateToolArguments(schema, { count: 1, enabled: "yes" })).toContain(
      "enabled must be a boolean",
    );
    expect(validateToolArguments(schema, { count: 1, tags: "nope" })).toContain(
      "tags must be an array",
    );
    expect(validateToolArguments(schema, { count: 1, tags: ["ok", 4] })).toContain(
      "tags[1] must be a string",
    );
  });

  test("reports missing required, nested and unknown key errors", () => {
    expect(validateToolArguments(schema, {})).toContain("count is required");
    expect(validateToolArguments(schema, { count: 1, extra: true })).toContain(
      "extra is not allowed",
    );
    expect(validateToolArguments(schema, { count: 1, nested: {} })).toContain(
      "nested.value is required",
    );
    expect(validateToolArguments(schema, { count: 1, nested: { value: 4 } })).toContain(
      "nested.value must be a string",
    );
    expect(validateToolArguments(schema, { count: 1, nested: { value: "ok", extra: true } })).toContain(
      "nested.extra is not allowed",
    );
  });
});
