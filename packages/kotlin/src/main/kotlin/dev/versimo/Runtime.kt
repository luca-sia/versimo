package dev.versimo

import java.io.File
import java.net.HttpURLConnection
import java.net.URLEncoder

/** What one fetch of the runtime file brought back. */
sealed class RuntimeFetch {
    object Unchanged : RuntimeFetch()

    class Changed(val body: String, val etag: String?) : RuntimeFetch()
}

/** Fetches the runtime file. [etag] is the one held, sent as `If-None-Match`. */
fun interface RuntimeSource {
    fun fetch(etag: String?): RuntimeFetch
}

/** Keeps the saved copy between runs. */
interface RuntimeStorage {
    fun read(): String?

    fun write(value: String)
}

/** Where the copy in memory came from: "disk", "network", "defaults" or "none". */
data class RuntimeState(
    val origin: String,
    val revision: Long?,
    val etag: String?,
    val nextRefreshAt: Long,
    val fetches: Int,
)

fun runtimeUrl(key: String, base: String = "https://versimo.dev"): String =
    base.trimEnd('/') + "/api/runtime/" + URLEncoder.encode(key, "UTF-8").replace("+", "%20") + ".json"

/** The saved copy name: [name], else a FNV-1a hash of the runtime URL, else "default". */
fun runtimeStorageName(name: String? = null, url: String? = null): String {
    if (!name.isNullOrEmpty()) return name
    if (url.isNullOrEmpty()) return "default"
    var h = 0x811C9DC5.toInt()
    for (c in url) h = (h xor c.code) * 0x01000193
    return "app-" + String.format(java.util.Locale.ROOT, "%08x", h)
}

/** `$XDG_CACHE_HOME/versimo`, else `~/.cache/versimo`. On Android pass a [FileStorage] in the app cache folder. */
fun runtimeCacheFolder(): File {
    val xdg = System.getenv("XDG_CACHE_HOME")
    val base = if (!xdg.isNullOrEmpty()) File(xdg) else File(System.getProperty("user.home") ?: ".", ".cache")
    return File(base, "versimo")
}

/** A saved copy in one private file, written to a temporary file and renamed into place. */
class FileStorage(val path: File) : RuntimeStorage {
    constructor(name: String = "default") : this(File(runtimeCacheFolder(), "rtc-$name.json"))

    override fun read(): String? = try {
        path.readText()
    } catch (e: Exception) {
        null
    }

    override fun write(value: String) {
        val folder = path.absoluteFile.parentFile
        if (!folder.exists() && folder.mkdirs()) ownerOnly(folder, true)
        val tmp = File.createTempFile(".rtc-", ".tmp", folder)
        try {
            ownerOnly(tmp, false)
            tmp.writeText(value)
            java.nio.file.Files.move(
                tmp.toPath(),
                path.toPath(),
                java.nio.file.StandardCopyOption.ATOMIC_MOVE,
                java.nio.file.StandardCopyOption.REPLACE_EXISTING,
            )
        } finally {
            tmp.delete()
        }
    }

    private fun ownerOnly(f: File, folder: Boolean) {
        f.setReadable(false, false)
        f.setWritable(false, false)
        f.setExecutable(false, false)
        f.setReadable(true, true)
        f.setWritable(true, true)
        if (folder) f.setExecutable(true, true)
    }
}

/** Fetches [url] with HttpURLConnection, so it works on Android. A 304 is [RuntimeFetch.Unchanged]. */
class HttpRuntimeSource(private val url: String, private val timeoutMs: Int = 10_000) : RuntimeSource {
    override fun fetch(etag: String?): RuntimeFetch {
        val conn = java.net.URI(url).toURL().openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "GET"
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            conn.useCaches = false
            conn.setRequestProperty("accept", "application/json")
            if (etag != null) conn.setRequestProperty("if-none-match", etag)
            val status = conn.responseCode
            if (status == 304) return RuntimeFetch.Unchanged
            if (status !in 200..299) throw VersimoException(ErrorCode.SOURCE_ERROR, "Fetching $url returned $status")
            val body = conn.inputStream.use { it.readBytes().toString(Charsets.UTF_8) }
            return RuntimeFetch.Changed(body, conn.getHeaderField("etag"))
        } finally {
            conn.disconnect()
        }
    }
}

private fun parseRuntime(text: String?): RuntimeFile? = try {
    if (text == null) null else RuntimeFile.fromJson(text)
} catch (e: Exception) {
    null
}

/**
 * Serves module records from one runtime file in memory. Evaluations never throw.
 * The order is memory, the saved copy, the network, then the bundled [defaults] (a runtime file as JSON).
 * A custom [source] needs a [name] for its saved copy. With [background] false fetches run on the caller.
 */
