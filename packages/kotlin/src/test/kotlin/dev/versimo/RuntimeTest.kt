package dev.versimo

import com.sun.net.httpserver.HttpServer
import java.io.File
import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

private class MemoryStorage(@Volatile var saved: String? = null) : RuntimeStorage {
    override fun read() = saved

    override fun write(value: String) {
        saved = value
    }
}

private fun runtimeFile(current: String, revision: Long = 1000): String = Json.stringify(
    mapOf(
        "format" to 1L,
        "app" to "shop",
        "revision" to revision,
        "updatedAt" to "2026-03-12T09:30:00.000Z",
        "signature" to null,
        "modules" to listOf(
            mapOf(
                "module" to "billing", "last" to null, "current" to current, "next" to null,
                "rollout" to 0L, "healthy" to true, "updatedAt" to "2026-03-12T09:30:00Z",
            ),
        ),
    ),
)

@Suppress("UNCHECKED_CAST")
class RuntimeTest {
    private val vectors = Json.parse(File("../../spec/vectors.json").readText()) as Map<String, Any?>

    private fun list(key: String) = vectors[key] as List<Map<String, Any?>>

    @Test
    fun runtimeValidation() {
        for (c in list("runtimeValidation")) {
            val r = validateRuntimeFile(c["file"])
            assertEquals(c["ok"], r.ok, c["name"] as String)
            assertEquals(c["errors"], r.errors.map { it.split(" ")[0] }, c["name"] as String)
        }
    }

    @Test
    fun runtimeValidationAcceptsWholeFloatsAndInts() {
        val floatJson = """{"format":1.0,"app":"shop","revision":1000.0,"updatedAt":"2026-03-12T09:30:00.000Z","signature":null,"modules":[]}"""
        assertTrue(validateRuntimeFile(Json.parse(floatJson)).ok)
        assertEquals(1000L, RuntimeFile.fromJson(floatJson).revision)

        val expJson = """{"format":1,"app":"shop","revision":1e3,"updatedAt":"2026-03-12T09:30:00.000Z","signature":null,"modules":[]}"""
        assertTrue(validateRuntimeFile(Json.parse(expJson)).ok)
        assertEquals(1000L, RuntimeFile.fromJson(expJson).revision)

        val intMap = mapOf(
            "format" to 1,
            "app" to "shop",
            "revision" to 1000,
            "updatedAt" to "2026-03-12T09:30:00.000Z",
            "signature" to null,
            "modules" to emptyList<Any>(),
        )
        assertTrue(validateRuntimeFile(intMap).ok)
        assertEquals(1000L, RuntimeFile.fromMap(intMap).revision)

        assertFalse(validateRuntimeFile(intMap + ("format" to 1.5)).ok)
        assertFalse(validateRuntimeFile(intMap + ("revision" to 1.5)).ok)
        assertFalse(validateRuntimeFile(intMap + ("revision" to Double.POSITIVE_INFINITY)).ok)
        assertFalse(validateRuntimeFile(intMap + ("revision" to Double.NaN)).ok)
        assertFalse(validateRuntimeFile(intMap + ("revision" to 9_007_199_254_740_992.0)).ok)
        assertFalse(validateRuntimeFile(intMap + ("revision" to 9_007_199_254_740_992L)).ok)
    }

    @Test
    fun runtimeBuild() {
        for (c in list("runtimeBuild")) {
            val modules = (c["modules"] as List<*>).map { ModuleRecord.fromMap(it) }
            val file = buildRuntimeFile(c["app"] as String, modules)
            assertEquals(Json.stringify(c["expected"]), file.toJson(), c["name"] as String)
        }
    }

