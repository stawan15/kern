import json
import unittest

from benchmarks.harbor.kern_args import (
    build_kern_args,
    collect_kern_env,
    parse_kern_model,
    parse_kern_wrapped_output,
    provider_env_names,
    sanitize_terminal_text,
)


class KernArgsTest(unittest.TestCase):
    def test_parse_provider_model(self) -> None:
        self.assertEqual(parse_kern_model("openai/gpt-5"), ("openai", "gpt-5"))
        self.assertEqual(parse_kern_model("google/gemini-3"), ("gemini", "gemini-3"))
        self.assertEqual(parse_kern_model("opencode-go/kimi-k3"), ("opencode-go", "kimi-k3"))
        self.assertEqual(
            parse_kern_model("openrouter/anthropic/claude-x"),
            ("openrouter", "anthropic/claude-x"),
        )
        self.assertEqual(parse_kern_model("bare-model"), (None, "bare-model"))
        self.assertEqual(parse_kern_model(None), (None, None))
        self.assertEqual(
            parse_kern_model("openai/gpt-5", provider_override="openrouter", model_override="x/y"),
            ("openrouter", "x/y"),
        )
        with self.assertRaises(ValueError):
            parse_kern_model("bedrock/model")

    def test_build_kern_args(self) -> None:
        args = build_kern_args(
            provider="openai",
            model="gpt-5",
            mode="auto",
            max_steps=12,
            allow_sensitive=True,
            effort="high",
        )
        self.assertEqual(
            args,
            [
                "--provider",
                "openai",
                "--model",
                "gpt-5",
                "--effort",
                "high",
                "--mode",
                "auto",
                "--max-steps",
                "12",
                "--no-session",
                "--allow-sensitive",
                "--json",
            ],
        )
        with self.assertRaises(ValueError):
            build_kern_args(mode="plan", max_steps=0)
        with self.assertRaises(ValueError):
            build_kern_args(mode="fast")
        with self.assertRaises(ValueError):
            build_kern_args(effort="max")



    def test_provider_env_forwarding(self) -> None:
        env = {
            "OPENAI_API_KEY": "sk-openai",
            "ANTHROPIC_API_KEY": "sk-anthropic",
            "KERN_BASE_URL": "https://gateway.test/v1",
            "UNRELATED": "no",
        }
        self.assertEqual(provider_env_names("openai"), ("OPENAI_API_KEY",))
        self.assertEqual(
            collect_kern_env("openai", env),
            {"OPENAI_API_KEY": "sk-openai", "KERN_BASE_URL": "https://gateway.test/v1"},
        )
        self.assertEqual(collect_kern_env("ollama", env), {"KERN_BASE_URL": "https://gateway.test/v1"})
        self.assertEqual(
            collect_kern_env(None, env),
            {
                "OPENAI_API_KEY": "sk-openai",
                "ANTHROPIC_API_KEY": "sk-anthropic",
                "KERN_BASE_URL": "https://gateway.test/v1",
            },
        )

    def test_wrapped_output_parser(self) -> None:
        payload = {
            "ok": True,
            "usage": {"inputTokens": 10, "outputTokens": 2},
            "steps": 2,
            "tools": 1,
            "errors": [],
        }
        stdout = "KERN_EXIT=0\n" + json.dumps(payload)
        self.assertEqual(parse_kern_wrapped_output(stdout), (payload, 0, None))

        payload_none, code, error = parse_kern_wrapped_output("KERN_EXIT=1\n", "boom\x1b[31m")
        self.assertIsNone(payload_none)
        self.assertEqual(code, 1)
        self.assertIn("no JSON output", error or "")
        self.assertIn("Kern exited with code 1", error or "")
        self.assertNotIn("\x1b", error or "")

        payload_none, code, error = parse_kern_wrapped_output("KERN_EXIT=0\n{bad")
        self.assertIsNone(payload_none)
        self.assertEqual(code, 0)
        self.assertIn("invalid JSON", error or "")

        payload_none, code, error = parse_kern_wrapped_output("KERN_EXIT=0\n[]")
        self.assertIsNone(payload_none)
        self.assertIn("not an object", error or "")

        payload, code, error = parse_kern_wrapped_output("KERN_EXIT=0\n" + json.dumps(payload))
        self.assertIsNotNone(payload)
        self.assertIsNone(error)

        # Valid JSON without a status marker falls back to payload.exitCode.
        payload_no_marker = {"ok": True, "exitCode": 0, "text": "done"}
        parsed, code, error = parse_kern_wrapped_output(json.dumps(payload_no_marker))
        self.assertEqual(parsed, payload_no_marker)
        self.assertEqual(code, 0)
        self.assertIsNone(error)
        parsed, code, error = parse_kern_wrapped_output(
            json.dumps({"ok": False, "exitCode": 2, "text": ""})
        )
        self.assertEqual(code, 2)
        self.assertIn("Kern exited with code 2", error or "")
        self.assertEqual(sanitize_terminal_text("a\x1b[31mb\n c"), "ab c")

if __name__ == "__main__":
    unittest.main()
