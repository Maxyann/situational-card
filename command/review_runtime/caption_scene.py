"""Resolve a marked occurrence against its locally saved, timed YouTube captions."""
from functools import lru_cache
import json
import re
import unicodedata

from project_paths import DATA

ASSETS = DATA / "assets"
WORD = re.compile(r"[^\W_]+(?:['’][^\W_]+)*", re.UNICODE)
STOP = re.compile(r"""[.!?。！？…]["'”’)]*(?:\s+|$)|(?:^|\s)>>\s*""")


def key(word):
    return unicodedata.normalize("NFKC", word).casefold().replace("’", "'")


def tokens(text):
    return [key(m.group()) for m in WORD.finditer(text)]


def positions(sequence, part):
    return [i for i in range(len(sequence) - len(part) + 1)
            if part and sequence[i:i + len(part)] == part]


@lru_cache(maxsize=64)
def track(video):
    path = ASSETS / "caption-tracks" / (video + ".json")
    if re.fullmatch(r"[\w-]{11}", video, re.ASCII) and path.is_file():
        data = json.loads(path.read_text())
        if data.get("videoId") == video:
            return data["rows"]
    return []


def edited_excerpts():
    path = ASSETS / "scene-excerpts.json"
    return read_excerpts(path, path.stat().st_mtime_ns) if path.is_file() else {}


@lru_cache(maxsize=1)
def read_excerpts(path, revision):
    rows = json.loads(path.read_text())
    return {(r["videoId"], r["startMs"], key(r["term"])): r["quote"] for r in rows}


def aligned_excerpt(rows, cue, term, edited):
    # Some exported tracks have shifted chapter clocks. Relocate only a unique
    # run of original words that actually contains the marked term.
    cue_words, target = tokens(cue), tokens(term)
    if len(cue_words) < 5 or not target:
        return None
    seq, owners = [], []
    for index, row in enumerate(rows):
        words = tokens(row["text"])
        seq.extend(words)
        owners.extend([index] * len(words))
    size = min(7, len(cue_words))
    anchors = set()
    for selected in positions(cue_words, target):
        for offset in range(max(0, selected + len(target) - size), min(selected, len(cue_words) - size) + 1):
            hits = positions(seq, cue_words[offset:offset + size])
            if len(hits) == 1:
                anchors.add(hits[0] + selected - offset)
    if len(anchors) == 1:
        focus = anchors.pop()
        if edited:
            excerpt = tokens(edited)
            if any(i <= focus and focus + len(target) <= i + len(excerpt) for i in positions(seq, excerpt)):
                return edited, "complete"
        row = rows[owners[focus]]
        return anchored_excerpt(rows, row["startMs"], row["endMs"], cue, term, edited)
    return None


def anchored_excerpt(rows, start, end, cue, term, edited):
    # A short time neighbourhood disambiguates repeated lines. Match both the
    # saved caption and the selected term before using a different transcript.
    near = [r for r in rows if isinstance(r, dict) and isinstance(r.get("text"), str)
            and type(r.get("startMs")) is int and type(r.get("endMs")) is int
            and start - 26000 <= r["startMs"] <= (end or start) + 23000 and r["text"].strip()]
    if not near:
        return None
    text = " ".join(r["text"].strip() for r in near)
    words = list(WORD.finditer(text))
    seq = [key(w.group()) for w in words]
    stamps = [r["startMs"] for r in near for _ in WORD.finditer(r["text"])]
    cue_words, target = tokens(cue), tokens(term)
    selected = positions(cue_words, target)
    if not selected:
        return None
    # If the two tracks have minor transcription differences, accept only
    # nearby matches with supporting words on either side of the target.
    candidates = []
    for i in positions(seq, target):
        if not start-8500 <= stamps[i] <= (end or start)+3500:
            continue
        for j in selected:
            left, right = 0, 0
            while i-left>0 and j-left>0 and seq[i-left-1]==cue_words[j-left-1]:
                left += 1
            while i+len(target)+right<len(seq) and j+len(target)+right<len(cue_words) and seq[i+len(target)+right]==cue_words[j+len(target)+right]:
                right += 1
            if left+right >= min(2, len(cue_words)-len(target)):
                candidates.append((left+right, -abs(stamps[i]-start), i))
    if not candidates:
        return None
    focus = max(candidates)[2]
    if edited:
        exact = tokens(edited)
        if any(i <= focus and focus+len(target) <= i+len(exact) for i in positions(seq, exact)):
            return edited, "complete"
    left, right = words[focus].start(), words[focus+len(target)-1].end()
    bounds = [(m.start(),m.end()) for m in STOP.finditer(text)]
    before = [b for _,b in bounds if b <= left]
    after = [b for a,b in bounds if a >= right]
    lo = before[-1] if before else 0
    hi = after[0] if after else len(text)
    clipped = False
    if left-lo>320 or not before:
        limit = words[max(0,focus-16)].start()
        clipped = limit>lo
        lo = max(lo,limit)
    if hi-right>400 or not after:
        limit = words[min(len(words)-1, focus+len(target)+18)].end()
        clipped |= limit<hi
        hi = min(hi,limit)
    excerpt = text[lo:hi].strip()
    return (excerpt, "complete" if before and after and not clipped else "context") if excerpt else None


@lru_cache(maxsize=2048)
def from_saved_track(video, start, end, cue, term, edited):
    rows = track(video)
    if not rows:
        return None
    result = anchored_excerpt(rows, start, end, cue, term, edited)
    if result and (not edited or result[0] == edited):
        return result
    return aligned_excerpt(rows, cue, term, edited) or result


def resolve_scene(context, cue, term):
    start, end, video = context["startMs"], context.get("endMs"), context["videoId"]
    edited = edited_excerpts().get((video, start, key(term)))
    window = context.get("captionWindow") or []
    if window and not edited:
        if result := anchored_excerpt(window, start, end, cue, term, None):
            return result
    if result := from_saved_track(video, start, end, cue, term, edited):
        return result
    if window and edited:
        if result := anchored_excerpt(window, start, end, cue, term, edited):
            return result
    return cue, "partial"
