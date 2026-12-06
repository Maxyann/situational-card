"""Resolve a saved subtitle mark and its local audio asset."""
import re
from urllib.parse import quote

from review_runtime.caption_scene import resolve_scene
from scene_cards.lexicon import normalize


def _card(row, context, sentence, scene_key):
    video = context.get("videoId")
    start = context.get("startMs")
    if not isinstance(video, str) or not re.fullmatch(r"[\w-]{11}", video, re.ASCII):
        return None
    if type(start) is not int or not 0 <= start <= 31_536_000_000:
        return None
    word = row["term"].strip()
    if not word or not isinstance(sentence, str) or not sentence.strip():
        return None
    title = context.get("title")
    title = title.strip() if isinstance(title, str) and title.strip() else "YouTube"
    card_id = f"{quote(row['native_id'], safe='')}/{quote(scene_key, safe='')}"
    gloss = row["gloss"].strip()
    saved_context = context.get("contextGloss")
    context_gloss = saved_context.strip() if isinstance(saved_context, str) else ""
    quote_text = sentence.strip()
    original = context.get("cue")
    source_quote = original.strip() if isinstance(original, str) and original.strip() else quote_text
    context_source = context.get("contextGlossSource") if context_gloss else ""
    verified = normalize(word) in normalize(quote_text) and normalize(quote_text) in normalize(source_quote)
    if not verified:
        context_gloss, context_source = "", ""
    scene_quote, quote_status = resolve_scene(context, source_quote, word) if verified else (quote_text, "partial")
    return {
        "id": card_id,
        "savedAt": None,
        "savedOrder": None,
        "word": word,
        "wordGroup": row["word_key"],
        "gloss": gloss,
        "contextGloss": context_gloss,
        "contextGlossSource": context_source,
        "sentence": quote_text,
        "videoTitle": title,
        "url": f"https://www.youtube.com/watch?v={video}&t={start // 1000}s",
        "startMs": start,
        "endMs": context.get("endMs"),
        "chapterId": video,
        "chapterTitle": title,
        "paragraphId": card_id,
        "quote": quote_text,
        "sourceQuote": source_quote,
        "sourceLanguage": context.get("language") or "",
        "sceneQuote": scene_quote,
        "sceneQuoteStatus": quote_status,
        "sourceStatus": "verified" if verified else "unlocated",
        "meaning": context_gloss,
        "meaningSource": "视频里的用法" if context_gloss else "",
        "ipa": "", "audioUrl": "", "translation": "", "note": "", "ankiCardId": None,
        "imageUrl": "", "images": [], "videoFrame": None,
    }


SENTENCE_AUDIO_TYPES = {".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
                        ".opus": "audio/ogg", ".ogg": "audio/ogg"}


def sentence_audio_file(directory, name):
    if not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*", name):
        return None
    candidate = (directory / name).resolve()
    if (candidate.parent == directory.resolve() and candidate.suffix.lower() in SENTENCE_AUDIO_TYPES
            and candidate.is_file() and candidate.stat().st_size):
        return candidate
    return None
