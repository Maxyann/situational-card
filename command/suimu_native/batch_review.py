"""Review one caption track in resumable batches using its exact source fingerprint."""
from contextlib import closing
from datetime import datetime, timezone
import fcntl
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import tempfile

import vocabulary_mark

TRACK_REASONING_EFFORT = "low"

SCHEMA = """
CREATE TABLE IF NOT EXISTS track_review_source (
    track_key TEXT NOT NULL, position INTEGER NOT NULL, start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL, original TEXT NOT NULL, PRIMARY KEY(track_key,position)
);
CREATE TABLE IF NOT EXISTS track_review_inputs (
    track_key TEXT PRIMARY KEY, model_input TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS track_review_compatible_inputs ON track_review_inputs(model_input);
CREATE TABLE IF NOT EXISTS track_review_topics (
    model_input TEXT PRIMARY KEY, brief TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS track_review_chunks (
    model_input TEXT NOT NULL, position INTEGER NOT NULL, items TEXT NOT NULL,
    PRIMARY KEY(model_input,position)
);
CREATE TABLE IF NOT EXISTS track_review_reuse (
    track_key TEXT NOT NULL, position INTEGER NOT NULL, evidence_key TEXT NOT NULL,
    PRIMARY KEY(track_key,position)
);
CREATE TABLE IF NOT EXISTS track_review_batches (
    track_key TEXT NOT NULL, position INTEGER NOT NULL, reviewed_at TEXT NOT NULL,
    model TEXT NOT NULL, output TEXT NOT NULL, recorded INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(track_key,position)
);
CREATE TABLE IF NOT EXISTS track_review_batch_settings (
    track_key TEXT NOT NULL, position INTEGER NOT NULL, reasoning_effort TEXT NOT NULL,
    PRIMARY KEY(track_key,position)
);
"""


