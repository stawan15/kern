"""Pure argument/model parsing helpers shared by the Harbor adapter.

Kept dependency-free so they can be tested without Harbor installed.
"""

from __future__ import annotations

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
    max_steps: int = 40,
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
