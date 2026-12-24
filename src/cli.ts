#!/usr/bin/env bun
import { HELP, parseArgs, ArgsError } from "./args.ts";
import { Agent } from "./agent/loop.ts";
import { loadProjectInstructions } from "./agent/prompt.ts";
import { buildRuntimeConfig } from "./config.ts";
import { createProvider, modelLabel } from "./providers/index.ts";
import { ConfigError } from "./providers/errors.ts";
import { ephemeralProviderSessionId, providerSessionId, secretsFromEnv, SessionStore, type SessionWriter } from "./session.ts";
import { runHeadless } from "./terminal/headless.ts";
import { runRepl } from "./terminal/repl.ts";
import { colorEnabled, createStyle, truecolorEnabled } from "./terminal/style.ts";
import { formatBanner } from "./terminal/transcript.ts";
import { runTui, shouldUseTui } from "./terminal/tui.ts";
import type { Message } from "./types.ts";
import { errorMessage, sanitizeTerminalText } from "./util/format.ts";
import { VERSION } from "./version.ts";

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

  try {
    const cfg = buildRuntimeConfig(options);
    const projectInstructions = await loadProjectInstructions(cfg.cwd);
    const provider = createProvider(cfg.provider);
    const store = new SessionStore(cfg.configDir);
    const secrets = secretsFromEnv();
    if (cfg.provider.apiKey && !secrets.includes(cfg.provider.apiKey)) {
      secrets.push(cfg.provider.apiKey);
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
    } else if (!cfg.noSession) {
      session = await store.create(
        { cwd: cfg.cwd, provider: cfg.provider.name, model: cfg.provider.model },
        secrets,
      );
    }

    const agent = new Agent({
      provider,
      model: cfg.provider.model,
      cwd: cfg.cwd,
      mode: cfg.mode,
      maxSteps: cfg.maxSteps,
      projectInstructions,
      sessionId: session ? providerSessionId(session.id) : ephemeralProviderSessionId(),
      secrets,
      allowSensitive: cfg.allowSensitive,
      bashSandbox: cfg.bashSandbox,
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
      });
    }

    const runtime = {
      cwd: cfg.cwd,
      provider: cfg.provider.name,
      model: cfg.provider.model,
      store,
      secrets,
      noSession: cfg.noSession,
      allowSensitive: cfg.allowSensitive,
      bashSandbox: cfg.bashSandbox,
      ...(session ? { session } : {}),
    };

    if (!cfg.noTui && shouldUseTui(process.env, process.stdin, process.stdout)) {
      return await runTui({
        agent,
        style: stdoutStyle,
        info: {
          version: VERSION,
          model: modelLabel(cfg.provider),
          mode: cfg.mode,
          cwd: cfg.cwd,
        },
        runtime,
        ...(resumeNote ? { notes: [resumeNote] } : {}),
      });
    }

    const banner = formatBanner(
      {
        version: VERSION,
        model: modelLabel(cfg.provider),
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
    process.stderr.write(`error: ${sanitizeTerminalText(errorMessage(error))}\n`);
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
