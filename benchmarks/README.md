# Benchmarking Kern

This directory contains benchmark scaffolding for evaluating Kern as a coding
harness. Automated tests and local benchmarks use deterministic local mock
providers and never need real API keys or external network access.

## Benchmark types

| Layer | Tool | Measures |
| --- | --- | --- |
| Harness overhead / regression | `benchmarks/local/run.ts` | Startup latency, tool-loop overhead, request count, token accounting under a fixed local mock provider |
| Terminal agent benchmark | `benchmarks/harbor/kern_agent.py` | Real terminal tasks in Docker via Harbor / Terminal-Bench 2.x |
| Repository issue resolution | `benchmarks/swebench/run.ts` | Generates SWE-bench predictions JSONL from local checkouts or Docker images, then the official SWE-bench evaluator scores patches |
| Generic repo tasks | `benchmarks/swebench/run.ts` local mode | Runs a repo checkout, captures `git diff`, records JSON metrics |

Public leaderboard numbers are **model + harness + prompt + toolset +
environment** combined. To compare harnesses fairly, keep the model/version,
effort/temperature, task set, network/tool access, timeout, and system prompt
equivalent, and run multiple trials per task. Report pass rate, cost/tokens,
wall time, tool calls/turns, timeouts, and failures.

## Machine-readable headless output (`--json`)

`kern -p "..." --json` prints one JSON object to stdout (requires `-p/--print`)
and suppresses human tool/retry/error lines on stderr. It only describes one
turn; use `--no-session` for isolated benchmark tasks unless testing sessions.

```json
{
  "ok": true,
  "exitCode": 0,
  "text": "final answer",
  "usage": { "inputTokens": 11, "outputTokens": 4, "cacheReadTokens": 0 },
  "durationMs": 123,
  "steps": 2,
  "tools": 1,
  "toolEvents": [
    { "name": "write", "target": "note.txt", "detail": "1 lines", "ok": true, "durationMs": 2 }
  ],
  "errors": [],
  "retries": []
}
```

Fields are additive; `usage` values are provider-reported and may be missing
on errors. Thrown agent errors and pre-run configuration errors also emit a
single JSON object with `ok: false`, `exitCode: 1`, and a sanitized `errors`
array. The existing plain `-p` output remains the default.

## Local harness overhead benchmark

```sh
bun run benchmark:local
bun benchmarks/local/run.ts --trials 5 --warmup 1 --scenarios text,write,tool-loop --json
bun benchmarks/local/run.ts --trials 3 --binary dist/kern
```

Scenarios:

- `text` — one streaming text turn, 1 mock request.
- `write` — one `write` tool call then final text, 2 mock requests.
- `tool-loop` — `write` + `read` tool calls then final text, 3 mock requests.

The runner starts a local OpenAI-compatible mock server on `127.0.0.1`, uses a
temporary workspace/config dir, strips provider keys from the child env, checks
scenario side effects and JSON output, and reports timing and token totals.
This measures **harness overhead** (not model quality). It can benchmark a
compiled release binary with `--binary`.

## SWE-bench adapter

`benchmarks/swebench/run.ts` runs Kern headlessly for each task and emits the
official predictions JSONL shape:

```json
{"instance_id":"example__repo-1","model_name_or_path":"kern/openai/gpt-5","model_patch":"diff --git ..."}
```

Tasks are JSONL objects:

```jsonl
{"instance_id":"example__repo-1","problem_statement":"Fix the bug...","repo_dir":"/tmp/checkout-at-base-commit"}
{"instance_id":"example__repo-2","problem_statement":"Fix another bug...","image":"sweb.eval.x86_64.example_1776_repo-2:latest"}
```

### Local checkout mode

Use a disposable checkout per task at the base commit. The adapter runs Kern,
then runs `git add -N .` and `git diff --no-color` to capture tracked and new
files. (This mutates the checkout's index; never point it at a working tree you
care about.)

```sh
export OPENAI_API_KEY=...
bun benchmarks/swebench/run.ts \
  --tasks tasks.jsonl \
  --predictions predictions.jsonl \
  --metrics metrics.jsonl \
  --provider openai --model gpt-5 \
  --timeout-ms 600000
```

For a custom OpenAI-compatible endpoint, use `--provider custom --model ... --base-url ...`
and export `KERN_API_KEY` (or the configured provider env var). The child
process inherits the current environment; `KERN_CONFIG_DIR` and `KERN_USAGE=0`
are set automatically per invocation.

### Docker mode

Build the standalone Linux binary first (`bun run release:artifacts` produces
`dist/release/kern-linux-x64`). Docker mode mounts the binary at
`/usr/local/bin/kern`, mounts a temp dir at `/benchmark` for the prompt/output
files, and runs in `/testbed` (the SWE-bench convention). Pass only the env
vars the agent needs via repeatable `--docker-env`; values are forwarded by
name from the host environment and never appear in argv.

```sh
export OPENAI_API_KEY=...
bun benchmarks/swebench/run.ts \
  --docker \
  --tasks tasks.jsonl \
  --predictions predictions.jsonl \
  --metrics metrics.jsonl \
  --binary dist/release/kern-linux-x64 \
  --image-template 'sweb.eval.x86_64.{instance_id_sanitized}:latest' \
  --docker-env OPENAI_API_KEY \
  --platform linux/amd64 \
  --provider openai --model gpt-5
```

