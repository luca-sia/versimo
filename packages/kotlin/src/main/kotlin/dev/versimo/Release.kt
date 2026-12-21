package dev.versimo

val IOS_STORE_STEPS = listOf(1, 2, 5, 10, 20, 50, 100)
val ANDROID_STORE_STEPS = listOf(1, 5, 20, 50, 100)
val SWITCH_STEPS = listOf(10, 50, 100)

data class ReleaseModule(val module: String, val version: String)

data class ReleaseInput(
    val release: String,
    val platform: String,
    val modules: List<ReleaseModule>,
    val records: List<ModuleRecord>,
    val storeSteps: List<Int>? = null,
    val switchAfter: Int? = null,
    val switchSteps: List<Int>? = null,
)

data class ReleaseAfter(val last: String?, val current: String, val next: String?, val rollout: Int)

data class ReleaseRollback(val to: String, val inApp: Boolean)

data class ReleaseModulePlan(
    val module: String,
    val from: String,
    val to: String,
    val changed: Boolean,
    val ship: List<String>,
    val keepLast: String?,
    val dropLast: String?,
    val after: ReleaseAfter,
    val rollback: ReleaseRollback?,
    val warnings: List<String>,
)

data class ReleaseStep(val step: Int, val percent: Int)

data class ReleaseStore(val steps: List<ReleaseStep>)

data class ReleaseSwitchAfter(val store: Int)

data class ReleaseSwitchOn(val after: ReleaseSwitchAfter, val steps: List<Int>)

data class ReleasePlan(
    val release: String,
    val platform: String,
    val overTheAir: Boolean = false,
    val store: ReleaseStore,
    val switchOn: ReleaseSwitchOn,
    val modules: List<ReleaseModulePlan>,
    val records: List<ModuleRecord>,
)

private fun mapOfAny(vararg pairs: Pair<String, Any?>): Map<String, Any?> {
    val m = LinkedHashMap<String, Any?>()
    for ((k, v) in pairs) m[k] = v
    return m
}

fun ReleaseModulePlan.toMap(): Map<String, Any?> = mapOfAny(
    "module" to module,
    "from" to from,
    "to" to to,
    "changed" to changed,
    "ship" to ship,
    "keepLast" to keepLast,
    "dropLast" to dropLast,
    "after" to mapOfAny("last" to after.last, "current" to after.current, "next" to after.next, "rollout" to after.rollout),
    "rollback" to rollback?.let { mapOfAny("to" to it.to, "inApp" to it.inApp) },
    "warnings" to warnings,
)

fun ReleasePlan.toMap(): Map<String, Any?> = mapOfAny(
    "release" to release,
    "platform" to platform,
    "overTheAir" to overTheAir,
    "store" to mapOfAny("steps" to store.steps.map { mapOfAny("step" to it.step, "percent" to it.percent) }),
    "switchOn" to mapOfAny("after" to mapOfAny("store" to switchOn.after.store), "steps" to switchOn.steps),
    "modules" to modules.map { it.toMap() },
    "records" to records.map { it.toMap() },
)

private fun invalid(message: String) = VersimoException(ErrorCode.INVALID_INPUT, message)

private fun releaseSteps(name: String, value: List<Int>, minimum: Int): List<Int> {
    val ok = value.isNotEmpty() && value.withIndex().all { (i, n) -> n in minimum..100 && (i == 0 || n > value[i - 1]) }
    if (!ok) throw invalid("$name must be rising whole numbers from $minimum to 100")
    if (value.last() != 100) throw invalid("$name must end at 100")
    return value.toList()
}

/** Dry runs a native release: the phased store release, then the switch on by Versimo. */
fun planRelease(input: ReleaseInput, options: TransitionOptions = TransitionOptions()): ReleasePlan {
    if (input.release.trim().isEmpty()) throw invalid("release must be the app version")
    if (input.platform != "ios" && input.platform != "android") throw invalid("platform must be ios or android")
    if (input.modules.isEmpty()) throw invalid("modules must name at least one module")
    val seenRecords = mutableSetOf<String>()
    input.records.forEachIndexed { i, record ->
        val checked = validateRecord(record.toMap())
        if (!checked.ok) {
            throw VersimoException(ErrorCode.INVALID_RECORD, "records[$i]: ${checked.errors.joinToString("; ")}")
        }
        if (!seenRecords.add(record.module)) throw invalid("records name ${record.module} twice")
    }
    val storeSteps = releaseSteps(
        "storeSteps",
        input.storeSteps ?: if (input.platform == "ios") IOS_STORE_STEPS else ANDROID_STORE_STEPS,
        1,
    )
    val switchSteps = releaseSteps("switchSteps", input.switchSteps ?: SWITCH_STEPS, 1)
    val switchAfter = input.switchAfter ?: 100
    if (switchAfter !in 1..100) throw invalid("switchAfter must be a whole number from 1 to 100")

    val seenNamed = mutableSetOf<String>()
    val byModule = input.records.associateBy { it.module }
    val index = input.records.withIndex().associate { it.value.module to it.index }
    val records = input.records.toMutableList()
    val modules = input.modules.map { entry ->
        val module = entry.module
        val version = entry.version
        if (!seenNamed.add(module)) throw invalid("$module is named twice")
        val record = byModule[module] ?: throw VersimoException(ErrorCode.NOT_FOUND, "No record for module $module")
        if (!isSemver(version)) throw invalid("Invalid semver for $module: $version")
        val changed = version != record.current
        if (changed && compareSemver(version, record.current) < 0) {
            throw invalid("$module $version must be greater than current ${record.current}")
        }
        var after = record
        if (changed) {
            after = draftNext(after, version, options)
            for (step in switchSteps) after = setRollout(after, step, options)
            after = promote(after, options)
            records[index.getValue(module)] = after
        }
        val warnings = mutableListOf<String>()
        if (record.last != null) {
            warnings.add(
                when {
                    !record.healthy -> "LAST_NOT_IN_APP_ALREADY"
                    changed -> "LAST_NOT_IN_APP_DURING_SWITCH"
                    else -> "LAST_NOT_IN_APP"
                },
            )
        }
        if (!changed && record.next != null) warnings.add("NEXT_NOT_IN_APP")
        ReleaseModulePlan(
            module = module,
            from = record.current,
            to = version,
            changed = changed,
            ship = if (changed) listOf(version, record.current) else listOf(record.current),
            keepLast = if (changed) record.current else null,
            dropLast = if (changed) null else record.last,
            after = ReleaseAfter(after.last, after.current, after.next, after.rollout),
            rollback = after.last?.let { ReleaseRollback(it, changed) },
            warnings = warnings,
        )
    }
    return ReleasePlan(
        release = input.release,
        platform = input.platform,
        overTheAir = false,
        store = ReleaseStore(storeSteps.mapIndexed { i, percent -> ReleaseStep(i + 1, percent) }),
        switchOn = ReleaseSwitchOn(ReleaseSwitchAfter(switchAfter), switchSteps),
        modules = modules,
        records = records,
    )
}
