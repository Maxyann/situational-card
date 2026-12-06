"""Record explicit YouTube bookmarks through the shared vocabulary catalogue's writer."""
from contextlib import closing, contextmanager
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import unicodedata

import video_frame

ROOT = Path(__file__).resolve().parent
SOURCE = "youtube-lyrics-sidebar"
CONTEXT_PRIORITY = {"translation": 1, "curated": 2, "lesson": 3}
WEB_GLOSS_PREFIX = "MyMemory 在线翻译："
DICTIONARY_GLOSS_PREFIX = "本地词典："


class MarkError(Exception):
    pass


def text_field(data, name, limit, required=False):
    value = data.get(name, "")
    if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
        raise MarkError("这条字幕或选区无效，请重新标记。")
    return value.strip()


def normalize(text):
    return " ".join(unicodedata.normalize("NFKC", text).replace("’", "'").casefold().split())


def caption_window(rows, occurrence):
    if not isinstance(rows, list) or not 1 <= len(rows) <= 13:
        return None
    checked = []
    for row in rows:
        if not isinstance(row, dict):
            return None
        start, end, text = (row.get(key) for key in ("startMs", "endMs", "text"))
        if (type(start) is not int or type(end) is not int or not 0 <= start < end <= 31536000000
                or abs(start - occurrence["startMs"]) > 60_000 or not isinstance(text, str)
                or not 0 < len(text.strip()) <= 1500 or (checked and checked[-1]["startMs"] > start)):
            return None
        checked.append({"startMs": start, "endMs": end, "text": text.strip()})
    if not any(row["startMs"] - 1 <= occurrence["startMs"] < row["endMs"] + 1 for row in checked):
        return None
    joined = normalize(" ".join(row["text"] for row in checked))
    return checked if normalize(occurrence["cue"]) in joined else None


def validate(data):
    video = text_field(data, "videoId", 11, True)
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video):
        raise MarkError("无法确定当前视频，请刷新后重试。")
    term = text_field(data, "term", 240, True)
    quote = text_field(data, "cue", 16000, True)
    if normalize(term) not in normalize(quote):
        raise MarkError("选区与当前字幕不匹配，请重新选取。")
    start = data.get("startMs")
    end = data.get("endMs")
    if type(start) is not int or not 0 <= start <= 31536000000:
        raise MarkError("字幕时间无效，请刷新后重试。")
    if end is not None and (type(end) is not int or not start < end <= 31536000000):
        raise MarkError("字幕结束时间无效，请重新标记。")
    precision = data.get("precision", "cue")
    if precision not in ("cue", "observed"):
        raise MarkError("字幕定位信息无效。")
    occurrence = {"schema":"suimu.youtube.caption.v1", "videoId":video,
            "title":text_field(data, "title", 512), "startMs":start, "endMs":end,
            "precision":precision, "cue":quote, "term":term,
            "language":text_field(data, "language", 100),
            "url":f"https://www.youtube.com/watch?v={video}&t={start // 1000}s"}
    window = caption_window(data.get("captionWindow"), occurrence)
    if window:
        occurrence["captionWindow"] = window
    context = text_field(data, "contextGloss", 3000)
    if context:
        source = data.get("contextGlossSource", "curated")
        if not isinstance(source, str) or source not in CONTEXT_PRIORITY:
            raise MarkError("本句词义来源无效，请重新查词。")
        occurrence.update(contextGloss=context, contextGlossSource=source)
    return occurrence


def permitted(db, write=True):
    try:
        with db.open("r+b" if write else "rb"):
            pass
        return True
    except PermissionError:
        return False
    except FileNotFoundError as error:
        raise MarkError("找不到 Situational Card 的 data/Vocabulary Database.sqlite3，请检查项目位置。") from error


def authorize(db, interactive=True):
    bookmark = ROOT / "vocabulary-folder.bookmark"
    # Restore the narrow scope before probing a protected directory on later loads.
    if not bookmark.is_file() and permitted(db, interactive):
        return None
    lib = ctypes.CDLL(str(ROOT / "FolderGrant.dylib"))
    lib.suimu_grant.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int]
    lib.suimu_grant.restype = ctypes.c_int
    lib.suimu_release.argtypes = []
    lib.suimu_release.restype = None
    args = (os.fsencode(db.parent), os.fsencode(bookmark))
    restored = lib.suimu_grant(*args, 0)
    if permitted(db, interactive):
        return lib if restored == 1 else None
    if not interactive:
        lib.suimu_release()
        raise MarkError("再次标记即可连接词库。")
    chosen = lib.suimu_grant(*args, 1)
    if chosen == -1:
        raise MarkError("已取消文件夹授权。再次标记即可连接词库。")
    if chosen == -2:
        raise MarkError("请选择项目词库所在的文件夹：" + str(db.parent))
    if chosen != 1 or not permitted(db):
        lib.suimu_release()
        raise MarkError("仍无法写入所选的词库文件夹，请检查文件夹的读写权限。")
    return lib