On Apple Silicon/arm64 hosts use `--platform linux/amd64` for x86-only
SWE-bench images, and pre-pull images (`docker pull --platform linux/amd64 ...`)
before running so image download time does not count toward the per-task timeout.
`model_name_or_path` in predictions defaults to `kern/<provider>/<model>` and
can be overridden with `--model-name` (SWE-bench 5.x requires this field).

`{instance_id}` and `{instance_id_sanitized}` (replaces `__` with `_1776_`, the
common SWE-bench image naming convention) are expanded in the template. Use
`image` on a task when your image naming differs. Docker images must be built
or pulled first; this adapter does not build SWE-bench images itself.

### Official evaluation

Run the official SWE-bench harness on the generated predictions (check the
current SWE-bench CLI/docs for exact flags):

```sh
python -m swebench.harness.run_evaluation \
  --predictions_path predictions.jsonl \
  --dataset_name SWE-bench/SWE-bench_Lite \
  --split test \
  --max_workers 4 \
  --run_id kern-smoke
```

Start with a small subset (for example 5–20 instances) before a full run.
Metrics JSONL records per-task `ok`, `exitCode`, timeout, duration, usage,
steps, tools, errors, and patch bytes.

## Harbor / Terminal-Bench 2.x adapter

`benchmarks/harbor/kern_agent.py` is a Harbor `BaseInstalledAgent` adapter. It
uploads the host's Linux Kern binary into each task container, runs Kern
headlessly in the task environment, writes `/logs/agent/kern.json` (and
`.stderr`), and populates Harbor `AgentContext` token usage and metadata from
the JSON result.

Prerequisites: Docker, Harbor installed (`uv tool install harbor` or
`pip install harbor`), and a Linux binary built with `bun run release:artifacts`.
Set `PYTHONPATH="$PWD"` (or install the repo in editable mode) so the
`benchmarks.harbor.kern_agent` import path resolves from Harbor's console
script. Harbor CLI flag names vary slightly across versions; check
`harbor run --help` (`--agent`/`-a` with `module.path:Class`, or
`--agent-import-path` on versions that expose it, and the dataset identifier
for your installed Harbor version).

```sh
export OPENAI_API_KEY=...
PYTHONPATH="$PWD" harbor run --dataset terminal-bench@2.0 \
  --agent benchmarks.harbor.kern_agent:KernAgent \
  --model openai/gpt-5 \
  --ak binary_path="$PWD/dist/release/kern-linux-x64" \
  --ak max_steps=100
```

Useful `--ak` arguments: `binary_path`, `provider`, `model`, `mode`
(`auto`/`plan`), `max_steps`, `effort`, `allow_sensitive`. `KERN_BINARY_PATH`
can supply the binary path via environment instead. Harbor model slugs are
mapped as `provider/model` (aliases include `google` → `gemini`, `opencode` →
`opencode-go`); unknown providers such as `bedrock/...` require
`--ak provider=custom` plus `KERN_BASE_URL`/`KERN_API_KEY` in the host
environment to use a custom OpenAI-compatible endpoint.

Provider credentials and `KERN_BASE_URL` are read from the **host environment**
(the adapter maps the resolved provider's env names and passes them into the
task container via exec env, so secrets do not appear in CLI argv). Do not put
API keys in `--ae KEY=VALUE` arguments if avoidable: Harbor would expose them
in process argv and may store `--ae` values in plaintext job files. If your
Harbor setup requires `--ae`, the adapter also reads those values, but prefer
exporting the provider key in your shell (for example `export
OPENAI_API_KEY=...` or `export KERN_API_KEY=...` for custom providers).

Notes:

- The adapter uses `--no-session --json` and runs in Kern's default `auto`
  mode. Set `--ak allow_sensitive=true` if a benchmark task legitimately needs
  credential-like paths, and report that choice when comparing harnesses.
- Kern's `BaseInstalledAgent` support does not yet produce ATIF trajectories;
  verify current Terminal-Bench submission requirements before submitting
  scores to a leaderboard.
- The adapter follows Harbor's `BaseInstalledAgent` lifecycle contract
  (`setup()` calls `install()` unless skipped, then `configure()` every trial;
  `exec_as_agent(..., env=...)` adds per-exec env; `upload_file()` uploads host
  artifacts; `exec_as_agent` returns stdout/stderr/return code). It was
  developed against the Harbor 0.20-era API; re-check `harbor run --help` and
  the adapter API if you pin a different Harbor version.
- The Harbor engine, Docker images, and real provider calls are not exercised
  by the repository's unit tests. Pure helpers and the adapter lifecycle
  (with stubbed Harbor modules including `setup()`/`skip_install`) have
  standard-library Python tests:
  `python3 -m unittest benchmarks.harbor.test_kern_args benchmarks.harbor.test_kern_agent`.

## Recorded results

See `results/2026-12-27-v0.1.0/README.md` for measured baseline/after results
(Harbor Terminal-Bench 2.0 5-task subset, SWE-bench Lite 10-task subset with
official evaluator report, and local harness overhead), including model,
commands, environment caveats, and sanitized metrics/predictions. Raw logs and
credentials are intentionally not stored.

## Fairness checklist

- Fix one model/version per comparison, plus effort/thinking settings.
- Use identical tasks, checkout commits, timeouts, network access, and tool
  permissions; document any harness-specific differences.
- Run `--no-session` (or fresh config/session dirs) per task.
- Use multiple trials and report confidence intervals/medians; include failed
  and timed-out tasks in the denominator.
- Track cost/tokens, wall time, tool calls/turns, context compactions, and
  safety-sensitive behavior separately from task success.
- Do not commit API keys, provider traces containing secrets, or benchmark
  outputs (unless intended); use temporary directories.
