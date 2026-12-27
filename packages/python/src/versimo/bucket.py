from __future__ import annotations


def _utf8_bytes(text: str) -> bytes:
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError:
        out = []
        i = 0
        while i < len(text):
            code = ord(text[i])
            if 0xD800 <= code <= 0xDBFF:
                if i + 1 < len(text) and 0xDC00 <= ord(text[i + 1]) <= 0xDFFF:
                    low = ord(text[i + 1])
                    out.append(chr(0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)))
                    i += 2
                    continue
                out.append("\ufffd")
            elif 0xDC00 <= code <= 0xDFFF:
                out.append("\ufffd")
            else:
                out.append(text[i])
            i += 1
        return "".join(out).encode("utf-8")


def bucket_for(module: str, user_id: str) -> int:
    """Map a module and user to a stable bucket from 0 to 99.

    FNV-1a over the UTF-8 bytes of module, a NUL byte and user_id,
    then the murmur3 32-bit finaliser, then modulo 100.
    """
    h = 0x811C9DC5
    for byte in _utf8_bytes(f"{module}\x00{user_id}"):
        h ^= byte
        h = (h * 0x01000193) & 0xFFFFFFFF
    h ^= h >> 16
    h = (h * 0x85EBCA6B) & 0xFFFFFFFF
    h ^= h >> 13
    h = (h * 0xC2B2AE35) & 0xFFFFFFFF
    h ^= h >> 16
    return h % 100
