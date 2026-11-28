#!/usr/bin/env python3
"""
No-cache static file server for Keypdf development.

Serves the current directory on http://localhost:8000 (override with --port).
Every response carries headers that defeat browser caching, so a normal reload
(F5) always fetches the latest file from disk — no Ctrl+Shift+R needed.

Usage:
    python3 no_cache_server.py
    python3 no_cache_server.py --port 9000 --bind 0.0.0.0
"""

import argparse
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer


class NoCacheHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        # Defeat every cache layer the browser might use.
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        # Required for SharedArrayBuffer / WASM threads if Keypdf uses them.
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))


def main():
    parser = argparse.ArgumentParser(description="No-cache dev server")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--dir", default=os.path.dirname(os.path.abspath(__file__)))
    args = parser.parse_args()

    os.chdir(args.dir)
    server = ThreadingHTTPServer((args.bind, args.port), NoCacheHandler)
    url = f"http://{args.bind}:{args.port}/"
    print(f"Serving {args.dir}")
    print(f"  → {url}  (cache disabled — plain reload always re-fetches)")
    print("Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
        server.server_close()


if __name__ == "__main__":
    main()
