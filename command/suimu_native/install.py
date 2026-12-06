#!/usr/bin/env python3
"""Register this project's subtitle and vocabulary helper with Chrome on macOS."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import subprocess
import tempfile

from providers import GROK_MODEL, Provider, ProviderError, load_provider

NAME = "org.situationalcard.suimu"
NATIVE = Path(__file__).resolve().parent
PROJECT = NATIVE.parent.parent
EXTENSION = PROJECT / "interfaces/browser/suimu"
PROMPTS = PROJECT / "skill/prompts/suimu"
DATABASE = PROJECT / "data" / "Vocabulary Database.sqlite3"


def chrome_id(key):
    digest = hashlib.sha256(key).hexdigest()[:32]
    return "".join(chr(ord("a") + int(n, 16)) for n in digest)


def extension_ids(directories, ids):
    manifest = json.loads((EXTENSION / "manifest.json").read_text())
    if manifest.get("key"):
        ids.add(chrome_id(base64.b64decode(manifest["key"])))
    else:
        for directory in directories:
            if directory.resolve() != EXTENSION:
                raise ValueError("扩展目录应指向当前随幕插件的文件夹。")
            for path in (directory.absolute(), directory.resolve()):
                ids.add(chrome_id(os.fsencode(str(path))))
    if not all(re.fullmatch(r"[a-p]{32}", item) for item in ids):
        raise ValueError("Chrome 扩展 ID 应为 32 位 a–p 字母。")
    return sorted(ids)


def replace_file(path, content, mode):
    """Publish a complete file even when a previous native helper is running."""
    if path.is_file() and path.read_bytes() == content:
        if path.stat().st_mode & 0o777 != mode:
            path.chmod(mode)
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        temporary = Path(tmp.name)
        try:
            tmp.write(content)
            tmp.flush()
            temporary.chmod(mode)
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
    try:
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def stage(runtime, db=None, provider=None):
    database = (db or DATABASE).expanduser().resolve()
    if not database.is_file():
        raise ValueError("请先在项目根目录运行 python3 scripts/sample_db.py，生成案例词库。")
    prior = runtime / "provider.json"
    if provider is None:
        provider = load_provider(prior, optional=True)
    runtime.mkdir(parents=True, exist_ok=True, mode=0o700)
    runtime.chmod(0o700)
    with tempfile.TemporaryDirectory(prefix="suimu-folder-picker-") as tmp:
        dylib = Path(tmp) / "FolderGrant.dylib"
        subprocess.run(["/usr/bin/clang", "-fobjc-arc", "-dynamiclib", "-framework", "AppKit",
                        str(NATIVE / "folder_grant.m"), "-o", str(dylib)], check=True)
        replace_file(runtime / dylib.name, dylib.read_bytes(), 0o700)
    replace_file(runtime / "vocabulary.json", json.dumps({"database":str(database)}).encode(), 0o600)
    settings = {"kind": "stdio" if provider.executable else "codex", "model": provider.model}
    if provider.executable:
        settings["executable"] = provider.executable
    replace_file(prior, json.dumps(settings).encode(), 0o600)
    replace_file(runtime / "translation_history.py", (NATIVE.parent / "translation_history.py").read_bytes(), 0o600)
    for filename in ("tutor.txt", "lesson-schema.json", "translator.txt", "translation-schema.json",
                     "track-review.txt", "track-schema.json", "track-extract-schema.json"):
        replace_file(runtime / filename, (PROMPTS / filename).read_bytes(), 0o600)
    for filename in ("batch_review.py", "vocab_cli.py", "vocabulary_mark.py", "video_frame.py", "providers.py", "grok_adapter.py", "host.py"):
        mode = 0o700 if filename in {"host.py", "grok_adapter.py"} else 0o600
        replace_file(runtime / filename, (NATIVE / filename).read_bytes(), mode)


def registered_ids(manifest_path, host):
    """Preserve existing unpacked installs served by this same managed host."""
    if not manifest_path.is_file():
        return set()
    registration = json.loads(manifest_path.read_text())
    if (registration.get("name") != NAME or registration.get("type") != "stdio"
            or registration.get("path") != str(host)):
        return set()
    pattern = re.compile(r"chrome-extension://([a-p]{32})/")
    return {match[1] for origin in registration.get("allowed_origins", [])
            if isinstance(origin, str) and (match := pattern.fullmatch(origin))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--extension-dir", action="append", type=Path, default=[],
                        help="Chrome 加载该插件时使用的文件夹，可包含符号链接")
    parser.add_argument("--extension-id", action="append", default=[],
                        help="chrome://extensions 显示的实际随幕扩展 ID")
    parser.add_argument("--print", action="store_true", dest="print_only",
                        help="仅显示注册内容")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--provider-config", type=Path, metavar="FILE", help="读取本机模型适配器 JSON 配置")
    group.add_argument("--use-grok", action="store_true", help="使用 Grok Build CLI 适配器")
    group.add_argument("--use-codex", action="store_true", help="恢复默认 Codex 模型配置")
    args = parser.parse_args()
    if sys.platform != "darwin":
        parser.exit(1, "此安装脚本适用于 macOS 版 Google Chrome。\n")
    runtime = Path.home() / "Library/Application Support/Situational Card/Suimu/NativeHost"
    host = runtime / "host.py"
    root = Path.home() / "Library/Application Support/Google/Chrome/NativeMessagingHosts"
    path = root / (NAME + ".json")
    try:
        ids = extension_ids([EXTENSION, *args.extension_dir], set(args.extension_id) | registered_ids(path, host))
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
    # Chrome-launched Python cannot read Documents on a normal macOS TCC profile.
    # Keep just the runtime here. The extension itself stays in its original folder.
    registration = {"name": NAME, "description": "Situational Card 随幕 · 字幕和词库",
                    "path": str(host), "type": "stdio",
                    "allowed_origins": ["chrome-extension://" + item + "/" for item in ids]}
    content = json.dumps(registration, ensure_ascii=False, indent=2) + "\n"
    if args.print_only:
        print(content, end="")
        return
    try:
        provider = None
        if args.provider_config:
            provider = load_provider(args.provider_config)
        elif args.use_codex:
            provider = Provider()
        elif args.use_grok:
            provider = Provider(GROK_MODEL, str(runtime / "grok_adapter.py"))
        stage(runtime, provider=provider)
    except (OSError, ValueError, ProviderError, subprocess.SubprocessError) as exc:
        parser.error(str(exc))
    root.mkdir(parents=True, exist_ok=True)
    replace_file(path, content.encode("utf-8"), 0o600)
    print(path)
    for origin in registration["allowed_origins"]:
        print(origin)


if __name__ == "__main__":
    main()
