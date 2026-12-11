package dev.versimo

const val REGISTRY_FORMAT = 1

data class RegistryRoute(val path: String, val holder: String)

data class RegistryHolder(
    val holder: String,
    val module: String,
    val version: String? = null,
    val props: Map<String, Any?>? = null,
)

data class RegistryRecord(
    val registry: String,
    val updatedAt: String,
    val routes: List<RegistryRoute>,
    val holders: List<RegistryHolder>,
    val schema: String? = null,
) {
    val format: Int get() = REGISTRY_FORMAT

    companion object {
        fun fromMap(value: Any?, label: String = "registry"): RegistryRecord {
            val checked = validateRegistry(value)
            if (!checked.ok) {
                throw VersimoException(
                    ErrorCode.INVALID_RECORD,
                    "Invalid registry for \"$label\": ${checked.errors.joinToString("; ")}",
                )
            }
            val m = value as Map<*, *>
            @Suppress("UNCHECKED_CAST")
            return RegistryRecord(
                registry = m["registry"] as String,
                updatedAt = m["updatedAt"] as String,
                routes = (m["routes"] as List<*>).map { r ->
                    r as Map<*, *>
                    RegistryRoute(r["path"] as String, r["holder"] as String)
                },
                holders = (m["holders"] as List<*>).map { h ->
                    h as Map<*, *>
                    RegistryHolder(
                        h["holder"] as String,
                        h["module"] as String,
                        h["version"] as String?,
                        h["props"] as Map<String, Any?>?,
                    )
                },
                schema = m["\$schema"] as String?,
            )
        }

        fun fromJson(text: String, label: String = "registry"): RegistryRecord {
            val parsed = try {
                Json.parse(text)
            } catch (e: Json.ParseException) {
                throw VersimoException(ErrorCode.INVALID_RECORD, "Invalid JSON for \"$label\": ${e.message}", e)
            }
            return fromMap(parsed, label)
        }
    }
}

enum class FilledReason { ROLLOUT, DEFAULT, NO_USER, UNHEALTHY, PINNED, FALLBACK, NO_RECORD, NOT_IN_APP }

data class FilledHolder(
    val holder: String,
    val module: String,
    val version: String?,
    val channel: Channel?,
    val reason: FilledReason,
    val props: Map<String, Any?>,
)

data class RouteMatch(val holder: String, val params: Map<String, String>)

private val SLUG = Regex("[a-z0-9]+(?:-[a-z0-9]+)*")
private val LITERAL = Regex("[A-Za-z0-9._~-]+")
private val PARAM = Regex(":[A-Za-z][A-Za-z0-9_]*")
private val KEYS = setOf("\$schema", "format", "registry", "updatedAt", "routes", "holders")
private val ROUTE_KEYS = setOf("path", "holder")
private val HOLDER_KEYS = setOf("holder", "module", "version", "props")

private fun segmentsOf(path: String): List<String> = if (path == "/") emptyList() else path.substring(1).split("/")

private fun pathError(path: Any?): String? {
    if (path !is String || !path.startsWith("/")) return "must start with /"
    if (path == "/") return null
    val segments = segmentsOf(path)
    val names = mutableSetOf<String>()
    segments.forEachIndexed { i, s ->
        when {
            s == "*" -> if (i != segments.size - 1) return "may use * only as the last segment"
            PARAM.matches(s) -> if (!names.add(s)) return "names $s twice"
            !LITERAL.matches(s) -> return "has a bad segment \"$s\""
        }
    }
    return null
}

private fun shapeOf(path: String): String = segmentsOf(path).joinToString("/") { if (it.startsWith(":")) ":" else it }

private fun isFormat(v: Any?): Boolean = when (v) {
    is Long, is Int -> (v as Number).toLong() == REGISTRY_FORMAT.toLong()
    is Double -> v == REGISTRY_FORMAT.toDouble()
    else -> false
}

