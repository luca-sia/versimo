import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch

from versimo.client import _urlopen_fetch
from versimo.errors import VersimoError
from versimo.posthog import _urlopen_post
from versimo.runtime import http_runtime_source


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/to-"):
            target = {"/to-ftp": "ftp://127.0.0.1:1/secret", "/to-http": "/ok"}[self.path]
            self.send_response(302)
            self.send_header("location", target)
            self.send_header("content-length", "0")
            self.end_headers()
            return
        body = json.dumps({"ok": True}).encode()
        self.send_response(200)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        self.do_GET()

    def log_message(self, *args):
        pass


def _fetches():
    return {
        "client": lambda url: _urlopen_fetch(5)(url),
        "posthog": lambda url: _urlopen_post(5)(url, b"{}"),
        "runtime": lambda url: http_runtime_source(url, 5)(None),
    }


class RedirectTests(unittest.TestCase):
    def setUp(self):
        self.server = HTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        env = patch.dict("os.environ", {"no_proxy": "127.0.0.1", "NO_PROXY": "127.0.0.1"})
        env.start()
        self.addCleanup(env.stop)

    def test_a_redirect_off_http_is_refused_before_it_is_opened(self):
        for name, fetch in _fetches().items():
            with self.subTest(name), patch("urllib.request.FTPHandler.ftp_open") as ftp_open:
                with self.assertRaises(VersimoError) as ctx:
                    fetch(f"{self.base}/to-ftp")
                self.assertEqual(ctx.exception.code, "INVALID_INPUT")
                ftp_open.assert_not_called()

    def test_a_redirect_over_http_is_followed(self):
        for name, fetch in _fetches().items():
            with self.subTest(name):
                self.assertIn("ok", str(fetch(f"{self.base}/to-http")))


if __name__ == "__main__":
    unittest.main()
