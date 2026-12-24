import { expect, test } from "bun:test";
import path from "node:path";
import { parseArgs, ArgsError } from "../src/args.ts";
import { buildRuntimeConfig } from "../src/config.ts";

test("parseArgs defaults and flags", () => {
  expect(parseArgs([])).toMatchObject({ mode: "auto", continueSession: false, noSession: false, noTui: false });
  expect(parseArgs(["--no-tui"]).noTui).toBe(true);
  expect(() => parseArgs(["--no-tui=1"])).toThrow(ArgsError);
  expect(parseArgs(["--provider=openai", "--model", "m", "--mode", "plan", "-p", "hello", "--max-steps=5"])).toMatchObject({
    provider: "openai",
    model: "m",
    mode: "plan",
    print: "hello",
    maxSteps: 5,
  });
  expect(parseArgs(["--no-session"]).noSession).toBe(true);
  expect(parseArgs(["-c"]).continueSession).toBe(true);
  expect(() => parseArgs(["-c", "--no-session"])).toThrow(ArgsError);
  expect(() => parseArgs(["--unknown"])).toThrow(ArgsError);
  expect(() => parseArgs(["--mode", "fast"])).toThrow(ArgsError);
  expect(() => parseArgs(["--continue", "--session", "x"])).toThrow(ArgsError);
  expect(() => parseArgs(["-p"])).toThrow(ArgsError);
});

test("buildRuntimeConfig resolves provider, cwd and env", () => {
  const cfg = buildRuntimeConfig(
    parseArgs(["--provider", "openai", "--model", "m1"]),
    { OPENAI_API_KEY: "sk-test", KERN_CONFIG_DIR: "/tmp/kern-cfg" },
    "/tmp/workspace",
  );
  expect(cfg.provider).toMatchObject({
    name: "openai",
    protocol: "openai",
    model: "m1",
    apiKey: "sk-test",
  });
  expect(cfg.cwd).toBe(path.resolve("/tmp/workspace"));
  expect(cfg.configDir).toBe("/tmp/kern-cfg");
});

test("buildRuntimeConfig validates conflicting session flags", () => {
  expect(() =>
    buildRuntimeConfig(parseArgs(["--session", "abc", "--no-session"]), { OPENAI_API_KEY: "k" }, "/tmp"),
  ).toThrow();
});
