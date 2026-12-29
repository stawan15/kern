import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { addCustomProvider, loadCustomProviders, type ProviderChoice } from "../src/providers/index.ts";
import { displayWidth } from "../src/terminal/ansi.ts";
import {
  createCurrentProviderMenu,
  createSetupProviderMenu,
  ProviderMenu,
  type ProviderMenuKey,
} from "../src/terminal/provider-menu.ts";
import { createStyle } from "../src/terminal/style.ts";

const plain = createStyle(false);

const choices: ProviderChoice[] = [
  { name: "openai", protocol: "openai", defaultModel: "gpt", available: true, custom: false, apiKeyEnv: "OPENAI_API_KEY" },
  {
    name: "anthropic",
    protocol: "anthropic",
    defaultModel: "claude",
    available: false,
    custom: false,
    apiKeyEnv: "ANTHROPIC_API_KEY",
  },
  { name: "acme", protocol: "openai", defaultModel: "acme-1", available: true, custom: true, apiKeyEnv: "ACME_API_KEY" },
  {
    name: "old-current",
    protocol: "openai",
    defaultModel: "old-model",
    available: false,
    custom: true,
    apiKeyEnv: "OLD_CURRENT_API_KEY",
  },
];

function send(menu: ProviderMenu, keys: Array<ProviderMenuKey | string>) {
  let result = null;
  for (const key of keys) {
    result = menu.handleKey(
      typeof key === "string" ? { name: key } : key,
      choices,
      "old-current",
    );
  }
  return result;
}

test("ProviderMenu lists built-in providers with availability and switches or opens add form", () => {
  const menu = new ProviderMenu();
  const panel = menu.renderPanel(60, plain, choices, "old-current");
  const text = panel.lines.join("\n");
  expect(text).toContain("Providers");
  expect(text).toContain("+ Add provider");
  expect(text).toContain("openai");
  expect(text).toContain("anthropic");
  expect(text).toContain("acme");
  expect(text).toContain("old-current *");
  expect(text).not.toContain("gpt");
  expect(text).not.toContain("claude");
  expect(text).not.toContain("acme-1");
  expect(text).not.toContain("old-model");
  expect(text).not.toContain("(enter API key)");
  expect(text).not.toContain("┌");
  expect(text).not.toContain("│");
  expect(panel.focus).toBe(1);
  expect(panel.lines[panel.focus]).toContain("> openai");

  expect(send(menu, ["down"])).toBeNull();
  expect(menu.selected).toBe(1);
  expect(send(menu, ["down"])).toBeNull();
  expect(menu.selected).toBe(2);
  expect(send(menu, ["enter"])).toEqual({ action: "switch", name: "acme" });

  expect(send(menu, ["end"])).toBeNull();
  expect(menu.selected).toBe(choices.length);
  expect(send(menu, ["home"])).toBeNull();
  expect(menu.selected).toBe(0);

  expect(menu.handleKey({ name: "esc" }, choices, "old-current")).toEqual({ action: "close" });
  expect(menu.handleKey({ name: "ctrl-c" }, choices, "old-current")).toEqual({ action: "close" });

  expect(menu.handleKey({ name: "up" }, choices, "old-current")).toBeNull();
  expect(menu.selected).toBe(choices.length);
  expect(send(menu, ["enter"])).toBeNull();
  expect(menu.mode).toBe("form");
  expect(menu.field).toBe(0);

  expect(send(menu, ["esc"])).toBeNull();
  expect(menu.mode).toBe("list");

  expect(menu.selectProvider(" openai ", choices, "old-current")).toBe(true);
  expect(menu.selected).toBe(0);
  expect(menu.selectProvider("missing", choices, "old-current")).toBe(false);

});

test("createSetupProviderMenu honors preferred provider and falls back to a key-based provider", () => {
  const defaultPanel = createSetupProviderMenu(choices, "").renderPanel(60, plain, choices, "");
  expect(defaultPanel.lines[defaultPanel.focus]).toContain("> openai");

  const preferredPanel = createSetupProviderMenu(choices, "", "anthropic").renderPanel(
    60,
    plain,
    choices,
    "",
  );
  expect(preferredPanel.lines[preferredPanel.focus]).toContain("> anthropic");

  const fallbackPanel = createSetupProviderMenu(choices, "", "missing").renderPanel(
    60,
    plain,
    choices,
    "",
  );
  // anthropic is the first unconfigured provider with apiKeyEnv and no base-url requirement
  expect(fallbackPanel.lines[fallbackPanel.focus]).toContain("> anthropic");

  const obscureChoices: ProviderChoice[] = [
    { name: "needs-url", protocol: "openai", defaultModel: "m", available: false, custom: true, needsBaseUrl: true },
    { name: "keyed", protocol: "openai", defaultModel: "m2", available: false, custom: true, apiKeyEnv: "KEY" },
  ];
  const obscurePanel = createSetupProviderMenu(obscureChoices, "", "unknown").renderPanel(
    60,
    plain,
    obscureChoices,
    "",
  );
  expect(obscurePanel.lines[obscurePanel.focus]).toContain("> keyed");
});

