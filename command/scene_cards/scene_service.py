"""Serve the local scene library over loopback."""
import hashlib
import json
import mimetypes
from pathlib import Path
import re
import shutil
import sqlite3
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from scene_cards import practice_answers
from scene_cards.scene_data import build_deck
from scene_cards.lexicon import family_for, headword_for, normalize
from scene_cards.vocabulary_notes import read_note, save_note
from materials import SENTENCE_AUDIO_TYPES

from project_paths import DATA, SCENES

INSTANCE = hashlib.sha256(str(SCENES).encode()).hexdigest()
STATIC = {"/": SCENES / "index.html"}
STATIC.update({"/scene-cards/" + name: SCENES / name for name in (
    "style.css", "app.js", "theme.css", "theme.js", "practice.css", "practice.js",
    "scene-back.css", "scene-back.js", "word-back.css", "word-back.js",
)})
MEDIA = {"image": ("review-images", {".jpg", ".jpeg", ".png", ".webp"}),
         "audio": ("sentence-audio", SENTENCE_AUDIO_TYPES)}
WORD = re.compile(r"'?[^\W_]+(?:[-'][^\W_]+)*'?")


def _single_word(term):
    key = normalize(term).replace("‐", "-").strip('.,!?;:…"“”()[]{}')
    if key.startswith("'") and key.endswith("'"):
        key = key[1:-1]
    if WORD.fullmatch(key) and any(character.isalpha() for character in key):
        return key
    return ""


class SceneCatalog:
    def __init__(self, vocabulary_db, video_id=None, notes_path=None):
        self.vocabulary_db = Path(vocabulary_db)
        self.assets = (self.vocabulary_db.parent / "assets").resolve()
        self.video_id = video_id
        self.lock = threading.Lock()
        self.media = {}
        self.locations = {}
        self.word_keys = set()
        self.practice_word_keys = set()
        self.answers_path = self.vocabulary_db.parent / "scene-practice-answers.sqlite3"
        self.notes_path = notes_path or self.vocabulary_db.parent / "scene-vocabulary-notes.sqlite3"

    def deck(self):
        with self.lock:
            result = build_deck(self.vocabulary_db.parent, self.video_id, self.vocabulary_db)
            files, locations, note_keys = {}, {}, set()
            practice_words = set()
            pronunciations = {clip.stem.casefold(): clip for clip in (self.assets / "word-audio").glob("*.wav")
                              if clip.is_file() and not clip.is_symlink()}
            for scene in result["scenes"]:
                locations[scene["id"]] = (scene["videoId"], scene["startMs"])
                for kind, (folder, types) in MEDIA.items():
                    raw = scene.get(kind)
                    scene[kind] = None
                    if not raw:
                        continue
                    path = Path(raw).resolve()
                    root = (self.assets / folder).resolve()
                    if not path.is_relative_to(root) or path.suffix.lower() not in types or not path.is_file():
                        continue
                    # Media IDs are stored in existing links and use their original logical names.
                    source = path.relative_to(self.assets)
                    identity = hashlib.sha256(str(source).encode()).hexdigest()[:24]
                    url = f"/media/{identity}{path.suffix.lower()}"
                    files[url] = path
                    scene[kind] = url
                components = scene.get("components", {})
                expressions = components.get("expressions", ())
                expression_marks = {expression.get("sourceMarkId") for expression in expressions}
                note_keys.update(expression["wordKey"] for expression in expressions)
                for mark in (*scene["marks"], *components.get("additionalWords", ())):
                    lexicon = family_for(mark["term"])
                    mark["lexicon"] = lexicon
                    if "contextKey" not in mark and mark["id"] not in expression_marks:
                        context_term = mark["lemma"] if mark.get("originalTerm") else mark["term"]
                        if word := _single_word(context_term):
                            mark["contextKey"] = "lexeme:" + headword_for(word)
                    if mark["id"] not in expression_marks:
                        practice_words.add(mark["wordKey"])
                        spelling = mark["term"].casefold()
                        if clip := pronunciations.get(spelling):
                            identity = hashlib.sha256(("word-audio/" + clip.name).encode()).hexdigest()[:24]
                            url = f"/media/{identity}.wav"
                            files[url] = clip
                            mark["practiceAudio"] = url
                    note_keys.add(mark["wordKey"])
                by_id = {mark["id"]: mark for mark in scene["marks"]}
                for expression in expressions:
                    saved = by_id.get(expression.get("sourceMarkId"))
                    if saved is None or "senses" in expression:
                        continue
                    lexicon = saved["lexicon"]
                    # A headword redirect describes a component, not the full expression.
                    if not lexicon.get("headword") and lexicon["senses"]:
                        expression["senses"] = lexicon["senses"]
                        expression["senseSources"] = lexicon["senseSources"] or lexicon["sources"]
            self.media, self.locations = files, locations
            self.word_keys, self.practice_word_keys = note_keys, practice_words
            return result

    def has_word(self, key):
        if not self.word_keys:
            self.deck()
        return isinstance(key, str) and key in self.word_keys


class SceneServer(ThreadingHTTPServer):
    def __init__(self, addr, notes_path=None):
        super().__init__(addr, Handler)
        self.scene_catalog = SceneCatalog(DATA / "Vocabulary Database.sqlite3", notes_path=notes_path)


