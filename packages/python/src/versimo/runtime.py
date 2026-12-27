"""A runtime that keeps every module of an app in memory.

It fetches one runtime file with If-None-Match, keeps a saved copy on disk
and falls back to bundled defaults. Evaluations never raise and never wait
on the network once a copy is in memory.
"""

from __future__ import annotations

import json
import os
import random as _random
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Optional, Protocol, Union

from .resolve import resolve as _resolve
from .runtime_file import validate_runtime_file
from .types import ModuleRecord, Resolution, RolloutSource
from .url import open_http_url, require_http_url

# ("unchanged", None, None) for a 304, or ("changed", file, etag).
FetchResult = tuple[str, Any, Optional[str]]
RuntimeSource = Callable[[Optional[str]], FetchResult]


class RuntimeStorage(Protocol):
    def read(self) -> Optional[str]: ...

    def write(self, value: str) -> None: ...


@dataclass(frozen=True)
class RuntimeState:
    origin: str  # "memory", "disk", "network", "defaults" or "none"
    revision: Optional[int]
    etag: Optional[str]
    next_refresh_at: float
    fetches: int


def runtime_url(key: str, base: str = "https://versimo.dev") -> str:
    return f"{base.rstrip('/')}/api/runtime/{urllib.parse.quote(key, safe='')}.json"


def http_runtime_source(url: str, timeout: float = 10.0) -> RuntimeSource:
    require_http_url(url)

    def source(etag: Optional[str]) -> FetchResult:
        headers = {"accept": "application/json"}
        if etag:
            headers["if-none-match"] = etag
        try:
            with open_http_url(urllib.request.Request(url, headers=headers), timeout) as res:
                return ("changed", json.loads(res.read()), res.headers.get("etag"))
        except urllib.error.HTTPError as err:
            err.close()
            if err.code == 304:
                return ("unchanged", None, None)
            raise

    return source


def runtime_storage_name(name: Optional[str] = None, url: Optional[str] = None) -> str:
    """The saved copy name: `name`, else a FNV-1a hash of the runtime URL, else "default"."""
    if name:
        return name
    if not url:
        return "default"
    h = 0x811C9DC5
    for unit in _utf16_units(url):
        h = ((h ^ unit) * 0x01000193) & 0xFFFFFFFF
    return f"app-{h:08x}"


def _utf16_units(text: str) -> list[int]:
    data = text.encode("utf-16-le")
    return [data[i] | (data[i + 1] << 8) for i in range(0, len(data), 2)]


def cache_folder() -> str:
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "versimo")


