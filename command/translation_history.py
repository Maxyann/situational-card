"""Append-only subtitle translations and the context-based reviews that cite them."""

import hashlib
import json
import re
import sqlite3
from bisect import bisect_left
from collections import defaultdict
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from itertools import chain


_SCHEMA = """
CREATE TABLE IF NOT EXISTS translation_events (
    seq INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    video_id TEXT NOT NULL,
    start_ms INTEGER NOT NULL,
    target_key TEXT NOT NULL,
    status TEXT NOT NULL,
    payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS translation_scene
    ON translation_events(video_id, start_ms, seq);
CREATE INDEX IF NOT EXISTS translation_target_success
    ON translation_events(target_key, seq) WHERE status = 'ok';
CREATE TABLE IF NOT EXISTS translation_reviews (
    seq INTEGER PRIMARY KEY,
    review_id TEXT NOT NULL UNIQUE,
    last_evidence_seq INTEGER NOT NULL REFERENCES translation_events(seq),
    payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS translation_review_evidence ON translation_reviews(last_evidence_seq);
"""


@contextmanager
def _database(path):
    with closing(sqlite3.connect(path, timeout=10)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        db.executescript(_SCHEMA)
        db.row_factory = sqlite3.Row
        with db:
            yield db


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True, allow_nan=False)


def _text(value, label, limit, required=True):
    if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
        raise ValueError(f"{label} 不是有效文本。")
    return value


def _scene(video_id, start_ms):
    if not isinstance(video_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id):
        raise ValueError("无效的视频 ID。")
    if type(start_ms) is not int or not 0 <= start_ms <= 31_536_000_000:
        raise ValueError("无效的字幕时间。")


def _validated(event):
    if not isinstance(event, dict):
        raise ValueError("需要翻译记录。")
    item = dict(event)
    _scene(item.get("videoId"), item.get("startMs"))
    for key, limit in (("id", 256), ("at", 64), ("text", 16000), ("cue", 16000), ("language", 80)):
        _text(item.get(key), key, limit)
    try:
        timestamp = datetime.fromisoformat(item["at"].replace("Z", "+00:00"))
        if timestamp.utcoffset() != timedelta(0):
            raise ValueError
    except ValueError:
        raise ValueError("at 应为 UTC ISO 时间。") from None
    for key, options in (("scope", ("sentence", "selection")), ("provider", ("mymemory", "model")),
                         ("status", ("ok", "error", "cancelled"))):
        if item.get(key) not in options:
            raise ValueError(f"无效的 {key}。")
    occurrence = item.get("occurrence")
    if occurrence is not None and (type(occurrence) is not int or occurrence < 0):
        raise ValueError("无效的选区位置。")
    if "correctedText" in item:
        _text(item["correctedText"], "correctedText", 16000)
    item.setdefault("model", None)
    if item["model"] is not None:
        _text(item["model"], "model", 256, required=False)
    for key in ("translation", "error"):
        _text(item.setdefault(key, ""), key, 32000, required=(key == "translation" and item["status"] == "ok"))
    for key in ("before", "after"):
        lines = item.setdefault(key, [])
        if not isinstance(lines, list) or len(lines) > 50:
            raise ValueError(f"{key} 应为附近字幕列表。")
        for line in lines:
            _text(line, key, 16000, required=False)
    if "origin" in item:
        _text(item["origin"], "origin", 256, required=False)
    # Retain the exact provider request (and provenance supplied by the extension).
    # Validate JSON before opening a transaction or storing the event.
    try:
        encoded = _json(item)
    except (ValueError, TypeError, RecursionError):
        raise ValueError("翻译记录必须可序列化为 JSON。") from None
    if len(encoded.encode("utf-8")) > 512_000:
        raise ValueError("翻译记录过长。")
    return item, encoded


def _insert(db, item, encoded):
    target = [item[key] for key in ("videoId", "startMs", "language", "scope", "text", "cue")]
    if item.get("occurrence") is not None:
        target.append(item["occurrence"])
    target_key = hashlib.sha256(_json(target).encode()).hexdigest()
    cursor = db.execute("""INSERT INTO translation_events(event_id, video_id, start_ms, target_key, status, payload)
                           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING""",
                        (item["id"], item["videoId"], item["startMs"], target_key, item["status"], encoded))
    if cursor.rowcount:
        return 1
    stored = db.execute("SELECT payload FROM translation_events WHERE event_id=?", (item["id"],)).fetchone()
    if stored["payload"] != encoded:
        raise ValueError("这个记录 ID 已用于不同的翻译记录。")
    return 0


