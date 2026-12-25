import { expect, test } from "bun:test";
import { ConfigError } from "../src/providers/errors.ts";
import { SessionKeyStore } from "../src/session-keys.ts";

test("SessionKeyStore overrides env in memory without mutating base env", () => {
  const base = { OPENAI_API_KEY: "env-key", OTHER: "keep" };
  const store = new SessionKeyStore(base);
  expect(store.env()).toEqual({ OPENAI_API_KEY: "env-key", OTHER: "keep" });
  expect(store.set("OPENAI_API_KEY", "  session-key  ")).toBe("session-key");
  expect(store.env().OPENAI_API_KEY).toBe("session-key");
  expect(store.env().OTHER).toBe("keep");
  expect(base.OPENAI_API_KEY).toBe("env-key");
  expect(store.set("NEW_KEY", "new-secret")).toBe("new-secret");
  expect(store.env().NEW_KEY).toBe("new-secret");
});

test("SessionKeyStore rejects invalid env names and empty keys", () => {
  const store = new SessionKeyStore({});
  for (const name of ["", "1BAD", "bad-name", "__proto__", "constructor", "prototype"]) {
    expect(() => store.set(name, "k")).toThrow(ConfigError);
    expect(() => store.set(name, "k")).toThrow("invalid API key environment variable name");
  }
  expect(() => store.set("OK_KEY", "   ")).toThrow("API key is required");
  expect(store.env()).toEqual({});
});

test("SessionKeyStore rejects whitespace, control characters and non-ASCII keys", () => {
  const store = new SessionKeyStore({});
  for (const bad of [
    "has space",
    "line\nbreak",
    "tab\tkey",
    "control\x1b[31m",
    "delete\x7fkey",
    "ключ",
  ]) {
    expect(() => store.set("OK_KEY", bad)).toThrow("API key must contain visible ASCII characters without spaces");
  }
  expect(store.env()).toEqual({});
});

test("SessionKeyStore gets, replaces and removes keys safely", () => {
  const base = { OPENAI_API_KEY: "env-key" };
  const store = new SessionKeyStore(base);
  expect(store.get("OPENAI_API_KEY")).toBeUndefined();
  store.set("OPENAI_API_KEY", "first-key");
  expect(store.get("OPENAI_API_KEY")).toBe("first-key");
  store.set("OPENAI_API_KEY", "second-key");
  expect(store.get("OPENAI_API_KEY")).toBe("second-key");
  expect(store.remove("OPENAI_API_KEY")).toBe("second-key");
  expect(store.get("OPENAI_API_KEY")).toBeUndefined();
  expect(store.remove("OPENAI_API_KEY")).toBeUndefined();
  expect(store.env().OPENAI_API_KEY).toBe("env-key");
  expect(store.remove("__proto__")).toBeUndefined();
});
