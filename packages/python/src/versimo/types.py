from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any, Callable, Optional, Union

# A record is a plain dict with the keys of the JSON format:
# module, last, current, next, rollout, healthy, updatedAt and optional history.
ModuleRecord = dict[str, Any]


@dataclass(frozen=True)
class Resolution:
    version: str
    channel: str  # "next", "current" or "last"
    reason: str  # "ROLLOUT", "DEFAULT", "NO_USER" or "UNHEALTHY"
    bucket: Optional[int]  # None when there was no user id


# A datetime, an ISO 8601 string, or milliseconds since the epoch.
Moment = Union[datetime, str, int, float]

# A rollout source returns the share on `next` for a module, or None to keep the record's rollout.
RolloutSource = Callable[[str], Optional[int]]
