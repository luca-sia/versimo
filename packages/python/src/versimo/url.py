"""URL checks shared by the Python fetch paths."""

from __future__ import annotations

from urllib.parse import urlsplit

from .errors import VersimoError


def require_http_url(url: str) -> str:
    """Return the URL when it uses http or https, and refuse every other scheme."""
    try:
        scheme = urlsplit(url).scheme.lower()
    except ValueError as err:
        raise VersimoError("INVALID_INPUT", f"URL must use http or https: {url}") from err
    if scheme not in ("http", "https"):
        raise VersimoError("INVALID_INPUT", f"URL must use http or https: {url}")
    return url
