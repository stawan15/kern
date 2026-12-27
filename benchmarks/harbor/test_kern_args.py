import unittest

from benchmarks.harbor.kern_args import build_kern_args, parse_kern_model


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


if __name__ == "__main__":
    unittest.main()
