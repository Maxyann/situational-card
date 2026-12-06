"""Exercise the example as a first-time reader with a fresh vocabulary database."""
from pathlib import Path
import json
import sqlite3
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "command"))
from scene_cards.scene_service import SceneCatalog
from scripts.sample_db import ensure_catalog


class PublicSampleTests(unittest.TestCase):
    def test_fresh_catalog_keeps_only_the_sample_and_resolves_its_media(self):
        data = ROOT / "data"
        example = json.loads((data / "sample/agent-evaluation.json").read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as directory:
            db = Path(directory) / "catalogue.sqlite3"
            (db.parent / "assets").symlink_to(data / "assets", target_is_directory=True)
            ensure_catalog(db)
            catalog = SceneCatalog(db)
            scenes = catalog.deck()["scenes"]
            self.assertEqual(len(scenes), 13)
            self.assertEqual({s["videoId"] for s in scenes}, {example["source"]["videoId"]})
            by_id = {s["id"]: s for s in scenes}
            for item in example["scenes"]:
                scene = by_id[item["sceneId"]]
                self.assertIn(item["previewId"], {scene["id"], *scene["aliases"]})
                self.assertTrue(scene["reading"]["parts"] and scene["translation"])
                for kind in ("audio", "image"):
                    self.assertGreater(catalog.media[scene[kind]].stat().st_size, 0)
            with sqlite3.connect(db) as connection:
                self.assertEqual(connection.execute("PRAGMA quick_check").fetchone(), ("ok",))
                connection.execute("CREATE TABLE setup_test (value TEXT)")
            ensure_catalog(db)
            with sqlite3.connect(db) as connection:
                self.assertIsNotNone(connection.execute(
                    "SELECT name FROM sqlite_schema WHERE name='setup_test'").fetchone())
