-- Vocabulary catalogue v3. Only schema objects are included.
PRAGMA user_version = 3;

CREATE TABLE sources (
    source TEXT PRIMARY KEY,
    label TEXT UNIQUE NOT NULL,
    path TEXT NOT NULL
);

CREATE TABLE build_info (updated_at TEXT NOT NULL);

CREATE TABLE words (
    word_id INTEGER PRIMARY KEY,
    word_key TEXT NOT NULL UNIQUE,
    word TEXT NOT NULL,
    term_type TEXT NOT NULL DEFAULT 'unspecified' CHECK(term_type IN ('unspecified','word','phrase','proper_noun'))
);

CREATE TABLE entries (
    entry_id INTEGER PRIMARY KEY,
    word_id INTEGER NOT NULL REFERENCES words,
    source TEXT NOT NULL REFERENCES sources,
    section TEXT NOT NULL,
    native_id TEXT NOT NULL,
    term TEXT NOT NULL,
    gloss TEXT NOT NULL,
    location TEXT NOT NULL,
    data_json TEXT NOT NULL CHECK(json_valid(data_json)),
    UNIQUE(source, section, native_id)
);

CREATE INDEX entries_by_word ON entries(word_id,source);

CREATE TABLE records (
    record_id INTEGER PRIMARY KEY,
    source TEXT NOT NULL REFERENCES sources,
    kind TEXT NOT NULL,
    native_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    data_json TEXT NOT NULL CHECK(json_valid(data_json)),
    UNIQUE(source,kind,native_id)
);

CREATE TABLE record_entries (
    record_id INTEGER NOT NULL REFERENCES records,
    entry_id INTEGER NOT NULL REFERENCES entries,
    PRIMARY KEY(record_id,entry_id)
) WITHOUT ROWID;

CREATE INDEX records_by_entry ON record_entries(entry_id,record_id);

CREATE UNIQUE INDEX workflow_event_identity ON records(source,native_id)
    WHERE kind GLOB 'workflow.*';

CREATE VIEW cet6_vocabulary AS
SELECT e.entry_id,e.native_id,w.word,e.term,e.gloss,json_extract(e.data_json,'$.review_note') AS review_note,
       CASE WHEN coalesce(json_extract(e.data_json,'$.last_learned'),'') <> ''
         OR coalesce(json_extract(e.data_json,'$.test_count'),0) > 0
         OR EXISTS (
            SELECT 1 FROM record_entries re JOIN records r USING(record_id)
            WHERE re.entry_id=e.entry_id AND (
                r.kind IN ('history.answer','history.legacy_answer','history.message','history.exposure',
                           'history.assessment_response','history.reading_seen','history.deferred_answer',
                           'history.word_insight','history.correction')
                OR (r.kind GLOB 'workflow.*' AND r.kind <> 'workflow.material')
            )
         ) THEN 'started' ELSE 'planned' END AS study_status
FROM entries e JOIN words w USING(word_id)
WHERE e.source='english-learning' AND e.section='senses' AND json_extract(e.data_json,'$.collection')='CET6';

CREATE TABLE scenes (
    scene_id INTEGER PRIMARY KEY,
    entry_id INTEGER NOT NULL REFERENCES entries ON DELETE CASCADE,
    scene_key TEXT NOT NULL CHECK(length(trim(scene_key)) > 0),
    kind TEXT NOT NULL CHECK(length(trim(kind)) > 0),
    quote TEXT NOT NULL CHECK(length(trim(quote)) > 0),
    location TEXT NOT NULL DEFAULT '',
    context_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(context_json) AND json_type(context_json)='object'),
    managed_by TEXT NOT NULL DEFAULT 'user' CHECK(managed_by IN ('user','reader','youtube')),
    UNIQUE(entry_id,scene_key)
);

CREATE TABLE scene_images (
    scene_id INTEGER NOT NULL REFERENCES scenes ON DELETE CASCADE,
    image_key TEXT NOT NULL CHECK(length(trim(image_key)) > 0),
    kind TEXT NOT NULL CHECK(kind IN ('web','ai','reader')),
    local_path TEXT NOT NULL CHECK(length(local_path)>0),
    url TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    caption TEXT NOT NULL DEFAULT '',
    managed_by TEXT NOT NULL DEFAULT 'user' CHECK(managed_by IN ('user','reader')),
    PRIMARY KEY(scene_id,image_key)
) WITHOUT ROWID;

CREATE TRIGGER scene_from_youtube_mark AFTER INSERT ON record_entries
BEGIN
    INSERT INTO scenes(entry_id,scene_key,kind,quote,location,context_json,managed_by)
    SELECT entry_id,'caption','subtitle',json_extract(context,'$.cue'),location,context,'youtube'
    FROM (
        SELECT e.entry_id,e.location,
            CASE WHEN json_valid(json_extract(r.data_json,'$.content'))
                 THEN json_extract(r.data_json,'$.content') ELSE '{}' END AS context
        FROM entries e JOIN records r ON r.record_id=NEW.record_id
        WHERE e.entry_id=NEW.entry_id AND e.source='youtube-lyrics-sidebar' AND e.section='workflow'
          AND r.source=e.source AND r.kind='workflow.material' AND r.native_id=e.native_id
    )
    WHERE json_extract(context,'$.schema')='suimu.youtube.caption.v1'
      AND json_type(context,'$.cue')='text' AND length(trim(json_extract(context,'$.cue')))>0;
END;
