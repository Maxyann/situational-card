"""Persist an opt-in subtitle bookmark's source-video frame and exact capture time."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import unicodedata


IMAGE_KEY = "suimu-video-frame"
DIRECTORY = Path("assets/review-images")
PATH_FORMAT = re.compile(r"assets/review-images/suimu-frame-[0-9a-f]{64}\.jpg")


def available(info, directory):
    if not isinstance(info, dict):
        return False
    path = info.get("localPath")
    if not isinstance(path, str) or not PATH_FORMAT.fullmatch(path):
        return False
    local = directory / path
    return local.resolve() == local and local.is_file()


def in_cue(occurrence, at):
    start = occurrence.get("startMs")
    end = occurrence.get("endMs")
    return (type(at) is int and type(start) is int and start <= at
            and (at < end if type(end) is int else at - start < 1000))


def canvas_jpeg(raw):
    """Bound a canvas JPEG before asking ImageIO to decode its pixels."""
    if not raw.startswith(b"\xff\xd8") or not raw.endswith(b"\xff\xd9"):
        return False
    pos = 2
    while pos + 9 < len(raw) and raw[pos] == 255:
        marker = raw[pos + 1]
        length = int.from_bytes(raw[pos+2:pos+4], "big")
        if length < 2 or pos + 2 + length > len(raw):
            return False
        if marker in (0xc0, 0xc2):
            height = int.from_bytes(raw[pos+5:pos+7], "big")
            width = int.from_bytes(raw[pos+7:pos+9], "big")
            return 0 < height <= 2048 and 0 < width <= 2048
        pos += 2 + length
    return False


def persist_file(raw, target):
    if not canvas_jpeg(raw):
        raise ValueError("invalid video frame")
    if target.resolve() != target:
        raise ValueError("invalid frame path")
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if target.is_file() and target.read_bytes() == raw:
        return
    # NativeHost's folder grant for Documents belongs to its Python process;
    # the external image decoder only needs access to a private temporary copy.
    with tempfile.TemporaryDirectory(prefix="suimu-frame-decode-") as scratch:
        source = Path(scratch) / "frame.jpg"
        preview = Path(scratch) / "check.png"
        source.write_bytes(raw)
        # A JPEG marker or dimension check alone does not decode the pixels.
        subprocess.run(["/usr/bin/sips", "-Z", "16", "-s", "format", "png", str(source),
                        "--out", str(preview)], capture_output=True, check=True, timeout=5)
        if not preview.is_file() or not preview.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"):
            raise ValueError("undecodable video frame")
    with tempfile.NamedTemporaryFile(prefix=".suimu-frame-", dir=target.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)


def fold(text):
    return " ".join(unicodedata.normalize("NFKC", text).replace("’", "'").casefold().split())


def attach(conn, directory, native, incoming, frame):
    row = conn.execute("""
        SELECT r.record_id, r.data_json, s.scene_id, s.context_json
        FROM entries e JOIN record_entries l USING(entry_id) JOIN records r USING(record_id)
        JOIN scenes s USING(entry_id)
        WHERE e.source='youtube-lyrics-sidebar' AND e.section='workflow' AND e.native_id=?
          AND r.source=e.source AND r.kind='workflow.material' AND r.native_id=e.native_id
          AND s.scene_key='caption' AND s.kind='subtitle' AND s.managed_by='youtube'
    """, (native,)).fetchone()
    if not row:
        return "pending"
    payload = json.loads(row["data_json"])
    content = payload["content"]
    saved = json.loads(content) if isinstance(content, str) else content
    scene = json.loads(row["context_json"])
    if any(c.get("videoId") != incoming["videoId"] or c.get("startMs") != incoming["startMs"]
           or fold(c.get("cue", "")) != fold(incoming["cue"]) for c in (saved, scene)):
        return "pending"
    if available(saved.get("videoFrame"), directory) and conn.execute(
            "SELECT 1 FROM scene_images WHERE scene_id=? AND image_key=? AND local_path=?",
            (row["scene_id"], IMAGE_KEY, saved["videoFrame"]["localPath"])).fetchone():
        return "existing"
    if not isinstance(frame, dict) or frame.get("mime") != "image/jpeg":
        return "pending"
    at = frame.get("atMs")
    encoded = frame.get("data")
    if (not all(in_cue(c, at) for c in (incoming, saved, scene))
            or not isinstance(encoded, str) or not 0 < len(encoded) <= 96000):
        return "pending"
    raw = base64.b64decode(encoded, validate=True)
    relative = (DIRECTORY / ("suimu-frame-" + hashlib.sha256(raw).hexdigest() + ".jpg")).as_posix()
    info = {"kind": "video-frame", "atMs": at, "localPath": relative}
    source = f"https://www.youtube.com/watch?v={saved['videoId']}&t={at // 1000}s"
    caption = f"视频截图 · {at // 60000}:{at // 1000 % 60:02d}.{at % 1000:03d}"
    # Existing catalogue kinds designate the origin (web/reader/ai). The reserved
    # key and captured metadata distinguish the actual frame from reference art.
    conn.execute("""
        INSERT INTO scene_images(scene_id,image_key,kind,local_path,source_url,caption)
        VALUES(?,?,'web',?,?,?) ON CONFLICT(scene_id,image_key) DO UPDATE SET
        local_path=excluded.local_path, source_url=excluded.source_url, caption=excluded.caption
    """, (row["scene_id"], IMAGE_KEY, relative, source, caption))
    saved["videoFrame"] = info
    payload["content"] = json.dumps(saved, ensure_ascii=False) if isinstance(content, str) else saved
    conn.execute("UPDATE records SET data_json=? WHERE record_id=?",
                 (json.dumps(payload, ensure_ascii=False), row["record_id"]))
    conn.execute("UPDATE scenes SET context_json=json_set(context_json,'$.videoFrame',json(?)) WHERE scene_id=?",
                 (json.dumps(info), row["scene_id"]))
    persist_file(raw, directory / relative)
    return "saved"


def finish(result, conn, db, native, incoming, frame):
    if frame is None:
        return result
    conn.execute("SAVEPOINT suimu_video_frame")
    try:
        status = attach(conn, db.parent.resolve(), native, incoming, frame)
    except (ValueError, OSError, sqlite3.Error, subprocess.SubprocessError):
        conn.execute("ROLLBACK TO suimu_video_frame")
        status = "pending"
    finally:
        conn.execute("RELEASE suimu_video_frame")
    result["frameStatus"] = status
    return result