def append_event(db_path, event):
    """Record one attempt; an identical retry reuses its ID."""
    item, encoded = _validated(event)
    with _database(db_path) as db:
        _insert(db, item, encoded)
    return item


def append_events(db_path, events):
    """Atomically append a completed batch. Return the number of newly inserted events."""
    with _database(db_path) as db:
        return sum(_insert(db, *_validated(event)) for event in events)


def _review(row):
    return dict(json.loads(row["payload"]), stale=bool(row["stale"]))


_REVIEWS = """
SELECT r.payload, EXISTS (
    SELECT 1 FROM translation_events newer
    WHERE newer.target_key=e.target_key AND newer.status='ok' AND newer.seq>e.seq
) AS stale
FROM translation_reviews r JOIN translation_events e ON e.seq=r.last_evidence_seq
"""


def save_review(db_path, event_ids, translation, reason, reviewer):
    """Cite successful observations for one exact target; preserve earlier reviews."""
    for value, label, limit in ((translation, "translation", 32000), (reason, "reason", 8000),
                                (reviewer, "reviewer", 256)):
        _text(value, label, limit)
    if not isinstance(event_ids, (list, tuple)) or not 1 <= len(event_ids) <= 500:
        raise ValueError("请选择 1 至 500 条译文作为依据。")
    for value in event_ids:
        _text(value, "eventId", 256)
    if len(set(event_ids)) != len(event_ids):
        raise ValueError("裁决依据的记录 ID 重复。")
    with _database(db_path) as db:
        db.execute("BEGIN IMMEDIATE")
        placeholders = ",".join("?" for _ in event_ids)
        rows = db.execute(f"""SELECT * FROM translation_events WHERE event_id IN ({placeholders})
                              ORDER BY seq""", tuple(event_ids)).fetchall()
        if len(rows) != len(event_ids) or any(row["status"] != "ok" for row in rows):
            raise ValueError("裁决依据必须是已保存并成功返回的译文。")
        if len({row["target_key"] for row in rows}) != 1:
            raise ValueError("裁决依据必须对应同一场景、语言、范围和原文。")
        ordered_ids = [row["event_id"] for row in rows]
        fingerprint = _json([ordered_ids, translation, reason, reviewer])
        review_id = hashlib.sha256(fingerprint.encode()).hexdigest()
        source = json.loads(rows[-1]["payload"])
        review = {key: source[key] for key in ("videoId", "startMs", "language", "scope", "text", "cue")}
        review.update(id=review_id, at=datetime.now(timezone.utc).isoformat(), eventIds=ordered_ids,
                      translation=translation, reason=reason, reviewer=reviewer)
        db.execute("""INSERT INTO translation_reviews(review_id, last_evidence_seq, payload) VALUES (?, ?, ?)
                      ON CONFLICT(review_id) DO NOTHING""", (review_id, rows[-1]["seq"], _json(review)))
        return _review(db.execute(_REVIEWS + " WHERE r.review_id=?", (review_id,)).fetchone())


def history(db_path, video_id, start_ms):
    """Read a consistent chronological scene history without altering its records."""
    _scene(video_id, start_ms)
    with _database(db_path) as db:
        db.execute("BEGIN")
        keys = (video_id, start_ms)
        events = db.execute("""SELECT payload FROM translation_events
                               WHERE video_id=? AND start_ms=? ORDER BY seq""", keys)
        reviews = db.execute(_REVIEWS + " WHERE e.video_id=? AND e.start_ms=? ORDER BY r.seq", keys)
        return {"events": [json.loads(row["payload"]) for row in events],
                "reviews": [_review(row) for row in reviews]}


def _words(text):
    return " ".join(text.split()).casefold().replace("’", "'").replace("‘", "'")


def _language(value):
    return value.strip().lower().replace("_", "-")


def _target_key(target):
    _scene(target.get("videoId"), target.get("startMs"))
    if target.get("scope") not in ("sentence", "selection"):
        raise ValueError("无效的查询范围。")
    for key, limit in (("text", 16000), ("cue", 16000), ("language", 80)):
        _text(target.get(key), key, limit)
    occurrence = target.get("occurrence")
    if occurrence is not None and (type(occurrence) is not int or occurrence < 0):
        raise ValueError("无效的选区位置。")
    return (_language(target["language"]), target["scope"], _words(target["text"]),
            _words(target["cue"]), occurrence)


