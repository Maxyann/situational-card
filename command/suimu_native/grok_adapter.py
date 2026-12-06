#!/usr/bin/env python3
"""Translate Suimu protocol v1 into a single, tool-free Grok Build CLI request."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


def grok_binary():
    for candidate in (shutil.which("grok"), "/opt/homebrew/bin/grok", "/usr/local/bin/grok"):
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return candidate
    raise ValueError("Install Grok Build CLI and sign in with grok login.")


def generate(request):
    if request["version"] != 1:
        raise ValueError("Unsupported protocol version")
    # A nonempty allowlist disables default tool injection. Removing its single
    # item then leaves no allowed built-in tools, even on versions ignoring an empty list.
    argv = [grok_binary(), "--single", "--output-format", "json", "--max-turns", "1",
            "--tools", "todo_write", "--disallowed-tools", "todo_write", "--deny", "*",
            "--no-memory", "--no-plan", "--no-subagents", "--disable-web-search", "--sandbox", "enabled",
            "--permission-mode", "dontAsk", "--model", request["model"], "--reasoning-effort", request["reasoningEffort"],
            "--system-prompt-override", request["instructions"], "--json-schema", json.dumps(request["schema"])]
    run = subprocess.run(argv, input=json.dumps(request["input"], ensure_ascii=False),
                         stdout=subprocess.PIPE, encoding="utf-8", check=True)
    envelope = json.loads(run.stdout)
    if not isinstance(envelope, dict) or envelope.get("is_error"):
        raise ValueError("Grok Build returned an error.")
    value = envelope.get("structuredOutput", envelope.get("structured_output"))
    if not isinstance(value, dict) or not all(key in value for key in request["schema"]["required"]):
        raise ValueError("Grok Build returned no matching structured result.")
    return value


if __name__ == "__main__":
    try:
        answer = generate(json.load(sys.stdin))
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as exc:
        # CalledProcessError's default text contains the full model invocation.
        sys.exit("Grok Build request failed." if isinstance(exc, subprocess.CalledProcessError) else str(exc))
    print(json.dumps(answer, ensure_ascii=False))
