# Benchmark results — 2026-12-27

Recorded results for Kern `0.1.0` (`main` at `a651fc0`, including the
default max-steps increase to 100). Model/provider for the Harbor and
SWE-bench runs: `opencode-go/deepseek-v4.1-flash` (OpenCode Go, `--provider
opencode-go`). The local harness run uses a deterministic local mock provider.
No API keys or secrets are stored in this directory; run commands used
environment variables.

## Summary

| Benchmark | Scope | Result |
| --- | --- | --- |
| Local mock-provider harness | 3 scenarios × 5 trials, compiled `dist/kern` | all ok; median 24–27 ms |
| Terminal-Bench 2.0 | 5-task subset, baseline (max steps 40) | Harbor mean **0.50** (2×1.0, 2×0.0, 1 env error) |
| Terminal-Bench 2.0 | same 5-task subset, max steps 100 + env timeout multiplier 3 | Harbor mean **0.60** (3×1.0 incl. one AgentTimeoutError, 2×0.0) |
| SWE-bench Lite | deterministic 10-task subset, max steps 100 | official evaluator: **8 / 10 resolved (80%)** |

## Terminal-Bench 2.0 (Harbor 0.31.0)

Dataset: `terminal-bench/terminal-bench-2`
(`sha256:c6fc2e2382c1dbae99b2d5ecd2f4f4a60c3c01e0d84642d69b4afd92e99d078b`),
5-task subset (`--n-tasks 5`), Docker environment, Linux Kern binary
`dist/release/kern-linux-x64`, `--n-concurrent 2`.

Baseline (`--ak max_steps` default 40):
[`terminal-bench-2-subset5-baseline.json`](terminal-bench-2-subset5-baseline.json)

| task | reward | steps / tools | tokens in / out |
| --- | ---: | --- | --- |
| build-pov-ray | 1.0 | 28 / 37 | 291,939 / 6,849 |
| circuit-fibsqrt | 1.0 | 26 / 30 | 551,221 / 212,387 |
| make-mips-interpreter | 0.0 | hit 40-step cap | — |
| video-processing | 0.0 | hit 40-step cap | — |
| overfull-hbox | exception | EnvironmentStartTimeoutError (600s) | — |

Rerun after raising the default step budget to 100 (MR !25), also with
`--environment-build-timeout-multiplier 3`:
[`terminal-bench-2-subset5-maxsteps100.json`](terminal-bench-2-subset5-maxsteps100.json)

| task | reward | steps / tools | duration | tokens in / cache / out |
| --- | ---: | --- | --- | --- |
| build-pov-ray | 1.0 | 74 / 82 | 454.8s | 1,784,801 / 1,734,144 / 27,457 |
| circuit-fibsqrt | 1.0 | 39 / 40 | 832.5s | 1,051,227 / 1,000,704 / 151,744 |
| make-mips-interpreter | 0.0 | hit 100-step cap | 1128.4s | — |
| video-processing | 0.0 | hit 100-step cap | 1340.3s | — |
| overfull-hbox | 1.0 (AgentTimeoutError) | — | — | — |

Run time: 47m10s baseline, 47m30s rerun. Notes:

- `overfull-hbox` baseline timed out starting the environment while SWE-bench
  images were also being pulled; rerun with the build timeout multiplier
  produced reward 1.0 but ended with `AgentTimeoutError`.
- **Comparison caveat:** the rerun changed two variables (max steps 40→100 and
  environment build timeout multiplier 1→3). The Harbor mean 0.50→0.60
  reflects `overfull-hbox` recovering from `EnvironmentStartTimeoutError`
  (null reward) to reward 1.0 with `AgentTimeoutError`; it does not isolate
  the effect of the step-cap increase. `build-pov-ray` and `circuit-fibsqrt`
  were already resolved at 40 steps, while `make-mips-interpreter` and
  `video-processing` still hit the 100-step cap. Further gains would need a
  larger step/time budget or a stronger model (not run here).

## SWE-bench Lite subset (10 tasks)

Official evaluator: `swebench 5.0.2`, dataset
`SWE-bench/SWE-bench_Lite` (test split, 300 instances). Deterministic subset:
first instance per selected repo (10 repos, excluding astropy/django to bound
runtime):

- matplotlib, seaborn, flask, requests, xarray, pylint, pytest,
  scikit-learn, sphinx, sympy (full instance IDs in
  [`swe-bench-lite-subset10/summary.json`](swe-bench-lite-subset10/summary.json)).

Commands: Kern adapter Docker mode with `--platform linux/amd64` (SWE-bench
images are x86_64-only; host is Apple Silicon), `--max-steps 100`, image
pre-pulled; `seaborn` needed a 20-minute retry timeout (initial 10-minute
attempt timed out), all other tasks completed within 10 minutes. Then:

```sh
swebench eval SWE-bench/SWE-bench_Lite -p predictions.jsonl -j 2 --timeout 900
```

Result: **8 resolved / 10 submitted** (80%) — resolved: matplotlib, seaborn,
xarray, pylint, pytest, scikit-learn, sphinx, sympy; unresolved: flask
(remaining `assert "."` path not converted to `ValueError`), requests.

- Artifacts: [`predictions.jsonl`](swe-bench-lite-subset10/predictions.jsonl),
  [`metrics.jsonl`](swe-bench-lite-subset10/metrics.jsonl),
  [`official-report.json`](swe-bench-lite-subset10/official-report.json),
  [`summary.json`](swe-bench-lite-subset10/summary.json).
- Solver totals: 392 steps, 440 tools, 7,504,284 input tokens, 7,202,560
  cached input tokens, 181,465 output tokens, ~41 minutes of task runtime.
- **Environment limitation:** an official evaluator check with the dataset's
  gold patch for `psf__requests-1963` also returned unresolved because two
  tests fail on SSL certificate/external HTTP in this container environment
  (`test_pyopenssl_redirect`, `test_stream_timeout`). That makes 10/10
  unreachable in this environment without changing the evaluator environment;
  8/10 is the measured result for this subset.

## Local harness overhead benchmark

Compiled `dist/kern`, mock provider, 5 trials with 1 warmup
([`local-harness.json`](local-harness.json)):

| scenario | ok | median ms | requests | tokens in / out (5 trials) |
| --- | --- | ---: | ---: | --- |
| text | yes | 24 | 1 | 50 / 10 |
| write | yes | 27 | 2 | 100 / 20 |
| tool-loop | yes | 27 | 3 | 150 / 30 |

## Reproduction notes

- Machine: macOS Apple Silicon, Docker Desktop, Python 3.14 venvs for Harbor
  0.31.0 and SWE-bench 5.0.2.
- Use fresh temporary config/session directories; never commit the API key or
  raw provider logs. Harbor/SWE-bench logs contain prompt/tool output, so only
  the sanitized summaries/patches/metrics above are stored.
- These are subset measurements with one trial per task, not official
  full-suite leaderboard scores; model sampling and task selection matter.
