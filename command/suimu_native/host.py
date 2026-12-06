#!/usr/bin/python3
"""Handle one subtitle or vocabulary request per Chrome native-messaging connection."""
import json
import os
from pathlib import Path
import re
import select
import signal
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import unicodedata

from providers import ProviderError, invocation, load_provider

ROOT = Path(__file__).resolve().parent
# Chrome's installed host is self-contained. In the project, code and prompts live separately.
PROMPTS = ROOT
if ROOT.name == "suimu_native" and (ROOT.parent / "translation_history.py").is_file():
    sys.path.append(str(ROOT.parent))
    PROMPTS = ROOT.parent.parent / "skill/prompts/suimu"
TIMEOUT = 75
MAX_FRAME = 256 * 1024


class LessonError(Exception):
    pass


class Disconnected(Exception):
    pass


def read_message():
    prefix = sys.stdin.buffer.read(4)
    if len(prefix) != 4:
        raise Disconnected()
    length, = struct.unpack("=I", prefix)
    if not 0 < length <= MAX_FRAME:
        raise LessonError("这段字幕太长，请选一小段再试。")
    raw = sys.stdin.buffer.read(length)
    if len(raw) != length:
        raise Disconnected()
    try:
        return json.loads(raw)
    except (ValueError, UnicodeDecodeError, RecursionError):
        raise LessonError("字幕数据格式不正确。")


def send_message(message):
    raw = json.dumps(message, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("=I", len(raw)) + raw)
    sys.stdout.buffer.flush()


def text_value(value, limit, required=False):
    if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
        raise ValueError("Invalid string")
    # Repair unpaired surrogates produced by a JavaScript UTF-16 slice.
    return value.encode("utf-8", "replace").decode("utf-8").strip()


def validate(data):
    try:
        if not isinstance(data, dict) or data.get("type") not in ("explain", "translate"):
            raise ValueError("Unknown request")
        translate = data["type"] == "translate"
        result = {"target": text_value(data.get("target"), 3200, True),
                  "focus": text_value(data.get("focus", ""), 3200 if translate else 500)}
        if translate:
            language = text_value(data.get("language", "zh-CN"), 35, True)
            if not re.fullmatch(r"[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*", language):
                raise ValueError("Invalid target language")
            result["language"] = language
        for name in ("before", "after"):
            rows = data.get(name, [])
            if not isinstance(rows, list) or len(rows) > 2:
                raise ValueError("Invalid context")
            result[name] = [text_value(row, 1000) for row in rows]
        if result["focus"] and result["focus"] not in result["target"]:
            raise ValueError("Focus not in target")
        return result
    except ValueError:
        raise LessonError("字幕或选区无效，请重新选择这句话。")


def stop_process(proc):
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=2)
        except ProcessLookupError:
            pass


def provider_error(provider, log, action):
    if provider.executable:
        return f"模型适配器未返回{action}，请检查本机适配器配置。"
    text = log.lower()
    if any(item in text for item in ("not logged in", "unauthorized", "login required", "401", "sign in")):
        return "请在这台 Mac 上登录 Codex 后重试。"
    if any(item in text for item in ("429", "usage limit", "quota", "rate limit")):
        return "Codex 当前用量受限，稍后可再试。"
    if any(item in text for item in ("unknown feature", "unexpected argument", "unknown field")):
        return "本机 Codex CLI 版本不兼容，请更新后重试。"
    return f"暂时未能取得{action}，请检查网络和 Codex 登录状态后重试。"


def normalized(text):
    text = unicodedata.normalize("NFKC", text).casefold().replace("’", "'").replace("“", '"').replace("”", '"')
    return " ".join(text.split())


def parse_lesson(data, target):
    try:
        meaning = text_value(data["meaning"], 1800, True)
        entries = data["chunks"]
        if not isinstance(entries, list):
            raise ValueError("Invalid chunks")
        chunks = []
        source = normalized(target)
        for item in entries[:3]:
            phrase = text_value(item["phrase"], 1200, True)
            explanation = text_value(item["explanation"], 1200, True)
            if normalized(phrase) in source:
                chunks.append({"phrase": phrase, "explanation": explanation})
        example = {key: text_value(data["example"][key], 1200) for key in ("english", "chinese")}
        return {"meaning": meaning, "chunks": chunks, "example": example}
    except (ValueError, TypeError, KeyError):
        raise LessonError("解释格式有误，请重试。")


