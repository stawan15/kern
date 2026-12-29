#!/usr/bin/env bun
import { runDoctor } from "./doctor.ts";
import { HELP, parseArgs, ArgsError } from "./args.ts";
import { Agent } from "./agent/loop.ts";
import { loadProjectInstructions } from "./agent/prompt.ts";
import { loadOmarchyIntegration } from "./omarchy.ts";
import { autoUpdateEnvOverride, buildRuntimeConfig, type RuntimeConfig } from "./config.ts";
import { createBrainClient, loadBrainPin, type BrainClient } from "./brain.ts";
import {
  createModelFetcher,
  createProviderModelFetcher,
  ModelCatalog,
} from "./models.ts";
import { loadPreferences, saveAutoUpdate, saveDefaultModel } from "./preferences.ts";
import { SystemKeychain, withKeychainEnv } from "./keychain.ts";
import {
  addCustomProvider,
  createProvider,
  customProviderSecrets,
  listProviderChoices,
  loadCustomProviders,
  modelLabel,
  resolveProviderSwitch,
} from "./providers/index.ts";
import { ConfigError } from "./providers/errors.ts";
import { resolveFallback } from "./fallback.ts";
import { SessionKeyStore } from "./session-keys.ts";
import { configDir, ephemeralProviderSessionId, providerSessionId, secretsFromEnv, SessionStore, type SessionWriter } from "./session.ts";
import { runHeadless } from "./terminal/headless.ts";
import { runRepl, type ReplRuntime } from "./terminal/repl.ts";
import { colorEnabled, createStyle, truecolorEnabled } from "./terminal/style.ts";
import { formatBanner } from "./terminal/transcript.ts";
import { runTui, shouldUseTui } from "./terminal/tui.ts";
import type { Message } from "./types.ts";
import { fetchOpenCodeGoUsage } from "./usage.ts";
import { errorMessage, sanitizeTerminalText } from "./util/format.ts";
import { VERSION } from "./version.ts";
import {
  formatUpdateResult,
  isCompiledExecutable,
  maybeRunStartupUpdate,
  runUpdate,
  UPDATE_REPO,
} from "./update.ts";

export interface CliRuntimeFactoryOptions {
  cfg: RuntimeConfig;
  agent: Pick<Agent, "setProvider" | "setModel" | "setSession" | "setSessionId" | "setFallback">;
  store: SessionStore;
  secrets: string[];
  sessionBox: { session?: SessionWriter };
  env?: Record<string, string | undefined>;
  modelCatalog?: ModelCatalog;
  keychainSave?: (envName: string, secret: string) => void;
  brainClient?: BrainClient;
}

export interface CliRuntimeHandle {
  runtime: ReplRuntime;
  effectiveEnv: () => Record<string, string | undefined>;
  sessionKeys: SessionKeyStore;
}

