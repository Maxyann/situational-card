"""Read-only scene cards assembled from saved video subtitles."""

from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3

from project_paths import CARD_CONTENT, DATA

from materials import _card, sentence_audio_file
from review_runtime.caption_scene import tokens
from scene_cards.lexicon import headword_for, normalize, pronunciation
from translation_history import _matching

COMPONENT_WORD = re.compile(r"[^\W_]+(?:['’‘‐‑-][^\W_]+)*")

def _saved_rows(db, video_id):
    """Read the newest save per source and include pre-scene catalogue records."""
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if not {"entries", "words"} <= tables:
        return []
    has_records = {"records", "record_entries"} <= tables
    latest = """SELECT r.*, re.entry_id, ROW_NUMBER() OVER (
                    PARTITION BY re.entry_id, r.native_id, r.source
                    ORDER BY julianday(r.occurred_at) DESC, r.record_id DESC) AS position
                FROM records r JOIN record_entries re USING(record_id)
                WHERE r.source='youtube-lyrics-sidebar' AND r.kind='workflow.material'""" if has_records else """
                SELECT NULL AS native_id, NULL AS entry_id, NULL AS record_id, NULL AS occurred_at,
                       NULL AS data_json, NULL AS position WHERE 0"""
    base = """FROM entries e JOIN words w USING(word_id)
              LEFT JOIN latest r ON r.entry_id=e.entry_id AND r.native_id=e.native_id AND r.position=1"""
    fields = "e.native_id,e.term,e.gloss,w.word_key,r.occurred_at,r.record_id"
    condition = "e.source='youtube-lyrics-sidebar' AND e.section='workflow'"
    queries = []
    if "scenes" in tables:
        image = "NULL"
        join = ""
        if "scene_images" in tables:
            image = "i.local_path"
            join = "LEFT JOIN scene_images i ON i.scene_id=s.scene_id AND i.image_key='suimu-video-frame'"
        queries.append(f"""SELECT {fields},s.scene_key,s.quote,s.context_json,{image} AS local_path,
                                  s.scene_id AS tie_id
                           {base} JOIN scenes s ON e.entry_id=s.entry_id {join}
                           WHERE {condition} AND s.kind='subtitle'""")
    if has_records:
        unmatched = """AND NOT EXISTS (SELECT 1 FROM scenes s WHERE s.entry_id=e.entry_id
                       AND s.kind='subtitle' AND s.scene_key='caption')""" if "scenes" in tables else ""
        queries.append(f"""SELECT {fields},'caption' AS scene_key,
                                  json_extract(r.data_json,'$.content.cue') AS quote,
                                  json_extract(r.data_json,'$.content') AS context_json,
                                  NULL AS local_path,r.record_id AS tie_id
                           {base} WHERE {condition} AND r.record_id IS NOT NULL
                           AND json_valid(r.data_json) {unmatched}""")
    if not queries:
        return []
    sql = "WITH latest AS (" + latest + "), marks AS (" + " UNION ALL ".join(queries) + """)
           SELECT * FROM marks WHERE json_valid(context_json)
           AND (? IS NULL OR json_extract(context_json,'$.videoId')=?)
           ORDER BY julianday(occurred_at) DESC, record_id DESC, tie_id DESC"""
    return db.execute(sql, (video_id, video_id)).fetchall()


def _manifest(path):
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}


def _readonly(dbfile):
    return sqlite3.connect(dbfile.resolve().as_uri() + "?mode=ro", uri=True)


def _video_history(data_dir, video_id):
    path = data_dir / "translation-history.sqlite3"
    if not path.is_file():
        return []
    with closing(_readonly(path)) as db:
        rows = db.execute("""SELECT payload FROM translation_events WHERE (? IS NULL OR video_id=?) AND status='ok'
                             ORDER BY seq""", (video_id, video_id))
        return [json.loads(row[0]) for row in rows]


def _source_frame(data_dir, context, relative):
    frame = context.get("videoFrame") or {}
    if not relative or frame.get("localPath") != relative or frame.get("kind") != "video-frame":
        return None
    path = (data_dir / relative).resolve()
    root = (data_dir / "assets/review-images").resolve()
    if root in path.parents and path.is_file() and type(frame.get("atMs")) is int:
        return {"image": str(path), "imageMs": frame["atMs"]}
    return None


def _clip_for(clip, quote, folder):
    start, end = clip.get("startMs"), clip.get("endMs")
    if type(start) is not int or type(end) is not int or not 0 <= start < end:
        return None
    if not tokens(quote) or tokens(quote) != tokens(clip.get("quote") or ""):
        return None
    file = sentence_audio_file(folder, clip.get("file"))
    return (start, end, str(file) if file else None)


