from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any, Iterable, Mapping

from .validate import _DATE_TIME, ValidationResult, _is_date_time, validate_record

RUNTIME_FORMAT = 1
_KEYS = ["$schema", "format", "app", "revision", "updatedAt", "modules", "signature"]
_MODULE_KEYS = ["module", "last", "current", "next", "rollout", "healthy", "updatedAt"]
_MAX_SAFE = 2**53 - 1


def _is_whole(v: Any) -> bool:
    if isinstance(v, bool):
        return False
    return isinstance(v, int) or (isinstance(v, float) and math.isfinite(v) and v.is_integer())


def _utf16_len(s: str) -> int:
    return sum(2 if ord(c) > 0xFFFF else 1 for c in s)


def _days_from_civil(year: int, month: int, day: int) -> int:
    y = year - 1 if month <= 2 else year
    era = y // 400
    yoe = y - era * 400
    doy = (153 * ((month + 9) % 12) + 2) // 5 + day - 1
    return era * 146_097 + yoe * 365 + yoe // 4 - yoe // 100 + doy - 719_468


def _epoch_ms(value: str) -> int:
    m = _DATE_TIME.fullmatch(value)
    if m is None:
        return 0
    year, month, day, hour, minute, second = (int(m.group(i)) for i in range(1, 7))
    # Days past the end of the month and 24:00 roll forward, as Date.parse does.
    days = _days_from_civil(year, month, 1) + day - 1
    ms = ((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000
    if m.group(7):
        ms += int((m.group(7)[1:] + "00")[:3])
    if m.group(8) is not None:
        offset = (int(m.group(8)) * 60 + int(m.group(9))) * 60_000
        ms += -offset if value[m.start(8) - 1] == "+" else offset
    return ms


def validate_runtime_file(file: Any) -> ValidationResult:
    """Check a runtime file. It never raises. Each error names the field."""
    if not isinstance(file, dict):
        return ValidationResult(False, ["file must be an object"])
    errors: list[str] = []
    for key in file:
        if key not in _KEYS:
            errors.append(f"{key} is not allowed")
    if "$schema" in file and not isinstance(file["$schema"], str):
        errors.append("$schema must be a string")
    if not _is_whole(file.get("format")) or file.get("format") != RUNTIME_FORMAT:
        errors.append(f"format must be {RUNTIME_FORMAT}")
    app = file.get("app")
    if not isinstance(app, str) or not 1 <= len(app) <= 200 or _utf16_len(app) > 200:
        errors.append("app must be a string of 1 to 200 characters")
    revision = file.get("revision")
    if not _is_whole(revision) or revision < 0 or revision > _MAX_SAFE:
        errors.append("revision must be a whole number of 0 or more")
    if not _is_date_time(file.get("updatedAt")):
        errors.append("updatedAt must be an ISO 8601 date-time")
    if file.get("signature") is not None and not isinstance(file["signature"], str):
        errors.append("signature must be a string or null")
    modules = file.get("modules")
    if not isinstance(modules, list):
        errors.append("modules must be an array")
        return ValidationResult(False, errors)
    seen: set[str] = set()
    for i, m in enumerate(modules):
        if isinstance(m, dict) and "history" in m:
            errors.append(f"modules[{i}].history is not allowed")
        if isinstance(m, dict) and "$schema" in m:
            errors.append(f"modules[{i}].$schema is not allowed")
        record = {k: v for k, v in m.items() if k not in ("history", "$schema")} if isinstance(m, dict) else m
        for e in validate_record(record).errors:
            errors.append(f"modules[{i}].{e}")
        if isinstance(m, dict) and isinstance(m.get("module"), str):
            if m["module"] in seen:
                errors.append(f"modules[{i}].module must be unique")
            seen.add(m["module"])
    return ValidationResult(not errors, errors)


def build_runtime_file(app: str, modules: Iterable[Mapping[str, Any]]) -> dict[str, Any]:
    """The runtime file for an app: modules without history, sorted by slug."""
    rows = sorted(({k: m[k] for k in _MODULE_KEYS} for m in modules), key=lambda m: m["module"])
    newest = max((_epoch_ms(m["updatedAt"]) for m in rows), default=0)
    newest = max(newest, 0)
    stamp = datetime.fromtimestamp(newest / 1000, tz=timezone.utc)
    return {
        "format": RUNTIME_FORMAT,
        "app": app,
        "revision": newest,
        "updatedAt": stamp.strftime("%Y-%m-%dT%H:%M:%S.") + f"{newest % 1000:03d}Z",
        "modules": rows,
        "signature": None,
    }