test("provider list mutes unconfigured rows and keeps selection styling", () => {
  const colored = createStyle(true);
  const menu = new ProviderMenu();
  menu.selectProvider("anthropic", choices, "old-current");
  const panel = menu.renderPanel(60, colored, choices, "old-current");
  const openai = panel.lines.find((line) => line.includes("openai")) ?? "";
  const anthropic = panel.lines.find((line) => line.includes("anthropic")) ?? "";
  expect(openai).not.toContain("\x1b[");
  expect(openai).toContain("openai");
  expect(anthropic).toContain("\x1b[1m");
  expect(anthropic).toContain("\x1b[94m");
  expect(anthropic).toContain("> anthropic");

  const unconfigured = new ProviderMenu()
    .renderPanel(60, colored, choices, "old-current")
    .lines.find((line) => line.includes("anthropic")) ?? "";
  expect(unconfigured).toContain("\x1b[2m");
  expect(unconfigured).toContain("anthropic");
});

test("provider list truncates long names while keeping the current marker", () => {
  const longChoices: ProviderChoice[] = [
    {
      name: "very-long-provider-name-that-overflows",
      protocol: "openai",
      defaultModel: "some-model",
      available: true,
      custom: true,
    },
  ];
  for (const width of [10, 12, 14, 20]) {
    const panel = new ProviderMenu().renderPanel(width, plain, longChoices, longChoices[0]!.name);
    for (const line of panel.lines) expect(displayWidth(line)).toBeLessThanOrEqual(width);
    expect(panel.lines.join("\n")).toContain("*");
    expect(panel.lines.join("\n")).not.toContain("some-model");
  }
});

test("ProviderMenu prompts for a session-only API key and connects on Enter", () => {
  const menu = new ProviderMenu();
  expect(menu.selectProvider("anthropic", choices, "old-current")).toBe(true);
  expect(send(menu, ["enter"])).toBeNull();
  expect(menu.mode).toBe("key");
  expect(menu.pendingProvider?.name).toBe("anthropic");
  expect(menu.keyInput).toBe("");

  const panel = menu.renderPanel(60, plain, choices, "old-current");
  const text = panel.lines.join("\n");
  expect(text).toContain("Connect provider");
  expect(text).toContain("anthropic");
  expect(text).toContain("ANTHROPIC_API_KEY");
  expect(text).toContain("API key");
  expect(text).toContain("(default: claude)");
  expect(text).toContain("memory for this session only");
  expect(panel.lines[panel.focus]).toContain("API key");
  for (const line of panel.lines) expect(displayWidth(line)).toBeLessThanOrEqual(60);
  expect(menu.hint()).toContain("memory only");

  expect(send(menu, ["enter"])).toBeNull();
  expect(menu.error).toBe("API key is required");

  send(menu, [{ name: "text", text: "sk-" }, { name: "paste", text: "ant secret\n" }]);
  expect(menu.keyInput).toBe("sk-antsecret");
  expect(menu.error).toBeUndefined();
  const masked = menu.renderPanel(60, plain, choices, "old-current").lines.join("\n");
  expect(masked).not.toContain("sk-antsecret");
  expect(masked).toContain("••••••••");
  send(menu, ["backspace"]);
  expect(menu.keyInput).toBe("sk-antsecre");
  send(menu, ["ctrl-u"]);
  expect(menu.keyInput).toBe("");

  send(menu, [{ name: "text", text: "sk-ant-test-key" }]);
  const action = send(menu, ["enter"]);
  expect(action).toEqual({
    action: "connect",
    name: "anthropic",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    apiKey: "sk-ant-test-key",
  });
  expect(menu.mode).toBe("key");
  expect(send(menu, ["esc"])).toBeNull();
  expect(menu.mode).toBe("list");
  expect(menu.pendingProvider).toBeUndefined();
  expect(menu.keyInput).toBe("");

  const needsBase: ProviderChoice[] = [
    {
      name: "custom",
      protocol: "openai",
      defaultModel: "",
      available: false,
      custom: false,
      apiKeyEnv: "KERN_API_KEY",
      needsBaseUrl: true,
    },
    { name: "noenv", protocol: "openai", defaultModel: "m", available: false, custom: true },
  ];
  const noBase = new ProviderMenu();
  expect(noBase.selectProvider("custom", needsBase, "custom")).toBe(true);
  expect(noBase.handleKey({ name: "enter" }, needsBase, "custom")).toBeNull();
  expect(noBase.mode).toBe("list");
  expect(noBase.error).toContain("--base-url");
  expect(noBase.selectProvider("noenv", needsBase, "custom")).toBe(true);
  expect(noBase.handleKey({ name: "enter" }, needsBase, "custom")).toBeNull();
  expect(noBase.mode).toBe("list");
  expect(noBase.error).toContain("not configured");
});