def _utf16_length(text):
    return len(text.encode("utf-16-le")) // 2


def _source_span(quote, term):
    # A saved selection can say "trade off" while the reviewed quote uses "trade-off".
    chunks = re.split(r"[\s‐‑–—-]+", term.strip())
    pattern = r"[\s‐‑–—-]+".join(re.escape(c.replace("’", "'")).replace("'", "['’]") for c in chunks)
    matches = list(re.finditer(r"(?<!\w)" + pattern + r"(?!\w)", quote, re.IGNORECASE))
    if len(matches) != 1:
        return None
    match = matches[0]
    # DOM string offsets are in UTF-16 code units.
    start = _utf16_length(quote[:match.start()])
    return {"start": start, "end": start + _utf16_length(match[0]), "text": match[0]}


def _group_key(quote, clip, context):
    # Identical text can reappear in another part of a video. The verified
    # original-audio time span distinguishes repeated lines and split captions.
    if clip:
        return ("sentence", clip[0], clip[1], tuple(tokens(quote)))
    return ("cue", context["startMs"], context.get("endMs"), quote)


def _scene_id(key, video_id):
    return sha256(json.dumps([video_id, key], ensure_ascii=False).encode()).hexdigest()[:12]


def _scene_reading(scene, readings):
    # A repeated sentence elsewhere in the video is a separate learning scene.
    for scene_id in (scene["id"], *scene["aliases"]):
        reading = readings.get(scene_id)
        if reading and " ".join(part["text"] for part in reading["parts"]) == scene["quote"]:
            return reading
    return None


def _overlap_cue(a, b):
    # A saved playhead without a cue end is a point, not an unbounded interval.
    start_a, start_b = a["startMs"], b["startMs"]
    return max(start_a, start_b) < min(a.get("endMs") or start_a + 1, b.get("endMs") or start_b + 1)


def _matching_recording(recordings, caption_key, context):
    # One source caption can contain two entire sentences. Only reuse a
    # recording when its sentence, source caption and occurrence agree.
    matches = {clip[:2]: (quote, clip) for anchor, quote, clip in recordings.get(caption_key, ())
               if _overlap_cue(context, anchor)}
    return next(iter(matches.values())) if len(matches) == 1 else None


def _frame_distance(at, clip):
    return max(clip[0] - at, at - clip[1], 0) if clip else 0


def _component_key(term):
    return normalize(term).replace("‐", "-")


def _is_expression(term):
    return len(term.split()) > 1 and len(COMPONENT_WORD.findall(term)) > 1


def _expression_items(scene, curated, glossary):
    for item in curated:
        span = _source_span(scene["quote"], item["text"])
        if span:
            yield {**item, "id": f"{scene['id']}:expression:{span['start']}:{span['end']}",
                   "text": span["text"], "span": span,
                   "wordKey": "expression:" + " ".join(_component_key(item["text"]).split()),
                   "sources": []}
    for mark in scene["marks"]:
        term = mark["term"]
        if not _is_expression(term):
            continue
        details = (scene.get("reading") or {}).get("marks", {}).get(term.casefold(), {})
        reviewed = glossary.get(term, {}).get("$text")
        span = (_source_span(scene["quote"], reviewed) if reviewed else None) or mark["span"]
        expression = {
            "id": f"{scene['id']}:expression:{mark['id']}",
            "text": span["text"] if span else term,
            "span": span,
            "wordKey": mark["wordKey"],
            "sourceMarkId": mark["id"],
            "originalTerm": term,
            "meaning": mark["sceneSense"] or mark["contextGloss"] or mark["gloss"],
            "explanation": mark["senseClue"] or mark["analysis"],
            "sources": mark["sources"],
        }
        if details.get("expressionSenses"):
            expression["senses"] = details["expressionSenses"]
        yield expression


def _expression_parts(scene, expression, words, additional, curated, reviewed):
    text = expression["text"]
    anchor = expression["span"]
    parts = []
    for match in COMPONENT_WORD.finditer(text):
        term = match[0]
        if not any(character.isalpha() for character in term):
            continue
        key = _component_key(term)
        start = _utf16_length(text[:match.start()])
        end = start + _utf16_length(term)
        span = {"start": anchor["start"] + start, "end": anchor["start"] + end, "text": term} if anchor else None
        metadata = curated.get(key, {})
        if span:
            location = (span["start"], span["end"], key)
            word = words.get(location)
        else:
            word = None
        if word is None:
            if metadata and not expression.get("sourceMarkId") and span == _source_span(scene["quote"], term):
                word_id = f"{scene['id']}:word:{key}"
            elif anchor:
                word_id = f"{scene['id']}:word:{span['start']}:{span['end']}"
            else:
                word_id = f"{expression['id']}:word:{start}:{end}"
            word = {"id": word_id, "term": term, "wordKey": key, "lemma": metadata.get("lemma", ""),
                    "ipa": pronunciation(key), "sceneSense": metadata.get("sense") or reviewed.get(key, ""),
                    "span": span, "sources": []}
            if span:
                words[location] = word
            additional.append(word)
        elif not any(word.get(field) for field in ("sceneSense", "contextGloss", "gloss")) and reviewed.get(key):
            word["sceneSense"] = reviewed[key]
        if metadata.get("contextKey"):
            word["contextKey"] = metadata["contextKey"]
        parts.append({"wordId": word["id"], "start": start, "end": end})
    return parts


