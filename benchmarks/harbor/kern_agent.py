"""Harbor installed-agent adapter for benchmarking Kern on Terminal-Bench 2.x.

Usage (run from the Kern repository root so the relative import path works):

    export OPENAI_API_KEY=...
    PYTHONPATH="$PWD" harbor run --dataset terminal-bench@2.0 \
      --agent benchmarks.harbor.kern_agent:KernAgent \
      --model openai/gpt-5 \
      --ak binary_path=dist/release/kern-linux-x64

Kern runs inside the task container with ``--no-session --json``; its JSON
result is written to ``/logs/agent/kern.json`` and token usage/metadata are
reported to Harbor's AgentContext. Provider API keys are read from the host
environment and passed to the container via exec env (not CLI argv).
"""

from __future__ import annotations

import json
import os
import shlex
import tempfile
from pathlib import Path
from typing import Any, override

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

from benchmarks.harbor.kern_args import (
    build_kern_args,
    collect_kern_env,
    parse_kern_model,
    parse_kern_wrapped_output,
    sanitize_terminal_text,
)

DEFAULT_BINARY_RELATIVE = "dist/release/kern-linux-x64"
REMOTE_BINARY = "/usr/local/bin/kern"
REMOTE_INSTRUCTION = "/tmp/kern-instruction.txt"


