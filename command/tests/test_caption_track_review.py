"""Track cache must not bill again when YouTube adjusts only a cue's inferred end."""
from contextlib import closing, nullcontext
from pathlib import Path
import sqlite3
import json
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

NATIVE = Path(__file__).resolve().parents[1] / "suimu_native"

sys.path.insert(0, str(NATIVE))
import batch_review


class TrackReviewTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.db = Path(directory.name) / "history.sqlite3"
        db = patch.object(batch_review.vocabulary_mark, "translation_database",
                          side_effect=lambda interactive=False: nullcontext(self.db))
        db.start()
        self.addCleanup(db.stop)
        self.rows = [[100, 900, "Read this."], [1200, 2100, "Now try it."]]
        self.model = Mock(side_effect=lambda packet: {"rows": [
            dict(i=item["i"], correctedText=None, chunks=[],
                 translation=["读一下。", "现在试试。"][item["i"]]) for item in packet["targets"]]})

    def action(self, name, source, track="English", offset=0, video="sample00001", **extra):
        words = [[start, " ".join(text.split())] for start, _, text in source]
        return batch_review.handle(dict(videoId=video, trackId=track, language="en",
            fingerprint=batch_review.digest(source), count=len(source), offset=offset, action=name,
            inputHash=batch_review.digest([video, track, "en", words]), **extra),
            self.model, "gpt-6.2-sol")

    def test_revisit_uses_existing_evidence_and_current_cue_end(self):
        self.action("stage", self.rows, rows=self.rows, interactive=True)
        self.action("run", self.rows)
        self.action("run", self.rows)
        with_new_end = [[100, 1200, "Read  this."], [1200, 2400, "Now try it."]]
        self.assertTrue(self.action("read", with_new_end)["compatible"])
        self.action("stage", with_new_end, rows=with_new_end)
        restored = self.action("read", with_new_end)
        self.assertEqual([row["endMs"] for row in restored["rows"]], [1200, 2400])
        self.assertEqual(restored["rows"][0]["original"], "Read  this.")
        self.assertEqual(self.model.call_count, 1)
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM translation_events").fetchone()[0], 2)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM track_review_reuse").fetchone()[0], 1)
        self.assertNotIn("compatible", self.action("read", with_new_end, track="auto"))
        changed = [[100, 1200, "Read again."], with_new_end[1]]
        self.assertNotIn("compatible", self.action("read", changed))

    def test_legacy_evidence_survives_a_crash_before_the_recorded_flag(self):
        self.action("stage", self.rows, rows=self.rows)
        self.action("run", self.rows)
        with closing(sqlite3.connect(self.db)) as db:
            with db:
                db.execute("UPDATE track_review_batches SET recorded=0")
                for event_id, payload in db.execute("SELECT event_id,payload FROM translation_events").fetchall():
                    event = json.loads(payload)
                    del event["request"]
                    db.execute("UPDATE translation_events SET payload=? WHERE event_id=?",
                               (json.dumps(event), event_id))
            saved = db.execute("SELECT seq,event_id,payload FROM translation_events ORDER BY seq").fetchall()
            self.assertEqual(len(self.action("read", self.rows)["rows"]), 2)
            self.assertEqual(db.execute("SELECT recorded FROM track_review_batches").fetchone()[0], 1)
            self.assertEqual(saved, db.execute("SELECT seq,event_id,payload FROM translation_events ORDER BY seq").fetchall())
            with db:
                db.execute("UPDATE track_review_batches SET recorded=0")
                changed = json.loads(saved[0][2])
                changed["translation"] = "另一个译文"
                changed["request"] = {"unexpected": True}
                db.execute("UPDATE translation_events SET payload=? WHERE event_id=?", (json.dumps(changed), saved[0][1]))
            with self.assertRaisesRegex(ValueError, "不同的翻译记录"):
                self.action("read", self.rows)
            self.assertEqual(db.execute("SELECT recorded FROM track_review_batches").fetchone()[0], 0)
        self.assertEqual(self.model.call_count, 1)

    def test_history_retry_keeps_actual_effort_across_upgrade(self):
        self.action("stage", self.rows, rows=self.rows)
        self.action("run", self.rows)
        with closing(sqlite3.connect(self.db)) as db:
            saved = db.execute("SELECT event_id,payload FROM translation_events").fetchall()
            for _, payload in saved:
                self.assertEqual(json.loads(payload)["request"]["reasoningEffort"], "low")
            with db:
                db.execute("UPDATE track_review_batches SET recorded=0")
            self.action("read", self.rows)
            with db:
                # Recreate the state left by the previous release after recording
                # evidence but before marking the batch as fully recorded.
                db.execute("DROP TABLE track_review_batch_settings")
                db.execute("UPDATE track_review_batches SET recorded=0")
                for event_id, payload in saved:
                    original = payload.replace('"reasoningEffort":"low"', '"reasoningEffort":"medium"')
                    db.execute("UPDATE translation_events SET payload=? WHERE event_id=?", (original, event_id))
            self.action("read", self.rows)
            self.assertEqual(db.execute("SELECT recorded FROM track_review_batches").fetchone(), (1,))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM translation_events").fetchone(), (2,))
        self.assertEqual(self.model.call_count, 1)

    def test_native_host_enforces_mode_specific_track_fields(self):
        import host
        import providers
        for mode, filename, fields in (
            ("translate", "track-schema.json", {"i", "correctedText", "translation", "chunks"}),
            ("extract", "track-extract-schema.json", {"i", "chunks"}),
        ):
            with self.subTest(mode=mode), patch.object(providers, "codex_binary", return_value="codex"):
                args, _ = providers.invocation(providers.Provider(), self.db.parent, host.PROMPTS,
                                               {"mode": mode}, translate=False, track=True)
                path = Path(args[args.index("--output-schema") + 1])
                self.assertEqual(path.name, filename)
                row = json.loads(path.read_text())["properties"]["rows"]["items"]
                self.assertEqual(row["type"], "object")
                self.assertFalse(row["additionalProperties"])
                self.assertEqual(set(row["properties"]), fields)
                self.assertEqual(set(row["required"]), fields)
                self.assertEqual(set(row["properties"]["chunks"]["items"]["required"]), {"text", "gloss", "kind"})
                self.assertIn('model_reasoning_effort="low"', args)

    def test_compact_model_output_restores_original_text_and_timing(self):
        self.rows[0][2] = "  Read this.  "
        self.action("stage", self.rows, rows=self.rows)
        self.model.side_effect = None
        self.model.return_value = {"rows": [
            dict(i=0, correctedText=None, translation="读一下。", chunks=[]),
            dict(i=1, correctedText="Now try it!", translation="现在试试！", chunks=[])]}
        rows = self.action("run", self.rows)["rows"]
        targets = self.model.call_args.args[0]["targets"]
        self.assertEqual(targets, [dict(i=i, text=text) for i, (_, _, text) in enumerate(self.rows)])
        self.assertEqual([(r["startMs"], r["endMs"], r["original"]) for r in rows],
                         [tuple(row) for row in self.rows])
        self.assertEqual([r["correctedText"] for r in rows], ["  Read this.  ", "Now try it!"])
        self.assertEqual([r["translation"] for r in rows], ["读一下。", "现在试试！"])

    def test_compact_rows_reject_misalignment_and_incomplete_model_output(self):
        row = dict(i=0, correctedText=None, translation="读一下。", chunks=[])
        for invalid in [dict(row, i=1), dict(row, i=False), dict(row, correctedText=" "),
                        dict(row, correctedText=0), dict(row, translation=None),
                        {k: v for k, v in row.items() if k != "correctedText"}]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                batch_review.validated_output({"rows": [invalid]}, self.rows, [{"i": 0}])

    def test_rejects_shifted_rows_before_recording(self):
        targets = [{"i": i, "startMs": start} for i, (start, _, _) in enumerate(self.rows)]
        swapped = {"rows": [{"i": 0, "startMs": 1200, "correctedText": "Now try it.", "translation": "试试。"},
                            {"i": 1, "startMs": 100, "correctedText": "Read this.", "translation": "读一下。"}]}
        with self.assertRaisesRegex(ValueError, "时间不一致"):
            batch_review.validated_output(swapped, self.rows, targets)

    def test_topic_and_chunks_survive_batches_retries_and_retiming(self):
        original = "Check the output with common sense."
        source = [[155889, 158400, original]] + [
            [160000 + i * 1000, 161000 + i * 1000, "Now take a step back."] for i in range(32)]
        def model(packet):
            return {"topic": "智能体评估", "rows": [
                dict(i=row["i"], correctedText=None, translation="本句译文。",
                     chunks=[{"text":"take a step back", "gloss":"退一步看", "kind":"phrase"},
                             {"text":"made up", "gloss":"虚构", "kind":"phrase"}])
                for row in packet["targets"]]}
        self.model.side_effect = model
        def run(action, rows=source, **extra):
            return self.action(action, rows, video="vuBvf7ZRKTA", **extra)
        self.action("stage", source, video="vuBvf7ZRKTA", rows=source)
        first = run("run", title="How to evaluate agents in practice")
        self.assertEqual(first["rows"][0]["chunks"], [{"text":"common sense", "gloss":"常识", "kind":"chunk"}])
        self.assertEqual(first["rows"][1]["chunks"], [{"text":"take a step back", "gloss":"退一步看", "kind":"phrase"}])
        self.assertEqual(self.model.call_args.args[0]["overview"], [row[2] for row in source])
        second = run("run", offset=first["next"])
        self.assertEqual(second["next"], len(source))
        payload = self.model.call_args.args[0]
        self.assertEqual(payload["topic"], "智能体评估")
        self.assertNotIn("overview", payload)
        self.assertEqual(len(payload["before"]), 2)
        self.assertEqual(run("read"), first)
        self.assertEqual(run("enrich"), first)
        changed = [[start, end + 10, text] for start, end, text in source]
        self.action("stage", changed, video="vuBvf7ZRKTA", rows=changed)
        self.assertEqual(run("read", changed)["rows"][0]["chunks"], first["rows"][0]["chunks"])
        self.assertEqual(self.model.call_count, 2)

    def test_legacy_enrichment_only_extracts_and_preserves_source_evidence(self):
        self.action("stage", self.rows, rows=self.rows)
        initial = self.action("run", self.rows)["rows"]
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("DROP TABLE track_review_chunks")
            db.execute("DROP TABLE track_review_topics")
            previous = db.execute("SELECT * FROM translation_events ORDER BY seq").fetchall()
        self.assertNotIn("chunks", self.action("read", self.rows)["rows"][0])
        self.model.side_effect = lambda packet: {"topic":"", "rows":[
            dict(i=row["i"], chunks=[]) for row in packet["targets"]]}
        restored = self.action("enrich", self.rows)
        packet = self.model.call_args.args[0]
        self.assertEqual(packet["mode"], "extract")
        self.assertEqual([row["existingTranslation"] for row in packet["targets"]], [r["translation"] for r in initial])
        self.assertEqual(restored["rows"], initial)
        self.assertEqual(self.action("read", self.rows), restored)
        self.assertEqual(self.action("enrich", self.rows), restored)
        self.assertEqual(self.model.call_count, 2)
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(previous, db.execute("SELECT * FROM translation_events ORDER BY seq").fetchall())

    def test_core_expression_across_cues_needs_exact_word_boundaries(self):
        rows = [[0, 900, "That's common"], [900, 2000, "sense in practice."], [2500, 3000, "uncommon sense"]]
        self.assertEqual(batch_review.extract_chunks([], rows, 0)[0]["text"], "common sense")
        self.assertEqual(batch_review.extract_chunks([], rows, 1), [])
        self.assertEqual(batch_review.extract_chunks([], rows, 2), [])

    def test_long_track_overview_has_bounded_context_and_includes_both_ends(self):
        source = [[i, i+1, f"Line {i}: " + "a comment " * 160] for i in range(500)]
        overview = batch_review.track_overview(source)
        self.assertLessEqual(sum(map(len, overview)), 30000)
        self.assertIn("Line 0:", overview[0])
        self.assertIn("Line 499:", overview[-1])

    def test_verified_timing_reuse_resolves_the_original_sentence_without_writing_events(self):
        from translation_history import history, preferred, preferred_for_cards
        text = "This lesson describes a simple example."
        tail = "describes a simple example."
        original = [[109000, 112000, text]]
        changed = [[109000, 119000, text]]
        self.action("stage", original, rows=original)
        self.action("run", original)
        target = dict(videoId="sample00001", startMs=117062, endMs=119787, scope="sentence",
                      text=text, cue=tail, language="en")
        self.action("stage", changed, rows=changed)
        self.assertIsNone(preferred(self.db, target))
        self.action("read", changed)
        events = history(self.db, target["videoId"], original[0][0])["events"]
        self.assertEqual(len(events), 1)
        self.assertEqual(preferred(self.db, target), events[0])
        card = dict(id="saved", chapterId=target["videoId"], startMs=target["startMs"], endMs=target["endMs"],
                    sourceLanguage="en", sourceQuote=tail, word="example", studySentence={"quote": text})
        self.assertEqual(preferred_for_cards(self.db, [card])["saved"]["sentence"], events[0])
        self.assertEqual(events[0]["endMs"], 112000)
        self.assertIsNone(preferred(self.db, dict(target, language="fr")))
        self.assertIsNone(preferred(self.db, dict(target, text=tail)))
        self.assertIsNone(preferred(self.db, dict(target, startMs=119000)))
        self.assertEqual(self.model.call_count, 1)
        with closing(sqlite3.connect(self.db)) as db:
            alias, proof = db.execute("SELECT track_key,evidence_key FROM track_review_reuse").fetchone()
            for statement, argument in (
                ("UPDATE track_review_inputs SET model_input='different-track' WHERE track_key=?", alias),
                ("UPDATE track_review_batches SET recorded=0 WHERE track_key=?", alias),
                ("UPDATE track_review_batches SET recorded=0 WHERE track_key=?", proof),
                ("UPDATE track_review_batches SET output=json_set(output,'$[0].translation','别的译文') WHERE track_key=?", alias),
                ("UPDATE track_review_batches SET output=json_set(output,'$[0].i',13) WHERE track_key=?", alias),
                ("UPDATE track_review_source SET original='Different original.' WHERE track_key=?", alias),
                ("UPDATE track_review_source SET end_ms=119500 WHERE track_key=?", alias),
                ("UPDATE track_review_source SET start_ms=108000 WHERE track_key=?", alias),
                ("UPDATE translation_events SET payload=json_set(payload,'$.trackId','unrelated') WHERE event_id=?", events[0]["id"]),
            ):
                with self.subTest(change=statement):
                    db.execute("BEGIN")
                    db.execute(statement, (argument,))
                    # Backup into a fresh on-disk database so the reader sees this
                    # single damaged fixture without changing the intact source.
                    rows = db.iterdump()
                    copy = Path(self.db).with_name("changed.sqlite3")
                    with closing(sqlite3.connect(copy)) as isolated:
                        isolated.executescript("\n".join(rows))
                    db.rollback()
                    self.assertIsNone(preferred(copy, target))
                    copy.unlink()
        self.assertEqual(history(self.db, target["videoId"], original[0][0])["events"], events)
