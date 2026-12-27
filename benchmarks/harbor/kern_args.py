"""Pure argument/model parsing helpers shared by the Harbor adapter.

Kept dependency-free so they can be tested without Harbor installed.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from typing import Any

KERN_PROVIDER_ALIASES = {
    "google": "gemini",
    "google-ai": "gemini",
    "opencode": "opencode-go",
    "open-code-go": "opencode-go",
    "opencode_go": "opencode-go",
    "x-ai": "xai",
    "moonshot-ai": "moonshot",
}

KERN_PROVIDERS = frozenset(
    {
        "openai",
        "anthropic",
        "opencode-go",
        "openrouter",
        "groq",
        "deepseek",
        "xai",
        "mistral",
        "gemini",
        "moonshot",
        "zai",
        "minimax",
        "together",
        "fireworks",
        "cerebras",
        "perplexity",
        "dashscope",
        "ollama",
        "lmstudio",
        "custom",
    }
)


def parse_kern_model(
    model_name: str | None,
    *,
    provider_override: str | None = None,
    model_override: str | None = None,
) -> tuple[str | None, str | None]:
    """Map Harbor's ``provider/model`` slug to Kern ``--provider``/``--model``."""
    raw = (model_name or "").strip()
    provider: str | None = None
    model: str | None = None
    if "/" in raw:
        head, tail = raw.split("/", 1)
        head = head.strip().lower()
        provider = KERN_PROVIDER_ALIASES.get(head, head) or None
        model = tail.strip() or None
    elif raw:
        model = raw

    if provider_override is not None:
        override = provider_override.strip().lower()
        provider = KERN_PROVIDER_ALIASES.get(override, override) or None
    if model_override is not None:
        model = model_override.strip() or None

    if provider is not None and provider not in KERN_PROVIDERS:
        raise ValueError(
            f"provider {provider!r} is not a Kern provider; pass --ak provider=custom "
            "with custom provider env/flags or map it in the adapter"
        )
    return provider, model


def build_kern_args(
    *,
    provider: str | None = None,
    model: str | None = None,
    mode: str = "auto",
    max_steps: int = 100,
    allow_sensitive: bool = False,
    effort: str | None = None,
    json_output: bool = True,
) -> list[str]:
    """Build deterministic headless Kern flags for benchmark runs."""
    if mode not in ("auto", "plan"):
        raise ValueError(f"mode must be auto or plan (got {mode!r})")
    if not isinstance(max_steps, int) or max_steps < 1 or max_steps > 500:
        raise ValueError("max_steps must be an integer between 1 and 500")
    args: list[str] = []
    if provider:
        args.extend(["--provider", provider])
    if model:
        args.extend(["--model", model])
    if effort:
        normalized = effort.strip().lower()
        if normalized not in ("low", "medium", "high", "off"):
            raise ValueError("effort must be low, medium, high or off")
        args.extend(["--effort", normalized])
    args.extend(["--mode", mode, "--max-steps", str(max_steps), "--no-session"])
    if allow_sensitive:
        args.append("--allow-sensitive")
    if json_output:
        args.append("--json")
    return args


PROVIDER_KEY_ENVS: dict[str, tuple[str, ...]] = {
    "openai": ("OPENAI_API_KEY",),
    "anthropic": ("ANTHROPIC_API_KEY",),
    "opencode-go": ("OPENCODE_API_KEY", "OPENCODE_GO_API_KEY"),
    "openrouter": ("OPENROUTER_API_KEY",),
    "groq": ("GROQ_API_KEY",),
    "deepseek": ("DEEPSEEK_API_KEY",),
    "xai": ("XAI_API_KEY",),
    "mistral": ("MISTRAL_API_KEY",),
    "gemini": ("GEMINI_API_KEY",),
    "moonshot": ("MOONSHOT_API_KEY",),
    "zai": ("ZAI_API_KEY",),
    "minimax": ("MINIMAX_API_KEY",),
    "together": ("TOGETHER_API_KEY",),
    "fireworks": ("FIREWORKS_API_KEY",),
    "cerebras": ("CEREBRAS_API_KEY",),
    "perplexity": ("PERPLEXITY_API_KEY",),
    "dashscope": ("DASHSCOPE_API_KEY",),
    "custom": ("KERN_API_KEY",),
}

_ALL_PROVIDER_ENV_NAMES = tuple(
    dict.fromkeys(name for names in PROVIDER_KEY_ENVS.values() for name in names)
)


def provider_env_names(provider: str | None) -> tuple[str, ...]:
    """Host env vars needed by Kern for a resolved provider (None = any)."""
    if provider is None:
        return _ALL_PROVIDER_ENV_NAMES
    return PROVIDER_KEY_ENVS.get(provider, ())


def collect_kern_env(provider: str | None, env: Mapping[str, str]) -> dict[str, str]:
    """Select provider credentials/base URL from host env without argv exposure."""
    names = [*provider_env_names(provider), "KERN_BASE_URL"]
    return {name: env[name] for name in names if name in env and env[name]}


def sanitize_terminal_text(value: str) -> str:
    cleaned = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "", value)
    cleaned = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", cleaned)
    cleaned = re.sub(r"\x1b[ -/]*[0-~]", "", cleaned)
    cleaned = re.sub(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]", "", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def parse_kern_wrapped_output(
    stdout: str,
    stderr: str = "",
) -> tuple[dict[str, Any] | None, int | None, str | None]:
    """Parse ``KERN_EXIT=<code>`` marker + JSON emitted by the Harbor wrapper.

    Returns ``(payload, exit_code, error)``. Never raises on malformed output;
    the error string is sanitized/truncated for metadata/log safety.
    """
    lines = stdout.splitlines()
    exit_code: int | None = None
    if lines and lines[0].startswith("KERN_EXIT="):
        raw_code = lines[0].split("=", 1)[1].strip()
        if re.fullmatch(r"-?\d+", raw_code):
            exit_code = int(raw_code)
        lines = lines[1:]
    json_text = "\n".join(lines).strip()
    stderr_tail = sanitize_terminal_text(stderr)[-200:]
    error: str | None = None
    payload: dict[str, Any] | None = None
    if not json_text:
        error = "Kern produced no JSON output"
    else:
        try:
            parsed: Any = json.loads(json_text)
        except json.JSONDecodeError:
            error = "Kern produced invalid JSON output"
        else:
            if isinstance(parsed, dict):
                payload = parsed
            else:
                error = "Kern JSON result is not an object"
    if exit_code is None and payload is not None:
        embedded = payload.get("exitCode")
        if isinstance(embedded, int) and not isinstance(embedded, bool):
            exit_code = embedded
    if exit_code is None:
        marker_error = "Kern exit status marker missing"
        error = f"{error}; {marker_error}" if error else marker_error
    elif exit_code != 0:
        exit_error = f"Kern exited with code {exit_code}"
        error = f"{error}; {exit_error}" if error else exit_error
    if error and stderr_tail:
        error = f"{error}: {stderr_tail}"
    if error:
        error = error[:400]
    return payload, exit_code, error
