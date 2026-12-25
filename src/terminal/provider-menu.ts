import {
  isBuiltInProviderName,
  normalizeBaseUrl,
  type CustomProviderDef,
  type ProviderChoice,
} from "../providers/index.ts";
import type { ModelFetchRequest } from "../models.ts";
import { sanitizeTerminalText } from "../util/format.ts";
import { displayWidth, graphemes, truncateToWidth } from "./ansi.ts";
import type { Style } from "./style.ts";

export interface ProviderMenuKey {
  name: string;
  text?: string;
}

export type ProviderMenuAction =
  | { action: "close" }
  | { action: "switch"; name: string }
  | { action: "save"; name: string; def: CustomProviderDef }
  | { action: "fetch-models"; request: ModelFetchRequest }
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
const RESERVED_ENV_NAMES = new Set(["__proto__", "constructor", "prototype"]);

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

/**
 * Interactive TUI provider menu: lists configured providers, adds a provider
 * via a validated form, and fetches a model list on explicit request.
 */
export class ProviderMenu {
  mode: "list" | "form" | "models";
  selected = 0;
  field = 0;
  form: ProviderMenuForm = emptyForm();
  error?: string;
  modelLoading = false;
  models: string[] = [];
  modelTotal = 0;
  modelTruncated = false;
  modelSelected = 0;

  constructor(mode: "list" | "form" = "list") {
    this.mode = mode;
  }

  setError(message: string): void {
    this.error = sanitizeTerminalText(message).replace(/[\r\n\t]+/g, " ");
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

  setModels(models: string[], total = models.length, truncated = false): void {
    this.modelLoading = false;
    this.error = undefined;
    this.models = [...models];
    this.modelTotal = total;
    this.modelTruncated = truncated || total > models.length;
    const current = models.indexOf(this.form.defaultModel);
    this.modelSelected = current >= 0 ? current : 0;
    this.mode = "models";
  }

  hint(): string {
    if (this.mode === "list") return "up/down move · enter select · esc close";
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
    const visible = choices.filter((choice) => choice.available || choice.name === currentProvider);
    return [{ kind: "add" }, ...visible.map((choice) => ({ kind: "provider" as const, choice }))];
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
    if (
      apiKeyEnv &&
      (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv) || RESERVED_ENV_NAMES.has(apiKeyEnv))
    ) {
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

  handleKey(key: ProviderMenuKey, choices: ProviderChoice[], currentProvider: string): ProviderMenuAction {
    if (key.name === "ctrl-c") return { action: "close" };

    if (this.mode === "models") {
      if (key.name === "esc") {
        this.mode = "form";
        this.error = undefined;
        return null;
      }
      const count = this.models.length;
      if (count > 0) {
        if (key.name === "up") {
          this.modelSelected = (this.modelSelected - 1 + count) % count;
          return null;
        }
        if (key.name === "down") {
          this.modelSelected = (this.modelSelected + 1) % count;
          return null;
        }
        if (key.name === "home") {
          this.modelSelected = 0;
          return null;
        }
        if (key.name === "end") {
          this.modelSelected = count - 1;
          return null;
        }
      }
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

    if (this.mode === "list") {
      const items = this.listItems(choices, currentProvider);
      this.clampSelection(items.length);
      if (key.name === "esc") return { action: "close" };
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
      if (key.name === "enter") {
        const item = items[this.selected];
        if (!item) return null;
        if (item.kind === "add") {
          this.mode = "form";
          this.field = FIELD.name;
          this.form = emptyForm();
          this.error = undefined;
          return null;
        }
        return { action: "switch", name: item.choice.name };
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
    const innerWidth = Math.max(1, panelWidth - 4);
    const border = (text: string) => style.border(text);
    const title =
      this.mode === "list" ? "Providers" : this.mode === "form" ? "Add provider" : "Select model";
    const titleText = truncateToWidth(title, Math.max(1, panelWidth - 5));
    const topDashes = Math.max(0, panelWidth - displayWidth(titleText) - 5);
    const lines: string[] = [
      `${border("┌─")} ${style.bold(style.accent(titleText))} ${border(`${"─".repeat(topDashes)}┐`)}`,
    ];
    let focus = 0;
    let errorLine: number | undefined;

    const addRow = (
      plain: string,
      kind: "normal" | "selected" | "error" | "muted" = "normal",
      isFocus = false,
    ) => {
      const clean = truncateToWidth(
        sanitizeTerminalText(plain).replace(/[\r\n\t]+/g, " "),
        innerWidth,
      );
      const styled =
        kind === "selected"
          ? style.bold(style.accent(clean))
          : kind === "error"
            ? style.err(clean)
            : kind === "muted"
              ? style.muted(clean)
              : clean;
      const pad = " ".repeat(Math.max(0, innerWidth - displayWidth(clean)));
      if (isFocus) focus = lines.length;
      if (kind === "error") errorLine = lines.length;
      lines.push(`${border("│")} ${styled}${pad} ${border("│")}`);
    };

    if (this.mode === "list") {
      const items = this.listItems(choices, currentProvider);
      this.clampSelection(items.length);
      items.forEach((item, index) => {
        const selected = index === this.selected;
        if (item.kind === "add") {
          addRow(`${selected ? ">" : " "} + Add provider`, selected ? "selected" : "normal", selected);
          return;
        }
        const choice = item.choice;
        const currentMark = choice.name === currentProvider ? " *" : "";
        const availability = choice.available ? "" : " (not configured)";
        addRow(
          `${selected ? ">" : " "} ${choice.name}${currentMark}  ${choice.defaultModel || "(set model)"}${availability}`,
          selected ? "selected" : "normal",
          selected,
        );
      });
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

    lines.push(border(`└${"─".repeat(Math.max(0, panelWidth - 2))}┘`));
    return {
      lines,
      focus,
      hint: this.hint(),
      ...(errorLine !== undefined ? { errorLine } : {}),
    };
  }
}
