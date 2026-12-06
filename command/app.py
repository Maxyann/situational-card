"""Start the local scene library and create its sample catalogue on first use."""
import argparse
import errno
import json
import sys
import webbrowser
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

from project_paths import ROOT
from scene_cards.scene_service import INSTANCE, SceneServer

sys.path.insert(0, str(ROOT))
from scripts.sample_db import ensure_catalog


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8796)
    parser.add_argument("--open", action="store_true", help="打开情景卡目录")
    args = parser.parse_args()
    ensure_catalog()
    url = f"http://127.0.0.1:{args.port}/"
    try:
        server = SceneServer(("127.0.0.1", args.port))
    except OSError as exc:
        if exc.errno != errno.EADDRINUSE:
            raise
        if args.open:
            try:
                opener = build_opener(ProxyHandler({}))
                with opener.open(url + "api/status", timeout=3) as response:
                    same_checkout = json.load(response).get("instance") == INSTANCE
            except (URLError, OSError, ValueError):
                same_checkout = False
            if same_checkout:
                webbrowser.open(url)
                raise SystemExit(0)
        parser.exit(1, f"端口 {args.port} 已占用，可用 --port 指定其他端口。\n")
    with server:
        print(f"Situational Card  {url}", flush=True)
        if args.open:
            webbrowser.open(url)
        server.serve_forever()


if __name__ == "__main__":
    main()
