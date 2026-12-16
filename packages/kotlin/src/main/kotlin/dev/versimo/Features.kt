package dev.versimo

/**
 * On demand feature modules, for Android Play Feature Delivery.
 *
 * Play installs a large optional module the first time it is needed, so the base install stays
 * small. Versimo still decides which version of the module's code a user gets. This file holds the
 * part that has no Android dependency: which Versimo module lives in which Play feature, and the
 * install once, wait, then use steps. The app supplies a [FeatureInstaller] that wraps Play Core's
 * `SplitInstallManager` (see docs/android-feature-delivery.md).
 *
 * Play does not download new code outside the store, so a feature module ships inside the app
 * bundle. Versimo switches between versions the bundle already holds. Only the install is on demand.
 */

/** How one install ended. */
sealed class FeatureInstallResult {
    object Installed : FeatureInstallResult()

    data class Failed(val reason: String) : FeatureInstallResult()
}

/** Called once, on any thread, when an install ends. */
fun interface FeatureInstallListener {
    fun onResult(result: FeatureInstallResult)
}

/** The app's wrapper around Play Core. [install] starts a request and returns at once. */
interface FeatureInstaller {
    fun isInstalled(feature: String): Boolean

    fun install(feature: String, listener: FeatureInstallListener)
}

/** Play module names are lower case letters, digits and underscores and start with a letter. */
private val FEATURE_NAME = Regex("^[a-z][a-z0-9_]*$")

/** Ties a Versimo [module] to the Play dynamic feature [feature] that holds its code. */
data class FeatureBinding(val module: String, val feature: String) {
    init {
        if (module.isEmpty()) throw VersimoException(ErrorCode.INVALID_INPUT, "Module name is empty")
        if (!FEATURE_NAME.matches(feature)) {
            throw VersimoException(
                ErrorCode.INVALID_INPUT,
                "Invalid feature name \"$feature\": use lower case letters, digits and underscores, starting with a letter",
            )
        }
    }
}

/** What an app can do with a module right now. */
sealed class FeatureState {
    /** Installed. Load [version] of the module's code. */
    data class Ready(val version: String) : FeatureState()

    /** Versimo picked [version] but the feature is not on the phone yet. */
    data class NeedsInstall(val version: String) : FeatureState()

    /** No version is known or the install failed. Show the fallback. */
    data class Unavailable(val reason: String) : FeatureState()
}

/**
 * Gives each bound module one install request at a time. [versions] says which version a user gets,
 * for example `{ module, user -> client.version(module, user) }`. It may return null or throw when
 * nothing is known, and the module is then [FeatureState.Unavailable].
 */
class OnDemandFeatures(
    bindings: List<FeatureBinding>,
    private val installer: FeatureInstaller,
    private val versions: (String, String?) -> String?,
) {
    private val byModule: Map<String, FeatureBinding>
    private val lock = Any()
    private val waiting = HashMap<String, MutableList<(FeatureState) -> Unit>>()

    init {
        val map = LinkedHashMap<String, FeatureBinding>()
        for (b in bindings) {
            if (map.put(b.module, b) != null) {
                throw VersimoException(ErrorCode.INVALID_INPUT, "Module \"${b.module}\" is bound twice")
            }
        }
        byModule = map
    }

    private fun binding(module: String): FeatureBinding =
        byModule[module] ?: throw VersimoException(ErrorCode.INVALID_INPUT, "Module \"$module\" has no feature binding")

    private fun version(module: String, userId: String?): String? =
        try {
            versions(module, userId)
        } catch (e: Exception) {
            null
        }

    /** Reads the state and starts nothing. */
    fun state(module: String, userId: String? = null): FeatureState {
        val b = binding(module)
        val v = version(module, userId) ?: return FeatureState.Unavailable("No version known for \"$module\"")
        return if (installer.isInstalled(b.feature)) FeatureState.Ready(v) else FeatureState.NeedsInstall(v)
    }

    /**
     * Installs the feature when it is missing and calls [done] once with the end state. Calls made
     * while an install runs share it. A failure is not remembered, so the next call tries again.
     */
    fun ensure(module: String, userId: String? = null, done: (FeatureState) -> Unit) {
        val b = binding(module)
        val first = state(module, userId)
        if (first !is FeatureState.NeedsInstall) return done(first)
        val version = first.version
        val start: Boolean
        val listener = { s: FeatureState -> done(s) }
        synchronized(lock) {
            val list = waiting[b.feature]
            start = list == null
            if (list == null) waiting[b.feature] = mutableListOf(listener) else list.add(listener)
        }
        if (!start) return
        try {
            installer.install(b.feature) { result -> finish(b, version, result) }
        } catch (e: Exception) {
            finish(b, version, FeatureInstallResult.Failed(e.message ?: e.javaClass.simpleName))
        }
    }

    private fun finish(b: FeatureBinding, version: String, result: FeatureInstallResult) {
        val state = when (result) {
            is FeatureInstallResult.Failed -> FeatureState.Unavailable(result.reason)
            FeatureInstallResult.Installed ->
                if (installer.isInstalled(b.feature)) FeatureState.Ready(version)
                else FeatureState.Unavailable("Install of \"${b.feature}\" reported done but it is not installed")
        }
        val callbacks = synchronized(lock) { waiting.remove(b.feature) } ?: return
        for (cb in callbacks) cb(state)
    }
}
