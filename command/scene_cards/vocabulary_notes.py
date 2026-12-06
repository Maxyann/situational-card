"""Local notes for marked expressions, shared across their saved occurrences."""

from contextlib import closing
import sqlite3


def read_note(path, word):
    if not path.is_file():
        return ""
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        # A concurrent first save may still be creating the table.
        if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='notes'").fetchone():
            return ""
        row = db.execute("SELECT body FROM notes WHERE word_key=?", (word,)).fetchone()
        return row[0] if row else ""


def save_note(path, word, base, text):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS notes (word_key TEXT PRIMARY KEY, body TEXT NOT NULL)")
        row = db.execute("SELECT body FROM notes WHERE word_key=?", (word,)).fetchone()
        previous = row[0] if row else ""
        if text == previous:
            return True, previous
        if base != previous:
            return False, previous
        if text:
            db.execute("""INSERT INTO notes(word_key, body) VALUES (?, ?)
                          ON CONFLICT(word_key) DO UPDATE SET body=excluded.body""", (word, text))
        else:
            db.execute("DELETE FROM notes WHERE word_key=?", (word,))
        return True, text
