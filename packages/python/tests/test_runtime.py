import ast
import json
import os
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import versimo
from versimo import FileStorage, build_runtime_file, create_runtime

NOW = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def module(version, name="billing", **kw):
    m = {"module": name, "last": "0.1.0", "current": version, "next": None, "rollout": 0, "healthy": True, "updatedAt": NOW}
    m.update(kw)
    return m


def runtime_file(version="1.0.0", **kw):
    return build_runtime_file("shop", [module(version, **kw)])


class Memory:
    def __init__(self, value=None):
        self.value = value

    def read(self):
        return self.value

    def write(self, value):
        self.value = value


class RuntimeTests(unittest.TestCase):
    def test_serves_from_memory_between_fetches(self):
        clock = [0]
        calls = []

        def source(etag):
            calls.append(etag)
            return ("changed", runtime_file(), '"a"') if etag is None else ("unchanged", None, None)

        rt = create_runtime(source, storage=Memory(), refresh_ms=30_000, jitter_ms=0, now=lambda: clock[0], background=False)
        self.assertEqual(rt.version("billing", "u1"), "1.0.0")
        clock[0] = 29_999
        self.assertEqual(rt.version("billing", "u1"), "1.0.0")
        self.assertEqual(calls, [None])
        clock[0] = 30_000
        rt.version("billing", "u1")
        self.assertEqual(calls, [None, '"a"'])
        self.assertEqual(rt.state().origin, "network")

    def test_origin_requests_stay_under_one_in_a_thousand(self):
        clock = [0]
        fetches = [0]

        def source(etag):
            fetches[0] += 1
            return ("unchanged", None, None) if etag else ("changed", runtime_file(), '"a"')

        rt = create_runtime(source, storage=Memory(), now=lambda: clock[0], background=False)
        rt.ready()
        fetches[0] = 0
        evaluations = 100_000
        for i in range(evaluations):
            clock[0] = i * 10
            rt.version("billing", f"user-{i % 500}")
        self.assertLess(fetches[0] / evaluations, 0.001)
        self.assertGreater(fetches[0], 0)

    def test_saved_copy_first_then_network(self):
        saved = Memory(json.dumps({"etag": '"old"', "body": runtime_file("1.0.0")}))
        gate = threading.Event()

        def source(etag):
            gate.wait(5)
            return ("changed", runtime_file("2.0.0"), '"new"')

        rt = create_runtime(source, storage=saved)
        self.assertEqual(rt.version("billing", "u1"), "1.0.0")
        self.assertEqual(rt.state().origin, "disk")
        gate.set()
        rt.settle()
        self.assertEqual(rt.version("billing", "u1"), "2.0.0")
        self.assertEqual(json.loads(saved.value)["etag"], '"new"')

    def test_bundled_defaults_when_offline(self):
        def source(etag):
            raise OSError("offline")

        rt = create_runtime(source, storage=False, defaults=runtime_file("0.9.0"), background=False)
        self.assertEqual(rt.version("billing"), "0.9.0")
        self.assertEqual(rt.state().origin, "defaults")

    def test_never_raises(self):
        def source(etag):
            raise RuntimeError("boom")

        class Broken:
            def read(self):
                raise OSError("disk")

            def write(self, value):
                raise OSError("disk")

        rt = create_runtime(source, storage=Broken(), defaults={"format": 9}, rollout=lambda m: 1 / 0, background=False)
        self.assertIsNone(rt.version("billing", "u1"))
        self.assertIsNone(rt.record("billing"))
        self.assertEqual(rt.state().origin, "none")

        def bad(etag):
            return ("changed", {"format": 1}, '"x"')

        rt = create_runtime(bad, storage=Memory(), background=False)
        self.assertIsNone(rt.version("billing"))
        self.assertIsNone(rt.state().revision)

    def test_runtime_handles_lone_surrogate_user_id(self):
        file = build_runtime_file("shop", [module("2.4.0", next="2.5.0", rollout=50)])
        rt = create_runtime(lambda e: ("changed", file, None), storage=False, background=False)
        self.assertEqual(rt.version("billing", "\ud800"), rt.version("billing", "\ufffd"))
        self.assertEqual(rt.version("billing", "\udc00"), rt.version("billing", "\ufffd"))

    def test_validate_runtime_file_accepts_whole_floats(self):
        with_floats = json.loads(
            '{"format": 1.0, "app": "shop", "revision": 1000.0, '
            '"updatedAt": "2026-03-12T09:30:00.000Z", "signature": null, "modules": []}'
        )
        self.assertIsInstance(with_floats["format"], float)
        self.assertIsInstance(with_floats["revision"], float)
        self.assertTrue(versimo.validate_runtime_file(with_floats).ok)
        with_exp = json.loads(
            '{"format": 1, "app": "shop", "revision": 1e3, '
            '"updatedAt": "2026-03-12T09:30:00.000Z", "signature": null, "modules": []}'
        )
        self.assertIsInstance(with_exp["revision"], float)
        self.assertTrue(versimo.validate_runtime_file(with_exp).ok)
        for bad in (
            {**with_floats, "format": 1.5},
            {**with_floats, "revision": 1.5},
            {**with_floats, "revision": float("inf")},
            {**with_floats, "revision": float("nan")},
            {**with_floats, "revision": float(2**53)},
        ):
            self.assertFalse(versimo.validate_runtime_file(bad).ok)

    def test_rollout_adapter_sets_share_on_next(self):
        file = build_runtime_file("shop", [module("1.0.0", next="1.1.0", rollout=0)])
        rt = create_runtime(lambda e: ("changed", file, None), storage=False, rollout=lambda m: 100, background=False)
        self.assertEqual(rt.record("billing")["rollout"], 100)
        self.assertEqual(rt.version("billing", "u1"), "1.1.0")
        for share in (101, -1, 1.5, True, None):
            rt = create_runtime(lambda e: ("changed", file, None), storage=False, rollout=lambda m, s=share: s, background=False)
            self.assertEqual(rt.record("billing")["rollout"], 0)

    def test_file_storage_writes_atomically(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "nested", "rtc-shop.json")
            store = FileStorage(path)
            self.assertIsNone(store.read())
            store.write('{"a":1}')
            store.write('{"a":2}')
            self.assertEqual(store.read(), '{"a":2}')
            self.assertEqual(os.listdir(os.path.dirname(path)), ["rtc-shop.json"])
            self.assertTrue(FileStorage(name="shop").path.endswith("rtc-shop.json"))

            rt = create_runtime(lambda e: ("changed", runtime_file("3.0.0"), '"z"'), storage=FileStorage(path), background=False)
            self.assertEqual(rt.version("billing"), "3.0.0")
            offline = create_runtime(lambda e: 1 / 0, storage=FileStorage(path), background=False)
            self.assertEqual(offline.version("billing"), "3.0.0")
            self.assertEqual(offline.state().origin, "disk")

    def test_http_source_allows_http_and_https_only(self):
        from unittest.mock import patch

        with patch("urllib.request.OpenerDirector.open") as open_url:
            for url in ["file:///tmp/runtime.json", "ftp://example.test/runtime.json", "data:application/json,{}"]:
                with self.assertRaises(versimo.VersimoError) as ctx:
                    versimo.http_runtime_source(url)
                self.assertEqual(ctx.exception.code, "INVALID_INPUT", url)
                with self.assertRaises(versimo.VersimoError) as ctx:
                    create_runtime(base=url, key="rk_test", storage=False, background=False)
                self.assertEqual(ctx.exception.code, "INVALID_INPUT", url)
            open_url.assert_not_called()

    def test_http_source_sends_if_none_match(self):
        body = json.dumps(runtime_file("4.0.0")).encode()
        seen = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append((self.path, self.headers.get("if-none-match")))
                if self.headers.get("if-none-match") == '"e1"':
                    self.send_response(304)
                    self.send_header("etag", '"e1"')
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("etag", '"e1"')
                self.send_header("content-type", "application/json")
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            base = f"http://127.0.0.1:{server.server_port}"
            self.assertEqual(versimo.runtime_url("rk_test", base + "/"), base + "/api/runtime/rk_test.json")
            rt = create_runtime(key="rk_test", base=base, storage=False, background=False)
            self.assertEqual(rt.version("billing"), "4.0.0")
            rt.refresh(force=True)
            self.assertEqual(seen, [("/api/runtime/rk_test.json", None), ("/api/runtime/rk_test.json", '"e1"')])
            self.assertEqual(rt.state().etag, '"e1"')
            self.assertEqual(rt.state().origin, "network")
        finally:
            server.shutdown()
            server.server_close()

    def test_background_refresh_does_not_block(self):
        gate = threading.Event()
        clock = [0]

        def source(etag):
            if etag:
                gate.wait(5)
            return ("changed", runtime_file(), '"a"')

        rt = create_runtime(source, storage=False, refresh_ms=10, jitter_ms=0, now=lambda: clock[0])
        rt.ready()
        clock[0] = 100
        started = time.monotonic()
        self.assertEqual(rt.version("billing"), "1.0.0")
        self.assertLess(time.monotonic() - started, 1)
        gate.set()
        rt.settle()
        self.assertEqual(rt.state().fetches, 2)

    def test_hung_source_falls_back_to_defaults(self):
        gate = threading.Event()

        def hung(etag):
            gate.wait(5)
            raise OSError("late")

        rt = create_runtime(hung, storage=False, defaults=runtime_file("0.9.0"), timeout=0.05)
        threads = threading.active_count()
        started = time.monotonic()
        self.assertEqual(rt.version("billing"), "0.9.0")
        self.assertLess(time.monotonic() - started, 2)
        self.assertEqual(rt.state().origin, "defaults")
        started = time.monotonic()
        for _ in range(5):
            rt.refresh(force=True)
        self.assertLess(time.monotonic() - started, 2)
        self.assertEqual(rt.state().fetches, 6)
        self.assertLessEqual(threading.active_count(), threads + 1)
        gate.set()

    def test_forced_refresh_fetches_while_a_slow_save_runs(self):
        calls = []

        class SlowStorage(Memory):
            def write(self, value):
                time.sleep(0.5)
                super().write(value)

        def source(etag):
            calls.append(etag)
            return ("changed", runtime_file("1.0.0"), '"a"')

        rt = create_runtime(source, storage=SlowStorage(), timeout=0.1, refresh_ms=0, jitter_ms=0)
        self.assertEqual(rt.version("billing"), "1.0.0")
        time.sleep(0.05)
        rt.refresh(force=True)
        self.assertGreaterEqual(len(calls), 3)

    def test_callers_during_the_first_load_wait_for_it(self):
        def slow(etag):
            time.sleep(0.2)
            return ("changed", runtime_file("1.0.0"), '"a"')

        rt = create_runtime(slow, storage=False, defaults=runtime_file("0.9.0"))
        seen = []
        threads = [threading.Thread(target=lambda: seen.append(rt.version("billing"))) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(seen, ["1.0.0"] * 4)
        self.assertEqual(rt.state().fetches, 1)

    def test_saved_copy_is_private_and_named_after_the_app(self):
        from versimo.runtime import cache_folder, runtime_storage_name

        a = runtime_storage_name(None, versimo.runtime_url("rk_a"))
        self.assertRegex(a, r"^app-[0-9a-f]{8}$")
        self.assertNotEqual(a, runtime_storage_name(None, versimo.runtime_url("rk_b")))
        self.assertEqual(runtime_storage_name("shop", "x"), "shop")
        self.assertEqual(runtime_storage_name(), "default")
        with tempfile.TemporaryDirectory() as d:
            before = os.environ.get("XDG_CACHE_HOME")
            os.environ["XDG_CACHE_HOME"] = d
            try:
                self.assertEqual(cache_folder(), os.path.join(d, "versimo"))
                rt = create_runtime(lambda e: ("changed", runtime_file("3.0.0"), None), key="rk_a", background=False)
                self.assertEqual(rt.version("billing"), "3.0.0")
                path = os.path.join(d, "versimo", f"rtc-{a}.json")
                self.assertEqual(json.loads(Path(path).read_text())["body"]["modules"][0]["current"], "3.0.0")
                if os.name == "posix":
                    self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
                    self.assertEqual(os.stat(os.path.dirname(path)).st_mode & 0o777, 0o700)
                other = create_runtime(lambda e: 1 / 0, key="rk_b", background=False)
                self.assertIsNone(other.version("billing"))
            finally:
                if before is None:
                    del os.environ["XDG_CACHE_HOME"]
                else:
                    os.environ["XDG_CACHE_HOME"] = before


class CoreDependencyTests(unittest.TestCase):
    def test_core_names_no_vendor(self):
        src = Path(__file__).resolve().parents[1] / "src" / "versimo"
        seen = set()
        todo = ["__init__"]
        while todo:
            name = todo.pop()
            if name in seen:
                continue
            seen.add(name)
            tree = ast.parse((src / f"{name}.py").read_text("utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.level == 1:
                    todo.extend([node.module] if node.module else [a.name for a in node.names])
        self.assertIn("runtime", seen)
        for name in seen:
            text = (src / f"{name}.py").read_text("utf-8")
            for vendor in ("posthog", "datadog", "appconfig"):
                self.assertNotIn(vendor, text.lower(), f"{name}.py names {vendor}")


if __name__ == "__main__":
    unittest.main()
