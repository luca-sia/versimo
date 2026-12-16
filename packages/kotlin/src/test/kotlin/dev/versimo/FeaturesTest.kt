package dev.versimo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertTrue

/** A stand in for Play's SplitInstallManager. Holds the callbacks so a test decides when an install ends. */
private class FakeInstaller(val installed: MutableSet<String> = mutableSetOf()) : FeatureInstaller {
    val requests = mutableListOf<String>()
    val pending = mutableListOf<FeatureInstallListener>()

    /** When set, isInstalled throws it. */
    var checkError: Exception? = null

    override fun isInstalled(feature: String): Boolean {
        checkError?.let { throw it }
        return feature in installed
    }

    override fun install(feature: String, listener: FeatureInstallListener) {
        requests.add(feature)
        pending.add(listener)
    }
}

private val bindings = listOf(FeatureBinding(module = "video-editor", feature = "video_editor"))

private fun features(installer: FeatureInstaller, version: String? = "3.1.0") =
    OnDemandFeatures(bindings, installer) { _, _ -> version }

class FeaturesTest {
    @Test
    fun `an installed feature is ready with the version Versimo picks`() {
        val installer = FakeInstaller(mutableSetOf("video_editor"))
        val state = features(installer).state("video-editor", "user-1")
        assertEquals(FeatureState.Ready("3.1.0"), state)
        assertTrue(installer.requests.isEmpty())
    }

    @Test
    fun `a missing feature needs an install and state does not start one`() {
        val installer = FakeInstaller()
        assertEquals(FeatureState.NeedsInstall("3.1.0"), features(installer).state("video-editor", "user-1"))
        assertTrue(installer.requests.isEmpty())
    }

    @Test
    fun `ensure installs once and reports ready`() {
        val installer = FakeInstaller()
        val seen = mutableListOf<FeatureState>()
        features(installer).ensure("video-editor", "user-1") { seen.add(it) }
        assertEquals(listOf("video_editor"), installer.requests)
        assertTrue(seen.isEmpty())
        installer.installed.add("video_editor")
        installer.pending.single().onResult(FeatureInstallResult.Installed)
        assertEquals(listOf<FeatureState>(FeatureState.Ready("3.1.0")), seen)
    }

    @Test
    fun `two ensures while an install runs share one request`() {
        val installer = FakeInstaller()
        val f = features(installer)
        val seen = mutableListOf<FeatureState>()
        f.ensure("video-editor", "a") { seen.add(it) }
        f.ensure("video-editor", "b") { seen.add(it) }
        assertEquals(1, installer.requests.size)
        installer.installed.add("video_editor")
        installer.pending.single().onResult(FeatureInstallResult.Installed)
        assertEquals(2, seen.size)
        assertTrue(seen.all { it is FeatureState.Ready })
    }

    @Test
    fun `a failed install is unavailable and the next ensure tries again`() {
        val installer = FakeInstaller()
        val f = features(installer)
        val seen = mutableListOf<FeatureState>()
        f.ensure("video-editor", null) { seen.add(it) }
        installer.pending[0].onResult(FeatureInstallResult.Failed("no space"))
        assertEquals(FeatureState.Unavailable("no space"), seen.single())
        f.ensure("video-editor", null) { seen.add(it) }
        assertEquals(2, installer.requests.size)
    }

    @Test
    fun `an installer that says installed but is not leaves the feature unavailable`() {
        val installer = FakeInstaller()
        val seen = mutableListOf<FeatureState>()
        features(installer).ensure("video-editor", null) { seen.add(it) }
        installer.pending.single().onResult(FeatureInstallResult.Installed)
        assertIs<FeatureState.Unavailable>(seen.single())
    }

    @Test
    fun `no version known means unavailable and nothing is installed`() {
        val installer = FakeInstaller()
        val seen = mutableListOf<FeatureState>()
        features(installer, version = null).ensure("video-editor", "u") { seen.add(it) }
        assertIs<FeatureState.Unavailable>(seen.single())
        assertTrue(installer.requests.isEmpty())
    }

    @Test
    fun `an installer that throws is unavailable`() {
        val throwing = object : FeatureInstaller {
            override fun isInstalled(feature: String) = false
            override fun install(feature: String, listener: FeatureInstallListener) = throw IllegalStateException("boom")
        }
        val f = features(throwing)
        val seen = mutableListOf<FeatureState>()
        f.ensure("video-editor", null) { seen.add(it) }
        assertEquals(FeatureState.Unavailable("boom"), seen.single())
        f.ensure("video-editor", null) { seen.add(it) }
        assertEquals(2, seen.size)
    }

    @Test
    fun `an unbound module is invalid input`() {
        val e = assertFailsWith<VersimoException> { features(FakeInstaller()).state("billing", null) }
        assertEquals(ErrorCode.INVALID_INPUT, e.code)
    }

    @Test
    fun `a module bound twice is invalid input`() {
        val e = assertFailsWith<VersimoException> {
            OnDemandFeatures(bindings + bindings, FakeInstaller()) { _, _ -> "1.0.0" }
        }
        assertEquals(ErrorCode.INVALID_INPUT, e.code)
    }