fun validateRegistry(record: Any?): ValidationResult {
    if (record !is Map<*, *>) return ValidationResult(false, listOf("registry must be an object"))
    val errors = mutableListOf<String>()
    for (key in record.keys) if (key !in KEYS) errors.add("$key is not allowed")
    if (record.containsKey("\$schema") && record["\$schema"] !is String) errors.add("\$schema must be a string")
    if (!isFormat(record["format"])) errors.add("format must be $REGISTRY_FORMAT")
    val name = record["registry"]
    if (name !is String || !SLUG.matches(name)) errors.add("registry must be a lower-case slug such as \"shop-app\"")
    if (!isDateTime(record["updatedAt"])) errors.add("updatedAt must be an ISO 8601 date-time")

    val holders = mutableSetOf<String>()
    val holderList = record["holders"]
    if (holderList !is List<*>) {
        errors.add("holders must be an array")
    } else {
        holderList.forEachIndexed { i, h ->
            val at = "holders[$i]"
            if (h !is Map<*, *>) {
                errors.add("$at must be an object")
                return@forEachIndexed
            }
            for (key in h.keys) if (key !in HOLDER_KEYS) errors.add("$at.$key is not allowed")
            val holder = h["holder"]
            if (holder !is String || !SLUG.matches(holder)) errors.add("$at.holder must be a lower-case slug")
            else if (!holders.add(holder)) errors.add("$at.holder must be unique")
            val module = h["module"]
            if (module !is String || !SLUG.matches(module)) errors.add("$at.module must be a lower-case slug")
            if (h.containsKey("version") && !isSemver(h["version"])) errors.add("$at.version must be a semver string")
            if (h.containsKey("props") && h["props"] !is Map<*, *>) errors.add("$at.props must be an object")
        }
    }

    val routeList = record["routes"]
    if (routeList !is List<*>) {
        errors.add("routes must be an array")
    } else {
        val shapes = mutableSetOf<String>()
        routeList.forEachIndexed { i, r ->
            val at = "routes[$i]"
            if (r !is Map<*, *>) {
                errors.add("$at must be an object")
                return@forEachIndexed
            }
            for (key in r.keys) if (key !in ROUTE_KEYS) errors.add("$at.$key is not allowed")
            val bad = pathError(r["path"])
            if (bad != null) errors.add("$at.path $bad")
            else if (!shapes.add(shapeOf(r["path"] as String))) errors.add("$at.path must be unique")
            val holder = r["holder"]
            if (holder !is String || !SLUG.matches(holder)) errors.add("$at.holder must be a lower-case slug")
            else if (holderList is List<*> && holder !in holders) errors.add("$at.holder must name one of holders")
        }
    }
    return ValidationResult(errors.isEmpty(), errors)
}

fun matchRoute(registry: RegistryRecord, path: String): RouteMatch? {
    val clean = path.split('?', '#')[0]
    val trimmed = if (clean.length > 1 && clean.endsWith("/")) clean.dropLast(1) else clean
    if (!trimmed.startsWith("/")) return null
    val parts = segmentsOf(trimmed)
    routes@ for (route in registry.routes) {
        val pattern = segmentsOf(route.path)
        val params = LinkedHashMap<String, String>()
        for ((i, p) in pattern.withIndex()) {
            if (p == "*") {
                params["*"] = parts.drop(i).joinToString("/")
                return RouteMatch(route.holder, params)
            }
            val part = parts.getOrNull(i)
            if (part.isNullOrEmpty()) continue@routes
            if (p.startsWith(":")) params[p.substring(1)] = part
            else if (p != part) continue@routes
        }
        if (parts.size == pattern.size) return RouteMatch(route.holder, params)
    }
    return null
}

private fun fill(h: RegistryHolder, record: ModuleRecord?, userId: String?, available: Map<String, List<String>>?): FilledHolder {
    val shipped = available?.let { it[h.module] ?: emptyList() }
    fun inApp(v: String) = shipped == null || v in shipped
    fun filled(version: String?, channel: Channel?, reason: FilledReason) =
        FilledHolder(h.holder, h.module, version, channel, reason, h.props ?: emptyMap())

    if (h.version != null) {
        return if (inApp(h.version)) filled(h.version, null, FilledReason.PINNED) else filled(null, null, FilledReason.NOT_IN_APP)
    }
    if (record == null) return filled(null, null, FilledReason.NO_RECORD)
    val r = resolve(record, userId)
    if (inApp(r.version)) return filled(r.version, r.channel, FilledReason.valueOf(r.reason.name))
    val fallbacks = listOfNotNull(
        (Channel.CURRENT to record.current).takeIf { r.reason != Reason.UNHEALTHY },
        Channel.LAST to record.last,
    )
    for ((channel, version) in fallbacks) {
        if (version != null && version != r.version && inApp(version)) return filled(version, channel, FilledReason.FALLBACK)
    }
    return filled(null, null, FilledReason.NOT_IN_APP)
}

fun resolveRegistry(
    registry: RegistryRecord,
    modules: List<ModuleRecord>,
    userId: String? = null,
    available: Map<String, List<String>>? = null,
): List<FilledHolder> {
    val byName = modules.associateBy { it.module }
    return registry.holders.map { fill(it, byName[it.module], userId, available) }
}