def existing_mark(conn, native, incoming, gloss, can_replace_reference):
    row = conn.execute("""
        SELECT e.entry_id,e.gloss,r.record_id,r.data_json FROM entries e
        JOIN record_entries re USING(entry_id) JOIN records r USING(record_id)
        WHERE e.source=? AND e.section='workflow' AND e.native_id=?
        AND r.source=e.source AND r.kind='workflow.material' AND r.native_id=e.native_id
        """, (SOURCE, native)).fetchone()
    if not row:
        return None
    result = {"ok": True, "status": "replayed"}
    saved_gloss = row["gloss"] or ""
    update_gloss = gloss and gloss != saved_gloss and (
        not saved_gloss or (can_replace_reference and saved_gloss.startswith((WEB_GLOSS_PREFIX, DICTIONARY_GLOSS_PREFIX))))
    if not update_gloss and not incoming.get("contextGloss") and not incoming.get("captionWindow"):
        return result
    payload = json.loads(row["data_json"])
    content = payload["content"]
    saved = json.loads(content) if isinstance(content, str) else content
    if normalize(saved["cue"]) != normalize(incoming["cue"]):
        raise MarkError("这个时间点保存的字幕不同，无法将本句词义写入已有标记。")
    if update_gloss:
        conn.execute("UPDATE entries SET gloss=? WHERE entry_id=?", (gloss, row["entry_id"]))
        result["status"] = "updated"
    fields = {}
    if incoming.get("contextGloss"):
        fields.update({key: incoming[key] for key in ("contextGloss", "contextGlossSource")})
        saved_source = saved.get("contextGlossSource") or "curated"
        if saved.get("contextGloss") and CONTEXT_PRIORITY.get(saved_source, 0) > CONTEXT_PRIORITY[fields["contextGlossSource"]]:
            fields = {"contextGloss": saved["contextGloss"], "contextGlossSource": saved_source}
        result.update(fields)
    window = incoming.get("captionWindow")
    if window and len(window) > len(saved.get("captionWindow") or []):
        fields["captionWindow"] = window
    if all(saved.get(key) == value for key, value in fields.items()):
        return result
    saved.update(fields)
    payload["content"] = json.dumps(saved, ensure_ascii=False) if isinstance(content, str) else saved
    conn.execute("UPDATE records SET data_json=? WHERE record_id=?", (json.dumps(payload, ensure_ascii=False), row["record_id"]))
    # v1 catalogues can contain the material event without a scenes table.
    if conn.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='scenes'").fetchone():
        conn.execute("""UPDATE scenes SET context_json=json_patch(context_json,?)
                        WHERE entry_id=? AND kind='subtitle' AND scene_key='caption' AND managed_by='youtube'""",
                     (json.dumps(fields, ensure_ascii=False), row["entry_id"]))
    result["status"] = "updated"
    return result


def known_headword(conn, term, dictionary_headword=""):
    """Reuse an existing catalogue link for this exact surface form."""
    from vocab_cli import word_key
    conn.create_function("word_key", 1, word_key, deterministic=True)
    key = word_key(term)
    exact = conn.execute("SELECT word FROM words WHERE word_key=?", (key,)).fetchone()
    if exact:
        return exact[0]
    aliases = conn.execute("""
        SELECT DISTINCT w.word FROM entries e JOIN words w USING(word_id)
        WHERE word_key(e.term)=? LIMIT 2""", (key,)).fetchall()
    if not aliases and dictionary_headword:
        return dictionary_headword
    return aliases[0][0] if len(aliases) == 1 else term


def database():
    config = ROOT / "vocabulary.json"
    if config.is_file():
        return Path(json.loads(config.read_text())["database"])
    return ROOT.parents[1] / "data" / "Vocabulary Database.sqlite3"


@contextmanager
def translation_database(interactive=False):
    vocabulary = database()
    grant = authorize(vocabulary, interactive=interactive)
    try:
        yield vocabulary.with_name("translation-history.sqlite3")
    finally:
        if grant:
            grant.suimu_release()


def saved_caption_terms(data):
    """Page original selections and their stored headwords across all marked videos."""
    from vocab_cli import connect
    after = data.get("after", 0)
    if type(after) is not int or not 0 <= after < 2**63:
        raise MarkError("词库分页无效。")
    db = database()
    grant = authorize(db, interactive=False)
    try:
        with closing(connect(db, "ro")) as conn:
            rows = conn.execute("""
                SELECT e.entry_id, e.term, w.word
                FROM entries e JOIN words w USING(word_id)
                JOIN record_entries re USING(entry_id) JOIN records r USING(record_id)
                WHERE e.source=? AND e.section='workflow' AND e.entry_id>?
                AND r.source=e.source AND r.native_id=e.native_id AND r.kind='workflow.material'
                AND CASE WHEN json_valid(json_extract(r.data_json,'$.content'))
                    THEN json_extract(json_extract(r.data_json,'$.content'),'$.schema') END='suimu.youtube.caption.v1'
                ORDER BY e.entry_id LIMIT 201
                """, (SOURCE, after)).fetchall()
        terms = sorted({term for row in rows[:200] for term in (row["term"], row["word"]) if term})
        return {"ok": True, "terms": terms, "next": rows[199]["entry_id"] if len(rows) > 200 else None}
    finally:
        if grant:
            grant.suimu_release()


