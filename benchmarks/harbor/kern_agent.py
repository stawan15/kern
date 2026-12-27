"""Harbor installed-agent adapter for benchmarking Kern on Terminal-Bench 2.x.

Usage (run from the Kern repository root so the relative import path works):

    export OPENAI_API_KEY=...
    harbor run --dataset terminal-bench@2.0 \
      --agent-import-path benchmarks.harbor.kern_agent:KernAgent \
      --model openai/gpt-5 \
      --ak binary_path=dist/release/kern-linux-x64 \
      --ae OPENAI_API_KEY=$OPENAI_API_KEY

Kern runs inside the task container with ``--no-session --json``; its JSON
result is written to ``/logs/agent/kern.json`` and token usage/metadata are
reported to Harbor's AgentContext.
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

from benchmarks.harbor.kern_args import build_kern_args, parse_kern_model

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
        max_steps: int = 40,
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
    def _apply_json_to_context(context: AgentContext, payload: dict[str, Any]) -> None:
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
        metadata["kern"] = {
            "ok": payload.get("ok"),
            "exitCode": payload.get("exitCode"),
            "steps": payload.get("steps"),
            "tools": payload.get("tools"),
            "durationMs": payload.get("durationMs"),
            "errors": payload.get("errors", []),
        }
        context.metadata = metadata

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        # Backfill context if the trial logs were synced but parsing in run()
        # did not happen (for example after a timeout/retry boundary).
        for candidate in (self.logs_dir / "kern.json", self.logs_dir / "agent" / "kern.json"):
            try:
                if candidate.is_file():
                    payload = json.loads(candidate.read_text(encoding="utf-8"))
                    if isinstance(payload, dict):
                        self._apply_json_to_context(context, payload)
                    return
            except (OSError, ValueError):
                continue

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

        with tempfile.TemporaryDirectory(prefix="kern-harbor-") as temp_dir:
            instruction_file = Path(temp_dir) / "instruction.txt"
            instruction_file.write_text(instruction, encoding="utf-8")
            await environment.upload_file(instruction_file, REMOTE_INSTRUCTION)
        await self.exec_as_root(
            environment,
            command=f"chmod 0644 {shlex.quote(REMOTE_INSTRUCTION)}",
        )

        command = (
            f"mkdir -p {logs_dir}; "
            f"KERN_CONFIG_DIR=/tmp/kern-config {kern_command} "
            f"-p \"$(cat {shlex.quote(REMOTE_INSTRUCTION)})\" "
            f"2> {stderr_log} | tee {stdout_log}"
        )
        result = await self.exec_as_agent(environment, command=command)
        lines = [line for line in (result.stdout or "").strip().splitlines() if line.strip()]
        if lines:
            try:
                payload = json.loads(lines[-1])
                if isinstance(payload, dict):
                    self._apply_json_to_context(context, payload)
            except json.JSONDecodeError:
                # Keep the raw logs for debugging; metadata reports the issue.
                metadata = dict(context.metadata or {})
                metadata["kern"] = {"parseError": "invalid JSON result from kern"}
                context.metadata = metadata