def run_model(payload, translate=False, track=False, *, provider=None, watch_port=True):
    provider = provider or load_provider(ROOT / "provider.json", optional=True)
    action = "整片校对" if track else "译文" if translate else "解释"
    with tempfile.TemporaryDirectory(prefix="suimu-subtitle-") as directory:
        work = Path(directory).resolve()
        env = {key: os.environ[key] for key in (
            "HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "LC_ALL",
            "SSL_CERT_FILE", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
        ) if key in os.environ}
        args, packet = invocation(provider, work, PROMPTS, payload, translate, track)
        # A file-backed input prevents a stalled adapter's stdin from blocking cancellation.
        with tempfile.TemporaryFile() as request, tempfile.TemporaryFile() as diagnostics, tempfile.TemporaryFile() as stdout:
            request.write(json.dumps(packet, ensure_ascii=False).encode("utf-8"))
            request.seek(0)
            proc = subprocess.Popen(args, cwd=work, env=env, stdin=request,
                                    stdout=stdout if provider.executable else subprocess.DEVNULL,
                                    stderr=diagnostics, start_new_session=True)
            try:
                deadline = time.monotonic() + (210 if track else TIMEOUT)
                while proc.poll() is None:
                    if time.monotonic() >= deadline:
                        raise LessonError(f"生成{action}超时，请稍后重试。")
                    readable, _, _ = select.select([sys.stdin.buffer] if watch_port else [], [], [], 0.2)
                    # The extension sends exactly one request. EOF means its port closed.
                    if readable:
                        raise Disconnected()
                if proc.returncode != 0:
                    diagnostics.seek(max(0, diagnostics.tell() - 12000))
                    raise LessonError(provider_error(provider, diagnostics.read().decode("utf-8", "replace"), action))
                limit = 1_000_000
                if provider.executable:
                    stdout.seek(0)
                    raw = stdout.read(limit + 1)
                else:
                    with (work / "result.json").open("rb") as result_file:
                        raw = result_file.read(limit + 1)
                if len(raw) > limit:
                    raise LessonError(f"{action}超出长度限制，请重试。")
                try:
                    result = json.loads(raw.decode("utf-8"))
                    if not isinstance(result, dict):
                        raise ValueError("Expected a JSON object")
                    if track:
                        return result
                    if translate:
                        translation = text_value(result["translation"], 10000, True)
                        return {"ok": True, "translation": translation, "source": "model", "model": provider.model}
                except (ValueError, TypeError, KeyError, RecursionError):
                    raise LessonError(f"{action}格式有误，请重试。")
                return {"ok": True, "lesson": parse_lesson(result, payload["target"])}
            finally:
                stop_process(proc)


def disconnected(*_):
    raise Disconnected()


def read_translation_sources(path, target):
    from translation_history import _at, _database, _language, _matching, _reused_intervals, _target_key, _words
    _target_key(target)
    video, start = target["videoId"], target["startMs"]
    with _database(path) as db:
        db.execute("BEGIN")
        scene = _at(db, target)
        reused = _reused_intervals(db, {video: [start]}).get((video, start), ()) if target["scope"] == "sentence" else ()
        # Resolve language and any ambiguous caption boundaries across both providers first.
        winner = _matching(scene, target, reused)
        sources = {"model": None, "mymemory": None}
        if winner:
            sources[winner["provider"]] = winner
            peer = "mymemory" if winner["provider"] == "model" else "model"
            def eligible(event):
                return event["provider"] == peer and _language(event["language"]) == _language(winner["language"])
            # Any second translation must refer to the resolved cue or the exact requested cue.
            def same_anchor(event, anchor):
                return abs(event["startMs"] - anchor["startMs"]) <= 1 and _words(event["cue"]) == _words(anchor["cue"])
            candidate = _matching((item for item in scene if eligible(item)), target,
                                  ((item, end) for item, end in reused if eligible(item)))
            if candidate and (same_anchor(candidate, winner) or same_anchor(candidate, target)):
                sources[peer] = candidate
    return {"ok": True, "sources": sources}


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, disconnected)
    signal.signal(signal.SIGHUP, disconnected)
    try:
        try:
            request = read_message()
            if isinstance(request, dict) and request.get("type") == "track-review":
                from batch_review import handle
                from vocabulary_mark import MarkError
                try:
                    provider = load_provider(ROOT / "provider.json", optional=True)
                    response = handle(request, lambda packet: run_model(packet, track=True, provider=provider), provider.model)
                except MarkError as error:
                    response = {"ok": False, "code": "folder-access", "error": str(error)}
                except ValueError as error:
                    response = {"ok": False, "error": str(error)}
            elif isinstance(request, dict) and request.get("type") == "translation-connect":
                from vocabulary_mark import MarkError, translation_database
                try:
                    with translation_database(interactive=True):
                        response = {"ok": True}
                except (MarkError, OSError) as error:
                    response = {"ok": False, "error": str(error)}
            elif isinstance(request, dict) and request.get("type") in ("translation-read", "translation-record"):
                from vocabulary_mark import MarkError, translation_database
                try:
                    from translation_history import extension_message
                    with translation_database() as db:
                        if request["type"] == "translation-read" and request.get("includeSources") is True:
                            response = read_translation_sources(db, request["target"])
                        else:
                            response = extension_message(db, request)
                except (MarkError, ValueError) as error:
                    response = {"ok": False, "error": str(error)}
                except (ImportError, OSError, sqlite3.Error):
                    response = {"ok": False, "error": "翻译记录暂时无法读取或保存，请检查本机助手与词库目录。"}
            elif isinstance(request, dict) and request.get("type") == "saved-caption-terms":
                from vocabulary_mark import MarkError, saved_caption_terms
                try:
                    response = saved_caption_terms(request)
                except (MarkError, OSError, ValueError, sqlite3.Error):
                    response = {"ok": False, "error": "暂时未能读取已采集的字幕词汇。"}
            elif isinstance(request, dict) and request.get("type") in ("mark", "video-marks"):
                from vocabulary_mark import MarkError, record, video_marks
                try:
                    response = record(request) if request["type"] == "mark" else video_marks(request)
                except MarkError as error:
                    response = {"ok": False, "error": str(error)}
                except (ImportError, OSError, ValueError, KeyError):
                    response = {"ok": False, "error": "词库接口尚未就绪，请重新安装随幕本机助手。"}
            else:
                payload = validate(request)
                response = run_model(payload, request["type"] == "translate")
        except (LessonError, ProviderError) as error:
            response = {"ok": False, "error": str(error)}
        except (OSError, subprocess.SubprocessError):
            response = {"ok": False, "error": "随幕本机助手无法运行，请检查本机助手和模型适配器后重试。"}
        send_message(response)
    except (Disconnected, BrokenPipeError):
        pass
