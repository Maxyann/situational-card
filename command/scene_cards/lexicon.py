"""Look up the vocabulary notes and word forms distributed with this edition."""
from functools import lru_cache
import json
import unicodedata

from project_paths import CARD_CONTENT


def normalize(text):
    value = unicodedata.normalize("NFKC", text).casefold()
    return " ".join(value.replace("’", "'").replace("‘", "'").replace("‑", "-").split())


@lru_cache(maxsize=1)
def entries():
    path = CARD_CONTENT / "library-usage.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}


def headword_for(term):
    key = normalize(term)
    return entries().get(key, {}).get("headword", key)


def pronunciation(term):
    return entries().get(normalize(term), {}).get("ipa", "")


def family_for(term):
    key = normalize(term)
    headword = headword_for(key)
    entry = {**entries().get(headword, {}), **entries().get(key, {})}
    return {"senses": [], "senseSources": [], "sources": [], "forms": [], "family": [], **entry}