def _end(target):
    end = target.get("endMs")
    return end if type(end) is int and target["startMs"] < end <= 31_536_000_000 else target["startMs"]


def _single_phrase(phrase, cue):
    pattern = r"(?<!\w)" + re.escape(phrase) + r"(?!\w)"
    return len(re.findall(pattern, cue)) == 1


def _overlap(target, event, evidence_end=None):
    start, archived_start = target["startMs"], event["startMs"]
    return start <= archived_start < _end(target) or archived_start <= start < (evidence_end or _end(event))


def _nested_once(a, b):
    if a == b:
        return True
    short, long = sorted((a, b), key=len)
    return len(re.findall(r"\w+", short)) >= 3 and _single_phrase(short, long)


def _sentence_text(value):
    return " ".join(value.split()).replace("’", "'").replace("‘", "'")


def _same_sentence_in_changed_row(target, event, text, cue, archived_cue, evidence_end=None):
    # Equivalence of an actual sentence lookup excludes changes in casing,
    # punctuation and vocabulary. Only whitespace and apostrophe typography vary.
    timed = abs(target["startMs"] - event["startMs"]) <= 1 or _overlap(target, event, evidence_end)
    return (_sentence_text(target["text"]) == _sentence_text(event["text"]) and timed
            and len(re.findall(r"\w+", text)) >= 3 and _nested_once(cue, archived_cue)
            and _nested_once(text, cue) and _nested_once(text, archived_cue))


def _same_word_in_changed_row(target, event, text, cue, archived_cue):
    # YouTube can split the transcript into smaller timed captions. Reuse a
    # selection only if the original fragment and word both identify one place.
    if cue == archived_cue or target.get("occurrence") is not None or event.get("occurrence") is not None:
        return False
    return (_overlap(target, event) and _nested_once(cue, archived_cue)
            and _single_phrase(text, cue) and _single_phrase(text, archived_cue))


def _matching(scene, target, reuse=()):
    language, scope, text, cue, occurrence = _target_key(target)
    candidates = []
    for item, evidence_end in chain(((event, None) for event in scene), reuse):
        if item.get("status") != "ok":
            continue
        _, archived_scope, archived_text, archived_cue, archived_occurrence = _target_key(item)
        if scope != archived_scope or occurrence != archived_occurrence:
            continue
        same_start = abs(item["startMs"] - target["startMs"]) <= 1
        exact = same_start and text == archived_text and cue == archived_cue
        # Full-track review can correct the spelling on screen. Accept only that
        # row's exact original or corrected text, never a neighboring clause.
        if not exact and same_start and scope == "sentence" and item.get("origin") == "extension:track" and item.get("correctedText"):
            corrected = _words(item["correctedText"])
            exact = text in {corrected, archived_text} and cue in {corrected, archived_cue}
        if exact:
            candidates.append((True, item))
        elif text == archived_text:
            if scope == "sentence":
                aligned = _same_sentence_in_changed_row(target, item, text, cue, archived_cue, evidence_end)
            else:
                aligned = _same_word_in_changed_row(target, item, text, cue, archived_cue)
            if aligned:
                candidates.append((False, item))
    unknown = {"und", "unknown", "auto"}
    known = {_language(item["language"]) for _, item in candidates} - unknown
    if language in unknown:
        if len(known) > 1:
            return None
    elif language in known:
        candidates = [(exact, item) for exact, item in candidates if _language(item["language"]) == language]
    elif known:
        return None
    alternate_anchors = {(item["startMs"], _words(item["cue"])) for exact, item in candidates if not exact}
    if len(alternate_anchors) > 1:
        candidates = [(exact, item) for exact, item in candidates if exact]
    chosen = max(reversed(candidates), default=None, key=lambda pair: (
        pair[1]["provider"] == "model", pair[0], datetime.fromisoformat(pair[1]["at"].replace("Z", "+00:00"))
    ))
    return chosen[1] if chosen else None