def _attach_components(scene, glossary):
    curated = (scene.get("reading") or {}).get("components", {})
    expressions = list(_expression_items(scene, curated.get("expressions", ()), glossary))
    if not expressions:
        return
    words = {}
    for mark in scene["marks"]:
        span = mark["span"]
        if span and not _is_expression(mark["term"]):
            words.setdefault((span["start"], span["end"], _component_key(span["text"])), mark)
    additional = []
    curated_words = {_component_key(word["term"]): word for word in curated.get("words", ())}
    for expression in expressions:
        reviewed = glossary.get(expression.get("originalTerm"), {})
        expression["parts"] = _expression_parts(scene, expression, words, additional, curated_words, reviewed)
    scene["components"] = {"additionalWords": additional, "expressions": expressions}


def build_deck(data_dir=None, video_id=None, vocabulary_db=None):
    data_dir = Path(data_dir) if data_dir is not None else DATA
    assets = data_dir / "assets"
    notes = _manifest(assets / "sentence-notes.json")
    readings = _manifest(CARD_CONTENT / "scene-readings.json")
    glossary = _manifest(CARD_CONTENT / "component-glosses.json")
    folder = assets / "sentence-audio"
    clips = _manifest(folder / "index.json")
    history = _video_history(data_dir, video_id)
    selections, sentences = {}, {}
    for event in history:
        if event["scope"] == "selection":
            selections.setdefault(event["videoId"], []).append(event)
        elif event["scope"] == "sentence" and event["provider"] == "model":
            sentences.setdefault(event["videoId"], []).append(event)
    with closing(_readonly(vocabulary_db or data_dir / "Vocabulary Database.sqlite3")) as db:
        db.row_factory = sqlite3.Row
        rows = _saved_rows(db, video_id)

    records = []
    recordings = {}
    term_notes = {}
    for row in rows:
        context = json.loads(row["context_json"])
        card = _card(row, context, row["quote"], row["scene_key"])
        if not card:
            continue
        note = notes.get(card["id"], {})
        quote = note.get("quote") or card["sceneQuote"]
        clip = _clip_for(clips.get(card["id"], {}), quote, folder)
        caption_key = (tuple(tokens(quote)), tuple(tokens(card["sourceQuote"])), card["chapterId"])
        records.append((row, context, card, note, quote, clip, caption_key))
        if clip:
            recordings.setdefault(caption_key, []).append((context, quote, clip))
            if note:
                term_notes[((card["chapterId"], _group_key(quote, clip, context)), card["word"].casefold())] = note

    groups = {}
    marks_by_scene = {}
    sentence_targets = {}
    for row, context, card, note, quote, clip, caption_key in records:
        original_key = _group_key(quote, None, context)
        if not clip and (recording := _matching_recording(recordings, caption_key, context)):
            quote, clip = recording
        timing_key = _group_key(quote, clip, context)
        key = (card["chapterId"], timing_key)
        saved_term = card["word"]
        note = note or term_notes.get((key, saved_term.casefold()), {})
        term = note.get("displayTerm") or saved_term
        if key not in groups:
            groups[key] = {"id": _scene_id(timing_key, card["chapterId"]), "aliases": [],
                           "videoId": card["chapterId"], "videoTitle": card["videoTitle"], "startMs": clip[0] if clip else card["startMs"],
                           "endMs": clip[1] if clip else context.get("endMs"),
                           "quote": quote, "translation": note.get("translation", ""), "analysis": note.get("analysis", ""),
                           "image": None, "imageMs": None, "audio": clip[2] if clip else None,
                           "savedAt": row["occurred_at"], "marks": [], "savedMarkCount": 0}
            marks_by_scene[key] = {}
        scene = groups[key]
        # The preview used shorter captions. Its links also resolve to the full recording.
        preview_id = context.get("previewId")
        if (row["native_id"].startswith("sample-") and isinstance(preview_id, str)
                and re.fullmatch(r"[0-9a-f]{12}", preview_id)
                and preview_id != scene["id"] and preview_id not in scene["aliases"]):
            scene["aliases"].append(preview_id)
        for prior_key in (original_key, _group_key(card["sceneQuote"], None, context)):
            alias = _scene_id(prior_key, card["chapterId"])
            if alias != scene["id"] and alias not in scene["aliases"]:
                scene["aliases"].append(alias)
        if not scene["translation"]:
            scene["translation"] = note.get("translation", "")
        sentence_targets.setdefault(key, []).append((card["startMs"], card["endMs"]))
        scene["savedMarkCount"] += 1
        frame = _source_frame(data_dir, context, row["local_path"])
        if frame and (not scene["image"] or _frame_distance(frame["imageMs"], clip)
                      < _frame_distance(scene["imageMs"], clip)):
            scene.update(frame)  # Prefer the newest frame inside the actual spoken sentence.

        span = _source_span(quote, term)
        if not span and note.get("lemma") and note.get("lemma") != term:
            # Only a reviewed alternate spelling present once in this quote can anchor the original mark.
            span = _source_span(quote, note["lemma"])
        # With ambiguous offsets preserve the separate source records.
        mark_key = (term.casefold(), span["start"] if span else card["id"])
        ref = {"id": card["id"], "startMs": context["startMs"], "savedAt": row["occurred_at"]}
        if mark_key in marks_by_scene[key]:
            marks_by_scene[key][mark_key]["sources"].append(ref)
            continue
        target = dict(videoId=card["chapterId"], startMs=card["startMs"], endMs=card["endMs"], scope="selection",
                      language=card["sourceLanguage"] or "und", text=term, cue=card["sourceQuote"])
        saved = _matching(selections.get(card["chapterId"], ()), target)
        context_gloss = note.get("gloss") or card["contextGloss"] or ""
        gloss = saved["translation"] if saved and saved["provider"] == "model" else context_gloss
        if term != saved_term and note.get("gloss"):
            gloss = note["gloss"]
        if not gloss:
            gloss = (saved or {}).get("translation") or card["gloss"]
        lemma = note.get("lemma") or headword_for(term)
        ipa = pronunciation(term)
        mark = {"id": card["id"], "term": term, "wordKey": row["word_key"], "lemma": lemma, "gloss": gloss, "ipa": ipa,
                "analysis": note.get("analysis", ""), "contextGloss": context_gloss,
                "sceneSense": "", "senseClue": "",
                "span": span, "sources": [ref]}
        if term != saved_term:
            mark["originalTerm"] = saved_term
        marks_by_scene[key][mark_key] = mark
        scene["marks"].append(mark)

    for key, scene in groups.items():
        if reading := _scene_reading(scene, readings):
            scene["reading"] = reading
            if not scene["translation"] and reading.get("translation"):
                scene["translation"] = reading["translation"]
        if not scene["translation"] and sentences.get(scene["videoId"]):
            # History is keyed by the original saved caption time, which can
            # differ from the precise beginning of its extracted audio clip.
            for start, end in dict.fromkeys([*sentence_targets[key], (scene["startMs"], scene["endMs"])]):
                target = dict(videoId=scene["videoId"], startMs=start, endMs=end, scope="sentence",
                              language="en", text=scene["quote"], cue=scene["quote"])
                saved = _matching(sentences.get(scene["videoId"], ()), target)
                if saved:
                    scene["translation"] = saved["translation"]
                    break
        for mark in scene["marks"]:
            details = (scene.get("reading") or {}).get("marks", {}).get(mark["term"].casefold(), {})
            phrase = details.get("highlight", "")
            mark["translationHighlight"] = phrase if phrase and scene["translation"].count(phrase) == 1 else ""
            if details.get("sense"):
                mark["sceneSense"] = details["sense"]
            if details.get("clue"):
                mark["senseClue"] = details["clue"]
        scene["marks"].sort(key=lambda m: m["span"]["start"] if m["span"] else _utf16_length(scene["quote"]))
        scene_glossary = {}
        for old_id in (*scene["aliases"], scene["id"]):
            scene_glossary.update(glossary.get(old_id, {}))
        _attach_components(scene, scene_glossary)
    new_words = [word for scene in groups.values() for word in scene.get("components", {}).get("additionalWords", ())]
    for word in new_words:
        if not word["lemma"]:
            key = word["wordKey"]
            word["lemma"] = headword_for(key)
    # First insertion follows the newest real save; timestamps shared by
    # two marks use the monotonic record ID as the tie-breaker.
    return {"videoId": video_id, "title": "Situational Card", "scenes": list(groups.values())}
