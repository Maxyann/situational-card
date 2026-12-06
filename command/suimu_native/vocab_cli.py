"""Use the shared vocabulary catalogue from a local workflow. Python standard library only."""

import argparse
import fcntl
import json
import os
import re
import sqlite3
import sys
import unicodedata
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit


IMPORTED = {"english-learning", "three-body"}
TERM_TYPES = ("word", "phrase", "proper_noun", "unspecified")
WORKFLOW_KINDS = {"material", "lookup", "explanation", "answer", "self_rating", "spelling", "note"}
EVENT_FIELDS = ("content", "answer", "result", "prompted", "feedback")
PERSONAL = {
    "word.link", "card.review", "card.spelling", "card.suspension", "anki.review",
    "chapter.cold-test", "chapter.exposure", "reader.lookup", "reader.hint", "study.note",
    "history.answer", "history.legacy_answer", "history.correction", "history.exposure",
    "history.deferred_answer", "history.deferred_review", "history.word_insight",
    "history.assessment_response", "history.assessment_followup", "history.message", "history.reading_seen",
} | {"workflow." + name for name in WORKFLOW_KINDS}


def word_key(word):
    return " ".join(unicodedata.normalize("NFKC", word).replace("’", "'").casefold().split())


def dump(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def short_fields(data, keys):
    """Keep meaningful zeroes, bound prose supplied as context to the next workflow."""
    result = {}
    for name in keys:
        value = data.get(name)
        if value is None or value == "":
            continue
        if isinstance(value, str) and len(value) > 500:
            value = value[:499] + "…"
        result[name] = value
    return result


def describe(kind, data):
    if kind.startswith("workflow."):
        result = short_fields(data, EVENT_FIELDS)
        if "scene_key" in data:
            result["scene_key"] = data["scene_key"]
        result["prompted"] = data.get("prompted")
        return result
    if kind.startswith("history."):
        meta = data.get("metadata") or {}
        if isinstance(meta, str):
            meta = json.loads(meta)
        result = short_fields(data, ("content", "role", "reply_to"))
        result.update(short_fields(meta, ("outcome", "judgment", "recognized_gloss", "reconstructed",
                                          "understood", "boundary", "next_probe", "manual_pass")))
        if isinstance(meta.get("assessment"), dict):
            result["assessment"] = short_fields(meta["assessment"], ("outcome", "feedback", "judgment"))
        if "prompted" in meta or kind in ("history.answer", "history.legacy_answer"):
            result["prompted"] = meta.get("prompted")
        return result
    if kind in ("card.review", "card.spelling"):
        result = short_fields(data, ("rating", "recall_outcome", "study_note", "confusion_note",
                                     "answer", "expected", "correct", "outcome"))
        performance = data.get("performance_json") or {}
        result.update(short_fields(performance, ("recallActiveMs", "hintBeforeAnswerCount",
                                                 "sentenceRevealBeforeAnswerCount", "audioReplays")))
        return result
    if kind == "chapter.cold-test":
        return {**short_fields(data, ("answer", "check", "review_status")), "prompted": data.get("prompted")}
    if kind == "reader.lookup":
        return short_fields(data.get("data") or {}, ("word", "paragraphId", "missing"))
    if kind == "reader.hint":
        return short_fields((data.get("event_json") or {}).get("data") or {}, ("word", "paragraphId"))
    return short_fields(data, ("content", "body", "note", "relation", "from_id", "to_id", "rating",
                               "ease", "suspended", "study_note"))


def entry_scenes(db, entry_id):
    rows = db.execute("""
        SELECT s.scene_id,s.scene_key,s.kind,s.quote,s.location,s.context_json,
               i.image_key,i.kind AS image_kind,i.local_path,i.url,i.source_url,i.caption
        FROM scenes s LEFT JOIN scene_images i USING(scene_id)
        WHERE s.entry_id=? ORDER BY s.scene_id,i.image_key""", (entry_id,))
    scenes = {}
    for row in rows:
        if row["scene_id"] not in scenes:
            scene = {k: row[k] for k in ("scene_key", "kind", "quote", "location")}
            scene.update(context=json.loads(row["context_json"]), images=[])
            scenes[row["scene_id"]] = scene
        if row["image_key"] is not None:
            image = {k: row[k] for k in ("local_path", "url", "source_url", "caption")}
            image["kind"] = row["image_kind"]
            scenes[row["scene_id"]]["images"].append(image)
    return list(scenes.values())


def lookup(db, query, source, limit, offset=0):
    key = word_key(query)
    if not key or not 1 <= limit <= 50 or offset < 0:
        raise ValueError("lookup needs a word, a limit between 1 and 50 and a nonnegative offset")
    db.create_function("word_key", 1, word_key, deterministic=True)
    current = db.execute("PRAGMA user_version").fetchone()[0] >= 3
    term_type = "w.term_type" if current else "'unspecified'"
    matched = f"""
        WITH matched AS (
            SELECT word_id FROM words WHERE word_key=?
            UNION SELECT word_id FROM entries WHERE word_key(term)=?
        )
        SELECT e.*,w.word AS headword,{term_type} AS term_type,s.label AS source_label,c.study_status,count(*) OVER () AS total
        FROM matched m JOIN words w USING(word_id) JOIN entries e USING(word_id)
        JOIN sources s USING(source) LEFT JOIN cet6_vocabulary c ON c.entry_id=e.entry_id
        WHERE (? IS NULL OR s.source=?)
        ORDER BY (c.study_status='planned') IS TRUE,
                 CASE e.section WHEN 'workflow' THEN 1 WHEN 'cards' THEN 2
                     WHEN 'senses' THEN 3 WHEN 'chapter' THEN 4 ELSE 5 END,
                 (coalesce(json_extract(e.data_json,'$.last_learned'),'')<>'') DESC,
                 e.source,e.native_id LIMIT ? OFFSET ?
    """
    params = (key, key, source, source)
    rows = db.execute(matched, (*params, limit, offset)).fetchall()
    first = rows[0] if rows else None
    if first is None and offset:
        first = db.execute(matched, (*params, 1, 0)).fetchone()
    total = first["total"] if first else 0
    kinds = sorted(PERSONAL)
    placeholders = ",".join("?" for _ in kinds)
    recent_query = f"""
        SELECT r.source,r.kind,r.native_id,r.data_json,r.occurred_at
        FROM record_entries re JOIN records r USING(record_id)
        WHERE re.entry_id=? AND r.kind IN ({placeholders})
           AND (r.kind<>'card.review' OR coalesce(json_extract(r.data_json,'$.undone'),0)=0)
        ORDER BY julianday(r.occurred_at) DESC,r.record_id DESC LIMIT 3
    """
    entries = []
    for row in rows:
        data = json.loads(row["data_json"])
        entry = short_fields(dict(row), ("headword", "source", "source_label", "section", "term", "gloss", "location"))
        entry.setdefault("gloss", "")
        entry.setdefault("location", "")
        entry["entry_id"] = row["native_id"]
        # Normalized spellings such as china and China may refer to different kinds of expression.
        entry["term_type"] = data.get("term_type") or row["term_type"]
        if current:
            entry["scenes"] = entry_scenes(db, row["entry_id"])
            # Keep the legacy flat view; review clients use scenes to match each image to its quote.
            images = [{k: v for k, v in image.items() if k != "kind" or v != "web"}
                      for scene in entry["scenes"] for image in scene["images"]]
            # Older workflows may have stored an image before they had any quotable scene.
            for legacy in data.get("images", []):
                if legacy not in images:
                    images.append(legacy)
            if images:
                entry["images"] = images
        elif row["section"] == "workflow" and data.get("images"):
            entry["images"] = data["images"]
        if row["study_status"]:
            entry.update(collection="CET6", study_status=row["study_status"])
            if data.get("review_note"):
                entry["review_note"] = data["review_note"]
        elif data.get("target_entry_id"):
            entry["target_entry_id"] = data["target_entry_id"]
        details = short_fields(data, ("pos", "last_learned", "test_count", "correct_count", "next_review"))
        if data.get("last_learned") or data.get("test_count"):
            details.update(short_fields(data, ("stage", "judgment")))
        if row["section"] == "cards":
            details.update(short_fields(data.get("card", {}), ("ipa", "quote", "note")))
            details.update(short_fields(data.get("state") or {}, ("state", "dueAt", "suspended")))
        if details:
            entry["details"] = details
        entry["recent"] = [
            {"source": r["source"], "kind": r["kind"], "event_id": r["native_id"], "occurred_at": r["occurred_at"] or None,
             **describe(r["kind"], json.loads(r["data_json"]))}
            for r in db.execute(recent_query, (row["entry_id"], *kinds))
        ]
        entries.append(entry)
    return {"ok": True, "query": query, "total_entries": total, "entries": entries}


def list_collection(db, args):
    if not 1 <= args.limit <= 100 or args.offset < 0:
        raise ValueError("list needs a limit between 1 and 100 and a nonnegative offset")
    where = "FROM cet6_vocabulary WHERE (?='all' OR study_status=?)"
    params = (args.status, args.status)
    total = db.execute("SELECT count(*) " + where, params).fetchone()[0]
    rows = db.execute("SELECT native_id AS entry_id,word,term,gloss,study_status,review_note " + where
                      + " ORDER BY (review_note IS NOT NULL),word COLLATE NOCASE,native_id LIMIT ? OFFSET ?",
                      (*params,args.limit,args.offset))
    return {"ok": True, "collection": args.collection, "status": args.status, "total_entries": total,
            "offset": args.offset, "entries": [dict(row, collection=args.collection) for row in rows]}


def clean_request(data):
    if not isinstance(data, dict):
        raise ValueError("record expects a JSON object")
    keys = {"source", "source_label", "entry_id", "event_id", "kind", "term", "headword",
            "gloss", "location", "occurred_at", "target_entry_id", "term_type", "scene", *EVENT_FIELDS}
    unknown = data.keys() - keys
    if unknown:
        raise ValueError("unknown fields: " + ", ".join(sorted(unknown)))
    required = ("source", "entry_id", "event_id", "term", "kind")
    for key in required:
        if not isinstance(data.get(key), str) or not data[key].strip():
            raise ValueError("missing or empty string: " + key)
    request = {}
    for key, value in data.items():
        if value is None:
            continue
        if key == "prompted":
            if type(value) is not bool:
                raise ValueError("prompted must be boolean or null")
            request[key] = value
        elif key == "scene":
            if not isinstance(value, dict) or not isinstance(value.get("scene_key"), str) or not value["scene_key"].strip():
                raise ValueError("scene needs a nonempty scene_key")
            request[key] = value
        else:
            if not isinstance(value, str):
                raise ValueError(key + " must be a string")
            # Preserve verbatim answer and note text. Normalize only names and locations.
            request[key] = value if key in EVENT_FIELDS else value.strip()
    if "term_type" in request and request["term_type"] not in TERM_TYPES:
        raise ValueError("unknown term_type")
    source, kind = request["source"], request["kind"]
    if source in IMPORTED or not re.fullmatch(r"[a-z0-9][a-z0-9._-]*", source):
        raise ValueError("use your own project source slug (lowercase letters, digits, '.', '_' or '-')")
    if kind not in WORKFLOW_KINDS:
        raise ValueError("unknown kind: " + kind)
    if kind in ("answer", "spelling") and not request.get("answer", "").strip() and request.get("result") != "surrendered":
        raise ValueError(kind + " requires an observed answer or result=surrendered")
    if kind == "self_rating" and not request.get("result", "").strip():
        raise ValueError("self_rating requires result")
    if kind in ("explanation", "note") and not request.get("content", "").strip():
        raise ValueError(kind + " requires content")
    stamp = request.get("occurred_at")
    if stamp:
        dt = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            raise ValueError("occurred_at needs an ISO 8601 timestamp with timezone")
        request["occurred_at"] = dt.astimezone(timezone.utc).isoformat()
    return request


def record(db, request):
    project = request["source"]
    label = request.get("source_label") or project
    previous = db.execute("SELECT label,path FROM sources WHERE source=?", (project,)).fetchone()
    if previous:
        if previous["path"] or (request.get("source_label") and previous["label"] != label):
            raise ValueError("source conflicts with an existing project")
    else:
        db.execute("INSERT INTO sources(source,label,path) VALUES(?,?,'')", (project, label))

    native = request["entry_id"]
    item = db.execute("""SELECT e.*,w.word_key FROM entries e JOIN words w USING(word_id)
                         WHERE e.source=? AND e.section='workflow' AND e.native_id=?""", (project, native)).fetchone()
    target = request.get("target_entry_id")
    bound_target = None
    if item is not None:
        entry_id = item["entry_id"]
        bound_target = json.loads(item["data_json"]).get("target_entry_id")
        if target and bound_target and target != bound_target:
            raise ValueError("entry_id already identifies a different CET6 sense")
        if request.get("headword") and word_key(request["headword"]) != item["word_key"]:
            raise ValueError("entry_id already identifies a different headword")
        for field in ("term", "gloss", "location"):
            if field in request and request[field] != item[field]:
                raise ValueError("entry_id already has a different " + field)
    else:
        headword = request.get("headword") or request["term"]
        key = word_key(headword)
        db.execute("INSERT INTO words(word_key,word) VALUES(?,?) ON CONFLICT(word_key) DO NOTHING", (key, headword))
        word_id = db.execute("SELECT word_id FROM words WHERE word_key=?", (key,)).fetchone()[0]
        inserted = db.execute("""INSERT INTO entries(word_id,source,section,native_id,term,gloss,location,data_json)
                                 VALUES(?,?,'workflow',?,?,?,?, '{}')""",
                              (word_id, project, native, request["term"], request.get("gloss", ""), request.get("location", "")))
        entry_id = inserted.lastrowid

    if request.get("term_type") and request["term_type"] != "unspecified":
        db.execute("""UPDATE entries SET data_json=json_set(data_json,'$.term_type',?,'$.term_type_origin','user')
                      WHERE entry_id=? AND coalesce(json_extract(data_json,'$.term_type'),'unspecified')='unspecified'""",
                   (request["term_type"], entry_id))

    event_id = request["event_id"]
    kind = "workflow." + request["kind"]
    data = {k:request[k] for k in EVENT_FIELDS if k in request}
    data["prompted"] = request.get("prompted")
    # Distinguish the source-specified instant from an automatically assigned receipt time.
    data["occurred_at"] = request.get("occurred_at") or None
    scene = request.get("scene")
    if scene is not None:
        data["scene_key"] = scene["scene_key"]
    prior = db.execute("""SELECT r.kind,r.occurred_at,r.data_json,re.entry_id,e.source,e.native_id
                          FROM records r JOIN record_entries re USING(record_id) JOIN entries e USING(entry_id)
                          WHERE r.source=? AND r.native_id=?""", (project,event_id)).fetchall()
    if prior:
        p = prior[0]
        linked_target = next((r["native_id"] for r in prior if r["source"]=="english-learning"), None)
        if (not any(r["entry_id"] == entry_id for r in prior) or p["kind"] != kind
                or json.loads(p["data_json"]) != data or (target and linked_target != target)):
            raise ValueError("event_id already identifies a different event")
        status, occurred_at = "replayed", p["occurred_at"]
    else:
        linked_target = target or bound_target
        if linked_target:
            target_row = db.execute("""SELECT c.entry_id FROM cet6_vocabulary c
                                       JOIN entries e ON e.entry_id=c.entry_id
                                       JOIN entries w ON w.word_id=e.word_id
                                       WHERE c.native_id=? AND w.entry_id=?""", (linked_target,entry_id)).fetchone()
            if not target_row:
                raise ValueError("target_entry_id must be a CET6 sense of the same headword")
            if not bound_target:
                db.execute("""UPDATE entries SET data_json=json_set(data_json,'$.target_entry_id',?)
                              WHERE entry_id=?""", (linked_target, entry_id))
        occurred_at = data["occurred_at"] or datetime.now(timezone.utc).isoformat()
        event = db.execute("INSERT INTO records(source,kind,native_id,occurred_at,data_json) VALUES(?,?,?,?,?)",
                           (project, kind, event_id, occurred_at, dump(data)))
        db.execute("INSERT INTO record_entries(record_id,entry_id) VALUES(?,?)", (event.lastrowid,entry_id))
        if linked_target:
            db.execute("INSERT INTO record_entries(record_id,entry_id) VALUES(?,?)", (event.lastrowid,target_row["entry_id"]))
        status = "created"
    result = {"ok": True, "status": status, "source": project, "entry_id": native,
              "event_id": event_id, "occurred_at": occurred_at, "target_entry_id": linked_target}
    if scene is not None:
        details = {k: v for k, v in scene.items() if k != "scene_key"}
        add_scene(db, entry_id, scene["scene_key"], details)
        result["scene_key"] = scene["scene_key"]
    return result


def find_entry(db, source, native, section):
    rows = db.execute("""SELECT entry_id FROM entries
                         WHERE source=? AND native_id=? AND (? IS NULL OR section=?)""",
                      (source, native, section, section)).fetchall()
    if not rows:
        raise ValueError("no entry matches this source, section and entry_id")
    if len(rows) > 1:
        raise ValueError("several entries match; supply --section from lookup")
    return rows[0]["entry_id"]


def add_scene(db, entry_id, key, scene):
    if not isinstance(scene, dict) or scene.keys() - {"kind", "quote", "location", "context"}:
        raise ValueError("scene expects kind, quote, and optional location and context")
    if not key.strip() or any(not isinstance(scene.get(k), str) or not scene[k].strip() for k in ("kind", "quote")):
        raise ValueError("scene_key, kind and quote must be nonempty strings")
    context, location = scene.get("context", {}), scene.get("location", "")
    if not isinstance(context, dict) or not isinstance(location, str):
        raise ValueError("context must be an object and location a string")
    row = db.execute("""SELECT kind,quote,location,context_json FROM scenes
                        WHERE entry_id=? AND scene_key=?""", (entry_id, key)).fetchone()
    if row:
        if (row["kind"], row["quote"], row["location"], json.loads(row["context_json"])) != (
                scene["kind"], scene["quote"], location, context):
            raise ValueError("scene_key already refers to a different scene")
        return "replayed"
    db.execute("""INSERT INTO scenes(entry_id,scene_key,kind,quote,location,context_json)
                  VALUES(?,?,?,?,?,?)""",
               (entry_id, key, scene["kind"], scene["quote"], location, dump(context)))
    return "created"


def find_scene(db, entry_id, key):
    rows = db.execute("""SELECT scene_id,scene_key FROM scenes
                         WHERE entry_id=? AND (? IS NULL OR scene_key=?)""", (entry_id, key, key)).fetchall()
    if not rows:
        raise ValueError("no matching scene; use add-scene first or check --scene-key")
    if len(rows) > 1:
        raise ValueError("choose the scene for this image with --scene-key")
    return rows[0]


def attach_image(db, directory, scene, image):
    fields = {"kind", "local_path", "url", "source_url", "caption"}
    if not isinstance(image, dict) or image.keys() - fields:
        raise ValueError("unsupported image fields")
    kind = image.get("kind", "web")
    if kind not in ("web", "ai"):
        raise ValueError("kind must be web or ai")
    image = {"kind": kind, "url": "", "source_url": "", **image}
    if not all(isinstance(image.get(k), str) and image[k].strip() for k in ("local_path", "caption")):
        raise ValueError("local_path and caption must be nonempty strings")
    for field in ("url", "source_url"):
        url = image[field]
        if not isinstance(url, str):
            raise ValueError(field + " must be a string")
        if not url and kind == "ai":
            continue
        parts = urlsplit(url)
        if (parts.scheme != "https" or not parts.hostname or parts.username is not None
                or parts.password is not None or re.search(r"[\s\\\x00-\x1f\x7f]", url)):
            raise ValueError(field + " must be an absolute HTTPS URL without credentials")

    local = image["local_path"]
    path = Path(local)
    if (path.parts[:2] != ("assets", "review-images") or ".." in path.parts
            or local != path.as_posix() or re.search(r"[\\%?#\x00-\x1f\x7f]", local)):
        raise ValueError("local_path must be relative to the catalogue under assets/review-images/")
    file = (directory / path).resolve()
    if not file.is_relative_to(directory / "assets" / "review-images") or not file.is_file():
        raise ValueError("local review image is missing or outside assets/review-images/")

    key = image["url"] if kind == "web" else "ai:" + local
    identity = (scene["scene_id"], key)
    columns = ("kind", "local_path", "url", "source_url", "caption")
    values = tuple(image[k] for k in columns)
    prior = db.execute("""SELECT kind,local_path,url,source_url,caption,managed_by FROM scene_images
                          WHERE scene_id=? AND image_key=?""", identity).fetchone()
    if prior is None:
        db.execute("""INSERT INTO scene_images(scene_id,image_key,kind,local_path,url,source_url,caption)
                      VALUES(?,?,?,?,?,?,?)""", (*identity, *values))
        return "created"
    if tuple(prior[k] for k in columns) == values:
        return "replayed"
    if prior["managed_by"] != "user":
        raise ValueError("image comes from the source project; use a different image for this scene")
    db.execute("""UPDATE scene_images SET kind=?,local_path=?,url=?,source_url=?,caption=?
                  WHERE scene_id=? AND image_key=?""", (*values, *identity))
    return "updated"


def connect(path, mode):
    db = sqlite3.connect(path.as_uri() + "?mode=" + mode, uri=True, timeout=15)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    return db


@contextmanager
def write_transaction(path):
    """Keep source-level writes atomic with catalogue rebuilds and other writers."""
    directory = os.open(path.parent, os.O_RDONLY)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX)
        with closing(connect(path, "rw")) as db, db:
            db.execute("BEGIN IMMEDIATE")
            yield db
    finally:
        os.close(directory)


