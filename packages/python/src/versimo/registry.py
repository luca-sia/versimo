from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Optional

from .resolve import resolve
from .semver import is_semver
from .types import ModuleRecord
from .validate import ValidationResult, _is_date_time

REGISTRY_FORMAT = 1

# A registry is a plain dict with the keys of the JSON format:
# format, registry, updatedAt, routes, holders and an optional $schema.
RegistryRecord = dict[str, Any]

_SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_LITERAL = re.compile(r"[A-Za-z0-9._~-]+")
_PARAM = re.compile(r":[A-Za-z][A-Za-z0-9_]*")
_KEYS = ["$schema", "format", "registry", "updatedAt", "routes", "holders"]
_ROUTE_KEYS = ["path", "holder"]
_HOLDER_KEYS = ["holder", "module", "version", "props"]


@dataclass(frozen=True)
class RouteMatch:
    holder: str
    params: dict[str, str]


@dataclass(frozen=True)
class FilledHolder:
    holder: str
    module: str
    version: Optional[str]
    channel: Optional[str]  # "next", "current", "last", or None when pinned or empty
    # "ROLLOUT", "DEFAULT", "NO_USER", "UNHEALTHY", "PINNED", "FALLBACK", "NO_RECORD" or "NOT_IN_APP"
    reason: str
    props: dict[str, Any]


def _segments_of(path: str) -> list[str]:
    return [] if path == "/" else path[1:].split("/")


def _path_error(path: Any) -> Optional[str]:
    if not isinstance(path, str) or not path.startswith("/"):
        return "must start with /"
    if path == "/":
        return None
    segments = _segments_of(path)
    names: set[str] = set()
    for i, s in enumerate(segments):
        if s == "*":
            if i != len(segments) - 1:
                return "may use * only as the last segment"
        elif _PARAM.fullmatch(s):
            if s in names:
                return f"names {s} twice"
            names.add(s)
        elif not _LITERAL.fullmatch(s):
            return f'has a bad segment "{s}"'
    return None


def _shape_of(path: str) -> str:
    return "/".join(":" if s.startswith(":") else s for s in _segments_of(path))


def _is_format(v: Any) -> bool:
    return not isinstance(v, bool) and isinstance(v, (int, float)) and v == REGISTRY_FORMAT


def validate_registry(record: Any) -> ValidationResult:
    """Check a registry record by hand. It never raises. Each error names the field."""
    if not isinstance(record, dict):
        return ValidationResult(False, ["registry must be an object"])
    errors: list[str] = []
    for key in record:
        if key not in _KEYS:
            errors.append(f"{key} is not allowed")
    if "$schema" in record and not isinstance(record["$schema"], str):
        errors.append("$schema must be a string")
    if not _is_format(record.get("format")):
        errors.append(f"format must be {REGISTRY_FORMAT}")
    name = record.get("registry")
    if not isinstance(name, str) or _SLUG.fullmatch(name) is None:
        errors.append('registry must be a lower-case slug such as "shop-app"')
    if not _is_date_time(record.get("updatedAt")):
        errors.append("updatedAt must be an ISO 8601 date-time")

    holders: set[str] = set()
    holder_list = record.get("holders")
    if not isinstance(holder_list, list):
        errors.append("holders must be an array")
    else:
        for i, h in enumerate(holder_list):
            at = f"holders[{i}]"
            if not isinstance(h, dict):
                errors.append(f"{at} must be an object")
                continue
            for key in h:
                if key not in _HOLDER_KEYS:
                    errors.append(f"{at}.{key} is not allowed")
            holder = h.get("holder")
            if not isinstance(holder, str) or _SLUG.fullmatch(holder) is None:
                errors.append(f"{at}.holder must be a lower-case slug")
            elif holder in holders:
                errors.append(f"{at}.holder must be unique")
            else:
                holders.add(holder)
            module = h.get("module")
            if not isinstance(module, str) or _SLUG.fullmatch(module) is None:
                errors.append(f"{at}.module must be a lower-case slug")
            if "version" in h and not is_semver(h["version"]):
                errors.append(f"{at}.version must be a semver string")
            if "props" in h and not isinstance(h["props"], dict):
                errors.append(f"{at}.props must be an object")

    route_list = record.get("routes")
    if not isinstance(route_list, list):
        errors.append("routes must be an array")
    else:
        shapes: set[str] = set()
        for i, r in enumerate(route_list):
            at = f"routes[{i}]"
            if not isinstance(r, dict):
                errors.append(f"{at} must be an object")
                continue
            for key in r:
                if key not in _ROUTE_KEYS:
                    errors.append(f"{at}.{key} is not allowed")
            bad = _path_error(r.get("path"))
            if bad is not None:
                errors.append(f"{at}.path {bad}")
            else:
                shape = _shape_of(r["path"])
                if shape in shapes:
                    errors.append(f"{at}.path must be unique")
                shapes.add(shape)
            holder = r.get("holder")
            if not isinstance(holder, str) or _SLUG.fullmatch(holder) is None:
                errors.append(f"{at}.holder must be a lower-case slug")
            elif isinstance(holder_list, list) and holder not in holders:
                errors.append(f"{at}.holder must name one of holders")

    return ValidationResult(not errors, errors)


