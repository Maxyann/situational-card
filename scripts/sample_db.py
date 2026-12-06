#!/usr/bin/env python3
"""Build the bundled, single-video SQLite catalogue from inspectable source files."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import tempfile


ROOT = Path(__file__).resolve().parents[1]
SAMPLE = ROOT / "data" / "sample"
DEFAULT_DB = ROOT / "data" / "Vocabulary Database.sqlite3"
SOURCE = "youtube-lyrics-sidebar"


def build(path):
    case = json.loads((SAMPLE / "agent-evaluation.json").read_text(encoding="utf-8"))
    video = case["source"]
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys = ON")
        db.executescript((SAMPLE / "schema.sql").read_text(encoding="utf-8"))
        db.execute("INSERT INTO sources(source, label, path) VALUES (?, ?, '')",
                   (SOURCE, "YouTube · 随幕"))
        # The catalogue sorts tied creation times by descending record ID. Insert
        # in reverse playback order so the demo opens at the first excerpt.
        for scene in reversed(case["scenes"]):
            term, headword = scene["term"], scene["headword"]
            start = scene["startMs"]
            native = f"sample-{video['videoId']}-{start}"
            url = f"{video['url']}&t={start // 1000}s"
            context = {
                "schema": "suimu.youtube.caption.v1", "precision": "cue",
                "videoId": video["videoId"], "title": video["title"], "url": url,
                "language": "en", "startMs": start, "endMs": scene["endMs"],
                "term": term, "cue": scene["cue"], "videoFrame": scene["frame"],
                "previewId": scene["previewId"]
            }
            if scene["contextGloss"]:
                context.update(contextGloss=scene["contextGloss"], contextGlossSource="curated")
            db.execute("""INSERT INTO words(word_key, word, term_type) VALUES (?, ?, 'word')
                          ON CONFLICT(word_key) DO NOTHING""", (headword, headword))
            word_id = db.execute("SELECT word_id FROM words WHERE word_key=?", (headword,)).fetchone()[0]
            entry = db.execute("""INSERT INTO entries(word_id, source, section, native_id, term, gloss, location, data_json)
                                  VALUES (?, ?, 'workflow', ?, ?, ?, ?, '{}')""",
                               (word_id, SOURCE, native, term, scene["gloss"], url))
            # Native messages read the occurrence as an encoded JSON string.
            # The empty timestamp carries no personal save time.
            payload = json.dumps({"content": json.dumps(context, ensure_ascii=False)}, ensure_ascii=False)
            event = db.execute("""INSERT INTO records(source, kind, native_id, occurred_at, data_json)
                                  VALUES (?, 'workflow.material', ?, '', ?)""", (SOURCE, native, payload))
            db.execute("INSERT INTO record_entries(record_id, entry_id) VALUES (?, ?)",
                       (event.lastrowid, entry.lastrowid))
            db.execute("""INSERT INTO scene_images(scene_id, image_key, kind, local_path, source_url, caption)
                          SELECT scene_id, 'suimu-video-frame', 'web', ?, ?, ? FROM scenes
                          WHERE entry_id=? AND scene_key='caption'""",
                       (scene["frame"]["localPath"], url, video["title"], entry.lastrowid))


def ensure_catalog(path=DEFAULT_DB):
    """Return the catalogue path, creating the one-video demo only on first use."""
    path = Path(path).expanduser().absolute()
    if path.is_file():
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    # Only publish a fully built catalogue. An existing database (including one
    # created by a concurrent setup) must never be replaced or modified.
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".sample-", delete=False) as handle:
        temporary = Path(handle.name)
    try:
        build(temporary)
        try:
            os.link(temporary, path)
        except FileExistsError:
            if not path.is_file():
                raise
    finally:
        temporary.unlink()
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=DEFAULT_DB)
    args = parser.parse_args()
    print(f"Catalogue: {ensure_catalog(args.output)}")


if __name__ == "__main__":
    main()
