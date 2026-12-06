#!/usr/bin/env python3
"""Translate the bundled example caption through the same runner as Chrome."""
import argparse
import json
from pathlib import Path

from host import LessonError, run_model, validate
from providers import GROK_MODEL, Provider, ProviderError, load_provider


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--demo", action="store_true", help="Use the offline one-caption adapter")
    group.add_argument("--provider-config", type=Path, help="Use the selected real provider configuration")
    group.add_argument("--grok", action="store_true", help="Send one translation to Grok Build CLI")
    group.add_argument("--codex", action="store_true", help="Send one translation to the default Codex model")
    args = parser.parse_args()
    try:
        if args.demo:
            adapter = Path(__file__).resolve().parent / "examples/criteria_adapter.py"
            provider = Provider("offline-criteria-example", str(adapter))
        elif args.grok:
            provider = Provider(GROK_MODEL, str(Path(__file__).resolve().with_name("grok_adapter.py")))
        elif args.provider_config:
            provider = load_provider(args.provider_config)
        else:
            provider = Provider()
        payload = validate({"type": "translate", "target": "But how to set the criteria?", "language": "zh-CN"})
        result = run_model(payload, translate=True, provider=provider, watch_port=False)
    except (LessonError, OSError, ProviderError) as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
