"""Local dev server for Ink Storm: serves docs/ on 127.0.0.1 and accepts the demo
recording (POST /upload/<name>.webm) into ../out/. Nothing else is writable."""
import http.server, os, re, sys, functools

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, "docs")
OUT = os.path.join(os.path.dirname(HERE), "out")
MAX = 512 * 1024 * 1024


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".wasm": "application/wasm", ".js": "text/javascript"}

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_POST(self):
        if self.path == "/report":
            n = min(int(self.headers.get("Content-Length") or 0), 4096)
            print("REPORT", self.rfile.read(n).decode("utf-8", "replace"), flush=True)
            self.send_response(204); self.end_headers(); return
        m = re.fullmatch(r"/upload/([a-z0-9-]{1,64}\.(?:webm|mp4))", self.path)
        n = int(self.headers.get("Content-Length") or 0)
        if not m or n <= 0 or n > MAX:
            self.send_error(400); return
        os.makedirs(OUT, exist_ok=True)
        path = os.path.join(OUT, m.group(1))
        with open(path, "wb") as f:
            left = n
            while left:
                chunk = self.rfile.read(min(left, 1 << 20))
                if not chunk: break
                f.write(chunk); left -= len(chunk)
        self.send_response(200); self.end_headers(); self.wfile.write(b"ok")
        print("saved", path, n, "bytes", flush=True)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8787
    http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=WEB)).serve_forever()
