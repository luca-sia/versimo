"""Versimo: resolve last, current and next versions of a module for each user."""

from .bucket import bucket_for
from .client import Client, create_client
from .errors import VersimoError
from .health import HEALTH_ACTOR, HealthResult, HealthVerdict, check_health, evaluate_health
from .registry import REGISTRY_FORMAT, FilledHolder, RegistryRecord, RouteMatch, match_route, resolve_registry, validate_registry
from .release import ANDROID_STORE_STEPS, IOS_STORE_STEPS, SWITCH_STEPS, plan_release
from .resolve import resolve, resolve_version
from .runtime import FileStorage, Runtime, RuntimeState, create_runtime, http_runtime_source, runtime_url
from .runtime_file import RUNTIME_FORMAT, build_runtime_file, validate_runtime_file
from .semver import SEMVER_PATTERN, compare_semver, is_semver, parse_semver
from .transitions import draft_next, promote, rollback, set_rollout
from .types import ModuleRecord, Resolution, RolloutSource
from .validate import ValidationResult, validate_record

__version__ = "0.6.0"

__all__ = [
    "Client",
    "FilledHolder",
    "FileStorage",
    "ANDROID_STORE_STEPS",
    "IOS_STORE_STEPS",
    "REGISTRY_FORMAT",
    "RUNTIME_FORMAT",
    "RegistryRecord",
    "RouteMatch",
    "RolloutSource",
    "Runtime",
    "RuntimeState",
    "HEALTH_ACTOR",
    "HealthResult",
    "HealthVerdict",
    "ModuleRecord",
    "Resolution",
    "SEMVER_PATTERN",
    "SWITCH_STEPS",
    "ValidationResult",
    "VersimoError",
    "bucket_for",
    "check_health",
    "compare_semver",
    "build_runtime_file",
    "create_client",
    "create_runtime",
    "draft_next",
    "evaluate_health",
    "http_runtime_source",
    "is_semver",
    "match_route",
    "parse_semver",
    "plan_release",
    "promote",
    "resolve",
    "resolve_registry",
    "resolve_version",
    "rollback",
    "runtime_url",
    "set_rollout",
    "validate_record",
    "validate_registry",
    "validate_runtime_file",
]