class Handler(BaseHTTPRequestHandler):

    def headers_for(self, status, mime, size, extra=()):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        policy = "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'"
        if mime.startswith("text/html"):
            # The built-in browser inserts its annotation outlines as <style> elements.
            policy += "; style-src-elem 'self' 'unsafe-inline'"
        self.send_header("Content-Security-Policy", policy)
        for key, value in extra:
            self.send_header(key, value)
        self.end_headers()

    def reply(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode()
        self.headers_for(status, "application/json; charset=utf-8", len(data))
        if self.command != "HEAD":
            self.wfile.write(data)

    def local(self):
        return self.headers.get("Host") in {f"localhost:{self.server.server_port}", f"127.0.0.1:{self.server.server_port}"}

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        if not self.local():
            return self.reply(403, {"error": "请通过本机地址打开。"})
        target = urlsplit(self.path)
        route = target.path
        if route == "/api/status":
            return self.reply(200, {"instance": INSTANCE})
        if route == "/api/scenes":
            try:
                return self.reply(200, self.server.scene_catalog.deck())
            except (ValueError, OSError, RuntimeError, sqlite3.Error) as e:
                return self.reply(503, {"error": str(e)})
        if route == "/api/practice/answers":
            params = parse_qs(target.query)
            kind, key = (params.get(name, [None])[0] for name in ("kind", "key"))
            catalog = self.server.scene_catalog
            try:
                practice_answers.check_card(catalog, kind, key)
                return self.reply(200, practice_answers.history(catalog.answers_path, kind, key))
            except ValueError:
                return self.reply(400, {"error": "Invalid practice card."})
            except (OSError, sqlite3.Error):
                return self.reply(503, {"error": "Could not read saved answers."})
        if route == "/api/word-note":
            key = parse_qs(target.query).get("key", [""])[0]
            try:
                if not self.server.scene_catalog.has_word(key):
                    return self.reply(404, {"error": "未找到本片的这个词条。"})
                return self.reply(200, {"text": read_note(self.server.scene_catalog.notes_path, key)})
            except (OSError, sqlite3.Error):
                return self.reply(503, {"error": "暂时无法读取本机笔记。"})
        file = STATIC.get(route) or self.server.scene_catalog.media.get(route)
        if file is None or not file.is_file():
            return self.reply(404, {"error": "未找到此资源。"})
        size = file.stat().st_size
        first, last = 0, size - 1
        status = 200
        extra = []
        if route.startswith("/media/"):
            extra.append(("Accept-Ranges", "bytes"))
            requested = self.headers.get("Range")
            if requested:
                match = re.fullmatch(r"bytes=(\d{0,16})-(\d{0,16})", requested)
                if match and any(match.groups()):
                    left, right = match.groups()
                    first = int(left) if left else max(0, size - int(right))
                    last = min(int(right), size - 1) if left and right else size - 1
                else:
                    first = size
                if first > last:
                    self.headers_for(416, "application/octet-stream", 0, [("Content-Range", f"bytes */{size}")])
                    return
                status = 206
                extra.append(("Content-Range", f"bytes {first}-{last}/{size}"))
        mime = SENTENCE_AUDIO_TYPES.get(file.suffix.lower()) or mimetypes.guess_type(file.name)[0] or "application/octet-stream"
        self.headers_for(status, mime, last - first + 1, extra)
        if self.command == "HEAD":
            return
        try:
            with file.open("rb") as src:
                if status == 200:
                    shutil.copyfileobj(src, self.wfile)
                else:
                    src.seek(first)
                    self.wfile.write(src.read(last - first + 1))
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        if not self.local() or self.headers.get("Origin") != "http://" + self.headers.get("Host", ""):
            return self.reply(403, {"error": "请在本机情景卡页面操作。"})
        if self.path == "/api/practice/answers":
            return self.write_practice_answer()
        if self.path == "/api/word-note":
            return self.write_note()
        return self.reply(404, {"error": "未找到此操作。"})

    def write_practice_answer(self):
        if self.headers.get_content_type() != "application/json":
            return self.reply(415, {"error": "Expected JSON."})
        catalog = self.server.scene_catalog
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 200000:
                raise ValueError
            payload = json.loads(self.rfile.read(size))
            kind, key = payload["kind"], payload["key"]
            practice_answers.check_card(catalog, kind, key)
            saved = practice_answers.save(catalog.answers_path, kind, key, payload["id"], payload["values"])
        except (ValueError, TypeError, KeyError):
            return self.reply(400, {"error": "Invalid practice answer."})
        except (OSError, sqlite3.Error):
            return self.reply(503, {"error": "Could not save the answer."})
        self.reply(200, saved)

    def write_note(self):
        if self.headers.get_content_type() != "application/json":
            return self.reply(415, {"error": "Expected JSON."})
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 1024 * 1024:
                raise ValueError
            payload = json.loads(self.rfile.read(size))
            key, base, text = payload["key"], payload["base"], payload["text"]
            if not all(isinstance(value, str) for value in (key, base, text)):
                raise ValueError
            if max(len(base), len(text)) > 64000:
                raise ValueError
            if not self.server.scene_catalog.has_word(key):
                return self.reply(404, {"error": "未找到本片的这个词条。"})
            ok, stored = save_note(self.server.scene_catalog.notes_path, key, base, text)
        except (ValueError, TypeError, KeyError, OverflowError):
            return self.reply(400, {"error": "笔记内容无法保存。"})
        except (OSError, sqlite3.Error):
            return self.reply(503, {"error": "本机笔记暂时无法写入。"})
        self.reply(200 if ok else 409, {"text": stored})
