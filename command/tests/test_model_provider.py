"""Check real stdio framing, shared prompts and the built-in Codex invocation."""
import json
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

NATIVE = Path(__file__).resolve().parents[1] / "suimu_native"
sys.path.insert(0, str(NATIVE))
import host
import providers
import grok_adapter


class ProviderTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.runtime = Path(directory.name)
        self.config = self.runtime / "provider.json"
        self.settings = {"kind": "stdio", "model": "criteria-test",
                         "executable": str(NATIVE / "examples/criteria_adapter.py")}
        self.config.write_text(json.dumps(self.settings))
        self.provider = providers.load_provider(self.config)
        self.caption = "But how to set the criteria?"

    def test_track_and_explanation_share_the_adapter(self):
        lesson = host.run_model({"target": self.caption}, provider=self.provider, watch_port=False)
        self.assertEqual(lesson["lesson"]["chunks"][0]["phrase"], "set the criteria")
        for mode, task in (("translate", "review"), ("extract", "extract")):
            with self.subTest(task=task):
                payload = {"mode": mode, "targets": [{"i": 0, "text": self.caption}]}
                args, packet = providers.invocation(self.provider, self.runtime, host.PROMPTS, payload, False, True)
                self.assertEqual(args, [self.settings["executable"]])
                self.assertEqual(packet["task"], task)
                self.assertEqual(packet["input"], payload)
                self.assertEqual(packet["model"], self.provider.model)
                self.assertTrue(packet["instructions"])
                result = host.run_model(payload, track=True, provider=self.provider, watch_port=False)
                expected_keys = packet["schema"]["properties"]["rows"]["items"]["required"]
                self.assertEqual(set(result["rows"][0]), set(expected_keys))

    def test_chrome_native_frame_uses_installed_configuration(self):
        for filename in ("host.py", "providers.py"):
            shutil.copy(NATIVE / filename, self.runtime)
        for filename in ("translator.txt", "translation-schema.json"):
            shutil.copy(host.PROMPTS / filename, self.runtime)
        message = json.dumps({"type": "translate", "target": self.caption, "language": "zh-CN"}).encode()
        with subprocess.Popen([sys.executable, "-B", str(self.runtime / "host.py")], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            try:
                proc.stdin.write(struct.pack("=I", len(message)) + message)
                proc.stdin.flush()
                proc.wait(timeout=10)  # Chrome keeps the port open until it receives a reply.
            finally:
                if proc.poll() is None:
                    proc.kill()
            self.assertEqual(proc.returncode, 0, proc.stderr.read())
            raw = proc.stdout.read()
        length, = struct.unpack("=I", raw[:4])
        self.assertEqual(len(raw) - 4, length)
        reply = json.loads(raw[4:])
        self.assertEqual(reply, {"ok": True, "source": "model", "model": "criteria-test", "translation": "可是，怎样制定评估标准呢？"})

    def test_default_codex_and_local_configuration(self):
        provider = providers.load_provider(self.runtime / "missing.json", optional=True)
        with patch.object(providers, "codex_binary", return_value="codex"):
            args, payload = providers.invocation(provider, self.runtime, host.PROMPTS, {"target": self.caption}, True, False)
        self.assertIn(provider.model, args)
        self.assertIn("translation-schema.json", Path(args[args.index("--output-schema") + 1]).name)
        self.assertEqual(payload, {"target": self.caption})
        for invalid in ({"kind": "stdio", "model": "test", "executable": "relative"},
                        {"kind": "unknown"}, {**self.settings, "shell": True}):
            with self.subTest(config=invalid):
                self.config.write_text(json.dumps(invalid))
                with self.assertRaises(providers.ProviderError):
                    providers.load_provider(self.config)

    def test_failed_adapter_returns_provider_neutral_error(self):
        with self.assertRaisesRegex(host.LessonError, "模型适配器"):
            host.run_model({"target": "A different caption."}, provider=self.provider, watch_port=False)

    def test_grok_calls_one_tool_free_turn_and_reads_only_structured_output(self):
        payload = {"target": self.caption, "language": "zh-CN"}
        _, packet = providers.invocation(self.provider, self.runtime, host.PROMPTS, payload, True, False)
        output = {"translation": "但标准要怎么定呢？"}
        result = subprocess.CompletedProcess([], 0, json.dumps({"structuredOutput": output, "text": "ignored"}))
        with patch.object(grok_adapter, "grok_binary", return_value="grok"), \
                patch.object(subprocess, "run", return_value=result) as run:
            self.assertEqual(grok_adapter.generate(packet), output)
            argv = run.call_args.args[0]
            self.assertEqual(argv[argv.index("--tools") + 1], argv[argv.index("--disallowed-tools") + 1])
            self.assertEqual(argv[argv.index("--max-turns") + 1], "1")
            self.assertEqual(json.loads(run.call_args.kwargs["input"]), payload)
            result.stdout = json.dumps({"text": "text only"})
            with self.assertRaisesRegex(ValueError, "structured result"):
                grok_adapter.generate(packet)


if __name__ == "__main__":
    unittest.main()
