"""Lifecycle tests for the Harbor adapter using minimal stdlib Harbor stubs.

These tests do not require Harbor/Docker; they verify the adapter's contract
wiring (binary upload, prompt upload, command/env construction, metadata and
fallback log parsing).
"""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import types
import unittest
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch


def _install_harbor_stubs() -> None:
    if "harbor" in sys.modules:
        return
    harbor = types.ModuleType("harbor")
    agents = types.ModuleType("harbor.agents")
    installed = types.ModuleType("harbor.agents.installed")
    base_mod = types.ModuleType("harbor.agents.installed.base")
    env_mod = types.ModuleType("harbor.environments.base")
    models = types.ModuleType("harbor.models")
    agent_mod = types.ModuleType("harbor.models.agent")
    context_mod = types.ModuleType("harbor.models.agent.context")

    class BaseInstalledAgent:
        def __init__(
            self,
            logs_dir: Path,
            model_name: str | None = None,
            extra_env=None,
            skip_install: bool = False,
            version: str | None = None,
            **kwargs: Any,
        ):
            self.logs_dir = Path(logs_dir)
            self.model_name = model_name
            self.extra_env = dict(extra_env or {})
            self.environment_logs_dir = PurePosixPath("/logs/agent")
            self._skip_install = skip_install
            self._version = version

        def version(self) -> str | None:
            return self._version

        async def setup(self, environment) -> None:
            (self.logs_dir / "setup").mkdir(parents=True, exist_ok=True)
            if not self._skip_install:
                await self.install(environment)
            await self.configure(environment)
            if self._version is None:
                command = self.get_version_command()
                if command:
                    self._version = self.parse_version(environment.version_output)

        async def exec_as_root(self, environment, command: str, env=None, cwd=None, timeout_sec=None):
            environment.execs.append(("root", command, env))
            return SimpleNamespace(return_code=0, stdout="", stderr="")

        async def exec_as_agent(self, environment, command: str, env=None, cwd=None, timeout_sec=None):
            environment.execs.append(("agent", command, env))
            return SimpleNamespace(
                return_code=0,
                stdout=environment.next_stdout,
                stderr=environment.next_stderr,
            )

    def with_prompt_template(fn):
        return fn

    @dataclass
    class AgentContext:
        n_input_tokens: int | None = None
        n_cache_tokens: int | None = None
        n_output_tokens: int | None = None
        cost_usd: float | None = None
        metadata: dict[str, Any] | None = None

    class BaseEnvironment:
        pass

    base_mod.BaseInstalledAgent = BaseInstalledAgent
    base_mod.with_prompt_template = with_prompt_template
    env_mod.BaseEnvironment = BaseEnvironment
    context_mod.AgentContext = AgentContext
    sys.modules.update(
        {
            "harbor": harbor,
            "harbor.agents": agents,
            "harbor.agents.installed": installed,
            "harbor.agents.installed.base": base_mod,
            "harbor.environments": types.ModuleType("harbor.environments"),
            "harbor.environments.base": env_mod,
            "harbor.models": models,
            "harbor.models.agent": agent_mod,
            "harbor.models.agent.context": context_mod,
            "harbor.agents.installed.base.BaseInstalledAgent": BaseInstalledAgent,
        }
    )
    sys.modules["harbor.environments"].base = env_mod


_install_harbor_stubs()
from benchmarks.harbor.kern_agent import KernAgent  # noqa: E402
from harbor.models.agent.context import AgentContext  # noqa: E402


@dataclass
class FakeEnvironment:
    next_stdout: str = ""
    next_stderr: str = ""
    version_output: str = "kern 0.1.0\n"
    uploads: list[tuple[Path, str]] = field(default_factory=list)
    execs: list[tuple[str, str, dict[str, str] | None]] = field(default_factory=list)

    async def upload_file(self, local: Path, remote: str) -> None:
        self.uploads.append((Path(local), remote))