def run(args):
    override = args.db or os.environ.get("VOCABULARY_DB")
    if override:
        path = Path(override).expanduser().resolve()
    else:
        from vocabulary_mark import database
        path = database().expanduser().resolve()
    if args.command in ("record", "set-type", "add-scene", "attach-image"):
        request = None if args.command == "set-type" else json.load(sys.stdin)
        if args.command == "record":
            request = clean_request(request)
        with write_transaction(path) as db:
            if args.command == "record":
                return record(db, request)
            if args.command == "set-type":
                if args.source or args.entry_id or args.section:
                    if not args.source or not args.entry_id:
                        raise ValueError("a per-entry type needs --source and --entry-id")
                    eid = find_entry(db, args.source, args.entry_id, args.section)
                    updated = db.execute("""UPDATE entries SET data_json=json_set(data_json,'$.term_type',?,'$.term_type_origin','user')
                             WHERE entry_id=? AND word_id=(SELECT word_id FROM words WHERE word_key=?)""",
                                         (args.term_type, eid, word_key(args.word)))
                else:
                    updated = db.execute("UPDATE words SET term_type=? WHERE word_key=?",
                                         (args.term_type, word_key(args.word)))
                if updated.rowcount != 1:
                    raise ValueError("no matching headword for this selection")
                return {"ok": True, "headword": args.word, "term_type": args.term_type,
                        "source": args.source, "entry_id": args.entry_id}
            eid = find_entry(db, args.source, args.entry_id, args.section)
            result = {"ok": True, "source": args.source, "entry_id": args.entry_id, "scene_key": args.scene_key}
            if args.command == "add-scene":
                result["status"] = add_scene(db, eid, args.scene_key, request)
            else:
                scene = find_scene(db, eid, args.scene_key)
                result.update(scene_key=scene["scene_key"], image=request,
                              status=attach_image(db, path.parent, scene, request))
            return result
    with closing(connect(path, "ro")) as db:
        db.execute("BEGIN")
        if args.command == "sources":
            rows = db.execute("""SELECT s.source,s.label,count(DISTINCT e.word_id) AS words,count(e.entry_id) AS entries
                                 FROM sources s LEFT JOIN entries e USING(source) GROUP BY s.source ORDER BY s.source""")
            return {"ok": True, "sources": [dict(row) for row in rows]}
        if args.command == "list":
            return list_collection(db, args)
        return lookup(db, args.word, args.source, args.limit, getattr(args, "offset", 0))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", help="catalogue path (default: VOCABULARY_DB or shared project database)")
    commands = parser.add_subparsers(dest="command", required=True)
    query = commands.add_parser("lookup", help="look up a headword or saved surface form")
    query.add_argument("word")
    query.add_argument("--source")
    query.add_argument("--limit", type=int, default=8)
    query.add_argument("--offset", type=int, default=0)
    listing = commands.add_parser("list", help="page through the CET6 collection")
    listing.add_argument("--collection", choices=["CET6"], required=True)
    listing.add_argument("--status", choices=["planned","started","all"], default="planned")
    listing.add_argument("--limit", type=int, default=20)
    listing.add_argument("--offset", type=int, default=0)
    commands.add_parser("sources", help="list projects and vocabulary counts")
    commands.add_parser("record", help="read a project observation as one JSON object on stdin")
    classify = commands.add_parser("set-type", help="classify an existing headword")
    classify.add_argument("word")
    classify.add_argument("term_type", choices=("word", "phrase", "proper_noun"))
    classify.add_argument("--source", help="classify one source entry instead of setting the headword default")
    classify.add_argument("--entry-id")
    classify.add_argument("--section")
    scene = commands.add_parser("add-scene", help="save a quoted scene for an existing entry")
    image = commands.add_parser("attach-image", help="attach a web or local AI image to one scene")
    for command in (scene, image):
        command.add_argument("--source", required=True)
        command.add_argument("--entry-id", required=True)
        command.add_argument("--section", help="section from lookup, when required to disambiguate an entry")
        command.add_argument("--scene-key", required=command is scene)
    args = parser.parse_args()
    try:
        print(dump(run(args)))
    except (ValueError, OSError, sqlite3.Error) as exc:
        print(dump({"ok": False, "error": str(exc)}))
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
