#!/usr/bin/env python3
"""Offline adapter for one caption from How to evaluate agents in practice."""
import json
import sys

CAPTION = "But how to set the criteria?"
TRANSLATION = "可是，怎样制定评估标准呢？"
PHRASE = "set the criteria"
GLOSS = "制定评估标准"


def answer(request):
    if request["version"] != 1:
        raise ValueError("Unsupported protocol version")
    task = request["task"]
    data = request["input"]
    if task in ("translate", "explain") and data["target"] == CAPTION:
        if task == "translate":
            if data["language"].lower() != "zh-cn" or data.get("focus"):
                raise ValueError("The demo translates the complete caption into zh-CN")
            return {"translation": TRANSLATION}
        return {"meaning": TRANSLATION, "chunks": [{"phrase": PHRASE, "explanation": GLOSS}],
                "example": {"english": "We set the criteria before testing.", "chinese": "我们在测试前制定评估标准。"}}
    if task in ("review", "extract") and len(data["targets"]) == 1 and data["targets"][0]["text"] == CAPTION:
        row = {"i": data["targets"][0]["i"], "chunks": [{"text": PHRASE, "gloss": GLOSS, "kind": "phrase"}]}
        if task == "review":
            row.update(correctedText=None, translation=TRANSLATION)
        return {"topic": "评估智能体" if "overview" in data else "", "rows": [row]}
    raise ValueError("The offline demo supports only the documented example caption")


if __name__ == "__main__":
    try:
        result = answer(json.load(sys.stdin))
    except (ValueError, KeyError, TypeError) as exc:
        sys.exit(str(exc))
    print(json.dumps(result, ensure_ascii=False))