class FileStorage:
    """A saved copy in one private file, written to a temporary file and renamed into place."""

    def __init__(self, path: Optional[str] = None, name: str = "default") -> None:
        self.path = path or os.path.join(cache_folder(), f"rtc-{name}.json")

    def read(self) -> Optional[str]:
        try:
            with open(self.path, encoding="utf-8") as f:
                return f.read()
        except OSError:
            return None

    def write(self, value: str) -> None:
        folder = os.path.dirname(os.path.abspath(self.path))
        os.makedirs(folder, mode=0o700, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=folder, suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(value)
            os.replace(tmp, self.path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise


def _parse_saved(raw: Optional[str]) -> Optional[tuple[Optional[str], dict[str, Any]]]:
    if not raw:
        return None
    try:
        saved = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(saved, dict) or not validate_runtime_file(saved.get("body")).ok:
        return None
    etag = saved.get("etag")
    return (etag if isinstance(etag, str) else None, saved["body"])


class Runtime:
    """Serves module records from memory. Build it with `create_runtime`."""

    def __init__(
        self,
        source: Optional[Union[RuntimeSource, str]] = None,
        *,
        key: Optional[str] = None,
        base: str = "https://versimo.dev",
        storage: Union[RuntimeStorage, bool, None] = None,
        name: Optional[str] = None,
        defaults: Optional[dict[str, Any]] = None,
        refresh_ms: int = 30_000,
        jitter_ms: Optional[int] = None,
        now: Optional[Callable[[], float]] = None,
        random: Optional[Callable[[], float]] = None,
        rollout: Optional[RolloutSource] = None,
        background: bool = True,
        timeout: float = 5.0,
    ) -> None:
        url = source if isinstance(source, str) else runtime_url(key, base) if key else None
        if source is None and url:
            source = http_runtime_source(url, timeout)
        elif isinstance(source, str):
            source = http_runtime_source(source, timeout)
        self._source = source
        self._timeout = timeout
        if storage is None or storage is True:
            storage = FileStorage(name=runtime_storage_name(name, url))
        self._storage: Optional[RuntimeStorage] = storage or None
        self._defaults = defaults if defaults is not None and validate_runtime_file(defaults).ok else None
        self._refresh_ms = refresh_ms
        self._jitter_ms = refresh_ms // 10 if jitter_ms is None else jitter_ms
        self._now = now or (lambda: time.time() * 1000)
        self._random = random or _random.random
        self._rollout = rollout
        self._background = background
        self._lock = threading.Lock()
        self._modules: dict[str, ModuleRecord] = {}
        self._file: Optional[dict[str, Any]] = None
        self._etag: Optional[str] = None
        self._origin = "none"
        self._next_refresh_at = 0.0
        self._fetches = 0
        self._started = False
        self._start_lock = threading.Lock()
        self._due_now = False
        self._inflight: Optional[threading.Thread] = None
        self._worker: Optional[threading.Thread] = None
        self._write_lock = threading.Lock()

    def _use(self, file: dict[str, Any], origin: str, etag: Optional[str]) -> None:
        self._file = file
        self._etag = etag
        self._origin = origin
        self._modules = {m["module"]: m for m in file["modules"]}

    def _call(self, etag: Optional[str]) -> Any:
        """Runs the source on its own thread and gives up on it after the timeout.

        While an earlier call is still stuck no new thread starts and the fetch fails.
        """
        if self._worker is not None and self._worker.is_alive():
            return None
        out: list[Any] = [None]

        def run() -> None:
            try:
                out[0] = self._source(etag)
            except Exception:
                pass

        worker = threading.Thread(target=run, daemon=True)
        self._worker = worker
        worker.start()
        worker.join(self._timeout)
        return out[0]

    def _fetch_once(self) -> Optional[dict]:
        """Fetches once and returns the new file to save, if there is one."""
        if self._source is None:
            return None
        with self._lock:
            self._fetches += 1
            sent = self._etag
        result = self._call(sent)
        status, file, etag = result if isinstance(result, tuple) and len(result) == 3 else (None, None, None)
        changed = status == "changed" and validate_runtime_file(file).ok
        with self._lock:
            self._next_refresh_at = self._now() + self._refresh_ms + int(self._random() * (self._jitter_ms + 1))
            if status == "unchanged":
                if self._file is not None and self._origin != "defaults":
                    self._origin = "network"
                return None
            if not changed:
                return None
            if self._file is not None and self._origin == "network" and file["revision"] < self._file["revision"]:
                return None
            self._use(file, "network", etag)
        return file

    def _kick(self) -> None:
        with self._lock:
            if self._inflight is not None:
                return
            if not self._due_now and self._now() < self._next_refresh_at:
                return
            self._due_now = False
            if self._background:
                self._inflight = threading.Thread(target=self._run_fetch, daemon=True)
                self._inflight.start()
                return
            self._inflight = threading.current_thread()
        self._run_fetch()

    def _run_fetch(self) -> None:
        saved = None
        try:
            saved = self._fetch_once()
        finally:
            with self._lock:
                self._inflight = None
        if saved is None or self._storage is None:
            return
        with self._write_lock:
            with self._lock:
                if self._file is not saved:
                    return
                text = json.dumps({"etag": self._etag, "body": saved})
            try:
                self._storage.write(text)
            except Exception:
                pass

    def ready(self) -> None:
        """Loads the saved copy, or waits for the first fetch when there is none.

        Callers that arrive while the first load runs wait for it.
        """
        if self._started:
            return
        with self._start_lock:
            if self._started:
                return
            self._load()
            self._started = True

    def _load(self) -> None:
        saved = None
        if self._storage is not None:
            try:
                saved = _parse_saved(self._storage.read())
            except Exception:
                saved = None
        if saved is not None:
            with self._lock:
                self._use(saved[1], "disk", saved[0])
                self._due_now = True
            return
        self.refresh(force=True)
        with self._lock:
            if self._file is None and self._defaults is not None:
                self._use(self._defaults, "defaults", None)

    def refresh(self, force: bool = False) -> None:
        """Fetches now when due, or always with force, and waits for it."""
        self.settle()
        with self._lock:
            if self._inflight is not None:
                return
            if not force and not self._due_now and self._now() < self._next_refresh_at:
                return
            self._due_now = False
            self._inflight = threading.current_thread()
        self._run_fetch()

    def settle(self) -> None:
        """Waits for a background fetch to finish, at most the timeout."""
        with self._lock:
            t = self._inflight
        if t is not None and t is not threading.current_thread():
            t.join(self._timeout + 0.1)

    def record(self, module: str) -> Optional[ModuleRecord]:
        try:
            self.ready()
            with self._lock:
                m = self._modules.get(module)
            self._kick()
            return self._with_rollout(m) if m is not None else None
        except Exception:
            return None

    def _with_rollout(self, m: ModuleRecord) -> ModuleRecord:
        out = dict(m)
        if self._rollout is None or m.get("next") is None:
            return out
        try:
            share = self._rollout(m["module"])
        except Exception:
            return out
        if isinstance(share, int) and not isinstance(share, bool) and 0 <= share <= 100:
            out["rollout"] = share
        return out

    def resolve(self, module: str, user_id: Optional[str] = None) -> Optional[Resolution]:
        try:
            r = self.record(module)
            return _resolve(r, user_id) if r is not None else None
        except Exception:
            return None

    def version(self, module: str, user_id: Optional[str] = None) -> Optional[str]:
        r = self.resolve(module, user_id)
        return r.version if r is not None else None

    def state(self) -> RuntimeState:
        with self._lock:
            revision = self._file["revision"] if self._file is not None else None
            return RuntimeState(self._origin, revision, self._etag, self._next_refresh_at, self._fetches)


def create_runtime(source: Optional[Union[RuntimeSource, str]] = None, **options: Any) -> Runtime:
    return Runtime(source, **options)