/** Builds the TUI/REPL runtime and session-key wiring independently of main(). */
export function createCliRuntime(opts: CliRuntimeFactoryOptions): CliRuntimeHandle {
  const { cfg, agent, store, secrets, sessionBox } = opts;
  const modelCatalog = opts.modelCatalog ?? new ModelCatalog();
  const runtimeEnv = opts.env ?? process.env;
  const sessionKeys = new SessionKeyStore(runtimeEnv);
  const effectiveEnv = (): Record<string, string | undefined> => sessionKeys.env();
  let pendingModel = cfg.pendingModel;
  const lastModels = new Map<string, string>();
  if (!cfg.needsProviderSetup && cfg.provider.name) {
    lastModels.set(cfg.provider.name, cfg.provider.model);
  }

  let runtime: ReplRuntime;
  runtime = {
    cwd: cfg.cwd,
    provider: cfg.needsProviderSetup ? "" : cfg.provider.name,
    model: cfg.needsProviderSetup ? "" : cfg.provider.model,
    ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
    store,
    secrets,
    noSession: cfg.noSession,
    allowSensitive: cfg.allowSensitive,
    bashSandbox: cfg.bashSandbox,
    ...(opts.brainClient ? { brain: opts.brainClient } : {}),
    ...(cfg.effort ? { effort: cfg.effort } : {}),
    listProviders: () =>
      listProviderChoices({
        env: effectiveEnv(),
        customProviders: cfg.customProviders,
        ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
      }),
    setSessionKey: (envName, apiKey) => {
      const previous = sessionKeys.get(envName);
      const value = sessionKeys.set(envName, apiKey);
      if (previous && previous !== value) {
        const stillUsed = Object.values(effectiveEnv()).some(
          (entry) => typeof entry === "string" && entry.trim() === previous,
        );
        if (!stillUsed) {
          const index = secrets.indexOf(previous);
          if (index >= 0) secrets.splice(index, 1);
        }
      }
      if (!secrets.includes(value)) secrets.push(value);
    },
    ...(opts.keychainSave
      ? {
          persistSessionKey: (envName: string) => {
            const value = sessionKeys.get(envName);
            if (value !== undefined) opts.keychainSave!(envName, value);
          },
        }
      : {}),
    getSessionKey: (envName) => sessionKeys.get(envName),
    clearSessionKey: (envName) => {
      const removed = sessionKeys.remove(envName);
      if (!removed) return;
      const stillUsed = Object.values(effectiveEnv()).some(
        (entry) => typeof entry === "string" && entry.trim() === removed,
      );
      if (!stillUsed) {
        const index = secrets.indexOf(removed);
        if (index >= 0) secrets.splice(index, 1);
      }
    },
    switchProvider: async (name, model) => {
      const providerName = name.trim();
      const appliesPending =
        model === undefined &&
        pendingModel !== undefined &&
        (!cfg.requestedProvider || cfg.requestedProvider === providerName);
      const remembered = lastModels.get(providerName);
      const chosenModel = model ?? (appliesPending ? pendingModel : remembered);
      const resolved = resolveProviderSwitch({
        name: providerName,
        ...(chosenModel ? { model: chosenModel } : {}),
        ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
        env: effectiveEnv(),
        customProviders: cfg.customProviders,
        modelOverrides: cfg.modelOverrides,
      });
      const nextProvider = createProvider(resolved);
      if (resolved.apiKey && !secrets.includes(resolved.apiKey)) secrets.push(resolved.apiKey);
      let created: SessionWriter | undefined;
      if (!sessionBox.session && !cfg.noSession) {
        created = await store.create(
          { cwd: cfg.cwd, provider: resolved.name, model: resolved.model },
          secrets,
        );
      }
      agent.setProvider(nextProvider, resolved.name);
      agent.setModel(resolved.model);
      if (created) {
        sessionBox.session = created;
        agent.setSession(created);
        agent.setSessionId(providerSessionId(created.id));
        runtime.session = created;
      }
      pendingModel = undefined;
      lastModels.set(resolved.name, resolved.model);
      runtime.provider = resolved.name;
      runtime.model = resolved.model;
      return { provider: resolved.name, model: resolved.model };
    },
    setFallback: (spec) => {
      if (spec === undefined || ["off", "none", ""].includes(spec.trim().toLowerCase())) {
        agent.setFallback(undefined);
        return undefined;
      }
      const resolved = resolveFallback(spec, {
        env: effectiveEnv(),
        customProviders: cfg.customProviders,
        modelOverrides: cfg.modelOverrides,
      });
      if (!resolved) {
        agent.setFallback(undefined);
        return undefined;
      }
      if (resolved.name === runtime.provider && resolved.model === runtime.model) {
        throw new Error(`fallback matches active provider/model ${resolved.name}/${resolved.model}`);
      }
      if (resolved.resolved.apiKey && !secrets.includes(resolved.resolved.apiKey)) {
        secrets.push(resolved.resolved.apiKey);
      }
      agent.setFallback({
        name: resolved.name,
        model: resolved.model,
        provider: resolved.provider,
      });
      return { name: resolved.name, model: resolved.model };
    },
    rememberModel: (providerName, model) => {
      const name = providerName.trim();
      const value = model.trim();
      if (name && value) lastModels.set(name, value);
    },
    setProviderDefaultModel: (providerName, model) => {
      const saved = saveDefaultModel(cfg.configDir, providerName, model);
      cfg.modelOverrides[providerName.trim()] = saved;
      lastModels.set(providerName.trim(), saved);
    },
    addProvider: (name, def) => {
      const saved = addCustomProvider(cfg.configDir, name, def);
      cfg.customProviders[name] = saved;
      for (const value of customProviderSecrets({ [name]: saved }, effectiveEnv())) {
        if (!secrets.includes(value)) secrets.push(value);
      }
    },
    autoCompact: cfg.autoCompact,
    update: async (actionOptions) => {
      if (!isCompiledExecutable()) {
        return { status: "skipped", reason: "self-update requires the compiled kern binary" };
      }
      return await runUpdate({
        currentVersion: VERSION,
        repo: UPDATE_REPO,
        ...(actionOptions?.signal ? { signal: actionOptions.signal } : {}),
        ...(actionOptions?.onProgress ? { onProgress: actionOptions.onProgress } : {}),
      });
    },
    getAutoUpdate: () => loadPreferences(cfg.configDir).autoUpdate === true,
    autoUpdateEnvOverride: () => autoUpdateEnvOverride(runtimeEnv),
    setAutoUpdate: (enabled) => {
      saveAutoUpdate(cfg.configDir, enabled);
      cfg.autoUpdate = autoUpdateEnvOverride(runtimeEnv) ?? enabled;
    },
    getContextLimit: (providerName, model) => {
      try {
        const target = providerName.trim();
        const resolved = resolveProviderSwitch({
          name: target,
          ...(model ? { model } : {}),
          ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
          env: effectiveEnv(),
          customProviders: cfg.customProviders,
        });
        return modelCatalog.contextLimit(
          resolved.name,
          resolved.baseUrl,
          model.trim() || resolved.model,
        );
      } catch {
        return undefined;
      }
    },
    fetchModels: createModelFetcher(modelCatalog, effectiveEnv),
    fetchProviderModels: createProviderModelFetcher(modelCatalog, (providerName) => {
      const target = providerName.trim();
      return resolveProviderSwitch({
        name: target,
        ...(target === runtime.provider.trim() && runtime.model ? { model: runtime.model } : {}),
        ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
        env: effectiveEnv(),
        customProviders: cfg.customProviders,
        modelOverrides: cfg.modelOverrides,
      });
    }),
    ...(sessionBox.session ? { session: sessionBox.session } : {}),
  };
  return { runtime, effectiveEnv, sessionKeys };
}