class KernAgent(BaseInstalledAgent):
    """Run a locally built Linux Kern binary inside Harbor task containers."""

    def __init__(
        self,
        *args: Any,
        binary_path: str | None = None,
        provider: str | None = None,
        model: str | None = None,
        mode: str = "auto",
        max_steps: int = 100,
        effort: str | None = None,
        allow_sensitive: bool = False,
        **kwargs: Any,
    ) -> None:
        super().__init__(*args, **kwargs)
        self._binary_path_option = binary_path
        self._provider_override = provider
        self._model_override = model
        self._mode = mode
        self._max_steps = max_steps
        self._effort = effort
        self._allow_sensitive = allow_sensitive

    @staticmethod
    @override
    def name() -> str:
        return "kern"

    @override
    def get_version_command(self) -> str | None:
        return f"{REMOTE_BINARY} --version"

    @override
    def parse_version(self, stdout: str) -> str:
        text = stdout.strip()
        return text.removeprefix("kern ").strip() if text.startswith("kern ") else text

    def _resolve_binary_path(self) -> Path:
        raw = (
            self._binary_path_option
            or os.environ.get("KERN_BINARY_PATH")
            or str(Path.cwd() / DEFAULT_BINARY_RELATIVE)
        )
        binary = Path(raw).expanduser().resolve()
        if not binary.is_file():
            raise FileNotFoundError(
                f"Kern Linux binary not found at {binary}. Build it with "
                "`bun run release:artifacts` or pass --ak binary_path=..."
            )
        return binary

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        # The binary is uploaded from the host on every trial in configure()
        # so --ak skip_install=true keeps working with the same artifact.
        return None

    @override
    async def configure(self, environment: BaseEnvironment) -> None:
        binary = self._resolve_binary_path()
        await environment.upload_file(binary, REMOTE_BINARY)
        await self.exec_as_root(
            environment,
            command=f"chmod 0755 {shlex.quote(REMOTE_BINARY)}",
        )

    @staticmethod
    def _record_metadata(
        context: AgentContext,
        *,
        payload: dict[str, Any] | None,
        exit_code: int | None,
        error: str | None,
    ) -> None:
        if payload is not None:
            usage = payload.get("usage")
            if isinstance(usage, dict):
                input_tokens = usage.get("inputTokens")
                cache_tokens = usage.get("cacheReadTokens")
                output_tokens = usage.get("outputTokens")
                if isinstance(input_tokens, int):
                    context.n_input_tokens = input_tokens
                if isinstance(cache_tokens, int):
                    context.n_cache_tokens = cache_tokens
                if isinstance(output_tokens, int):
                    context.n_output_tokens = output_tokens
        metadata = dict(context.metadata or {})
        kern_meta: dict[str, Any] = {
            "ok": payload is not None and bool(payload.get("ok")) and error is None,
            "exitCode": exit_code,
        }
        if payload is not None:
            kern_meta.update(
                {
                    "steps": payload.get("steps"),
                    "tools": payload.get("tools"),
                    "durationMs": payload.get("durationMs"),
                    "errors": payload.get("errors", []),
                }
            )
        else:
            kern_meta["errors"] = []
        if error:
            kern_meta["error"] = error
        metadata["kern"] = kern_meta
        context.metadata = metadata

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        metadata = dict(context.metadata or {})
        existing = metadata.get("kern")
        if isinstance(existing, dict) and existing.get("ok") is True and not existing.get("error"):
            return
        logs_candidates = (
            self.logs_dir / "kern.json",
            self.logs_dir / "agent" / "kern.json",
        )
        last_failure: tuple[int | None, str | None] | None = None
        for candidate in logs_candidates:
            if not candidate.is_file():
                continue
            stderr_path = candidate.with_name("kern.stderr")
            stderr = (
                stderr_path.read_text(encoding="utf-8", errors="replace")
                if stderr_path.is_file()
                else ""
            )
            raw = candidate.read_text(encoding="utf-8", errors="replace")
            status_path = candidate.with_name("kern.status")
            if status_path.is_file():
                raw = f"KERN_EXIT={status_path.read_text(encoding='utf-8').strip()}\n{raw}"
            payload, exit_code, error = parse_kern_wrapped_output(raw, stderr)
            if payload is not None:
                self._record_metadata(context, payload=payload, exit_code=exit_code, error=error)
                return
            last_failure = (exit_code, error)

        # Preserve startup/stderr diagnostics from either synced log location,
        # even when a kern.json candidate was truncated or invalid.
        stderr_diagnostics: list[str] = []
        for stderr_path in (
            self.logs_dir / "kern.stderr",
            self.logs_dir / "agent" / "kern.stderr",
        ):
            if not stderr_path.is_file():
                continue
            stderr = sanitize_terminal_text(
                stderr_path.read_text(encoding="utf-8", errors="replace")
            )
            if stderr:
                tail = stderr[-200:]
                if tail not in stderr_diagnostics:
                    stderr_diagnostics.append(tail)

        if last_failure is not None:
            exit_code, error = last_failure
            if stderr_diagnostics:
                suffix = f"stderr: {' | '.join(stderr_diagnostics)}"
                if error is None or not all(tail in error for tail in stderr_diagnostics):
                    error = f"{error}; {suffix}" if error else suffix
            self._record_metadata(context, payload=None, exit_code=exit_code, error=error)
            return
        if stderr_diagnostics:
            _, exit_code, error = parse_kern_wrapped_output("", " ".join(stderr_diagnostics))
            self._record_metadata(context, payload=None, exit_code=exit_code, error=error)

    @override
    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        provider, model = parse_kern_model(
            self.model_name,
            provider_override=self._provider_override,
            model_override=self._model_override,
        )
        args = build_kern_args(
            provider=provider,
            model=model,
            mode=self._mode,
            max_steps=self._max_steps,
            allow_sensitive=self._allow_sensitive,
            effort=self._effort,
            json_output=True,
        )
        kern_command = " ".join([REMOTE_BINARY, *(shlex.quote(arg) for arg in args)])
        logs_dir = shlex.quote(str(self.environment_logs_dir))
        stdout_log = shlex.quote(f"{self.environment_logs_dir}/kern.json")
        stderr_log = shlex.quote(f"{self.environment_logs_dir}/kern.stderr")
        status_log = shlex.quote(f"{self.environment_logs_dir}/kern.status")

        with tempfile.TemporaryDirectory(prefix="kern-harbor-") as temp_dir:
            instruction_file = Path(temp_dir) / "instruction.txt"
            instruction_file.write_text(instruction, encoding="utf-8")
            await environment.upload_file(instruction_file, REMOTE_INSTRUCTION)
        await self.exec_as_root(
            environment,
            command=f"chmod 0644 {shlex.quote(REMOTE_INSTRUCTION)}",
        )

        # Always exit 0 so the wrapper can parse Kern's status/JSON; the
        # actual Kern status is embedded as a marker line and metadata.
        command = (
            f"mkdir -p {logs_dir}; set +e; "
            f"{kern_command} -p \"$(cat {shlex.quote(REMOTE_INSTRUCTION)})\" "
            f"> {stdout_log} 2> {stderr_log}; code=$?; "
            f"printf '%s' \"$code\" > {status_log}; "
            f"printf 'KERN_EXIT=%s\\n' \"$code\"; "
            f"cat {stdout_log}; cat {stderr_log} >&2; exit 0"
        )
        host_env = {**os.environ, **self.extra_env}
        exec_env = collect_kern_env(provider, host_env)
        exec_env["KERN_CONFIG_DIR"] = "/tmp/kern-config"
        result = await self.exec_as_agent(environment, command=command, env=exec_env)
        payload, exit_code, error = parse_kern_wrapped_output(
            result.stdout or "", result.stderr or ""
        )
        self._record_metadata(context, payload=payload, exit_code=exit_code, error=error)