def match_route(registry: RegistryRecord, path: str) -> Optional[RouteMatch]:
    """The holder and params of the first route that matches path, or None.

    A query, a fragment and one trailing slash are ignored. Params are raw segments, not decoded.
    """
    clean = re.split(r"[?#]", path, maxsplit=1)[0]
    trimmed = clean[:-1] if len(clean) > 1 and clean.endswith("/") else clean
    if not trimmed.startswith("/"):
        return None
    parts = _segments_of(trimmed)
    for route in registry["routes"]:
        pattern = _segments_of(route["path"])
        params: dict[str, str] = {}
        ok = True
        for i, p in enumerate(pattern):
            if p == "*":
                params["*"] = "/".join(parts[i:])
                return RouteMatch(route["holder"], params)
            part = parts[i] if i < len(parts) else None
            if part is None or part == "":
                ok = False
                break
            if p.startswith(":"):
                params[p[1:]] = part
            elif p != part:
                ok = False
                break
        if ok and len(parts) == len(pattern):
            return RouteMatch(route["holder"], params)
    return None


def _fill(
    h: dict[str, Any],
    record: Optional[ModuleRecord],
    user_id: Optional[str],
    available: Optional[dict[str, list[str]]],
) -> FilledHolder:
    shipped = None if available is None else available.get(h["module"], [])

    def in_app(v: str) -> bool:
        return shipped is None or v in shipped

    def filled(version: Optional[str], channel: Optional[str], reason: str) -> FilledHolder:
        return FilledHolder(h["holder"], h["module"], version, channel, reason, dict(h.get("props") or {}))

    pinned = h.get("version")
    if pinned is not None:
        return filled(pinned, None, "PINNED") if in_app(pinned) else filled(None, None, "NOT_IN_APP")
    if record is None:
        return filled(None, None, "NO_RECORD")
    r = resolve(record, user_id)
    if in_app(r.version):
        return filled(r.version, r.channel, r.reason)
    fallbacks = [] if r.reason == "UNHEALTHY" else [("current", record["current"])]
    fallbacks.append(("last", record["last"]))
    for channel, version in fallbacks:
        if version is not None and version != r.version and in_app(version):
            return filled(version, channel, "FALLBACK")
    return filled(None, None, "NOT_IN_APP")


def resolve_registry(
    registry: RegistryRecord,
    modules: list[ModuleRecord],
    user_id: Optional[str] = None,
    available: Optional[dict[str, list[str]]] = None,
) -> list[FilledHolder]:
    """Fill each holder with a module version for this user, one entry per holder in registry order.

    Leave available out when modules download. Otherwise it lists the versions of each module
    inside the installed app, and a version that is not there falls back to current, then last.
    """
    by_name = {m["module"]: m for m in modules}
    return [_fill(h, by_name.get(h["module"]), user_id, available) for h in registry["holders"]]
