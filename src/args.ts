import type { Effort, Mode } from "./types.ts";
import { parseEffort } from "./util/effort.ts";

export interface CliOptions {
  help: boolean;
  version: boolean;
  update: boolean;
  autoUpdate?: boolean;
  provider?: string;
  model?: string;
  baseUrl?: string;
  effort?: Effort | "off";
  fallback?: string;
  mode: Mode;
  print?: string;
  continueSession: boolean;
  session?: string;
  noSession: boolean;
  noTui: boolean;
  noUsage: boolean;
  brain?: boolean;
  json: boolean;
  allowSensitive: boolean;
  bashSandbox?: boolean;
  maxSteps?: number;
  keychain?: boolean;
  doctor: boolean;
}

export class ArgsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgsError";
  }
}

function takeValue(argv: string[], index: number, flag: string, inline?: string): { value: string; next: number } {
  if (inline !== undefined) return { value: inline, next: index };
  const value = argv[index + 1];
  if (value === undefined) throw new ArgsError(`${flag} needs a value`);
  return { value, next: index + 1 };
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    help: false,
    version: false,
    update: false,
    mode: "auto",
    continueSession: false,
    noSession: false,
    noTui: false,
    noUsage: false,
    json: false,
    allowSensitive: false,
    doctor: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i] ?? "";
    if (!raw.startsWith("-")) throw new ArgsError(`unexpected argument: ${raw}`);
    let flag = raw;
    let inline: string | undefined;
    const eq = raw.indexOf("=");
    if (eq >= 0) {
      flag = raw.slice(0, eq);
      inline = raw.slice(eq + 1);
    }

    switch (flag) {
      case "-h":
      case "--help":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.help = true;
        break;
      case "-v":
      case "--version":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.version = true;
        break;
      case "--update":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.update = true;
        break;
      case "--auto-update":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.autoUpdate = true;
        break;
      case "--no-auto-update":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.autoUpdate = false;
        break;
      case "--provider": {
        const { value, next } = takeValue(argv, i, flag, inline);
        opts.provider = value;
        i = next;
        break;
      }
      case "--model": {
        const { value, next } = takeValue(argv, i, flag, inline);
        opts.model = value;
        i = next;
        break;
      }
      case "--effort": {
        const { value, next } = takeValue(argv, i, flag, inline);
        const parsed = value.trim() === "" ? undefined : parseEffort(value);
        if (parsed === undefined) {
          throw new ArgsError(`--effort must be low, medium, high or off (got "${value}")`);
        }
        opts.effort = parsed;
        i = next;
        break;
      }
      case "--base-url": {
        const { value, next } = takeValue(argv, i, flag, inline);
        opts.baseUrl = value;
        i = next;
        break;
      }
      case "--fallback": {
        const { value, next } = takeValue(argv, i, flag, inline);
        if (value.trim() === "") throw new ArgsError(`${flag} needs a value`);
        opts.fallback = value;
        i = next;
        break;
      }
      case "--mode": {
        const { value, next } = takeValue(argv, i, flag, inline);
        if (value !== "auto" && value !== "plan" && value !== "ask") throw new ArgsError(`--mode must be auto, plan or ask (got "${value}")`);
        opts.mode = value;
        i = next;
        break;
      }
      case "-p":
      case "--print": {
        const { value, next } = takeValue(argv, i, flag, inline);
        if (value.trim() === "") throw new ArgsError(`${flag} needs a non-empty prompt`);
        opts.print = value;
        i = next;
        break;
      }
      case "-c":
      case "--continue":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.continueSession = true;
        break;
      case "--session": {
        const { value, next } = takeValue(argv, i, flag, inline);
        if (value.trim() === "") throw new ArgsError(`${flag} needs a session id`);
        opts.session = value;
        i = next;
        break;
      }
      case "--no-session":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.noSession = true;
        break;
      case "--no-tui":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.noTui = true;
        break;
      case "--no-usage":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.noUsage = true;
        break;
      case "--brain":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.brain = true;
        break;
      case "--no-brain":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.brain = false;
        break;
      case "--json":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.json = true;
        break;
      case "--allow-sensitive":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.allowSensitive = true;
        break;
      case "--bash-sandbox":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.bashSandbox = true;
        break;
      case "--no-bash-sandbox":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.bashSandbox = false;
        break;
      case "--keychain":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.keychain = true;
        break;
      case "--no-keychain":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.keychain = false;
        break;
      case "--doctor":
        if (inline !== undefined) throw new ArgsError(`${flag} does not take a value`);
        opts.doctor = true;
        break;
      case "--max-steps": {
        const { value, next } = takeValue(argv, i, flag, inline);
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
          throw new ArgsError("--max-steps must be an integer between 1 and 500");
        }
        opts.maxSteps = parsed;
        i = next;
        break;
      }
      default:
        throw new ArgsError(`unknown option: ${flag}`);
    }
  }

  if (opts.continueSession && opts.session) throw new ArgsError("--continue and --session cannot be combined");
  if (opts.noSession && (opts.continueSession || opts.session)) {
    throw new ArgsError("--no-session cannot be combined with --continue or --session");
  }
  if (opts.json && opts.print === undefined) {
    throw new ArgsError("--json requires -p/--print");
  }
  if (opts.mode === "ask" && opts.print !== undefined) {
    throw new ArgsError("--mode ask requires an interactive TUI or REPL");
  }
  if (opts.update && opts.autoUpdate !== undefined) {
    throw new ArgsError("--update cannot be combined with --auto-update or --no-auto-update");
  }
  if (
    opts.autoUpdate !== undefined &&
    (opts.help ||
      opts.version ||
      opts.provider !== undefined ||
      opts.model !== undefined ||
      opts.baseUrl !== undefined ||
      opts.fallback !== undefined ||
      opts.effort !== undefined ||
      opts.mode !== "auto" ||
      opts.print !== undefined ||
      opts.continueSession ||
      opts.session !== undefined ||
      opts.noSession ||
      opts.noTui ||
      opts.noUsage ||
      opts.brain !== undefined ||
      opts.json ||
      opts.allowSensitive ||
      opts.bashSandbox !== undefined ||
      opts.maxSteps !== undefined ||
      opts.keychain !== undefined ||
      opts.doctor)
  ) {
    throw new ArgsError("--auto-update/--no-auto-update must be used alone");
  }
  return opts;
}

