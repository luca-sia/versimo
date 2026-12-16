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

/**
 * Play module names are letters, digits and underscores and start with a letter, the rule bundletool
 * checks (`BundleModuleName.MODULE_NAME_FORMAT`).
 */
private val FEATURE_NAME = Regex("^[a-zA-Z][a-zA-Z0-9_]*$")

/** Ties a Versimo [module] to the Play dynamic feature [feature] that holds its code. */
data class FeatureBinding(val module: String, val feature: String) {
    init {
        if (module.isEmpty()) throw VersimoException(ErrorCode.INVALID_INPUT, "Module name is empty")
        if (!FEATURE_NAME.matches(feature)) {
            throw VersimoException(
                ErrorCode.INVALID_INPUT,
                "Invalid feature name \"$feature\": use letters, digits and underscores, starting with a letter",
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
 * Gives each Play feature one install request at a time. [versions] says which version a user gets,
 * for example `{ module, user -> client.version(module, user) }`. It may return null or throw when
 * nothing is known, and the module is then [FeatureState.Unavailable].
 */
class OnDemandFeatures(
    bindings: List<FeatureBinding>,
    private val installer: FeatureInstaller,
    private val versions: (String, String?) -> String?,
) {
    /** One caller waiting on an install, with the version Versimo picked for its own module and user. */
    private class Waiter(val version: String, val done: (FeatureState) -> Unit)

    /** One install request. Its identity is the token that lets only its own answer end it. */
    private class Request {
        val waiters = mutableListOf<Waiter>()
    }

    private val byModule: Map<String, FeatureBinding>
    private val lock = Any()
    private val running = HashMap<String, Request>()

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
     * while an install runs share it, and each gets the version Versimo picked for its own module and
     * user. A failure is not remembered, so the next call tries again. Every waiting caller is
     * answered even when another caller's [done] throws, and that exception is thrown afterwards.
     */
    fun ensure(module: String, userId: String? = null, done: (FeatureState) -> Unit) {
        val b = binding(module)
        val first = state(module, userId)
        if (first !is FeatureState.NeedsInstall) return done(first)
        val request: Request
        val start: Boolean
        synchronized(lock) {
            val current = running[b.feature]
            start = current == null
            request = current ?: Request().also { running[b.feature] = it }
            request.waiters.add(Waiter(first.version, done))
        }
        if (!start) return
        try {
            installer.install(b.feature) { result -> finish(b.feature, request, result) }
        } catch (e: Exception) {
            // A request that already ended answered through the listener, so this throw came from a
            // caller's done (or the installer after it answered). It is not an install failure.
            if (!finish(b.feature, request, FeatureInstallResult.Failed(e.message ?: e.javaClass.simpleName))) throw e
        }
    }

    /** Ends [request] and answers its callers. Returns false when it had already ended. */
    private fun finish(feature: String, request: Request, result: FeatureInstallResult): Boolean {
        val waiters = synchronized(lock) {
            if (running[feature] !== request) return false
            running.remove(feature)
            request.waiters.toList()
        }
        val failure: String? = when (result) {
            is FeatureInstallResult.Failed -> result.reason
            FeatureInstallResult.Installed ->
                try {
                    if (installer.isInstalled(feature)) null
                    else "Install of \"$feature\" reported done but it is not installed"
                } catch (e: Exception) {
                    "Install check of \"$feature\" failed: ${e.message ?: e.javaClass.simpleName}"
                }
        }
        var error: Exception? = null
        for (w in waiters) {
            try {
                w.done(if (failure == null) FeatureState.Ready(w.version) else FeatureState.Unavailable(failure))
            } catch (e: Exception) {
                if (error == null) error = e else error.addSuppressed(e)
            }
        }
        if (error != null) throw error
        return true
    }
}
