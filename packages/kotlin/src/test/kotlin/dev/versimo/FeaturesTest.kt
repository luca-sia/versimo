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

    override fun isInstalled(feature: String) = feature in installed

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
        for (bad in listOf("", "Video", "1video", "video-editor", "video editor")) {
            val e = assertFailsWith<VersimoException>("name $bad") { FeatureBinding("m", bad) }
            assertEquals(ErrorCode.INVALID_INPUT, e.code)
        }
        FeatureBinding("m", "video_editor2")
    }
}
