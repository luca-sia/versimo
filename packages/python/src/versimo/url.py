"""URL checks shared by the Python fetch paths."""

from __future__ import annotations

import urllib.request
from typing import Any, Union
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


class _CheckedRedirect(urllib.request.HTTPRedirectHandler):
    """urllib also follows a redirect to ftp, so each target is checked like the first URL."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        try:
            require_http_url(newurl)
        except VersimoError:
            fp.close()
            raise
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def open_http_url(request: Union[str, urllib.request.Request], timeout: float) -> Any:
    """`urlopen` for http and https only, on the first URL and on every redirect."""
    require_http_url(request if isinstance(request, str) else request.full_url)
    return urllib.request.build_opener(_CheckedRedirect).open(request, timeout=timeout)