export const HELP = `  >_  kern - a small, clean coding harness

Usage:
  kern [options]
  kern -p "prompt" [options]

Modes:
  auto    tools run directly inside the workspace (default)
  plan    read-only; read, grep and glob (+ brain_search when --brain is on, question in TUI)
  ask     like auto, but write/edit/bash ask for approval before each call
  TUI: shift+tab cycles auto -> plan -> ask

Examples:
  kern
  kern --mode plan
  kern -p "summarize this repo"
  kern --provider opencode-go --model deepseek-v4.1-flash

Options:
  --provider <name>    provider preset or custom provider name
  --model <id>         model id (default: provider default; env KERN_MODEL)
  --effort <level>     low, medium, high or off (default: off; env KERN_EFFORT)
  --base-url <url>     override provider API base URL (env KERN_BASE_URL)
  --fallback <spec>    fallback provider[/model] if the primary fails before output
                       (env KERN_FALLBACK; use "off" to disable)
  --mode <mode>        auto (default), plan (read-only) or ask (approve write/edit/bash)
  -p, --print <text>   run one prompt without the interactive REPL
  -c, --continue       resume the latest session for this workspace
  --session <id>       resume a specific session id
  --no-session         do not save this conversation
  --no-tui             use the plain scrollback REPL instead of the full-screen TUI
  --no-usage           disable OpenCode Go quota fetch in the TUI header
  --brain              opt in to Second Brain recall (/brain + brain_search tool; env KERN_BRAIN=1)
  --no-brain           disable Second Brain recall for this run
  --json               with -p, print one machine-readable JSON result object
  --allow-sensitive    allow reading/editing credential-like paths such as .env or *.pem
  --bash-sandbox       run bash writes inside sandbox-exec (macOS) / bwrap (Linux)
  --no-bash-sandbox    disable KERN_BASH_SANDBOX for this run
  --max-steps <n>      maximum model steps per turn (default 100)
  --keychain           opt in to OS keychain fallback/save for provider keys
  --no-keychain        disable KERN_KEYCHAIN for this run
  --update             download and install the latest release (SHA-256 verified)
  --auto-update        enable automatic updates on startup (saved in config.json; use alone)
  --no-auto-update     disable automatic updates on startup (saved in config.json; use alone)
  --doctor             check provider/config/permissions/model list/brain/sandbox/redaction
  -h, --help           show this help
  -v, --version        show version

Provider API keys:
  Use environment variables, or run the interactive TUI, open /provider,
  select a provider and enter its key (kept in memory for this session only;
  never written to disk). Interactive TUI shows a setup prompt when no
  provider key is configured; press Enter or /provider to open the provider
  list.
  OPENAI_API_KEY, ANTHROPIC_API_KEY, OPENROUTER_API_KEY, GROQ_API_KEY,
  DEEPSEEK_API_KEY, XAI_API_KEY, MISTRAL_API_KEY, GEMINI_API_KEY,
  MOONSHOT_API_KEY, ZAI_API_KEY, MINIMAX_API_KEY, TOGETHER_API_KEY,
  FIREWORKS_API_KEY, CEREBRAS_API_KEY, PERPLEXITY_API_KEY, DASHSCOPE_API_KEY
  KERN_API_KEY for custom OpenAI-compatible endpoints
  OPENCODE_API_KEY (or OPENCODE_GO_API_KEY) for opencode-go
  ollama and lmstudio are keyless local presets.
  Custom providers: add entries to <config>/providers.json
  (default ~/.config/kern/providers.json). Example:
  { "my-api": { "protocol": "openai", "baseUrl": "https://host/v1",
    "apiKeyEnv": "MY_API_KEY", "defaultModel": "model-id" } }

Runtime overrides:
  KERN_HEADER_TIMEOUT_MS, KERN_CHUNK_TIMEOUT_MS, KERN_TIMEOUT_MS (legacy fallback)
  KERN_MAX_RETRIES, KERN_RETRY_DELAY_MS
  KERN_EFFORT=low|medium|high|off
  KERN_BASH_PASS_SECRETS=1 passes provider secrets into bash
  KERN_ALLOW_SENSITIVE=1 allows credential-like paths (same as --allow-sensitive)
  KERN_BASH_SANDBOX=1 runs bash in sandbox-exec/bwrap by default
  KERN_KEYCHAIN=1 uses OS keychain fallback/save for provider keys (opt-in)
  KERN_AUTO_COMPACT=0 disables automatic context compaction
  KERN_AUTO_UPDATE=1/0 overrides automatic updates for this run
  KERN_BRAIN=1 enables opt-in Second Brain recall (--brain); KERN_BRAIN_URL,
  KERN_BRAIN_PIN, KERN_BRAIN_PIN_FILE, KERN_BRAIN_ALLOW_REMOTE=1 configure it
  KERN_USAGE=0 disables OpenCode Go quota fetch in the TUI header

TUI commands: /help, /provider, /model, /mode [auto|plan|ask], /effort [level],
  /fallback [provider[/model]|off], /status, /compact, /brain [query|recent|status],
  /diff, /export [path], /undo [n], /redo [n], /sessions [query], /copy, /usage,
  /update [auto on|off],
  /allow-sensitive, /sandbox [on|off], /clear, /exit (also /quit)
Scrollback commands: /help, /mode [auto|plan|ask], /status, /diff, /fallback [spec],
  /export [path], /brain [query|recent|status], /undo [n], /redo [n], /compact,
  /update [auto on|off],
  /clear, /exit (also /quit)
End a line with \\ to continue on the next line.
`;
