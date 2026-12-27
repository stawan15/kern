type Schema = Record<string, unknown>;

function joinPath(base: string, key: string): string {
  return base ? `${base}.${key}` : key;
}

function validateValue(value: unknown, schema: Schema, path: string, errors: string[]): void {
  const expectedType = typeof schema.type === "string" ? schema.type : undefined;
  const label = path || "arguments";
  if (expectedType) {
    if (expectedType === "object") {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        errors.push(`${label} must be an object`);
        return;
      }
    } else if (expectedType === "array") {
      if (!Array.isArray(value)) {
        errors.push(`${label} must be an array`);
        return;
      }
    } else if (expectedType === "string") {
      if (typeof value !== "string") {
        errors.push(`${label} must be a string`);
        return;
      }
    } else if (expectedType === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        errors.push(`${label} must be an integer`);
        return;
      }
    } else if (expectedType === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        errors.push(`${label} must be a number`);
        return;
      }
    } else if (expectedType === "boolean") {
      if (typeof value !== "boolean") {
        errors.push(`${label} must be a boolean`);
        return;
      }
    }
  }

  if (Array.isArray(value)) {
    const itemSchema = schema.items;
    if (itemSchema && typeof itemSchema === "object" && !Array.isArray(itemSchema)) {
      value.forEach((item, index) => {
        validateValue(item, itemSchema as Schema, `${path}[${index}]`, errors);
      });
    }
    return;
  }

  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const properties =
      schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : {};
    const required = Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [];
    for (const key of required) {
      if (!Object.hasOwn(record, key) || record[key] === undefined) {
        errors.push(`${joinPath(path, key)} is required`);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!Object.hasOwn(properties, key)) errors.push(`${joinPath(path, key)} is not allowed`);
      }
    }
    for (const [key, propSchema] of Object.entries(properties)) {
      if (!Object.hasOwn(record, key) || record[key] === undefined) continue;
      if (propSchema && typeof propSchema === "object" && !Array.isArray(propSchema)) {
        validateValue(record[key], propSchema as Schema, joinPath(path, key), errors);
      }
    }
  }
}

/**
 * Validates tool arguments against the JSON-schema shape advertised to the
 * model (types, required keys, arrays, nested objects, unknown keys). Length
 * and range constraints stay in the individual tools for tailored messages.
 */
export function validateToolArguments(schema: Schema, args: Record<string, unknown>): string | undefined {
  const errors: string[] = [];
  validateValue(args, schema, "", errors);
  if (errors.length === 0) return undefined;
  return `Invalid arguments: ${errors.join("; ")}`;
}