class KernAgentTest(unittest.TestCase):
    def _agent_with_binary(self, temp: Path, **kwargs: Any) -> KernAgent:
        binary = temp / "kern-linux-x64"
        binary.write_text("fake-binary", encoding="utf-8")
        return KernAgent(
            logs_dir=temp / "logs",
            model_name="openai/gpt-5",
            binary_path=str(binary),
            **kwargs,
        )

    def test_configure_uploads_binary_and_chmods(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            temp = Path(td)
            agent = self._agent_with_binary(temp)
            env = FakeEnvironment()
            asyncio.run(agent.configure(env))  # type: ignore[arg-type]
            self.assertEqual(len(env.uploads), 1)
            self.assertEqual(env.uploads[0][1], "/usr/local/bin/kern")
            self.assertEqual(env.uploads[0][0], (temp / "kern-linux-x64").resolve())
            self.assertEqual(env.execs[0][0], "root")
            self.assertIn("chmod 0755", env.execs[0][1])

    def test_run_uploads_prompt_passes_env_and_populates_context(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            temp = Path(td)
            agent = self._agent_with_binary(temp, max_steps=7, effort="high")
            env = FakeEnvironment()
            payload = {
                "ok": True,
                "text": "done",
                "usage": {"inputTokens": 21, "cacheReadTokens": 3, "outputTokens": 8},
                "steps": 2,
                "tools": 1,
                "durationMs": 123,
                "errors": [],
            }
            env.next_stdout = "KERN_EXIT=0\n" + json.dumps(payload)
            context = AgentContext()
            with patch.dict(
                "os.environ",
                {"OPENAI_API_KEY": "sk-host", "ANTHROPIC_API_KEY": "sk-ignore", "KERN_BASE_URL": ""},
                clear=False,
            ):
                asyncio.run(agent.run("solve the task", env, context))  # type: ignore[arg-type]
            self.assertEqual(len(env.uploads), 1)
            self.assertEqual(env.uploads[0][1], "/tmp/kern-instruction.txt")
            root_execs = [entry for entry in env.execs if entry[0] == "root"]
            self.assertTrue(any("chmod 0644 /tmp/kern-instruction.txt" in entry[1] for entry in root_execs))
            agent_execs = [entry for entry in env.execs if entry[0] == "agent"]
            self.assertEqual(len(agent_execs), 1)
            command = agent_execs[0][1]
            self.assertIn("/usr/local/bin/kern", command)
            self.assertIn("--provider", command)
            self.assertIn("--model gpt-5", command)
            self.assertIn("--max-steps 7", command)
            self.assertIn("--effort high", command)
            self.assertIn("--no-session", command)
            self.assertIn("--json", command)
            self.assertIn("KERN_EXIT=", command)
            self.assertIn("exit 0", command)
            exec_env = agent_execs[0][2] or {}
            self.assertEqual(exec_env.get("OPENAI_API_KEY"), "sk-host")
            self.assertEqual(exec_env.get("KERN_CONFIG_DIR"), "/tmp/kern-config")
            self.assertNotIn("ANTHROPIC_API_KEY", exec_env)
            self.assertEqual(context.n_input_tokens, 21)
            self.assertEqual(context.n_cache_tokens, 3)
            self.assertEqual(context.n_output_tokens, 8)
            kern_meta = (context.metadata or {}).get("kern")
            self.assertEqual(kern_meta["ok"], True)
            self.assertEqual(kern_meta["exitCode"], 0)
            self.assertEqual(kern_meta["steps"], 2)
            self.assertEqual(kern_meta["tools"], 1)
            self.assertNotIn("error", kern_meta)

    def test_run_records_failure_metadata_for_empty_invalid_or_nonzero_output(self) -> None:
        cases = [
            ("KERN_EXIT=2\n", "fatal \x1b[31mboom\n", 2, "no JSON output"),
            ("KERN_EXIT=0\nnot-json", "", 0, "invalid JSON"),
            ("KERN_EXIT=0\n[]", "", 0, "not an object"),
            ("", "", None, "exit status marker missing"),
        ]
        for stdout, stderr, expected_code, expected_error in cases:
            with self.subTest(stdout=stdout[:20]):
                with tempfile.TemporaryDirectory() as td:
                    agent = self._agent_with_binary(Path(td))
                    env = FakeEnvironment(next_stdout=stdout, next_stderr=stderr)
                    context = AgentContext()
                    asyncio.run(agent.run("task", env, context))  # type: ignore[arg-type]
                    meta = (context.metadata or {}).get("kern")
                    self.assertFalse(meta["ok"])
                    self.assertEqual(meta["exitCode"], expected_code)
                    self.assertIn(expected_error, meta["error"])
                    self.assertNotIn("\x1b", meta["error"])

    def test_populate_context_post_run_backfills_from_synced_logs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            temp = Path(td)
            logs = temp / "logs"
            logs.mkdir()
            (logs / "kern.status").write_text("0", encoding="utf-8")
            (logs / "kern.json").write_text(
                json.dumps({"ok": True, "usage": {"inputTokens": 5}, "steps": 1, "tools": 0}),
                encoding="utf-8",
            )
            agent = self._agent_with_binary(temp)
            context = AgentContext()
            agent.populate_context_post_run(context)
            self.assertEqual(context.n_input_tokens, 5)
            self.assertEqual((context.metadata or {})["kern"]["ok"], True)

            logs2 = temp / "logs2"
            logs2.mkdir()
            (logs2 / "kern.stderr").write_text("startup failed", encoding="utf-8")
            agent2 = KernAgent(logs_dir=logs2, model_name="openai/gpt-5")
            context2 = AgentContext()
            agent2.populate_context_post_run(context2)
            meta = (context2.metadata or {})["kern"]
            self.assertFalse(meta["ok"])
            self.assertIn("no JSON output", meta["error"])

    def test_setup_lifecycle_runs_configure_with_and_without_skip_install(self) -> None:
        for skip_install in (False, True):
            with self.subTest(skip_install=skip_install):
                with tempfile.TemporaryDirectory() as td:
                    temp = Path(td)
                    agent = self._agent_with_binary(temp, skip_install=skip_install)
                    env = FakeEnvironment()
                    asyncio.run(agent.setup(env))  # type: ignore[arg-type]
                    self.assertEqual(env.uploads[0][1], "/usr/local/bin/kern")
                    self.assertEqual(agent.version(), "0.1.0")
                    self.assertTrue((temp / "logs" / "setup").is_dir())

    def test_populate_context_post_run_replaces_failed_metadata_and_checks_agent_stderr(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            temp = Path(td)
            logs = temp / "logs"
            logs.mkdir()
            (logs / "kern.status").write_text("0", encoding="utf-8")
            (logs / "kern.json").write_text(
                json.dumps({"ok": True, "usage": {"inputTokens": 9}, "steps": 1, "tools": 0}),
                encoding="utf-8",
            )
            agent = self._agent_with_binary(temp)
            context = AgentContext(metadata={"kern": {"ok": False, "error": "capture failure"}})
            agent.populate_context_post_run(context)
            self.assertEqual(context.n_input_tokens, 9)
            meta = (context.metadata or {})["kern"]
            self.assertTrue(meta["ok"])
            self.assertNotIn("error", meta)

            logs_agent = temp / "logs-agent"
            (logs_agent / "agent").mkdir(parents=True)
            (logs_agent / "agent" / "kern.stderr").write_text("agent phase failed", encoding="utf-8")
            agent2 = KernAgent(logs_dir=logs_agent, model_name="openai/gpt-5")
            context2 = AgentContext(metadata={"kern": {"ok": False, "exitCode": 1}})
            agent2.populate_context_post_run(context2)
            meta2 = (context2.metadata or {})["kern"]
            self.assertFalse(meta2["ok"])
            self.assertIn("agent phase failed", meta2["error"])

    def test_populate_post_run_tries_next_candidate_and_handles_missing_status(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            temp = Path(td)
            logs = temp / "logs"
            (logs / "agent").mkdir(parents=True)
            (logs / "kern.json").write_text("not-json", encoding="utf-8")
            (logs / "agent" / "kern.json").write_text(
                json.dumps({"ok": True, "exitCode": 0, "usage": {"inputTokens": 6}}),
                encoding="utf-8",
            )
            agent = self._agent_with_binary(temp)
            context = AgentContext()
            agent.populate_context_post_run(context)
            self.assertEqual(context.n_input_tokens, 6)
            self.assertTrue((context.metadata or {})["kern"]["ok"])
            self.assertEqual((context.metadata or {})["kern"]["exitCode"], 0)

            logs2 = temp / "logs2"
            logs2.mkdir()
            (logs2 / "kern.json").write_text(
                json.dumps({"ok": True, "exitCode": 0, "text": "done"}),
                encoding="utf-8",
            )
            agent2 = KernAgent(logs_dir=logs2, model_name="openai/gpt-5")
            context2 = AgentContext()
            agent2.populate_context_post_run(context2)
            self.assertTrue((context2.metadata or {})["kern"]["ok"])
            self.assertNotIn("error", (context2.metadata or {})["kern"])

    def test_populate_post_run_appends_stderr_when_json_is_invalid(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            temp = Path(td)
            logs = temp / "logs"
            (logs / "agent").mkdir(parents=True)
            (logs / "kern.json").write_text("{broken", encoding="utf-8")
            (logs / "agent" / "kern.stderr").write_text(
                "startup exploded \x1b[31mhere", encoding="utf-8"
            )
            agent = self._agent_with_binary(temp)
            context = AgentContext()
            agent.populate_context_post_run(context)
            meta = (context.metadata or {})["kern"]
            self.assertFalse(meta["ok"])
            self.assertIn("invalid JSON", meta["error"])
            self.assertIn("startup exploded here", meta["error"])
            self.assertNotIn("\x1b", meta["error"])


if __name__ == "__main__":
    unittest.main()
