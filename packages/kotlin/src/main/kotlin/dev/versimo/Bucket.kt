package dev.versimo

private fun sanitizeUtf16(text: String): String {
    var i = 0
    val n = text.length
    while (i < n) {
        val c = text[i]
        if (c.isSurrogate()) {
            if (c.isHighSurrogate() && i + 1 < n && text[i + 1].isLowSurrogate()) {
                i += 2
                continue
            }
            val sb = StringBuilder(n)
            sb.append(text, 0, i)
            while (i < n) {
                val ch = text[i]
                if (ch.isHighSurrogate() && i + 1 < n && text[i + 1].isLowSurrogate()) {
                    sb.append(ch)
                    sb.append(text[i + 1])
                    i += 2
                } else if (ch.isSurrogate()) {
                    sb.append('\uFFFD')
                    i++
                } else {
                    sb.append(ch)
                    i++
                }
            }
            return sb.toString()
        }
        i++
    }
    return text
}

/**
 * Maps a module and user to a stable bucket from 0 to 99.
 * FNV-1a over the UTF-8 bytes of [module], a NUL byte and [userId],
 * then the murmur3 32-bit finaliser, then modulo 100.
 */
fun bucketFor(module: String, userId: String): Int {
    var h = 0x811c9dc5.toInt()
    for (byte in sanitizeUtf16("$module\u0000$userId").toByteArray(Charsets.UTF_8)) {
        h = h xor (byte.toInt() and 0xff)
        h *= 0x01000193
    }
    h = h xor (h ushr 16)
    h *= 0x85ebca6b.toInt()
    h = h xor (h ushr 13)
    h *= 0xc2b2ae35.toInt()
    h = h xor (h ushr 16)
    return ((h.toLong() and 0xffffffffL) % 100).toInt()
}