def video_marks(data):
    from vocab_cli import connect
    video = text_field(data, "videoId", 11, True)
    after = data.get("after", 0)
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video) or type(after) is not int or not 0 <= after < 2**63:
        raise MarkError("视频来源无效。")
    db = database()
    result = {"ok":True, "marks":[], "next":None}
    grant = None
    try:
        grant = authorize(db, interactive=False)
        with closing(connect(db, "ro")) as conn:
            rows = conn.execute("""
                SELECT record_id,json_extract(data_json,'$.content') AS content
                FROM records WHERE source=? AND kind='workflow.material' AND record_id>?
                AND CASE WHEN json_valid(json_extract(data_json,'$.content'))
                    THEN json_extract(json_extract(data_json,'$.content'),'$.videoId') END=?
                ORDER BY record_id LIMIT 501""", (SOURCE,after,video)).fetchall()
        used = 0
        last_id = None
        for row in rows:
            occurrence = json.loads(row["content"])
            mark = {"term":occurrence["term"], "startMs":occurrence["startMs"]}
            if data.get("includeFrames") is True and not video_frame.available(occurrence.get("videoFrame"), db.parent.resolve()):
                mark.update(missingFrame=True, cue=occurrence["cue"], language=occurrence.get("language", ""),
                            endMs=occurrence.get("endMs"), precision=occurrence.get("precision", "cue"))
            if occurrence.get("contextGloss"):
                mark.update({key: occurrence.get(key, "") for key in
                             ("contextGloss", "contextGlossSource", "cue", "language")})
            # Chrome limits each native response to 1 MiB. A contextual mark now also carries caption text.
            size = len(json.dumps(mark, ensure_ascii=False).encode("utf-8")) + 2
            if last_id is not None and (len(result["marks"]) == 500 or used + size > 700_000):
                result["next"] = last_id
                break
            result["marks"].append(mark)
            used += size
            last_id = row["record_id"]
        return result
    except (OSError, ValueError, sqlite3.Error, MarkError):
        return {"ok":False, "error":"暂时未能读取这个视频的标记。"}
    finally:
        if grant:
            grant.suimu_release()


def record(data):
    occurrence = validate(data)
    reviewed = text_field(data, "reviewedGloss", 3000)
    dictionary = text_field(data, "dictionaryGloss", 3000)
    dictionary_headword = text_field(data, "dictionaryHeadword", 240) if dictionary else ""
    online = text_field(data, "onlineGloss", 3000)
    gloss = reviewed
    if not gloss and dictionary:
        gloss = (DICTIONARY_GLOSS_PREFIX + dictionary)[:3000]
    if not gloss and online:
        gloss = (WEB_GLOSS_PREFIX + online)[:3000]
    from vocab_cli import clean_request, record as record_material, word_key, write_transaction
    db = database()
    identity = [occurrence["videoId"], occurrence["startMs"], word_key(occurrence["term"])]
    digest = hashlib.sha256(json.dumps(identity, ensure_ascii=False).encode()).hexdigest()
    native = "cue-" + digest
    grant = authorize(db)
    try:
        with write_transaction(db) as conn:
            prior = existing_mark(conn, native, occurrence, gloss, bool(reviewed or dictionary))
            if data.get("existingOnly") is True and prior is None:
                return {"ok": True, "status": "missing", "frameStatus": "pending"}
            if prior is not None:
                return video_frame.finish(prior, conn, db, native, occurrence, data.get("frame"))
            headword = known_headword(conn, occurrence["term"], dictionary_headword)
            seconds = occurrence["startMs"] // 1000
            stamp = f"{seconds // 60}:{seconds % 60:02}"
            location = f'{occurrence["title"] or "YouTube"} · {stamp} · {occurrence["url"]}'
            payload = {"source":SOURCE, "source_label":"YouTube · 随幕", "kind":"material",
                       "term":occurrence["term"], "headword":headword, "entry_id":native, "event_id":native,
                       "location":location, "gloss":gloss,
                       "content":json.dumps(occurrence, ensure_ascii=False, separators=(",", ":"))}
            result = record_material(conn, clean_request(payload))
            response = {"ok": True, "status": result["status"], "headword":headword,
                    **{key: occurrence[key] for key in ("contextGloss", "contextGlossSource") if key in occurrence}}
            return video_frame.finish(response, conn, db, native, occurrence, data.get("frame"))
    except (OSError, ValueError, sqlite3.Error) as error:
        raise MarkError("未能写入 Situational Card 项目词库，请检查数据库状态后重试。") from error
    finally:
        if grant:
            grant.suimu_release()