    @Test
    fun runtimeScenarios() {
        val cases = list("runtime")
        assertTrue(cases.size >= 8)
        for (c in cases) {
            val name = c["name"] as String
            val clock = AtomicLong(0)
            val sent = mutableListOf<String?>()
            val responses = c["responses"] as List<Map<String, Any?>>
            val store = MemoryStorage(c["saved"] as String?)
            val random = (c["random"] as Number? ?: 0).toDouble()
            val rt = VersimoRuntime(
                source = { etag ->
                    sent.add(etag)
                    val r = responses[minOf(sent.size, responses.size) - 1]
                    when (r["status"]) {
                        "error" -> throw java.io.IOException("offline")
                        "unchanged" -> RuntimeFetch.Unchanged
                        else -> RuntimeFetch.Changed(Json.stringify(r["file"]), r["etag"] as String?)
                    }
                },
                storage = store,
                defaults = c["defaults"]?.let { Json.stringify(it) },
                refreshMs = (c["refreshMs"] as Number? ?: 0).toLong(),
                jitterMs = (c["jitterMs"] as Number? ?: 0).toLong(),
                clock = { clock.get() },
                random = { random },
                background = false,
            )
            for (step in c["steps"] as List<Map<String, Any?>>) {
                clock.set((step["at"] as Number).toLong())
                val version = rt.version(step["module"] as String, step["userId"] as String?)
                rt.refresh()
                val st = rt.state()
                val savedEtag = store.saved?.let { (Json.parse(it) as Map<*, *>)["etag"] }
                val got = linkedMapOf<String, Any?>(
                    "version" to version,
                    "origin" to st.origin,
                    "revision" to st.revision,
                    "etag" to st.etag,
                    "fetches" to st.fetches.toLong(),
                    "nextRefreshAt" to st.nextRefreshAt,
                    "sent" to sent.toList(),
                    "savedEtag" to savedEtag,
                )
                val expected = step["expected"] as Map<String, Any?>
                assertEquals(expected.toSortedMap(), got.toSortedMap(), "$name at ${step["at"]}")
            }
        }
    }

    @Test
    fun originRequestsStayUnderOneInAThousand() {
        val clock = AtomicLong(0)
        val calls = AtomicInteger(0)
        val body = runtimeFile("1.0.0")
        val rt = VersimoRuntime(
            source = { etag ->
                calls.incrementAndGet()
                if (etag == null) RuntimeFetch.Changed(body, "\"a\"") else RuntimeFetch.Unchanged
            },
            noStorage = true,
            clock = { clock.get() },
            background = false,
        )
        rt.version("billing", "warm")
        val before = calls.get()
        val evaluations = 100_000
        for (i in 0 until evaluations) {
            clock.set(i * 10L)
            rt.version("billing", "user-$i")
        }
        assertTrue((calls.get() - before).toDouble() / evaluations < 0.001)
    }

    @Test
    fun hungSourceFallsBackToDefaults() {
        val rt = VersimoRuntime(
            source = {
                Thread.sleep(2_000)
                RuntimeFetch.Unchanged
            },
            noStorage = true,
            defaults = runtimeFile("0.9.0"),
            timeoutMs = 50,
        )
        val threads = Thread.activeCount()
        val started = System.nanoTime()
        assertEquals("0.9.0", rt.version("billing"))
        repeat(5) { rt.refresh(force = true) }
        assertTrue(System.nanoTime() - started < 1_000_000_000L)
        assertEquals("defaults", rt.state().origin)
        assertEquals(6, rt.state().fetches)
        assertTrue(Thread.activeCount() <= threads + 1)
    }

    @Test
    fun forcedRefreshFetchesWhileASlowSaveRuns() {
        val calls = AtomicInteger(0)
        val store = object : RuntimeStorage {
            @Volatile var saved: String? = null

            override fun read() = saved

            override fun write(value: String) {
                Thread.sleep(500)
                saved = value
            }
        }
        val rt = VersimoRuntime(
            source = {
                calls.incrementAndGet()
                RuntimeFetch.Changed(runtimeFile("1.0.0"), "\"a\"")
            },
            storage = store,
            refreshMs = 0,
            jitterMs = 0,
            timeoutMs = 100,
        )
        assertEquals("1.0.0", rt.version("billing"))
        Thread.sleep(50)
        rt.refresh(force = true)
        assertTrue(calls.get() >= 3)
        assertEquals("1.0.0", VersimoRuntime(source = { null!! }, storage = store, background = false).version("billing"))
    }