def compact(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def digest(value):
    return hashlib.sha256(compact(value).encode("utf-8")).hexdigest()


def valid_meta(data):
    video = data.get("videoId")
    track, language, fingerprint = (data.get(name) for name in ("trackId", "language", "fingerprint"))
    count, offset = data.get("count"), data.get("offset")
    if not (isinstance(video, str) and re.fullmatch(r"[\w-]{11}", video, re.ASCII)
            and isinstance(track, str) and 0 < len(track) <= 400
            and isinstance(language, str) and 0 < len(language) <= 80
            and isinstance(fingerprint, str) and re.fullmatch(r"[a-f0-9]{64}", fingerprint)
            and type(count) is int and type(offset) is int and 0 <= offset < count <= 100_000):
        raise ValueError("缺少完整字幕轨和时间信息，请重新读取视频字幕。")
    return digest([video, track, language, fingerprint, count])


def store_rows(db, key, data):
    offset, rows = data["offset"], data.get("rows")
    if not isinstance(rows, list) or not 0 < len(rows) <= 120 or offset + len(rows) > data["count"]:
        raise ValueError("这批原字幕不完整。")
    values = []
    for i, row in enumerate(rows, offset):
        if not (isinstance(row, list) and len(row) == 3 and type(row[0]) is int and type(row[1]) is int
                and 0 <= row[0] < row[1] <= 31_536_000_000 and isinstance(row[2], str)
                and 0 < len(row[2]) <= 16000 and row[2].strip()):
            raise ValueError("字幕行缺少原文或准确的起止时间。")
        values.append((key, i, *row))
    with db:
        db.executemany("INSERT OR IGNORE INTO track_review_source VALUES (?,?,?,?,?)", values)
        found = db.execute("""SELECT track_key,position,start_ms,end_ms,original FROM track_review_source
                            WHERE track_key=? AND position>=? AND position<? ORDER BY position""",
                           (key, offset, offset + len(rows))).fetchall()
        if found != values:
            raise ValueError("收到不一致的字幕行，请重新载入该轨。")


def verified_source(db, key, data):
    source = db.execute("""SELECT start_ms,end_ms,original FROM track_review_source
                           WHERE track_key=? ORDER BY position""", (key,)).fetchall()
    if len(source) != data["count"] or digest(source) != data["fingerprint"]:
        raise ValueError("整轨字幕尚未完整就绪，请重新载入。")
    if any(a[0] > b[0] for a, b in zip(source, source[1:])):
        raise ValueError("字幕时间顺序异常，请重新载入。")
    semantic_key = digest([data["videoId"], data["trackId"], data["language"],
                           [[start, " ".join(text.split())] for start, _, text in source]])
    with db:
        db.execute("INSERT OR IGNORE INTO track_review_inputs VALUES (?,?)", (key, semantic_key))
    return source, semantic_key


def reuse_review(db, key, offset, source, semantic_key):
    # Cue starts identify the same spoken lines when YouTube adjusts only the
    # inferred end times or whitespace of an otherwise identical caption track.
    prior = db.execute("""SELECT COALESCE(r.evidence_key,b.track_key),b.reviewed_at,b.model,b.output FROM track_review_batches b
        JOIN track_review_inputs i ON i.track_key=b.track_key LEFT JOIN track_review_reuse r
        ON r.track_key=b.track_key AND r.position=b.position WHERE i.model_input=? AND b.position=?
        AND b.track_key!=? AND b.recorded=1 ORDER BY b.reviewed_at LIMIT 1""", (semantic_key, offset, key)).fetchone()
    if not prior:
        return None
    proof, at, model, output = prior
    items = json.loads(output)
    for row in items:
        start, end, text = source[row["i"]]
        if row["startMs"] != start or " ".join(row["original"].split()) != " ".join(text.split()):
            raise ValueError("已有校对与当前字幕行不一致。")
        row.update(startMs=start, endMs=end, original=text)
    current = (at, model, compact(items), 1)
    with db:
        db.execute("INSERT OR IGNORE INTO track_review_batches VALUES (?,?,?,?,?,?)", (key, offset, *current))
        db.execute("INSERT OR IGNORE INTO track_review_reuse VALUES (?,?,?)", (key, offset, proof))
    return current


def target_indices(source, offset):
    size = 0
    for i in range(offset, min(len(source), offset + 30)):
        text = source[i][2]
        if i > offset and size + len(text) > 4200:
            break
        size += len(text)
        yield i


def track_overview(source):
    # For typical videos the initial call reads the complete transcript once.
    # Very long tracks get bounded excerpts spanning the beginning to the end.
    if sum(len(row[2]) + 1 for row in source) <= 30000:
        return [row[2] for row in source]
    excerpts = []
    slots = min(24, len(source))
    for slot in range(slots):
        index = slot * (len(source) - 1) // max(1, slots - 1)
        excerpt = " ".join(row[2][:1100] for row in source[index:index + 5])
        excerpts.append(excerpt[:1100])
    return excerpts


def batch_input(db, semantic_key, source, indices, title, mode, translations=None):
    start, end = indices[0], indices[-1] + 1
    packet = {"mode": mode, "title": title if isinstance(title, str) and len(title) <= 512 else "",
              "targets": [{"i": i, "text": source[i][2]} for i in indices],
              "before": [row[2][-900:] for row in source[max(0, start-2):start]],
              "after": [row[2][:900] for row in source[end:end+2]]}
    if translations is not None:
        for item in packet["targets"]:
            item["existingTranslation"] = translations[item["i"]]
    cached = db.execute("SELECT brief FROM track_review_topics WHERE model_input=?", (semantic_key,)).fetchone()
    if cached:
        packet["topic"] = cached[0]
    elif len(indices) < len(source):
        packet["overview"] = track_overview(source)
    return packet


def extract_chunks(items, source, i):
    if not isinstance(items, list) or len(items) > 30:
        raise ValueError("词块格式有误，可重试本批。")
    # Keep only source-attested text starting in the target cue. A phrase may
    # continue into the next timed cue, never across discarded source words.
    line = " ".join(source[i][2].split())
    following = " ".join(source[i+1][2].split()) if i + 1 < len(source) else ""
    quote = (line + " " + following).strip()
    seen, chunks = set(), []
    # User-specified core vocabulary should remain available even if the model
    # overlooks the familiar words in this occurrence. Prefer its contextual gloss.
    core = {"text": "common sense", "gloss": "常识", "kind": "chunk"}
    for item in [*items, core]:
        if not isinstance(item, dict):
            continue
        text, gloss, kind = (item.get(k) for k in ("text", "gloss", "kind"))
        if not isinstance(text, str) or not isinstance(gloss, str) or kind not in ("phrase", "chunk"):
            continue
        text, gloss = " ".join(text.split()), gloss.strip()
        if not (len(text) <= 240 and 0 < len(gloss) <= 240 and re.search(r"[A-Za-z]", text)
                and len(text.split()) >= 2 and text.casefold() not in seen):
            continue
        match = re.search(r"(?<![\w'-])" + re.escape(text) + r"(?![\w'-])", quote, re.IGNORECASE)
        if match and match.start() < len(line):
            seen.add(text.casefold())
            chunks.append(dict(text=match.group(), gloss=gloss, kind=kind))
    return chunks


def validated_output(result, source, selected, chunks_only=False):
    values = result.get("rows") if isinstance(result, dict) else None
    if not isinstance(values, list) or len(values) != len(selected):
        raise ValueError("模型未逐行返回整批字幕，可点继续重试。")
    out = []
    for item, expected in zip(values, selected):
        i = expected["i"]
        start, end, text = source[i]
        if not (isinstance(item, dict) and type(item.get("i")) is int and item["i"] == i
                and ("startMs" not in item or (type(item["startMs"]) is int and item["startMs"] == start))):
            raise ValueError("模型返回的字幕行或时间不一致，这批结果没有写入。")
        row = dict(i=i, startMs=start, endMs=end, original=text,
                   chunks=extract_chunks(item.get("chunks"), source, i))
        if not chunks_only:
            if "correctedText" not in item:
                raise ValueError("模型未返回字幕校对结果，本批可以重试。")
            corrected, translation = item["correctedText"], item.get("translation")
            if not isinstance(translation, str) or not 0 < len(translation.strip()) <= 16000:
                raise ValueError("模型返回了空行或超长字幕，本批可以重试。")
            if corrected is not None and not (isinstance(corrected, str) and 0 < len(corrected.strip()) <= 16000):
                raise ValueError("模型返回了无效的校对原文，本批可以重试。")
            row.update(correctedText=text if corrected is None else corrected.strip(), translation=translation.strip())
        out.append(row)
    if len(compact(out).encode()) > 900_000:
        raise ValueError("模型返回的字幕过长，本批可以重试。")
    return out


def generate_batch(db, semantic_key, source, indices, title, generate, translations=None):
    mode = "extract" if translations is not None else "translate"
    packet = batch_input(db, semantic_key, source, indices, title, mode, translations)
    result = generate(packet)
    rows = validated_output(result, source, packet["targets"], chunks_only=mode == "extract")
    if "overview" in packet:
        topic = result.get("topic")
        if not isinstance(topic, str) or not 0 < len(topic.strip()) <= 2000:
            raise ValueError("通读结果缺少全片主题，请重试本批。")
        db.execute("INSERT OR IGNORE INTO track_review_topics VALUES (?,?)", (semantic_key, topic.strip()))
    chunks = []
    for row in rows:
        chunks.append((semantic_key, row["i"], compact(row.pop("chunks"))))
    db.executemany("INSERT OR IGNORE INTO track_review_chunks VALUES (?,?,?)", chunks)
    return rows


def cached_chunks(db, key, items):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='track_review_chunks'").fetchone():
        return {}
    return {i: json.loads(chunks) for i, chunks in db.execute("""
        SELECT c.position,c.items FROM track_review_chunks c JOIN track_review_inputs t ON c.model_input=t.model_input
        WHERE t.track_key=? AND c.position BETWEEN ? AND ?""", (key, items[0]["i"], items[-1]["i"]))}


def record_history(path, db, key, data, current):
    from translation_history import append_events

    at, model, output, recorded = current
    items = json.loads(output)
    if not recorded:
        # Pending batches from before settings were recorded used medium effort.
        settings = None
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='track_review_batch_settings'").fetchone():
            settings = db.execute("""SELECT reasoning_effort FROM track_review_batch_settings
                                   WHERE track_key=? AND position=?""", (key, data["offset"])).fetchone()
        effort = settings[0] if settings else "medium"
        events = []
        lo = max(0, data["offset"] - 1)
        around = [r[0] for r in db.execute("""SELECT original FROM track_review_source WHERE track_key=?
                           AND position>=? AND position<=? ORDER BY position""", (key, lo, items[-1]["i"] + 1))]
        for row in items:
            i = row["i"]
            events.append(dict(id=f"track:{key}:{i}", at=at, videoId=data["videoId"], startMs=row["startMs"],
                               endMs=row["endMs"], language=data["language"], scope="sentence",
                               text=row["original"], cue=row["original"], before=around[max(0, i-lo-1):i-lo],
                               after=around[i-lo+1:i-lo+2], provider="model", model=model, status="ok", error="",
                               translation=row["translation"], correctedText=row["correctedText"],
                               origin="extension:track", trackId=data["trackId"], fingerprint=data["fingerprint"],
                               request={"trackKey":key, "sourceFingerprint":data["fingerprint"],
                                        "offset":data["offset"], "line":i, "reasoningEffort":effort}))
        # Older batches recorded the same evidence without the request metadata.
        # A crash can leave these committed events ahead of the batch's recorded flag.
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='translation_events'").fetchone():
            placeholders = ",".join("?" for _ in events)
            stored = {event_id: json.loads(payload) for event_id, payload in db.execute(
                f"SELECT event_id,payload FROM translation_events WHERE event_id IN ({placeholders})",
                [event["id"] for event in events])}
            pending = []
            for event in events:
                previous = stored.get(event["id"])
                if previous is not None and "request" not in previous:
                    if previous == {key: value for key, value in event.items() if key != "request"}:
                        continue
                pending.append(event)
            events = pending
        append_events(path, events)
        with db:
            db.execute("UPDATE track_review_batches SET recorded=1 WHERE track_key=? AND position=?",
                       (key, data["offset"]))
    chunks = cached_chunks(db, key, items)
    for row in items:
        if row["i"] in chunks:
            row["chunks"] = chunks[row["i"]]
    return {"ok": True, "rows": items, "next": items[-1]["i"] + 1}


def handle(data, generate, model):
    key = valid_meta(data)
    action, offset = data.get("action"), data["offset"]
    if action not in ("read", "stage", "run", "enrich"):
        raise ValueError("未知字幕校对操作。")
    with vocabulary_mark.translation_database(interactive=action == "stage" and data.get("interactive") is True) as path:
        missing = {"ok": True, "rows": [], "next": offset}
        if action == "read" and not path.exists():
            return missing
        with closing(sqlite3.connect(path, timeout=12)) as db:
            if action == "read" and not db.execute("""SELECT 1 FROM sqlite_master WHERE type='table'
                                                        AND name='track_review_batches'""").fetchone():
                return missing
            if action != "read":
                db.executescript(SCHEMA)
            if action == "stage":
                store_rows(db, key, data)
                if offset + len(data["rows"]) == data["count"]:
                    verified_source(db, key, data)
                return {"ok": True}
            query = """SELECT reviewed_at,model,output,recorded FROM track_review_batches
                       WHERE track_key=? AND position=?"""
            existing = db.execute(query, (key, offset)).fetchone()
            if existing and action != "enrich":
                return record_history(path, db, key, data, existing)
            if action == "read":
                hint = data.get("inputHash")
                if not isinstance(hint, str) or not re.fullmatch(r"[a-f0-9]{64}", hint):
                    return missing
                if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='track_review_inputs'").fetchone():
                    return missing
                compatible = db.execute("""SELECT 1 FROM track_review_inputs i JOIN track_review_batches b
                    ON b.track_key=i.track_key WHERE i.model_input=? AND b.position=? AND b.recorded=1 LIMIT 1""",
                                        (hint, offset)).fetchone()
                if not compatible:
                    return missing
                if not db.execute("SELECT 1 FROM track_review_inputs WHERE track_key=?", (key,)).fetchone():
                    return {**missing, "compatible": True}
                source, semantic_key = verified_source(db, key, data)
                if hint != semantic_key:
                    return missing
                prior = reuse_review(db, key, offset, source, semantic_key)
                return record_history(path, db, key, data, prior) if prior else missing
            source, semantic_key = verified_source(db, key, data)
            lock_path = Path(tempfile.gettempdir()) / ("suimu-track-" + semantic_key + ".lock")
            with lock_path.open("a+b") as lock:
                try:
                    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return {"ok": False, "code": "track-busy", "error": "同一字幕轨正在另一处处理。"}
                existing = db.execute(query, (key, offset)).fetchone()
                existing = existing or reuse_review(db, key, offset, source, semantic_key)
                if existing:
                    if action == "enrich":
                        items = json.loads(existing[2])
                        chunks = cached_chunks(db, key, items)
                        missing_indices = [row["i"] for row in items if row["i"] not in chunks]
                        if missing_indices:
                            translations = {row["i"]: row["translation"] for row in items}
                            with db:
                                generate_batch(db, semantic_key, source, missing_indices, data.get("title"),
                                               generate, translations)
                    return record_history(path, db, key, data, existing)
                if action == "enrich":
                    raise ValueError("请先准备这一批字幕译文。")
                if offset and not any(position + len(json.loads(out)) == offset
                                      for position, out in db.execute(
                                          "SELECT position,output FROM track_review_batches WHERE track_key=?", (key,))):
                    raise ValueError("请从最近保存的位置继续整片校对。")
                with db:
                    out = generate_batch(db, semantic_key, source, list(target_indices(source, offset)),
                                         data.get("title"), generate)
                    at = datetime.now(timezone.utc).isoformat()
                    current = (at, model, compact(out), 0)
                    db.execute("INSERT INTO track_review_batches VALUES (?,?,?,?,?,?)", (key, offset, *current))
                    db.execute("INSERT INTO track_review_batch_settings VALUES (?,?,?)",
                               (key, offset, TRACK_REASONING_EFFORT))
                return record_history(path, db, key, data, current)
