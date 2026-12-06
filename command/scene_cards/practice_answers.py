"""Timestamped attempts for scene dictation and vocabulary practice."""
import json
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from uuid import UUID

FIELDS = {"scene": {"dictation"}, "word": {"spelling", "meaning"}}


def check_card(catalog, kind, key):
    if not isinstance(key, str) or not isinstance(kind, str) or kind not in FIELDS:
        raise ValueError("Unknown practice card.")
    if not catalog.locations:
        catalog.deck()
    keys = catalog.locations if kind == "scene" else catalog.practice_word_keys
    if key not in keys:
        raise ValueError("Unknown practice card.")


def history(path, kind, key):
    if not path.exists():
        return []
    with closing(sqlite3.connect(path)) as db:
        if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='attempts'").fetchone():
            return []
        rows = db.execute(
            "SELECT id, saved_at, answer FROM attempts WHERE kind=? AND card_key=? ORDER BY rowid DESC",
            (kind, key),
        )
        return [{"id": uid, "time": timestamp, "values": json.loads(answer)} for uid, timestamp, answer in rows]


def save(path, kind, key, uid, fields):
    if not isinstance(uid, str) or str(UUID(uid)) != uid:
        raise ValueError("Invalid save request.")
    if not isinstance(fields, dict) or fields.keys() != FIELDS[kind]:
        raise ValueError("Invalid answer fields.")
    if not all(isinstance(v, str) and len(v) <= 16000 for v in fields.values()) or not any(v.strip() for v in fields.values()):
        raise ValueError("Enter an answer before saving.")
    body = json.dumps(fields, ensure_ascii=False, sort_keys=True)
    timestamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    with closing(sqlite3.connect(path, timeout=6)) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS attempts (
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, card_key TEXT NOT NULL,
            saved_at TEXT NOT NULL, answer TEXT NOT NULL)""")
        db.execute("CREATE INDEX IF NOT EXISTS card_attempts ON attempts(kind, card_key)")
        db.execute("INSERT INTO attempts VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
                   (uid, kind, key, timestamp, body))
        row = db.execute("SELECT kind, card_key, answer, saved_at FROM attempts WHERE id=?", (uid,)).fetchone()
        if row[:3] != (kind, key, body):
            raise ValueError("This save request belongs to a different answer.")
    return {"id": uid, "time": row[3], "values": fields}