export async function main(argv: string[]): Promise<number> {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof ArgsError) {
      process.stderr.write(`error: ${sanitizeTerminalText(error.message)}\n\n${HELP}`);
      return 2;
    }
    throw error;
  }

  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (options.version) {
    process.stdout.write(`kern ${VERSION}\n`);
    return 0;
  }
  if (options.doctor) {
    return await runDoctor({ options, env: process.env, cwd: process.cwd() });
  }

  try {
    if (options.update) {
      if (!isCompiledExecutable()) {
        throw new ConfigError("self-update requires the compiled kern binary (install with scripts/install.sh)");
      }
      const updateAbort = new AbortController();
      const onSigint = () => updateAbort.abort();
      process.once("SIGINT", onSigint);
      try {
        const result = await runUpdate({
          currentVersion: VERSION,
          repo: UPDATE_REPO,
          signal: updateAbort.signal,
          onProgress: (message) => process.stderr.write(`${message}\n`),
        });
        if (result.status === "skipped") throw new ConfigError(result.reason);
        process.stdout.write(`${formatUpdateResult(result)}\n`);
        return 0;
      } finally {
        process.removeListener("SIGINT", onSigint);
      }
    }
    if (options.autoUpdate !== undefined) {
      saveAutoUpdate(configDir(process.env), options.autoUpdate);
      process.stdout.write(
        `auto-update ${options.autoUpdate ? "enabled" : "disabled"} (saved in config.json)\n`,
      );
      return 0;
    }
    const autoUpdateEnabled =
      autoUpdateEnvOverride(process.env) ??
      loadPreferences(configDir(process.env)).autoUpdate === true;
    if (autoUpdateEnabled) {
      const startup = await maybeRunStartupUpdate({
        enabled: true,
        argv,
        env: process.env,
      });
      if (startup.status === "updated" && startup.restarted) {
        return startup.exitCode ?? 0;
      }
    }
    const wantsTui =
      options.print === undefined && !options.noTui && shouldUseTui(process.env, process.stdin, process.stdout);
    const keychainEnabled =
      options.keychain ??
      (process.env.KERN_KEYCHAIN === "1" || process.env.KERN_KEYCHAIN?.toLowerCase() === "true");
    let keychain: SystemKeychain | undefined;
    let runtimeEnv: Record<string, string | undefined> = process.env;
    let keychainSecrets: string[] = [];
    if (keychainEnabled) {
      keychain = new SystemKeychain({ platform: process.platform });
      const customForKeys = loadCustomProviders(configDir(process.env));
      const loaded = withKeychainEnv(process.env, keychain, customForKeys);
      runtimeEnv = loaded.env;
      keychainSecrets = loaded.secrets;
    }
    const cfg = buildRuntimeConfig(options, runtimeEnv, process.cwd(), {
      allowUnconfigured: wantsTui,
    });
    let brainPin = "";
    if (cfg.brain) {
      const pin = await loadBrainPin(cfg.brain);
      if (pin) {
        brainPin = pin;
        cfg.brain = { ...cfg.brain, pin };
      }
    }
    const projectInstructions = await loadProjectInstructions(cfg.cwd);
    const omarchy = await loadOmarchyIntegration({ env: process.env });
    const provider = createProvider(cfg.provider);
    const fallbackAgent = cfg.fallback
      ? {
          name: cfg.fallback.name,
          model: cfg.fallback.model,
          provider: cfg.fallback.provider,
        }
      : undefined;
    const store = new SessionStore(cfg.configDir);
    const secrets = secretsFromEnv(runtimeEnv);
    for (const value of keychainSecrets) {
      if (!secrets.includes(value)) secrets.push(value);
    }
    if (brainPin && !secrets.includes(brainPin)) secrets.push(brainPin);
    if (cfg.provider.apiKey && !secrets.includes(cfg.provider.apiKey)) {
      secrets.push(cfg.provider.apiKey);
    }
    for (const value of customProviderSecrets(cfg.customProviders, runtimeEnv)) {
      if (!secrets.includes(value)) secrets.push(value);
    }
    if (cfg.fallback?.resolved.apiKey && !secrets.includes(cfg.fallback.resolved.apiKey)) {
      secrets.push(cfg.fallback.resolved.apiKey);
    }

    let messages: Message[] | undefined;
    let session: SessionWriter | undefined;
    let resumeNote: string | undefined;

    if (cfg.continueSession) {
      const loaded = await store.latest(cfg.cwd, secrets);
      if (!loaded) throw new ConfigError("no previous session for this workspace");
      messages = loaded.messages;
      session = store.attach(loaded.meta.id, secrets);
      resumeNote = `resumed ${loaded.meta.id} (${loaded.messages.length} messages)`;
    } else if (cfg.session) {
      const loaded = await store.load(cfg.session, secrets);
      if (!loaded) throw new ConfigError(`session not found: ${cfg.session}`);
      messages = loaded.messages;
      session = store.attach(cfg.session, secrets);
      resumeNote = `resumed ${cfg.session} (${loaded.messages.length} messages)`;
    } else if (!cfg.noSession && !cfg.needsProviderSetup) {
      session = await store.create(
        { cwd: cfg.cwd, provider: cfg.provider.name, model: cfg.provider.model },
        secrets,
      );
    }

    const brainClient = cfg.brain ? createBrainClient(cfg.brain) : undefined;
    const agent = new Agent({
      ...(brainClient ? { brainClient } : {}),
      provider,
      model: cfg.provider.model,
      ...(cfg.needsProviderSetup ? {} : { providerName: cfg.provider.name }),
      cwd: cfg.cwd,
      mode: cfg.mode,
      maxSteps: cfg.maxSteps,
      projectInstructions,
      ...(omarchy.detected
        ? {
            omarchy: true,
            ...(omarchy.instructions ? { globalInstructions: omarchy.instructions } : {}),
            ...(omarchy.skills.length > 0 ? { omarchySkills: omarchy.skills } : {}),
          }
        : {}),
      sessionId: session ? providerSessionId(session.id) : ephemeralProviderSessionId(),
      secrets,
      allowSensitive: cfg.allowSensitive,
      bashSandbox: cfg.bashSandbox,
      ...(fallbackAgent ? { fallback: fallbackAgent } : {}),
      ...(cfg.effort ? { effort: cfg.effort } : {}),
      ...(messages ? { messages } : {}),
      ...(session ? { session } : {}),
    });

    const truecolor = truecolorEnabled(process.env);
    const stdoutStyle = createStyle(colorEnabled(process.env, process.stdout), truecolor);
    const stderrStyle = createStyle(colorEnabled(process.env, process.stderr), truecolor);

    if (cfg.print !== undefined) {
      return await runHeadless({
        agent,
        prompt: cfg.print,
        toolStyle: stderrStyle,
        out: process.stdout,
        err: process.stderr,
        ...(options.json ? { json: true } : {}),
      });
    }

    const sessionBox: { session?: SessionWriter } = session ? { session } : {};
    const { runtime, effectiveEnv } = createCliRuntime({
      cfg,
      agent,
      store,
      secrets,
      sessionBox,
      env: runtimeEnv,
      ...(brainClient ? { brainClient } : {}),
      ...(keychain ? { keychainSave: (envName: string, secret: string) => keychain!.set(envName, secret) } : {}),
    });

    const usageSource = cfg.usage
      ? {
          fetch: async (requestedProvider: string, signal?: AbortSignal) => {
            const resolved = resolveProviderSwitch({
              name: requestedProvider,
              ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
              env: effectiveEnv(),
              customProviders: cfg.customProviders,
              modelOverrides: cfg.modelOverrides,
            });
            return fetchOpenCodeGoUsage({
              apiKey: resolved.apiKey,
              baseUrl: resolved.baseUrl,
              ...(signal ? { signal } : {}),
            });
          },
        }
      : undefined;

    if (!cfg.noTui && shouldUseTui(process.env, process.stdin, process.stdout)) {
      return await runTui({
        agent,
        style: stdoutStyle,
        info: {
          version: VERSION,
          model: cfg.needsProviderSetup ? "not connected" : modelLabel(cfg.provider),
          mode: cfg.mode,
          cwd: cfg.cwd,
          ...(cfg.effort ? { effort: cfg.effort } : {}),
        },
        runtime,
        ...(usageSource ? { usage: usageSource } : {}),
        ...(resumeNote ? { notes: [resumeNote] } : {}),
        ...(cfg.needsProviderSetup
          ? {
              setupRequired: true,
              ...(cfg.requestedProvider ? { setupProvider: cfg.requestedProvider } : {}),
            }
          : {}),
      });
    }

    const banner = formatBanner(
      {
        version: VERSION,
        model: `${modelLabel(cfg.provider)}${cfg.effort ? ` · effort ${cfg.effort}` : ""}`,
        mode: cfg.mode,
        cwd: cfg.cwd,
      },
      stdoutStyle,
    );
    return await runRepl({
      agent,
      style: stdoutStyle,
      errorStyle: stderrStyle,
      banner,
      ...(resumeNote ? { notes: [resumeNote] } : {}),
      runtime,
    });
  } catch (error) {
    const message = sanitizeTerminalText(errorMessage(error));
    if (options.json && options.print !== undefined) {
      const result = {
        ok: false,
        exitCode: 1,
        text: "",
        usage: {},
        durationMs: 0,
        steps: 0,
        tools: 0,
        toolEvents: [],
        errors: [message],
        retries: [],
      };
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return 1;
    }
    process.stderr.write(`error: ${message}\n`);
    return 1;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`error: ${sanitizeTerminalText(errorMessage(error))}\n`);
      process.exitCode = 1;
    });
}