def _at(db, target):
    start = target["startMs"]
    # Include prior timed rows containing this point, plus original cue starts
    # inside this timed row. The lexical and ambiguity checks happen above.
    query = """SELECT payload FROM translation_events WHERE video_id=? AND status='ok'
               AND (start_ms BETWEEN ? AND ? OR (start_ms<? AND json_extract(payload,'$.endMs')>?))
               ORDER BY seq"""
    args = (target["videoId"], start - 1, max(start + 1, _end(target) - 1), start, start)
    return [json.loads(row["payload"]) for row in db.execute(query, args)]


def _reused_intervals(db, targets):
    """Resolve only the requested points against committed caption timing revisions."""
    result = defaultdict(list)
    tables = {"track_review_reuse", "track_review_source", "track_review_inputs", "track_review_batches"}
    available = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE name LIKE 'track_review_%' AND type='table'")}
    points = {video: sorted(set(starts)) for video, starts in targets.items() if starts}
    if not points or not tables <= available:
        return result
    proofs = {}
    for video in points:
        rows = db.execute("""SELECT DISTINCT substr(event_id,7,64) FROM translation_events
                             WHERE video_id=? AND status='ok' AND event_id LIKE 'track:%'""", (video,))
        proofs.update((r[0], video) for r in rows)
    counts = {}
    for row in _reused_rows(db, list(proofs), min(s[0] for s in points.values()), max(s[-1] for s in points.values())):
        proof = row["proof"]
        video = proofs[proof]
        starts = points[video]
        needed = starts[bisect_left(starts, row["old_end"]):bisect_left(starts, row["new_end"])]
        if not needed or row["video_id"] != video:
            continue
        event = _reused_event(row)
        if not event:
            continue
        # The original track key binds five metadata fields, including video
        # and language. The equal model_input hashes were verified at import.
        if proof not in counts:
            counts[proof] = db.execute("SELECT count(*) FROM track_review_source WHERE track_key=?", (proof,)).fetchone()[0]
        meta = [video, event.get("trackId"), event.get("language"), event.get("fingerprint"), counts[proof]]
        key = hashlib.sha256(json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        if key == proof:
            for point in needed:
                result[video, point].append((event, row["new_end"]))
    return result


def _reused_rows(db, keys, first, last):
    for offset in range(0, len(keys), 400):
        group = keys[offset:offset + 400]
        marks = ",".join("?" for _ in group)
        query = f"""SELECT r.evidence_key AS proof,r.position AS batch,x.position AS line,x.start_ms,
                           x.original,x.end_ms AS old_end,y.original AS new_original,y.end_ms AS new_end,
                           b.reviewed_at,b.model,e.video_id,e.payload,p.value AS old_item,
                           json_extract(a.output,'$['||p.key||']') AS new_item
                    FROM track_review_reuse r
                    JOIN track_review_inputs i ON i.track_key=r.evidence_key
                    JOIN track_review_inputs j ON j.track_key=r.track_key AND j.model_input=i.model_input
                    JOIN track_review_batches b ON b.track_key=r.evidence_key AND b.position=r.position AND b.recorded=1
                    JOIN track_review_batches a ON a.track_key=r.track_key AND a.position=r.position AND a.recorded=1
                         AND a.reviewed_at=b.reviewed_at AND a.model=b.model
                    JOIN json_each(CASE WHEN json_valid(b.output) THEN b.output ELSE '[]' END) p
                    JOIN track_review_source x ON x.track_key=r.evidence_key AND x.position=r.position+p.key
                    JOIN track_review_source y ON y.track_key=r.track_key AND y.position=x.position AND y.start_ms=x.start_ms
                    JOIN translation_events e ON e.event_id='track:'||r.evidence_key||':'||x.position
                         AND e.start_ms=x.start_ms AND e.status='ok'
                    WHERE r.evidence_key IN ({marks}) AND r.evidence_key!=r.track_key AND y.end_ms>x.end_ms
                      AND x.end_ms<=? AND y.end_ms>? AND CASE WHEN json_valid(a.output) AND json_valid(b.output)
                      THEN json_type(a.output)='array' AND json_type(b.output)='array'
                           AND json_array_length(a.output)=json_array_length(b.output) ELSE 0 END"""
        yield from db.execute(query, (*group, last, first))


def _reused_event(row):
    try:
        old, new, event = (json.loads(row[k]) for k in ("old_item", "new_item", "payload"))
    except (ValueError, TypeError):
        return None
    if not all(isinstance(item, dict) for item in (old, new, event)):
        return None
    if " ".join(row["original"].split()) != " ".join(row["new_original"].split()):
        return None
    for item, end, text in ((old, row["old_end"], row["original"]), (new, row["new_end"], row["new_original"])):
        if (item.get("i"), item.get("startMs"), item.get("endMs"), item.get("original")) != (row["line"], row["start_ms"], end, text):
            return None
    if any(old.get(key) != new.get(key) for key in ("translation", "correctedText")):
        return None
    expected = dict(id=f"track:{row['proof']}:{row['line']}", videoId=row["video_id"], scope="sentence",
                    status="ok", origin="extension:track", provider="model", model=row["model"], at=row["reviewed_at"],
                    text=row["original"], cue=row["original"], startMs=row["start_ms"], endMs=row["old_end"],
                    translation=old.get("translation"), correctedText=old.get("correctedText"))
    if any(event.get(k) != v for k, v in expected.items()):
        return None
    if "request" in event:
        request = event["request"]
        evidence = dict(trackKey=row["proof"], sourceFingerprint=event.get("fingerprint"), line=row["line"], offset=row["batch"])
        if not isinstance(request, dict) or any(request.get(k) != v for k, v in evidence.items()):
            return None
    return event


def preferred(db_path, target):
    """Resolve an exact occurrence, retaining earlier AI translations after online lookups."""
    _target_key(target)
    with _database(db_path) as db:
        db.execute("BEGIN")
        anchor = (target["videoId"], target["startMs"])
        reuse = _reused_intervals(db, {anchor[0]: [anchor[1]]}) if target["scope"] == "sentence" else {}
        return _matching(_at(db, target), target, reuse.get(anchor, ()))


def preferred_for_cards(db_path, cards):
    """Resolve existing vocabulary cards in a single read transaction."""
    results = {}
    with _database(db_path) as db:
        db.execute("BEGIN")
        scenes, targets = {}, defaultdict(list)
        cards = list(cards)
        for card in cards:
            if card.get("chapterId") and type(card.get("startMs")) is int:
                targets[card["chapterId"]].append(card["startMs"])
        reuse = _reused_intervals(db, targets)
        for card in cards:
            video, start = card.get("chapterId"), card.get("startMs")
            cue, language = card.get("sourceQuote"), card.get("sourceLanguage") or "und"
            if not (video and type(start) is int and cue and language and card.get("word")):
                continue
            target = dict(videoId=video, startMs=start, endMs=card.get("endMs"), cue=cue, language=language)
            anchor = (video, start, _end(target))
            if anchor not in scenes:
                scenes[anchor] = _at(db, target)
            scene = scenes[anchor]
            alternatives = reuse.get((video, start), ())
            if not scene and not alternatives:
                continue
            chosen = {}
            match = _matching(scene, dict(target, scope="selection", text=card["word"]))
            if match:
                chosen["selection"] = match
            # A card's marked cue, its selected sentence, and a verified full sentence
            # may have different boundaries; keep the precise target in the result.
            sentence_matches = []
            cue_sentence = None
            study_quote = (card.get("studySentence") or {}).get("quote")
            for sentence in dict.fromkeys((study_quote, card.get("sceneQuote"), card.get("sentence"), cue)):
                if not sentence:
                    continue
                # The real source cue anchors both a row action and a sentence
                # queried alongside a word. Preserve the event's actual text.
                match = _matching(scene, dict(target, scope="sentence", text=sentence), alternatives)
                if match:
                    sentence_matches.append(match)
                    if sentence == cue and _sentence_text(match["text"]) == _sentence_text(cue):
                        cue_sentence = match
            if sentence_matches:
                best = max(sentence_matches, key=lambda item: item["provider"] == "model")
                chosen["sentence"] = best
                if cue_sentence and _sentence_text(cue_sentence["text"]) != _sentence_text(best["text"]):
                    chosen["cueSentence"] = cue_sentence
            if chosen:
                results[card["id"]] = chosen
    return results


def extension_message(db_path, request):
    if request.get("type") == "translation-read":
        return {"ok": True, "best": preferred(db_path, request["target"])}
    if request.get("type") == "translation-record":
        event = append_event(db_path, request["event"])
        return {"ok": True, "best": preferred(db_path, event)}
    raise ValueError("未知的翻译记录操作。")
