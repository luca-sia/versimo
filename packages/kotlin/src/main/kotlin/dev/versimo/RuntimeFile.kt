package dev.versimo

const val RUNTIME_FORMAT = 1

private val RUNTIME_KEYS = setOf("\$schema", "format", "app", "revision", "updatedAt", "modules", "signature")
private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L
private val STAMP = Regex(
    "([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(\\.[0-9]+)?(?:Z|([+-])([0-9]{2}):([0-9]{2}))",
)

/** Every module of one app. Modules carry no history. */
data class RuntimeFile(
    val app: String,
    val revision: Long,
    val updatedAt: String,
    val modules: List<ModuleRecord>,
    val signature: String? = null,
    val schema: String? = null,
) {
    val format: Int get() = RUNTIME_FORMAT

    /** The file as the plain maps and lists of the JSON format. */
    fun toMap(): Map<String, Any?> {
        val m = LinkedHashMap<String, Any?>()
        if (schema != null) m["\$schema"] = schema
        m["format"] = format.toLong()
        m["app"] = app
        m["revision"] = revision
        m["updatedAt"] = updatedAt
        m["modules"] = modules.map { it.copy(history = null, schema = null).toMap() }
        m["signature"] = signature
        return m
    }

    fun toJson(): String = Json.stringify(toMap())

    companion object {
        /** Validates [value] and builds a runtime file. Throws [VersimoException] with INVALID_RECORD. */
        fun fromMap(value: Any?): RuntimeFile {
            val checked = validateRuntimeFile(value)
            if (!checked.ok) {
                throw VersimoException(ErrorCode.INVALID_RECORD, "Invalid runtime file: ${checked.errors.joinToString("; ")}")
            }
            val m = value as Map<*, *>
            return RuntimeFile(
                app = m["app"] as String,
                revision = (m["revision"] as Number).toLong(),
                updatedAt = m["updatedAt"] as String,
                modules = (m["modules"] as List<*>).map { ModuleRecord.fromMap(it) },
                signature = m["signature"] as String?,
                schema = m["\$schema"] as String?,
            )
        }

        /** Parses and validates JSON text. Throws [VersimoException] with INVALID_RECORD. */
        fun fromJson(text: String): RuntimeFile {
            val parsed = try {
                Json.parse(text)
            } catch (e: Json.ParseException) {
                throw VersimoException(ErrorCode.INVALID_RECORD, "Invalid JSON for the runtime file: ${e.message}", e)
            }
            return fromMap(parsed)
        }
    }
}

private fun wholeLong(v: Any?): Long? = when (v) {
    is Int -> v.toLong()
    is Long -> v
    is Short -> v.toLong()
    is Byte -> v.toLong()
    is Double -> if (v.isFinite() && v == Math.floor(v) && v >= -MAX_SAFE_INTEGER.toDouble() && v <= MAX_SAFE_INTEGER.toDouble()) {
        v.toLong()
    } else {
        null
    }
    is Float -> {
        val d = v.toDouble()
        if (d.isFinite() && d == Math.floor(d) && d >= -MAX_SAFE_INTEGER.toDouble() && d <= MAX_SAFE_INTEGER.toDouble()) {
            d.toLong()
        } else {
            null
        }
    }
    else -> null
}

/** Checks a runtime file. It never throws. Each error names the field. */
fun validateRuntimeFile(file: Any?): ValidationResult {
    if (file !is Map<*, *>) return ValidationResult(false, listOf("file must be an object"))
    val errors = mutableListOf<String>()
    for (key in file.keys) if (key !in RUNTIME_KEYS) errors.add("$key is not allowed")
    if (file.containsKey("\$schema") && file["\$schema"] !is String) errors.add("\$schema must be a string")
    if (wholeLong(file["format"]) != RUNTIME_FORMAT.toLong()) errors.add("format must be $RUNTIME_FORMAT")
    val app = file["app"]
    if (app !is String || app.isEmpty() || app.length > 200) errors.add("app must be a string of 1 to 200 characters")
    val revision = wholeLong(file["revision"])
    if (revision == null || revision < 0 || revision > MAX_SAFE_INTEGER) {
        errors.add("revision must be a whole number of 0 or more")
    }
    if (!isDateTime(file["updatedAt"])) errors.add("updatedAt must be an ISO 8601 date-time")
    val signature = file["signature"]
    if (signature != null && signature !is String) errors.add("signature must be a string or null")
    val modules = file["modules"]
    if (modules !is List<*>) {
        errors.add("modules must be an array")
        return ValidationResult(false, errors)
    }
    val seen = HashSet<String>()
    modules.forEachIndexed { i, m ->
        if (m is Map<*, *> && m.containsKey("history")) errors.add("modules[$i].history is not allowed")
        if (m is Map<*, *> && m.containsKey("\$schema")) errors.add("modules[$i].\$schema is not allowed")
        val record = if (m is Map<*, *>) m.filterKeys { it != "history" && it != "\$schema" } else m
        for (e in validateRecord(record).errors) errors.add("modules[$i].$e")
        val name = (m as? Map<*, *>)?.get("module")
        if (name is String) {
            if (name in seen) errors.add("modules[$i].module must be unique")
            seen.add(name)
        }
    }
    return ValidationResult(errors.isEmpty(), errors)
}

/** The runtime file for an app: modules without history, sorted by name, revision the newest change. */
fun buildRuntimeFile(app: String, modules: List<ModuleRecord>): RuntimeFile {
    val sorted = modules.map { it.copy(history = null, schema = null) }.sortedBy { it.module }
    val newest = maxOf(sorted.maxOfOrNull { epochMillis(it.updatedAt) } ?: 0L, 0L)
    return RuntimeFile(app, newest, isoStamp(newest), sorted)
}

private fun daysFromCivil(year: Long, month: Long, day: Long): Long {
    val y = if (month <= 2) year - 1 else year
    val era = Math.floorDiv(y, 400L)
    val yoe = y - era * 400
    val doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1
    return era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/** A date-time in epoch milliseconds, read as JavaScript's Date.parse does, or 0. */
internal fun epochMillis(text: String): Long {
    val g = STAMP.matchEntire(text)?.groupValues ?: return 0
    fun n(i: Int) = g[i].toLongOrNull() ?: 0L
    val days = daysFromCivil(n(1), n(2), 1) + n(3) - 1
    var ms = ((days * 24 + n(4)) * 60 + n(5)) * 60_000 + n(6) * 1000
    if (g[7].isNotEmpty()) ms += (g[7].drop(1) + "00").take(3).toLong()
    if (g[8].isNotEmpty()) {
        val offset = (n(9) * 60 + n(10)) * 60_000
        ms += if (g[8] == "+") -offset else offset
    }
    return ms
}

internal fun isoStamp(ms: Long): String {
    val days = Math.floorDiv(ms, 86_400_000L)
    val rest = ms - days * 86_400_000L
    val z = days + 719_468
    val era = Math.floorDiv(z, 146_097L)
    val doe = z - era * 146_097
    val yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365
    val doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
    val mp = (5 * doy + 2) / 153
    val day = doy - (153 * mp + 2) / 5 + 1
    val month = if (mp < 10) mp + 3 else mp - 9
    val year = yoe + era * 400 + if (month <= 2) 1 else 0
    return String.format(
        java.util.Locale.ROOT,
        "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ",
        year, month, day, rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000,
    )
}
