import {
  isBuiltInProviderName,
  isValidEnvVarName,
  normalizeBaseUrl,
  type CustomProviderDef,
  type ProviderChoice,
} from "../providers/index.ts";
import type { ModelFetchRequest, ModelMetadata } from "../models.ts";
import { sanitizeTerminalText } from "../util/format.ts";
import { displayWidth, graphemes, truncateToWidth } from "./ansi.ts";
import type { Style } from "./style.ts";

export interface ProviderMenuKey {
  name: string;
  text?: string;
}

export type ProviderMenuAction =
  | { action: "close" }
  | { action: "switch"; name: string; model?: string }
  | { action: "save"; name: string; def: CustomProviderDef }
  | { action: "fetch-models"; request: ModelFetchRequest }
  | { action: "connect"; name: string; apiKeyEnv: string; apiKey: string; model?: string }
  | { action: "set-model"; model: string; saveDefault?: boolean }
  | { action: "refresh-models" }
  | null;

export interface ProviderMenuForm {
  name: string;
  protocol: "openai" | "anthropic";
  baseUrl: string;
  apiKeyEnv: string;
  defaultModel: string;
  effort: "default" | "none";
}

export interface ProviderMenuPanel {
  lines: string[];
  focus: number;
  hint: string;
  /** Index of the validation/error row inside `lines`, when present. */
  errorLine?: number;
}

const FIELDS = [
  "name",
  "protocol",
  "baseUrl",
  "apiKeyEnv",
  "defaultModel",
  "fetchModels",
  "effort",
  "save",
  "cancel",
] as const;
type FormField = (typeof FIELDS)[number];
const FIELD_LABELS = [
  "Name",
  "Protocol",
  "Base URL",
  "API key env",
  "Default model",
  "Fetch models",
  "Effort",
  "Save",
  "Cancel",
] as const;
const FIELD = {
  name: 0,
  protocol: 1,
  baseUrl: 2,
  apiKeyEnv: 3,
  defaultModel: 4,
  fetchModels: 5,
  effort: 6,
  save: 7,
  cancel: 8,
} as const;
const MAX_FIELD_GRAPHEMES = 300;
const MAX_KEY_GRAPHEMES = 512;

function emptyForm(): ProviderMenuForm {
  return {
    name: "",
    protocol: "openai",
    baseUrl: "",
    apiKeyEnv: "",
    defaultModel: "",
    effort: "default",
  };
}