    @Test
    fun callersDuringTheFirstLoadWaitForIt() {
        val calls = AtomicInteger(0)
        val rt = VersimoRuntime(
            source = {
                calls.incrementAndGet()
                Thread.sleep(100)
                RuntimeFetch.Changed(runtimeFile("1.0.0"), "\"a\"")
            },
            noStorage = true,
            defaults = runtimeFile("0.9.0"),
        )
        val seen = Collections.synchronizedList(mutableListOf<String?>())
        val threads = List(4) { Thread { seen.add(rt.version("billing")) } }
        threads.forEach { it.start() }
        threads.forEach { it.join() }
        assertEquals(List(4) { "1.0.0" }, seen.toList())
        assertEquals(1, calls.get())
    }

    @Test
    fun savedCopyIsServedBeforeTheNetwork() {
        val saved = Json.stringify(mapOf("etag" to "\"d\"", "body" to Json.parse(runtimeFile("1.0.0"))))
        val rt = VersimoRuntime(
            source = { RuntimeFetch.Changed(runtimeFile("2.0.0", 2000), "\"n\"") },
            storage = MemoryStorage(saved),
            background = false,
        )
        rt.ready()
        assertEquals("disk", rt.state().origin)
        assertEquals(0, rt.state().fetches)
        assertEquals("1.0.0", rt.version("billing"))
        assertEquals("2.0.0", rt.version("billing"))
    }

    @Test
    fun httpSourceSendsTheETagAndEscapesTheKey() {
        val paths = Collections.synchronizedList(mutableListOf<String>())
        val tags = Collections.synchronizedList(mutableListOf<String?>())
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { ex ->
            paths.add(ex.requestURI.rawPath)
            val tag = ex.requestHeaders.getFirst("if-none-match")
            tags.add(tag)
            if (tag == null) {
                val bytes = runtimeFile("1.0.0").toByteArray()
                ex.responseHeaders.add("etag", "\"a\"")
                ex.sendResponseHeaders(200, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            } else {
                ex.sendResponseHeaders(304, -1)
                ex.close()
            }
        }
        server.start()
        try {
            val url = runtimeUrl("vrk_x/y", "http://127.0.0.1:${server.address.port}/")
            val source = HttpRuntimeSource(url)
            val first = source.fetch(null)
            assertIs<RuntimeFetch.Changed>(first)
            assertEquals("\"a\"", first.etag)
            assertIs<RuntimeFetch.Unchanged>(source.fetch("\"a\""))
            assertEquals("/api/runtime/vrk_x%2Fy.json", paths.first())
            assertEquals("\"a\"", tags.last())
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun fileStorageIsPrivateAndAtomic() {
        assertEquals("app-c5eb4b44", runtimeStorageName(url = runtimeUrl("rk_a")))
        assertEquals("https://versimo.dev/api/runtime/a%20b.json", runtimeUrl("a b"))
        val root = Files.createTempDirectory("versimo-test").toFile()
        try {
            val folder = File(root, "versimo")
            val storage = FileStorage(File(folder, "rtc-app.json"))
            assertNull(storage.read())
            storage.write("one")
            storage.write("two")
            assertEquals("two", storage.read())
            assertEquals(listOf("rtc-app.json"), folder.list()!!.toList())
            assertEquals("rw-------", PosixFilePermissions.toString(Files.getPosixFilePermissions(storage.path.toPath())))
            assertEquals("rwx------", PosixFilePermissions.toString(Files.getPosixFilePermissions(folder.toPath())))
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun coreNamesNoVendor() {
        val files = File("src/main/kotlin/dev/versimo").listFiles { f -> f.name.endsWith(".kt") }!!
        assertTrue(files.size >= 5)
        for (f in files) {
            val text = f.readText().lowercase()
            for (vendor in listOf("posthog", "datadog", "appconfig")) assertFalse(text.contains(vendor), "${f.name} names $vendor")
        }
    }
}