test("ProviderMenu accepts a model override and bounds key input", () => {
  const customChoices: ProviderChoice[] = [
    {
      name: "acme",
      protocol: "openai",
      defaultModel: "",
      available: false,
      custom: true,
      apiKeyEnv: "ACME_KEY",
    },
  ];
  const menu = new ProviderMenu();
  expect(menu.selectProvider("acme", customChoices, "openai")).toBe(true);
  expect(menu.handleKey({ name: "enter" }, customChoices, "openai")).toBeNull();
  expect(menu.mode).toBe("key");
  expect(menu.keyField).toBe(0);
  const initialPanel = menu.renderPanel(60, plain, customChoices, "openai");
  expect(initialPanel.lines.join("\n")).toContain("(optional)");
  expect(initialPanel.lines[initialPanel.focus]).toContain("API key");

  expect(menu.handleKey({ name: "text", text: "sk-acme-secret" }, customChoices, "openai")).toBeNull();
  expect(menu.handleKey({ name: "tab" }, customChoices, "openai")).toBeNull();
  expect(menu.keyField).toBe(1);
  const modelPanel = menu.renderPanel(60, plain, customChoices, "openai");
  expect(modelPanel.lines[modelPanel.focus]).toContain("Model");
  menu.handleKey({ name: "text", text: "acme-model " }, customChoices, "openai");
  expect(menu.keyModel).toBe("acme-model ");
  expect(menu.handleKey({ name: "backspace" }, customChoices, "openai")).toBeNull();
  expect(menu.keyModel).toBe("acme-model");
  const action = menu.handleKey({ name: "enter" }, customChoices, "openai");
  expect(action).toEqual({
    action: "connect",
    name: "acme",
    apiKeyEnv: "ACME_KEY",
    apiKey: "sk-acme-secret",
    model: "acme-model",
  });
  expect(menu.handleKey({ name: "ctrl-u" }, customChoices, "openai")).toBeNull();
  expect(menu.keyModel).toBe("");
  expect(menu.handleKey({ name: "up" }, customChoices, "openai")).toBeNull();
  expect(menu.keyField).toBe(0);
  expect(menu.handleKey({ name: "ctrl-u" }, customChoices, "openai")).toBeNull();
  expect(menu.keyInput).toBe("");

  menu.handleKey(
    { name: "paste", text: `\x1b[31m ${"k".repeat(600)}\n` },
    customChoices,
    "openai",
  );
  expect(menu.keyInput.length).toBe(512);
  expect(menu.keyInput).toBe("k".repeat(512));
  menu.handleKey({ name: "esc" }, customChoices, "openai");
  expect(menu.mode).toBe("list");
  expect(menu.keyInput).toBe("");
  expect(menu.keyModel).toBe("");
  expect(menu.keyField).toBe(0);

  const availableNoModel: ProviderChoice[] = [
    {
      name: "keyed",
      protocol: "openai",
      defaultModel: "",
      available: true,
      custom: true,
      apiKeyEnv: "KEYED_API_KEY",
    },
  ];
  const modelOnly = new ProviderMenu();
  expect(modelOnly.selectProvider("keyed", availableNoModel, "openai")).toBe(true);
  expect(modelOnly.handleKey({ name: "enter" }, availableNoModel, "openai")).toBeNull();
  expect(modelOnly.mode).toBe("key");
  expect(modelOnly.keyField).toBe(1);
  expect(modelOnly.hint()).toContain("type model");
  expect(modelOnly.hint()).not.toContain("memory only");
  const modelOnlyPanel = modelOnly.renderPanel(60, plain, availableNoModel, "openai");
  const modelOnlyText = modelOnlyPanel.lines.join("\n");
  expect(modelOnlyText).toContain("(not required)");
  expect(modelOnlyText).toContain("(optional)");
  expect(modelOnlyPanel.lines[modelOnlyPanel.focus]).toContain("Model");
  expect(modelOnly.handleKey({ name: "tab" }, availableNoModel, "openai")).toBeNull();
  expect(modelOnly.keyField).toBe(1);
  modelOnly.handleKey({ name: "text", text: "typed-model" }, availableNoModel, "openai");
  expect(modelOnly.handleKey({ name: "enter" }, availableNoModel, "openai")).toEqual({
    action: "switch",
    name: "keyed",
    model: "typed-model",
  });
  const modelOnlyDefault = new ProviderMenu();
  expect(modelOnlyDefault.selectProvider("keyed", availableNoModel, "openai")).toBe(true);
  expect(modelOnlyDefault.handleKey({ name: "enter" }, availableNoModel, "openai")).toBeNull();
  expect(modelOnlyDefault.handleKey({ name: "enter" }, availableNoModel, "openai")).toEqual({
    action: "switch",
    name: "keyed",
  });
});