class VersimoRuntime(
    source: RuntimeSource? = null,
    key: String? = null,
    url: String? = null,
    base: String = "https://versimo.dev",
    storage: RuntimeStorage? = null,
    noStorage: Boolean = false,
    name: String? = null,
    defaults: String? = null,
    private val refreshMs: Long = 30_000,
    jitterMs: Long? = null,
    private val timeoutMs: Long = 5_000,
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val random: () -> Double = { Math.random() },
    private val background: Boolean = true,
) {
    private val source: RuntimeSource?
    private val storage: RuntimeStorage?
    private val defaults = parseRuntime(defaults)
    private val jitterMs = jitterMs ?: (refreshMs / 10)
    private val lock = Any()
    private val startLock = Any()
    private val writeLock = Any()

    @Volatile private var worker: Thread? = null

    @Volatile private var started = false
    private var modules: Map<String, ModuleRecord> = emptyMap()
    private var file: RuntimeFile? = null
    private var etag: String? = null
    private var origin = "none"
    private var nextRefreshAt = 0L
    private var dueNow = false
    private var fetches = 0
    private var inflight: Thread? = null

    init {
        val target = url ?: key?.let { runtimeUrl(it, base) }
        this.source = source ?: target?.let { HttpRuntimeSource(it, timeoutMs.toInt()) }
        this.storage = if (noStorage) null else storage ?: FileStorage(runtimeStorageName(name, target))
    }

    private fun use(f: RuntimeFile, from: String, tag: String?) {
        file = f
        etag = tag
        origin = from
        modules = f.modules.associateBy { it.module }
    }

    private fun call(tag: String?): RuntimeFetch? {
        val src = source ?: return null
        if (worker?.isAlive == true) return null
        var out: RuntimeFetch? = null
        val t = Thread {
            out = try {
                src.fetch(tag)
            } catch (e: Throwable) {
                null
            }
        }
        t.isDaemon = true
        worker = t
        t.start()
        t.join(timeoutMs)
        return if (t.isAlive) null else out
    }

    private fun fetchOnce(): RuntimeFile? {
        if (source == null) return null
        val sent = synchronized(lock) {
            fetches++
            etag
        }
        val result = call(sent)
        val incoming = (result as? RuntimeFetch.Changed)?.let { parseRuntime(it.body) }
        synchronized(lock) {
            nextRefreshAt = clock() + refreshMs + Math.floor(random() * (jitterMs + 1)).toLong()
            if (result is RuntimeFetch.Unchanged && file != null && origin != "defaults") origin = "network"
            if (result !is RuntimeFetch.Changed || incoming == null) return null
            val held = file
            if (held != null && origin == "network" && incoming.revision < held.revision) return null
            use(incoming, "network", result.etag)
        }
        return incoming
    }

    private fun save(saved: RuntimeFile) {
        val store = storage ?: return
        synchronized(writeLock) {
            val text = synchronized(lock) {
                if (file !== saved) return
                val m = LinkedHashMap<String, Any?>()
                m["etag"] = etag
                m["body"] = saved.toMap()
                Json.stringify(m)
            }
            try {
                store.write(text)
            } catch (e: Exception) {
            }
        }
    }

    private fun claim(force: Boolean): Boolean = synchronized(lock) {
        if (source == null || inflight != null) return false
        if (!force && !dueNow && clock() < nextRefreshAt) return false
        dueNow = false
        inflight = Thread.currentThread()
        true
    }

    private fun runFetch() {
        var saved: RuntimeFile? = null
        try {
            saved = fetchOnce()
        } finally {
            synchronized(lock) { inflight = null }
        }
        saved?.let { save(it) }
    }

    /** Fetches now when a fetch is due, or always with [force], and waits for it at most the timeout. */
    fun refresh(force: Boolean = false) {
        settle()
        if (claim(force)) runFetch()
    }

    /** Waits for a background fetch to finish, at most the timeout. */
    fun settle() {
        val t = synchronized(lock) { inflight }
        if (t != null && t !== Thread.currentThread()) t.join(timeoutMs + 100)
    }

    private fun kick() {
        if (!background) {
            if (claim(false)) runFetch()
            return
        }
        synchronized(lock) {
            if (source == null || inflight != null) return
            if (!dueNow && clock() < nextRefreshAt) return
            dueNow = false
            val t = Thread { runFetch() }
            t.isDaemon = true
            inflight = t
            t.start()
        }
    }

    /** Loads the saved copy, or waits for the first fetch when there is none. Callers during the first load wait for it. */
    fun ready() {
        if (started) return
        synchronized(startLock) {
            if (started) return
            load()
            started = true
        }
    }

    private fun load() {
        val saved = try {
            storage?.read()?.let { Json.parse(it) as? Map<*, *> }
        } catch (e: Exception) {
            null
        }
        val f = try {
            saved?.let { RuntimeFile.fromMap(it["body"]) }
        } catch (e: Exception) {
            null
        }
        if (f != null) {
            synchronized(lock) {
                use(f, "disk", saved?.get("etag") as? String)
                dueNow = true
            }
            return
        }
        refresh(force = true)
        synchronized(lock) {
            val d = defaults
            if (file == null && d != null) use(d, "defaults", null)
        }
    }

    /** The record of a module from memory, or null when there is none. */
    fun record(module: String): ModuleRecord? = try {
        ready()
        val m = synchronized(lock) { modules[module] }
        kick()
        m
    } catch (e: Exception) {
        null
    }

    /** The version this user gets, with the reason, or null when the module is unknown. */
    fun resolve(module: String, userId: String? = null): Resolution? = record(module)?.let { dev.versimo.resolve(it, userId) }

    /** The version this user gets, or null when the module is unknown. */
    fun version(module: String, userId: String? = null): String? = resolve(module, userId)?.version

    fun state(): RuntimeState = synchronized(lock) {
        RuntimeState(origin, file?.revision, etag, nextRefreshAt, fetches)
    }
}