    @Test
    fun `feature names follow the Play module name rules`() {
        for (bad in listOf("", "1video", "_video", "video-editor", "video editor", "vidéo")) {
            val e = assertFailsWith<VersimoException>("name $bad") { FeatureBinding("m", bad) }
            assertEquals(ErrorCode.INVALID_INPUT, e.code)
        }
        for (good in listOf("video_editor2", "videoEditor", "Video", "V")) FeatureBinding("m", good)
    }

    @Test
    fun `two users sharing an install each get their own version`() {
        val installer = FakeInstaller()
        val f = OnDemandFeatures(bindings, installer) { _, user -> if (user == "a") "1.0.0" else "2.0.0" }
        val seen = mutableMapOf<String, FeatureState>()
        f.ensure("video-editor", "a") { seen["a"] = it }
        f.ensure("video-editor", "b") { seen["b"] = it }
        assertEquals(1, installer.requests.size)
        installer.installed.add("video_editor")
        installer.pending.single().onResult(FeatureInstallResult.Installed)
        assertEquals(mapOf<String, FeatureState>("a" to FeatureState.Ready("1.0.0"), "b" to FeatureState.Ready("2.0.0")), seen)
    }

    @Test
    fun `two modules in one feature each get their own version`() {
        val installer = FakeInstaller()
        val shared = listOf(FeatureBinding("editor", "media"), FeatureBinding("scanner", "media"))
        val f = OnDemandFeatures(shared, installer) { module, _ -> if (module == "editor") "1.0.0" else "9.9.9" }
        val seen = mutableMapOf<String, FeatureState>()
        f.ensure("editor", null) { seen["editor"] = it }
        f.ensure("scanner", null) { seen["scanner"] = it }
        assertEquals(listOf("media"), installer.requests)
        installer.installed.add("media")
        installer.pending.single().onResult(FeatureInstallResult.Installed)
        assertEquals(mapOf<String, FeatureState>("editor" to FeatureState.Ready("1.0.0"), "scanner" to FeatureState.Ready("9.9.9")), seen)
    }

    @Test
    fun `a throwing callback does not drop the other callers and its error is thrown after`() {
        val installer = FakeInstaller()
        val f = features(installer)
        val seen = mutableListOf<FeatureState>()
        f.ensure("video-editor", "a") { throw IllegalStateException("caller bug") }
        f.ensure("video-editor", "b") { seen.add(it) }
        installer.installed.add("video_editor")
        val e = assertFailsWith<IllegalStateException> { installer.pending.single().onResult(FeatureInstallResult.Installed) }
        assertEquals("caller bug", e.message)
        assertEquals(listOf<FeatureState>(FeatureState.Ready("3.1.0")), seen)
    }

    @Test
    fun `an install check that throws at the end is unavailable and does not wedge the feature`() {
        val installer = FakeInstaller()
        val f = features(installer)
        val seen = mutableListOf<FeatureState>()
        f.ensure("video-editor", null) { seen.add(it) }
        installer.checkError = IllegalStateException("check failed")
        installer.pending.single().onResult(FeatureInstallResult.Installed)
        assertEquals(FeatureState.Unavailable("Install check of \"video_editor\" failed: check failed"), seen.single())
        installer.checkError = null
        f.ensure("video-editor", null) { seen.add(it) }
        assertEquals(2, installer.requests.size)
        installer.installed.add("video_editor")
        installer.pending[1].onResult(FeatureInstallResult.Installed)
        assertEquals(FeatureState.Ready("3.1.0"), seen[1])
    }

    @Test
    fun `a late answer from an old request does not end a newer install`() {
        val installer = FakeInstaller()
        val f = features(installer)
        val seen = mutableListOf<FeatureState>()
        f.ensure("video-editor", null) { seen.add(it) }
        installer.pending[0].onResult(FeatureInstallResult.Failed("no network"))
        f.ensure("video-editor", null) { seen.add(it) }
        installer.installed.add("video_editor")
        installer.pending[0].onResult(FeatureInstallResult.Installed)
        assertEquals(listOf<FeatureState>(FeatureState.Unavailable("no network")), seen)
        installer.pending[1].onResult(FeatureInstallResult.Installed)
        assertEquals(FeatureState.Ready("3.1.0"), seen[1])
    }

    @Test
    fun `a caller error from an installer that answers at once reaches the caller`() {
        val sync = object : FeatureInstaller {
            var requests = 0
            override fun isInstalled(feature: String) = requests > 0
            override fun install(feature: String, listener: FeatureInstallListener) {
                requests++
                listener.onResult(FeatureInstallResult.Installed)
            }
        }
        val f = features(sync)
        var answers = 0
        val e = assertFailsWith<IllegalStateException> {
            f.ensure("video-editor", null) {
                answers++
                throw IllegalStateException("caller bug")
            }
        }
        assertEquals("caller bug", e.message)
        assertEquals(1, answers)
        assertEquals(1, sync.requests)
    }
}
