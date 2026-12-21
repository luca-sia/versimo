from __future__ import annotations

from typing import Any, Optional

from .errors import VersimoError
from .semver import compare_semver, is_semver
from .transitions import draft_next, promote, set_rollout
from .types import Moment
from .validate import validate_record

IOS_STORE_STEPS = (1, 2, 5, 10, 20, 50, 100)
ANDROID_STORE_STEPS = (1, 5, 20, 50, 100)
SWITCH_STEPS = (10, 50, 100)

_RECORD_KEYS = ("module", "last", "current", "next", "rollout", "healthy", "updatedAt")


def _refuse(message: str) -> VersimoError:
    return VersimoError("INVALID_INPUT", message)


def _is_int(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    return isinstance(value, int) or (isinstance(value, float) and value.is_integer())


def _steps(name: str, value: Any, minimum: int) -> list[int]:
    if not isinstance(value, (list, tuple)) or not value:
        raise _refuse(f"{name} must be rising whole numbers from {minimum} to 100")
    numbers = list(value)
    ok = all(
        _is_int(n) and n >= minimum and n <= 100 and (i == 0 or n > numbers[i - 1])
        for i, n in enumerate(numbers)
    )
    if not ok:
        raise _refuse(f"{name} must be rising whole numbers from {minimum} to 100")
    if numbers[-1] != 100:
        raise _refuse(f"{name} must end at 100")
    return [int(n) for n in numbers]


def _check_records(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        raise _refuse("records must be a list of module records")
    seen: set[str] = set()
    for i, record in enumerate(value):
        if not isinstance(record, dict):
            raise VersimoError("INVALID_RECORD", f"records[{i}]: record must be an object")
        selected = {key: record[key] for key in (*_RECORD_KEYS, "history") if key in record}
        checked = validate_record(selected)
        if not checked.ok:
            raise VersimoError("INVALID_RECORD", f"records[{i}]: {'; '.join(checked.errors)}")
        module = record["module"]
        if module in seen:
            raise _refuse(f"records name {module} twice")
        seen.add(module)
    return value


def _check_modules(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list) or not value:
        raise _refuse("modules must name at least one module")
    for i, entry in enumerate(value):
        if (
            not isinstance(entry, dict)
            or not isinstance(entry.get("module"), str)
            or not isinstance(entry.get("version"), str)
        ):
            raise _refuse(f"modules[{i}] must be {{ module, version }} with both strings")
    return value


def plan_release(
    input: dict[str, Any],
    *,
    now: Optional[Moment] = None,
    by: Optional[str] = None,
    reason: Optional[str] = None,
) -> dict[str, Any]:
    """Dry run a native release: phased store steps, then the switch on by Versimo."""
    if not isinstance(input, dict):
        raise _refuse("input must be an object")
    release = input.get("release")
    if not isinstance(release, str) or release.strip() == "":
        raise _refuse("release must be the app version")
    platform = input.get("platform")
    if platform not in ("ios", "android"):
        raise _refuse("platform must be ios or android")
    named = _check_modules(input.get("modules"))
    input_records = _check_records(input.get("records"))
    store_steps = _steps(
        "storeSteps",
        input.get("storeSteps")
        if input.get("storeSteps") is not None
        else (IOS_STORE_STEPS if platform == "ios" else ANDROID_STORE_STEPS),
        1,
    )
    switch_steps = _steps(
        "switchSteps",
        input.get("switchSteps") if input.get("switchSteps") is not None else SWITCH_STEPS,
        1,
    )
    switch_after = input.get("switchAfter")
    if switch_after is None:
        switch_after = 100
    if not _is_int(switch_after) or switch_after < 1 or switch_after > 100:
        raise _refuse("switchAfter must be a whole number from 1 to 100")
    switch_after = int(switch_after)

    seen: set[str] = set()
    by_module = {record["module"]: record for record in input_records}
    records = list(input_records)
    modules: list[dict[str, Any]] = []

    for entry in named:
        module = entry["module"]
        version = entry["version"]
        if module in seen:
            raise _refuse(f"{module} is named twice")
        seen.add(module)
        record = by_module.get(module)
        if record is None:
            raise VersimoError("NOT_FOUND", f"No record for module {module}")
        if not is_semver(version):
            raise _refuse(f"Invalid semver for {module}: {version}")
        changed = version != record["current"]
        if changed and compare_semver(version, record["current"]) < 0:
            raise _refuse(f"{module} {version} must be greater than current {record['current']}")
        after = record
        if changed:
            after = draft_next(after, version, by=by, now=now, reason=reason)
            for step in switch_steps:
                after = set_rollout(after, step, by=by, now=now, reason=reason)
            after = promote(after, by=by, now=now, reason=reason)
            records[next(i for i, item in enumerate(input_records) if item is record)] = after
        warnings = []
        if record["last"] is not None:
            if not record["healthy"]:
                warnings.append("LAST_NOT_IN_APP_ALREADY")
            else:
                warnings.append("LAST_NOT_IN_APP_DURING_SWITCH" if changed else "LAST_NOT_IN_APP")
        if not changed and record["next"] is not None:
            warnings.append("NEXT_NOT_IN_APP")
        modules.append(
            {
                "module": module,
                "from": record["current"],
                "to": version,
                "changed": changed,
                "ship": [version, record["current"]] if changed else [record["current"]],
                "keepLast": record["current"] if changed else None,
                "dropLast": None if changed else record["last"],
                "after": {
                    "last": after["last"],
                    "current": after["current"],
                    "next": after["next"],
                    "rollout": after["rollout"],
                },
                "rollback": None if after["last"] is None else {"to": after["last"], "inApp": changed},
                "warnings": warnings,
            }
        )

    return {
        "release": release,
        "platform": platform,
        "overTheAir": False,
        "store": {"steps": [{"step": i + 1, "percent": percent} for i, percent in enumerate(store_steps)]},
        "switchOn": {"after": {"store": switch_after}, "steps": switch_steps},
        "modules": modules,
        "records": records,
    }