export function formatModelContext(tokens: number): string {
  if (tokens >= 1_000_000) {
    const value = tokens / 1_000_000;
    return `${Number.isInteger(value) ? value : value.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    const value = tokens / 1_000;
    return `${Number.isInteger(value) ? value : value.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(tokens);
}

function formatModelPrice(value: number): string {
  return `$${Number.isInteger(value) ? value : value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}`;
}

export function formatModelDetails(meta: ModelMetadata | undefined): string {
  if (!meta) return "";
  const parts: string[] = [];
  if (meta.name) parts.push(meta.name);
  if (meta.contextLimit) parts.push(`${formatModelContext(meta.contextLimit)} ctx`);
  if (meta.inputPrice !== undefined || meta.outputPrice !== undefined) {
    const input = meta.inputPrice !== undefined ? formatModelPrice(meta.inputPrice) : "?";
    const output = meta.outputPrice !== undefined ? formatModelPrice(meta.outputPrice) : "?";
    parts.push(`${input}/${output}`);
  }
  return parts.join(" · ");
}

/** Creates the first-run provider list with the requested/default provider preselected. */
export function createSetupProviderMenu(
  choices: ProviderChoice[],
  currentProvider: string,
  preferredProvider?: string,
): ProviderMenu {
  const menu = new ProviderMenu("list");
  const preferred = (preferredProvider ?? "openai").trim() || "openai";
  if (!menu.selectProvider(preferred, choices, currentProvider)) {
    const fallback = choices.find(
      (choice) => !choice.available && choice.apiKeyEnv && !choice.needsBaseUrl,
    );
    if (fallback) menu.selectProvider(fallback.name, choices, currentProvider);
  }
  return menu;
}

/** Creates a provider list with the active provider selected when present. */
export function createCurrentProviderMenu(
  choices: ProviderChoice[],
  currentProvider: string,
): ProviderMenu {
  const menu = new ProviderMenu("list");
  menu.selectProvider(currentProvider, choices, currentProvider);
  return menu;
}

/**
 * Interactive TUI provider menu: lists configured providers, adds a provider
 * via a validated form, fetches a model list on explicit request, and connects
 * a provider with a session-only API key when none is configured.
 */
export class ProviderMenu {
  mode: "list" | "form" | "models" | "key" | "picker";
  selected = 0;
  field = 0;
  form: ProviderMenuForm = emptyForm();
  error?: string;
  pendingProvider?: ProviderChoice;
  keyInput = "";
  keyModel = "";
  keyField: 0 | 1 = 0;
  modelLoading = false;
  models: string[] = [];
  modelTotal = 0;
  modelTruncated = false;
  modelSelected = 0;
  currentModel = "";
  pickerProvider = "";
  modelMetadata: Record<string, ModelMetadata> = Object.create(null) as Record<string, ModelMetadata>;
  modelQuery = "";
  listQuery = "";

  constructor(
    mode: "list" | "form" | "picker" = "list",
    opts: { currentModel?: string; providerName?: string } = {},
  ) {
    this.mode = mode;
    this.currentModel = opts.currentModel ?? "";
    this.pickerProvider = opts.providerName ?? "";
    if (mode === "picker") this.modelLoading = true;
  }

  setError(message: string): void {
    this.error = sanitizeTerminalText(message).replace(/[\r\n\t]+/g, " ");
  }

  /** Moves the list cursor to a provider by name, if present. */
  selectProvider(name: string, choices: ProviderChoice[], currentProvider: string): boolean {
    const target = name.trim();
    this.listQuery = "";
    const items = this.listItems(choices, currentProvider);
    const index = items.findIndex((item) => item.kind === "provider" && item.choice.name === target);
    if (index < 0) return false;
    this.selected = index;
    return true;
  }

  beginModelFetch(): void {
    this.modelLoading = true;
    this.error = undefined;
  }

  cancelModelFetch(): void {
    this.modelLoading = false;
    this.error = undefined;
  }

  setModelError(message: string): void {
    this.modelLoading = false;
    this.setError(message);
  }

  private applyModels(models: string[], total: number, truncated: boolean): void {
    this.modelLoading = false;
    this.error = undefined;
    this.models = [...models];
    this.modelTotal = total;
    this.modelTruncated = truncated || total > models.length;
  }

  setModels(models: string[], total = models.length, truncated = false): void {
    this.applyModels(models, total, truncated);
    const current = models.indexOf(this.form.defaultModel);
    this.modelSelected = current >= 0 ? current : 0;
    this.mode = "models";
  }

  setPickerModels(
    models: string[],
    total = models.length,
    truncated = false,
    metadata: Record<string, ModelMetadata> = {},
  ): void {
    this.applyModels(models, total, truncated);
    const copy = Object.create(null) as Record<string, ModelMetadata>;
    for (const [id, meta] of Object.entries(metadata)) copy[id] = meta;
    this.modelMetadata = copy;
    this.modelQuery = "";
    const current = models.indexOf(this.currentModel);
    this.modelSelected = current >= 0 ? current : 0;
    this.mode = "picker";
  }

  private visibleModels(): string[] {
    if (this.mode !== "picker" || !this.modelQuery) return this.models;
    const needle = this.modelQuery.toLowerCase();
    return this.models.filter((model) => {
      const meta = Object.hasOwn(this.modelMetadata, model) ? this.modelMetadata[model] : undefined;
      return (
        model.toLowerCase().includes(needle) ||
        (meta?.name ? meta.name.toLowerCase().includes(needle) : false)
      );
    });
  }

  hint(): string {
    if (this.mode === "list") {
      return this.listQuery
        ? "type to filter · enter connect · K set key · esc clear"
        : "type to filter · up/down move · enter connect · K set key · esc close";
    }
    if (this.mode === "key") {
      return this.pendingProvider?.available
        ? "type model · enter connect · esc back"
        : "tab field · enter connect · memory only · esc back";
    }
    if (this.mode === "picker") {
      const current = this.currentModel ? `* ${this.currentModel} ` : "";
      if (this.modelLoading) return `${current}fetching models... esc cancel`;
      if (this.error) {
        return `${current}${this.modelQuery ? "esc clear · R retry" : "esc close · R retry"}`;
      }
      const shown = this.visibleModels().length;
      const count = this.modelQuery
        ? `${shown}/${this.models.length}`
        : this.modelTruncated || this.modelTotal > this.models.length
          ? `${this.models.length}/${this.modelTotal}`
          : `${this.models.length}${this.models.length === 1 ? " model" : " models"}`;
      return `${current}${count} · ↑↓ enter·S save·r refresh·esc`;
    }
    if (this.mode === "models") {
      const controls = "up/down move · enter choose · esc back";
      if (this.modelTruncated || this.modelTotal > this.models.length) {
        return `showing ${this.models.length} of ${this.modelTotal} models · ${controls}`;
      }
      return `${this.models.length} ${this.models.length === 1 ? "model" : "models"} · ${controls}`;
    }
    if (this.modelLoading) return "fetching models... esc cancel";
    return "tab/up/down field · type to edit · enter toggle/save · esc back";
  }

  private listItems(
    choices: ProviderChoice[],
    currentProvider: string,
  ): Array<{ kind: "add" } | { kind: "provider"; choice: ProviderChoice }> {
    const query = this.listQuery.trim().toLowerCase();
    const visible = choices.filter((choice) => {
      if (choice.name === "custom" && !choice.available && choice.name !== currentProvider) {
        return false;
      }
      return !query || choice.name.toLowerCase().includes(query);
    });
    return [
      ...visible.map((choice) => ({ kind: "provider" as const, choice })),
      { kind: "add" as const },
    ];
  }

  private clampSelection(length: number): void {
    if (this.selected < 0) this.selected = 0;
    if (this.selected >= length) this.selected = Math.max(0, length - 1);
  }

  private moveField(delta: number): void {
    this.field = (this.field + delta + FIELDS.length) % FIELDS.length;
    this.error = undefined;
  }

  private toggleSelect(field: "protocol" | "effort"): void {
    if (field === "protocol") {
      this.form.protocol = this.form.protocol === "openai" ? "anthropic" : "openai";
    } else {
      this.form.effort = this.form.effort === "default" ? "none" : "default";
    }
    this.error = undefined;
  }

  private fieldKey(): FormField {
    return FIELDS[this.field] ?? "name";
  }

  private textFieldKey(): "name" | "baseUrl" | "apiKeyEnv" | "defaultModel" | undefined {
    const key = this.fieldKey();
    return key === "name" || key === "baseUrl" || key === "apiKeyEnv" || key === "defaultModel"
      ? key
      : undefined;
  }

  private appendText(text: string): void {
    const key = this.textFieldKey();
    if (!key) return;
    const clean = sanitizeTerminalText(text.replace(/[\r\n\t]+/g, " "));
    if (!clean) return;
    const parts = graphemes(this.form[key] + clean).slice(0, MAX_FIELD_GRAPHEMES);
    this.form[key] = parts.join("");
    this.error = undefined;
  }

  private deleteLastGrapheme(): void {
    const key = this.textFieldKey();
    if (!key) return;
    const parts = graphemes(this.form[key]);
    parts.pop();
    this.form[key] = parts.join("");
    this.error = undefined;
  }

  private clearField(): void {
    const key = this.textFieldKey();
    if (!key) return;
    this.form[key] = "";
    this.error = undefined;
  }

  private appendKeyText(text: string): void {
    const clean = sanitizeTerminalText(text).replace(/[^\x21-\x7e]/g, "");
    if (!clean) return;
    this.keyInput = graphemes(this.keyInput + clean).slice(0, MAX_KEY_GRAPHEMES).join("");
    this.error = undefined;
  }

  private deleteLastKeyGrapheme(): void {
    const parts = graphemes(this.keyInput);
    parts.pop();
    this.keyInput = parts.join("");
    this.error = undefined;
  }

  private appendKeyModelText(text: string): void {
    const clean = sanitizeTerminalText(text.replace(/[\r\n\t]+/g, " "));
    if (!clean) return;
    this.keyModel = graphemes(this.keyModel + clean).slice(0, MAX_FIELD_GRAPHEMES).join("");
    this.error = undefined;
  }

  private deleteLastKeyModelGrapheme(): void {
    const parts = graphemes(this.keyModel);
    parts.pop();
    this.keyModel = parts.join("");
    this.error = undefined;
  }

  private validateFormBase(): {
    name: string;
    baseUrl: string;
    apiKeyEnv: string;
    defaultModel: string;
  } | null {
    const name = this.form.name.trim();
    if (!name) {
      this.error = "name is required";
      return null;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      this.error = "name must start with a letter or number (letters, numbers, . _ -)";
      return null;
    }
    if (name === "add") {
      this.error = 'provider name "add" is reserved; choose another name';
      return null;
    }
    if (isBuiltInProviderName(name)) {
      this.error = `provider name "${name}" is a built-in provider; choose another name`;
      return null;
    }
    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(this.form.baseUrl);
    } catch (error) {
      this.error = sanitizeTerminalText(error instanceof Error ? error.message : String(error));
      return null;
    }
    const apiKeyEnv = this.form.apiKeyEnv.trim();
    if (apiKeyEnv && !isValidEnvVarName(apiKeyEnv)) {
      this.error = "API key env must be a valid environment variable name";
      return null;
    }
    const defaultModel = this.form.defaultModel.trim();
    return { name, baseUrl, apiKeyEnv, defaultModel };
  }

  private trySave(): ProviderMenuAction {
    const values = this.validateFormBase();
    if (!values) return null;
    const def: CustomProviderDef = {
      protocol: this.form.protocol,
      baseUrl: values.baseUrl,
      ...(values.apiKeyEnv ? { apiKeyEnv: values.apiKeyEnv } : {}),
      ...(values.defaultModel ? { defaultModel: values.defaultModel } : {}),
      ...(this.form.effort === "none" ? { effort: "none" as const } : {}),
    };
    this.error = undefined;
    return { action: "save", name: values.name, def };
  }

  private tryFetchModels(): ProviderMenuAction {
    const values = this.validateFormBase();
    if (!values) return null;
    this.error = undefined;
    this.modelLoading = true;
    return {
      action: "fetch-models",
      request: {
        name: values.name,
        protocol: this.form.protocol,
        baseUrl: values.baseUrl,
        ...(values.apiKeyEnv ? { apiKeyEnv: values.apiKeyEnv } : {}),
      },
    };
  }

  private trySelectProvider(choice: ProviderChoice): ProviderMenuAction {
    if (choice.available) {
      if (choice.defaultModel.trim()) return { action: "switch", name: choice.name };
      this.pendingProvider = { ...choice };
      this.keyInput = "";
      this.keyModel = "";
      this.keyField = 1;
      this.mode = "key";
      this.error = undefined;
      return null;
    }
    if (choice.needsBaseUrl) {
      this.error = `provider "${choice.name}" needs --base-url or KERN_BASE_URL`;
      return null;
    }
    if (!choice.apiKeyEnv) {
      this.error = `provider "${choice.name}" is not configured`;
      return null;
    }
    this.pendingProvider = { ...choice };
    this.keyInput = "";
    this.keyModel = "";
    this.keyField = 0;
    this.mode = "key";
    this.error = undefined;
    return null;
  }

  private resetPickerSelection(): void {
    const visible = this.visibleModels();
    const current = visible.indexOf(this.currentModel);
    this.modelSelected = current >= 0 ? current : 0;
  }

  private moveModelSelection(key: ProviderMenuKey): boolean {
    const count = this.visibleModels().length;
    if (count === 0) return false;
    if (key.name === "up") {
      this.modelSelected = (this.modelSelected - 1 + count) % count;
      return true;
    }
    if (key.name === "down") {
      this.modelSelected = (this.modelSelected + 1) % count;
      return true;
    }
    if (key.name === "home") {
      this.modelSelected = 0;
      return true;
    }
    if (key.name === "end") {
      this.modelSelected = count - 1;
      return true;
    }
    return false;
  }

  handleKey(key: ProviderMenuKey, choices: ProviderChoice[], currentProvider: string): ProviderMenuAction {
    if (key.name === "ctrl-c") return { action: "close" };

    if (this.mode === "picker") {
      if (key.name === "esc") {
        if (this.modelQuery) {
          this.modelQuery = "";
          this.resetPickerSelection();
          return null;
        }
        return { action: "close" };
      }
      if (this.modelLoading) return null;
      if (
        key.name === "refresh" ||
        (key.name === "text" && (key.text === "R" || (key.text === "r" && !this.modelQuery)))
      ) {
        return { action: "refresh-models" };
      }
      if (key.name === "text" && key.text === "S") {
        const model = this.visibleModels()[this.modelSelected];
        return model ? { action: "set-model", model, saveDefault: true } : null;
      }
      if (key.name === "text" || key.name === "paste") {
        const clean = sanitizeTerminalText((key.text ?? "").replace(/[\r\n\t]+/g, " "));
        if (!clean) return null;
        this.modelQuery = graphemes(this.modelQuery + clean).slice(0, 80).join("");
        this.modelSelected = 0;
        return null;
      }
      if (key.name === "backspace") {
        const parts = graphemes(this.modelQuery);
        parts.pop();
        this.modelQuery = parts.join("");
        this.modelSelected = 0;
        return null;
      }
      if (key.name === "ctrl-u") {
        this.modelQuery = "";
        this.resetPickerSelection();
        return null;
      }
      this.moveModelSelection(key);
      if (key.name === "enter") {
        const model = this.visibleModels()[this.modelSelected];
        if (!model) return null;
        return { action: "set-model", model };
      }
      return null;
    }

    if (this.mode === "models") {
      if (key.name === "esc") {
        this.mode = "form";
        this.error = undefined;
        return null;
      }
      this.moveModelSelection(key);
      if (key.name === "enter") {
        const model = this.models[this.modelSelected];
        if (!model) return null;
        this.form.defaultModel = model;
        this.mode = "form";
        this.field = FIELD.defaultModel;
        this.error = undefined;
        return null;
      }
      return null;
    }

    if (this.mode === "key") {
      if (key.name === "esc") {
        this.mode = "list";
        this.pendingProvider = undefined;
        this.keyInput = "";
        this.keyModel = "";
        this.keyField = 0;
        this.error = undefined;
        return null;
      }
      if (key.name === "tab" || key.name === "up" || key.name === "down" || key.name === "shift-tab") {
        if (!this.pendingProvider?.available) {
          this.keyField = this.keyField === 0 ? 1 : 0;
          this.error = undefined;
        }
        return null;
      }
      if (key.name === "text" || key.name === "paste") {
        if (this.keyField === 0) this.appendKeyText(key.text ?? "");
        else this.appendKeyModelText(key.text ?? "");
        return null;
      }
      if (key.name === "backspace") {
        if (this.keyField === 0) this.deleteLastKeyGrapheme();
        else this.deleteLastKeyModelGrapheme();
        return null;
      }
      if (key.name === "ctrl-u") {
        if (this.keyField === 0) this.keyInput = "";
        else this.keyModel = "";
        this.error = undefined;
        return null;
      }
      if (key.name === "enter") {
        const pending = this.pendingProvider;
        if (!pending) return null;
        const model = this.keyModel.trim();
        if (pending.available) {
          this.error = undefined;
          return { action: "switch", name: pending.name, ...(model ? { model } : {}) };
        }
        const apiKey = this.keyInput.trim();
        if (!apiKey) {
          this.error = "API key is required";
          return null;
        }
        if (!pending.apiKeyEnv) {
          this.error = "provider is not ready for API key setup";
          return null;
        }
        this.error = undefined;
        return {
          action: "connect",
          name: pending.name,
          apiKeyEnv: pending.apiKeyEnv,
          apiKey,
          ...(model ? { model } : {}),
        };
      }
      return null;
    }

    if (this.mode === "list") {
      const items = this.listItems(choices, currentProvider);
      this.clampSelection(items.length);
      if (key.name === "esc") {
        if (this.listQuery) {
          this.listQuery = "";
          this.selected = 0;
          this.error = undefined;
          return null;
        }
        return { action: "close" };
      }
      if (key.name === "backspace") {
        if (this.listQuery) {
          const parts = graphemes(this.listQuery);
          parts.pop();
          this.listQuery = parts.join("");
          this.selected = 0;
          this.error = undefined;
        }
        return null;
      }
      if (key.name === "ctrl-u") {
        if (this.listQuery) {
          this.listQuery = "";
          this.selected = 0;
          this.error = undefined;
        }
        return null;
      }
      if (key.name === "up") {
        this.selected = (this.selected - 1 + items.length) % items.length;
        this.error = undefined;
        return null;
      }
      if (key.name === "down") {
        this.selected = (this.selected + 1) % items.length;
        this.error = undefined;
        return null;
      }
      if (key.name === "home") {
        this.selected = 0;
        this.error = undefined;
        return null;
      }
      if (key.name === "end") {
        this.selected = Math.max(0, items.length - 1);
        this.error = undefined;
        return null;
      }
      if (key.name === "text" && key.text === "K" && !this.listQuery) {
        const item = items[this.selected];
        if (item?.kind === "provider") {
          const choice = item.choice;
          if (choice.needsBaseUrl) {
            this.error = `provider "${choice.name}" needs --base-url or KERN_BASE_URL`;
          } else if (!choice.apiKeyEnv) {
            this.error = `provider "${choice.name}" does not use an API key`;
          } else {
            this.pendingProvider = { ...choice, available: false };
            this.keyInput = "";
            this.keyModel = "";
            this.keyField = 0;
            this.mode = "key";
            this.error = undefined;
          }
          return null;
        }
      }
      if (key.name === "text" || key.name === "paste") {
        const clean = sanitizeTerminalText((key.text ?? "").replace(/[\r\n\t]+/g, " "));
        if (!clean) return null;
        this.listQuery = graphemes(this.listQuery + clean).slice(0, 60).join("");
        this.selected = 0;
        this.error = undefined;
        return null;
      }
      if (key.name === "enter") {
        const item = items[this.selected];
        if (!item) return null;
        if (item.kind === "add") {
          this.mode = "form";
          this.field = FIELD.name;
          this.form = emptyForm();
          this.pendingProvider = undefined;
          this.error = undefined;
          return null;
        }
        return this.trySelectProvider(item.choice);
      }
      return null;
    }

    if (this.modelLoading) {
      if (key.name === "esc") {
        this.cancelModelFetch();
        return null;
      }
      return null;
    }

    if (key.name === "esc") {
      this.mode = "list";
      this.pendingProvider = undefined;
      this.keyInput = "";
      this.error = undefined;
      return null;
    }
    if (key.name === "up" || key.name === "shift-tab") {
      this.moveField(-1);
      return null;
    }
    if (key.name === "down" || key.name === "tab") {
      this.moveField(1);
      return null;
    }
    const field = this.fieldKey();
    if (key.name === "left" || key.name === "right") {
      if (field === "protocol" || field === "effort") this.toggleSelect(field);
      return null;
    }
    if (key.name === "enter") {
      if (field === "protocol" || field === "effort") {
        this.toggleSelect(field);
        return null;
      }
      if (field === "fetchModels") return this.tryFetchModels();
      if (field === "save") return this.trySave();
      if (field === "cancel") {
        this.mode = "list";
        this.error = undefined;
        return null;
      }
      this.moveField(1);
      return null;
    }
    if (key.name === "text" || key.name === "paste") {
      const text = key.text ?? "";
      if (field === "protocol" || field === "effort") {
        if (key.name === "text" && text.trim() === "") this.toggleSelect(field);
        return null;
      }
      this.appendText(text);
      return null;
    }
    if (key.name === "backspace") {
      this.deleteLastGrapheme();
      return null;
    }
    if (key.name === "ctrl-u") {
      this.clearField();
      return null;
    }
    return null;
  }

  renderPanel(
    cols: number,
    style: Style,
    choices: ProviderChoice[],
    currentProvider: string,
  ): ProviderMenuPanel {
    const panelWidth = Math.max(10, Math.min(Math.max(10, Math.floor(cols)), 76));
    const contentWidth = Math.max(1, panelWidth - 2);
    const prefix = "  ";
    const title =
      this.mode === "list"
        ? "Providers"
        : this.mode === "form"
          ? "Add provider"
          : this.mode === "key"
            ? "Connect provider"
            : this.mode === "picker"
              ? this.pickerProvider
                ? `Models · ${sanitizeTerminalText(this.pickerProvider)}`
                : "Models"
              : "Select model";
    const titleText = truncateToWidth(title, contentWidth);
    const lines: string[] = [`${prefix}${style.bold(style.accent(titleText))}`];
    let focus = 0;
    let errorLine: number | undefined;

    const addRow = (
      plain: string,
      kind: "normal" | "selected" | "error" | "muted" = "normal",
      isFocus = false,
    ) => {
      const clean = truncateToWidth(
        sanitizeTerminalText(plain).replace(/[\r\n\t]+/g, " "),
        contentWidth,
      );
      const styled =
        kind === "selected"
          ? style.bold(style.accent(clean))
          : kind === "error"
            ? style.err(clean)
            : kind === "muted"
              ? style.muted(clean)
              : clean;
      if (isFocus) focus = lines.length;
      if (kind === "error") errorLine = lines.length;
      lines.push(`${prefix}${styled}`);
    };

    if (this.mode === "list") {
      const items = this.listItems(choices, currentProvider);
      this.clampSelection(items.length);
      if (this.listQuery) addRow(`filter: ${this.listQuery}`, "muted");
      const rowWidth = Math.max(1, contentWidth - 2);
      items.forEach((item, index) => {
        const selected = index === this.selected;
        if (item.kind === "add") {
          addRow(`${selected ? ">" : " "} + Add provider`, selected ? "selected" : "muted", selected);
          return;
        }
        const choice = item.choice;
        const currentMark = choice.name === currentProvider ? " *" : "";
        const baseName = truncateToWidth(
          choice.name,
          Math.max(1, rowWidth - displayWidth(currentMark)),
        );
        addRow(
          `${selected ? ">" : " "} ${baseName}${currentMark}`,
          selected ? "selected" : choice.available ? "normal" : "muted",
          selected,
        );
      });
      if (this.error) addRow(this.error, "error");
    } else if (this.mode === "key") {
      const pending = this.pendingProvider;
      const fieldRow = (label: string, value: string, muted = false) => {
        addRow(`  ${label.padEnd(12, " ")} ${value}`, muted ? "muted" : "normal");
      };
      fieldRow("Provider", pending?.name ?? "");
      fieldRow("Key env", pending?.apiKeyEnv ?? "", true);
      const needsKey = !pending?.available;
      const masked = needsKey
        ? this.keyInput
          ? "••••••••"
          : "(enter API key)"
        : "(not required)";
      addRow(
        `${this.keyField === 0 && needsKey ? ">" : " "} ${"API key".padEnd(12, " ")} ${masked}`,
        needsKey ? (this.keyField === 0 ? "selected" : "normal") : "muted",
        needsKey && this.keyField === 0,
      );
      const modelValue =
        this.keyModel ||
        (pending?.defaultModel ? `(default: ${pending.defaultModel})` : "(optional)");
      addRow(
        `${this.keyField === 1 ? ">" : " "} ${"Model".padEnd(12, " ")} ${modelValue}`,
        this.keyField === 1 ? "selected" : "normal",
        this.keyField === 1,
      );
      if (needsKey) addRow("  key stays in memory for this session only", "muted");
      if (this.error) addRow(this.error, "error");
    } else if (this.mode === "picker") {
      if (this.currentModel) addRow(`current: ${this.currentModel}`, "muted");
      addRow(`filter: ${this.modelQuery || "(type to filter)"}`, "muted");
      if (this.modelLoading) {
        addRow("fetching models...", "muted");
      } else {
        const visible = this.visibleModels();
        if (visible.length === 0) {
          if (!this.error) {
            addRow(this.models.length > 0 ? "(no matches)" : "(no models)", "muted");
          }
        } else {
          this.modelSelected = Math.max(0, Math.min(this.modelSelected, visible.length - 1));
          visible.forEach((model, index) => {
            const selected = index === this.modelSelected;
            const currentMark = model === this.currentModel ? " *" : "";
            const meta = Object.hasOwn(this.modelMetadata, model)
              ? this.modelMetadata[model]
              : undefined;
            const details = formatModelDetails(meta);
            addRow(
              `${selected ? ">" : " "} ${model}${currentMark}${details ? `  ${details}` : ""}`,
              selected ? "selected" : "normal",
              selected,
            );
          });
        }
      }
      if (this.error) addRow(this.error, "error");
    } else if (this.mode === "models") {
      if (this.modelTruncated || this.modelTotal > this.models.length) {
        addRow(`showing ${this.models.length} of ${this.modelTotal} models`, "muted");
      }
      if (this.models.length === 0) {
        addRow("(no models)", "muted");
      } else {
        this.modelSelected = Math.max(0, Math.min(this.modelSelected, this.models.length - 1));
      }
      this.models.forEach((model, index) => {
        const selected = index === this.modelSelected;
        const currentMark = model === this.form.defaultModel ? " *" : "";
        addRow(
          `${selected ? ">" : " "} ${model}${currentMark}`,
          selected ? "selected" : "normal",
          selected,
        );
      });
      if (this.error) addRow(this.error, "error");
    } else {
      const fieldRow = (index: number, label: string, value: string) => {
        const selected = this.field === index;
        addRow(
          `${selected ? ">" : " "} ${label.padEnd(13, " ")} ${value}`,
          selected ? "selected" : "normal",
          selected,
        );
      };
      fieldRow(FIELD.name, FIELD_LABELS[FIELD.name], this.form.name || "(required)");
      fieldRow(FIELD.protocol, FIELD_LABELS[FIELD.protocol], `< ${this.form.protocol} >`);
      fieldRow(FIELD.baseUrl, FIELD_LABELS[FIELD.baseUrl], this.form.baseUrl || "(required)");
      fieldRow(FIELD.apiKeyEnv, FIELD_LABELS[FIELD.apiKeyEnv], this.form.apiKeyEnv || "(optional)");
      fieldRow(FIELD.defaultModel, FIELD_LABELS[FIELD.defaultModel], this.form.defaultModel || "(optional)");
      fieldRow(
        FIELD.fetchModels,
        FIELD_LABELS[FIELD.fetchModels],
        this.modelLoading ? "fetching..." : "enter to fetch",
      );
      fieldRow(
        FIELD.effort,
        FIELD_LABELS[FIELD.effort],
        this.form.effort === "none"
          ? "none (disabled)"
          : `match protocol (${this.form.protocol})`,
      );
      fieldRow(FIELD.save, FIELD_LABELS[FIELD.save], "");
      fieldRow(FIELD.cancel, FIELD_LABELS[FIELD.cancel], "");
      if (this.error) addRow(this.error, "error");
    }

    return {
      lines,
      focus,
      hint: this.hint(),
      ...(errorLine !== undefined ? { errorLine } : {}),
    };
  }
}