test("ProviderMenu form edits fields, toggles selects, validates and saves", async () => {
  const menu = new ProviderMenu("form");
  expect(send(menu, ["enter"])).toBeNull();
  expect(menu.field).toBe(1);
  expect(send(menu, ["enter"])).toBeNull();
  expect(menu.form.protocol).toBe("anthropic");
  expect(send(menu, ["left"])).toBeNull();
  expect(menu.form.protocol).toBe("openai");

  expect(send(menu, ["up"])).toBeNull();
  expect(menu.field).toBe(0);
  send(menu, [{ name: "text", text: "acmex" }, "backspace", { name: "text", text: "x" }, "ctrl-u"]);
  expect(menu.form.name).toBe("");
  send(menu, [{ name: "text", text: "acme" }, "down", "down"]);
  expect(menu.field).toBe(2);
  send(menu, [{ name: "text", text: "https://api.acme.test/v1" }, "down"]);
  expect(menu.field).toBe(3);
  send(menu, [{ name: "text", text: "ACME_KEY" }, "down"]);
  expect(menu.field).toBe(4);
  send(menu, [{ name: "paste", text: "acme-1" }, "down", "down"]);
  expect(menu.field).toBe(6);
  expect(send(menu, ["enter"])).toBeNull();
  expect(menu.form.effort).toBe("none");
  send(menu, ["down"]);
  expect(menu.field).toBe(7);
  const action = send(menu, ["enter"]);
  expect(action).toEqual({
    action: "save",
    name: "acme",
    def: {
      protocol: "openai",
      baseUrl: "https://api.acme.test/v1",
      apiKeyEnv: "ACME_KEY",
      defaultModel: "acme-1",
      effort: "none",
    },
  });

  // Round-trip through providers.json.
  if (action?.action === "save") {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kern-menu-save-"));
    try {
      addCustomProvider(dir, action.name, action.def);
      expect(loadCustomProviders(dir).acme).toEqual(action.def);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  const invalid = new ProviderMenu("form");
  invalid.field = 7;
  expect(send(invalid, ["enter"])).toBeNull();
  expect(invalid.error).toBe("name is required");
  invalid.field = 0;
  send(invalid, [{ name: "text", text: "bad name" }]);
  invalid.field = 7;
  expect(send(invalid, ["enter"])).toBeNull();
  expect(invalid.error).toContain("name must start");
  invalid.field = 0;
  send(invalid, ["ctrl-u", { name: "text", text: "good" }]);
  expect(invalid.form.name).toBe("good");
  invalid.field = 7;
  expect(send(invalid, ["enter"])).toBeNull();
  expect(invalid.error).toBe("base URL is required");
  invalid.field = 2;
  send(invalid, [{ name: "text", text: "ftp://nope" }]);
  invalid.field = 7;
  expect(send(invalid, ["enter"])).toBeNull();
  expect(invalid.error).toBe("base URL must start with http:// or https://");
  invalid.field = 2;
  send(invalid, ["ctrl-u", { name: "text", text: "https://ok.test" }]);
  invalid.field = 3;
  send(invalid, ["ctrl-u", { name: "text", text: "__proto__" }]);
  invalid.field = 7;
  expect(send(invalid, ["enter"])).toBeNull();
  expect(invalid.error).toContain("API key env must be a valid");
  invalid.field = 8;
  expect(send(invalid, ["enter"])).toBeNull();
  expect(invalid.mode).toBe("list");

  menu.setError("line1\nline2");
  expect(menu.error).toBe("line1 line2");
  expect(menu.handleKey({ name: "ctrl-c" }, choices, "old-current")).toEqual({ action: "close" });

  const reserved = new ProviderMenu("form");
  reserved.form.name = "add";
  reserved.form.baseUrl = "https://api.test/v1";
  reserved.field = 7;
  expect(send(reserved, ["enter"])).toBeNull();
  expect(reserved.error).toContain("reserved");
  for (const [baseUrl, expected] of [
    ["https://", "valid http:// or https:// URL"],
    ["https://host with space/v1", "valid http:// or https:// URL"],
    ["https://user:menu-secret@host/v1", "must not include credentials"],
  ] as const) {
    const invalidUrl = new ProviderMenu("form");
    invalidUrl.form.name = "okname";
    invalidUrl.form.baseUrl = baseUrl;
    invalidUrl.field = 7;
    expect(send(invalidUrl, ["enter"])).toBeNull();
    expect(invalidUrl.error).toContain(expected);
    expect(invalidUrl.error).not.toContain("menu-secret");
  }
});

test("ProviderMenu fetches models on request and lets the user pick one", () => {
  const menu = new ProviderMenu("form");
  menu.field = 7;
  expect(send(menu, ["enter"])).toBeNull();
  expect(menu.error).toBe("name is required");
  menu.form.name = "acme";
  menu.form.baseUrl = "https://api.acme.test/v1";
  menu.form.apiKeyEnv = "ACME_KEY";
  menu.field = 5;
  expect(menu.modelLoading).toBe(false);
  const action = send(menu, ["enter"]);
  expect(action).toEqual({
    action: "fetch-models",
    request: {
      name: "acme",
      protocol: "openai",
      baseUrl: "https://api.acme.test/v1",
      apiKeyEnv: "ACME_KEY",
    },
  });
  expect(menu.modelLoading).toBe(true);
  expect(menu.hint()).toContain("fetching models");
  const loadingPanel = menu.renderPanel(60, plain, choices, "openai");
  expect(loadingPanel.lines.join("\n")).toContain("fetching...");
  expect(menu.handleKey({ name: "down" }, choices, "openai")).toBeNull();
  expect(menu.field).toBe(5);

  menu.setModelError("model list rejected the API key (401)");
  expect(menu.modelLoading).toBe(false);
  expect(menu.mode).toBe("form");
  expect(menu.error).toContain("401");
  const errorPanel = menu.renderPanel(60, plain, choices, "openai");
  expect(errorPanel.errorLine).toBeDefined();
  expect(errorPanel.lines[errorPanel.errorLine!]).toContain("401");

  menu.form.defaultModel = "model-b";
  menu.beginModelFetch();
  menu.setModels(["model-a", "model-b", "model-c"], 250, true);
  expect(menu.mode).toBe("models");
  expect(menu.modelLoading).toBe(false);
  expect(menu.modelSelected).toBe(1);
  expect(menu.hint()).toContain("enter choose");
  const pickerPanel = menu.renderPanel(60, plain, choices, "openai");
  const pickerText = pickerPanel.lines.join("\n");
  expect(pickerText).toContain("Select model");
  expect(pickerText).toContain("showing 3 of 250 models");
  expect(pickerText).toContain("> model-b");
  expect(menu.hint()).toContain("showing 3 of 250 models");
  expect(pickerPanel.lines[pickerPanel.focus]).toContain("model-b");
  expect(pickerPanel.lines[0]).toContain("Select model");
  for (const line of pickerPanel.lines) expect(displayWidth(line)).toBeLessThanOrEqual(60);

  expect(send(menu, ["home"])).toBeNull();
  expect(menu.modelSelected).toBe(0);
  expect(send(menu, ["up"])).toBeNull();
  expect(menu.modelSelected).toBe(2);
  expect(send(menu, ["down"])).toBeNull();
  expect(menu.modelSelected).toBe(0);
  expect(send(menu, ["end"])).toBeNull();
  expect(menu.modelSelected).toBe(2);
  expect(send(menu, ["enter"])).toBeNull();
  expect(menu.mode).toBe("form");
  expect(menu.field).toBe(4);
  expect(menu.form.defaultModel).toBe("model-c");

  menu.setModels(["m1", "m2"], 2, false);
  expect(menu.hint()).toContain("2 models");
  expect(send(menu, ["esc"])).toBeNull();
  expect(menu.mode).toBe("form");
  expect(menu.form.defaultModel).toBe("model-c");
  menu.beginModelFetch();
  menu.cancelModelFetch();
  expect(menu.modelLoading).toBe(false);

  const builtin = new ProviderMenu("form");
  builtin.form.name = "openai";
  builtin.form.baseUrl = "https://api.test/v1";
  builtin.field = 5;
  expect(send(builtin, ["enter"])).toBeNull();
  expect(builtin.error).toContain("built-in provider");
  expect(builtin.modelLoading).toBe(false);

  const badFetch = new ProviderMenu("form");
  badFetch.form.name = "good";
  badFetch.form.baseUrl = "https://";
  badFetch.field = 5;
  expect(send(badFetch, ["enter"])).toBeNull();
  expect(badFetch.error).toContain("base URL must be a valid");
  expect(badFetch.modelLoading).toBe(false);
  badFetch.form.baseUrl = "https://ok.test/v1";
  badFetch.form.apiKeyEnv = "__proto__";
  expect(send(badFetch, ["enter"])).toBeNull();
  expect(badFetch.error).toContain("API key env must be a valid");
  expect(badFetch.modelLoading).toBe(false);
});

test("ProviderMenu picker lists active-provider models and returns the chosen model", () => {
  const menu = new ProviderMenu("picker", {
    currentModel: "deepseek-v4.1-flash",
    providerName: "opencode-go",
  });
  expect(menu.mode).toBe("picker");
  expect(menu.modelLoading).toBe(true);
  expect(menu.hint()).toContain("fetching models");
  expect(menu.hint()).toContain("* deepseek-v4.1-flash");
  const loadingPanel = menu.renderPanel(70, plain, choices, "opencode-go");
  const loadingText = loadingPanel.lines.join("\n");
  expect(loadingText).toContain("Models · opencode-go");
  expect(loadingText).toContain("current: deepseek-v4.1-flash");
  expect(loadingText).toContain("fetching models...");
  expect(menu.handleKey({ name: "down" }, choices, "opencode-go")).toBeNull();

  menu.setPickerModels(["deepseek-v4.1-flash", "kimi-k3", "qwen3.8-max"], 32, true);
  expect(menu.mode).toBe("picker");
  expect(menu.modelLoading).toBe(false);
  expect(menu.modelSelected).toBe(0);
  expect(menu.hint()).toContain("3/32");
  expect(menu.hint()).toContain("* deepseek-v4.1-flash");
  const panel = menu.renderPanel(70, plain, choices, "opencode-go");
  const text = panel.lines.join("\n");
  expect(text).toContain("> deepseek-v4.1-flash *");
  expect(text).toContain("kimi-k3");
  expect(text).toContain("qwen3.8-max");
  expect(panel.lines[panel.focus]).toContain("deepseek-v4.1-flash");
  for (const line of panel.lines) expect(displayWidth(line)).toBeLessThanOrEqual(70);

  expect(menu.handleKey({ name: "down" }, choices, "opencode-go")).toBeNull();
  expect(menu.modelSelected).toBe(1);
  expect(menu.handleKey({ name: "end" }, choices, "opencode-go")).toBeNull();
  expect(menu.modelSelected).toBe(2);
  expect(menu.handleKey({ name: "enter" }, choices, "opencode-go")).toEqual({
    action: "set-model",
    model: "qwen3.8-max",
  });
  expect(menu.mode).toBe("picker");
  expect(menu.handleKey({ name: "home" }, choices, "opencode-go")).toBeNull();
  expect(menu.modelSelected).toBe(0);
  expect(menu.handleKey({ name: "up" }, choices, "opencode-go")).toBeNull();
  expect(menu.modelSelected).toBe(2);
  expect(menu.handleKey({ name: "esc" }, choices, "opencode-go")).toEqual({ action: "close" });

  const failed = new ProviderMenu("picker", {
    currentModel: "deepseek-v4.1-flash",
    providerName: "opencode-go",
  });
  failed.setModelError("model list endpoint not found (404)");
  expect(failed.mode).toBe("picker");
  expect(failed.modelLoading).toBe(false);
  expect(failed.hint()).toContain("esc close");
  const errorPanel = failed.renderPanel(60, plain, choices, "opencode-go");
  expect(errorPanel.errorLine).toBeDefined();
  expect(errorPanel.lines[errorPanel.errorLine!]).toContain("404");
  expect(failed.handleKey({ name: "enter" }, choices, "opencode-go")).toBeNull();
  expect(failed.handleKey({ name: "esc" }, choices, "opencode-go")).toEqual({ action: "close" });
});

test("ProviderMenu picker supports metadata, filtering, refresh and save-default", () => {
  const menu = new ProviderMenu("picker", {
    currentModel: "deepseek-v4.1-flash",
    providerName: "opencode-go",
  });
  const metadata = {
    "deepseek-v4.1-flash": {
      name: "DeepSeek V4.1 Flash",
      contextLimit: 1000000,
      inputPrice: 0.15,
      outputPrice: 0.6,
    },
    "kimi-k3": { name: "Kimi K3", contextLimit: 1048576, inputPrice: 3, outputPrice: 15 },
  };
  menu.setPickerModels(["deepseek-v4.1-flash", "kimi-k3"], 32, true, metadata);
  const panel = menu.renderPanel(76, plain, choices, "opencode-go");
  const text = panel.lines.join("\n");
  expect(text).toContain("filter: (type to filter)");
  expect(text).toContain("DeepSeek V4.1 Flash · 1M ctx · $0.15/$0.6");
  expect(text).toContain("Kimi K3 · 1M ctx · $3/$15");
  expect(menu.hint()).toContain("S save");
  expect(menu.hint()).toContain("r refresh");
  expect(menu.hint()).toContain("2/32");

  expect(menu.handleKey({ name: "text", text: "S" }, choices, "opencode-go")).toEqual({
    action: "set-model",
    model: "deepseek-v4.1-flash",
    saveDefault: true,
  });
  expect(menu.handleKey({ name: "text", text: "r" }, choices, "opencode-go")).toEqual({
    action: "refresh-models",
  });

  expect(menu.handleKey({ name: "text", text: "kimi" }, choices, "opencode-go")).toBeNull();
  expect(menu.modelQuery).toBe("kimi");
  expect(menu.hint()).toContain("1/2");
  const filtered = menu.renderPanel(76, plain, choices, "opencode-go").lines.join("\n");
  expect(filtered).toContain("kimi-k3");
  expect(filtered).not.toContain("DeepSeek V4.1 Flash · 1M ctx");
  // Typing r while filtering edits the query rather than refreshing.
  expect(menu.handleKey({ name: "text", text: "r" }, choices, "opencode-go")).toBeNull();
  expect(menu.modelQuery).toBe("kimir");
  expect(menu.renderPanel(76, plain, choices, "opencode-go").lines.join("\n")).toContain(
    "(no matches)",
  );
  expect(menu.handleKey({ name: "enter" }, choices, "opencode-go")).toBeNull();
  expect(menu.handleKey({ name: "backspace" }, choices, "opencode-go")).toBeNull();
  expect(menu.modelQuery).toBe("kimi");
  expect(menu.handleKey({ name: "enter" }, choices, "opencode-go")).toEqual({
    action: "set-model",
    model: "kimi-k3",
  });
  expect(menu.handleKey({ name: "esc" }, choices, "opencode-go")).toBeNull();
  expect(menu.modelQuery).toBe("");
  expect(menu.modelSelected).toBe(0);
  expect(menu.handleKey({ name: "ctrl-u" }, choices, "opencode-go")).toBeNull();
  expect(menu.handleKey({ name: "esc" }, choices, "opencode-go")).toEqual({ action: "close" });

  const withError = new ProviderMenu("picker", {
    currentModel: "deepseek-v4.1-flash",
    providerName: "opencode-go",
  });
  withError.setPickerModels(["deepseek-v4.1-flash", "kimi-k3"], 2, false, metadata);
  withError.setModelError("network down");
  expect(withError.hint()).toContain("esc close · R retry");
  withError.handleKey({ name: "text", text: "kimi" }, choices, "opencode-go");
  expect(withError.hint()).toContain("esc clear · R retry");
});

test("ProviderMenu list K opens the key prompt for available providers", () => {
  const menu = new ProviderMenu();
  expect(menu.selectProvider("openai", choices, "old-current")).toBe(true);
  expect(menu.handleKey({ name: "text", text: "K" }, choices, "old-current")).toBeNull();
  expect(menu.mode).toBe("key");
  expect(menu.pendingProvider?.name).toBe("openai");
  expect(menu.pendingProvider?.available).toBe(false);
  expect(menu.keyField).toBe(0);
  const text = menu.renderPanel(60, plain, choices, "old-current").lines.join("\n");
  expect(text).toContain("Connect provider");
  expect(text).toContain("(default: gpt)");
  menu.handleKey({ name: "text", text: "sk-replacement" }, choices, "old-current");
  expect(menu.handleKey({ name: "enter" }, choices, "old-current")).toEqual({
    action: "connect",
    name: "openai",
    apiKeyEnv: "OPENAI_API_KEY",
    apiKey: "sk-replacement",
  });

  const keyless: ProviderChoice[] = [
    { name: "local", protocol: "openai", defaultModel: "m", available: true, custom: false },
  ];
  const keylessMenu = new ProviderMenu();
  expect(keylessMenu.selectProvider("local", keyless, "openai")).toBe(true);
  expect(keylessMenu.handleKey({ name: "text", text: "K" }, keyless, "openai")).toBeNull();
  expect(keylessMenu.mode).toBe("list");
  expect(keylessMenu.error).toContain("does not use an API key");
});

test("ProviderMenu panel rendering stays within narrow widths and shows errors/focus", () => {
  const menu = new ProviderMenu();
  menu.setError("provider already exists");
  for (const width of [10, 20, 40, 80]) {
    const panel = menu.renderPanel(width, plain, choices, "old-current");
    for (const line of panel.lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(width);
    }
    expect(panel.focus).toBeGreaterThan(0);
    expect(panel.focus).toBeLessThan(panel.lines.length);
    expect(panel.hint).toContain("up/down");
  }

  const form = new ProviderMenu("form");
  form.setError("base URL is required");
  const panel = form.renderPanel(40, plain, choices, "openai");
  const text = panel.lines.join("\n");
  expect(text).toContain("Add provider");
  expect(text).toContain("Protocol");
  expect(text).toContain("Base URL");
  expect(text).toContain("API key env");
  expect(text).toContain("Default model");
  expect(text).toContain("Fetch models");
  expect(text).toContain("Effort");
  expect(text).toContain("Save");
  expect(text).toContain("Cancel");
  expect(text).toContain("base URL is required");
  expect(panel.errorLine).toBeDefined();
  expect(panel.lines[panel.errorLine!]).toContain("base URL is required");
  expect(panel.lines[panel.focus]).toContain("Name");
  expect(panel.hint).toContain("tab/up/down");
  for (const line of panel.lines) expect(displayWidth(line)).toBeLessThanOrEqual(40);

  const dirtyChoices: ProviderChoice[] = [
    {
      name: "weird",
      protocol: "openai",
      defaultModel: "m\t\u001b[31mbad",
      available: true,
      custom: true,
    },
  ];
  const dirtyPanel = new ProviderMenu().renderPanel(40, plain, dirtyChoices, "weird");
  expect(dirtyPanel.lines.join("\n")).not.toContain("\t");
  expect(dirtyPanel.lines.join("\n")).not.toContain("\x1b");
  for (const line of dirtyPanel.lines) expect(displayWidth(line)).toBeLessThanOrEqual(40);
  const dirtyError = new ProviderMenu();
  dirtyError.setError("bad\tmessage\nnext");
  expect(dirtyError.error).toBe("bad message next");
});

test("provider menu preselects the current provider and filters by typed query", () => {
  const current = createCurrentProviderMenu(choices, "old-current");
  const panel = current.renderPanel(60, plain, choices, "old-current");
  expect(panel.lines[panel.focus]).toContain("> old-current *");

  const menu = createCurrentProviderMenu(choices, "old-current");
  expect(menu.handleKey({ name: "text", text: "ac" }, choices, "old-current")).toBeNull();
  expect(menu.listQuery).toBe("ac");
  expect(menu.selected).toBe(0);
  const filtered = menu.renderPanel(60, plain, choices, "old-current");
  const text = filtered.lines.join("\n");
  expect(text).toContain("filter: ac");
  expect(text).toContain("acme");
  expect(text).not.toContain("anthropic");
  expect(text).not.toContain("old-current");
  expect(text).toContain("+ Add provider");
  expect(menu.handleKey({ name: "enter" }, choices, "old-current")).toEqual({
    action: "switch",
    name: "acme",
  });

  expect(menu.handleKey({ name: "backspace" }, choices, "old-current")).toBeNull();
  expect(menu.listQuery).toBe("a");
  expect(menu.handleKey({ name: "ctrl-u" }, choices, "old-current")).toBeNull();
  expect(menu.listQuery).toBe("");
  expect(menu.selected).toBe(0);

  menu.handleKey({ name: "text", text: "old" }, choices, "old-current");
  expect(menu.listQuery).toBe("old");
  expect(menu.handleKey({ name: "esc" }, choices, "old-current")).toBeNull();
  expect(menu.listQuery).toBe("");
  expect(menu.handleKey({ name: "esc" }, choices, "old-current")).toEqual({ action: "close" });

  // Lowercase k filters instead of opening the key prompt, even one key at a time.
  expect(menu.handleKey({ name: "text", text: "k" }, choices, "old-current")).toBeNull();
  expect(menu.mode).toBe("list");
  expect(menu.listQuery).toBe("k");
  expect(menu.handleKey({ name: "esc" }, choices, "old-current")).toBeNull();
  expect(menu.handleKey({ name: "text", text: "K" }, choices, "old-current")).toBeNull();
  expect(menu.mode).toBe("key");
});
