"""Paths relative to this checkout."""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
CARD_CONTENT = DATA / "card-content"
SCENES = ROOT / "interfaces" / "web" / "scenes"
