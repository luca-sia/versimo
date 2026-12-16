# Android Play Feature Delivery

Large optional modules (a video editor, a map, a scanner) can stay out of the first install. Play Feature Delivery downloads them the first time they are needed. Versimo keeps deciding which version of the module's code a user gets.

Two things stay as they are:

- Play does not deliver code outside the store. A feature module ships inside the app bundle. Versimo switches between versions the bundle already holds, so a rollback is still a switch and downloads nothing. Only the first install of the feature is on demand.
- iOS has no equivalent (App Review 2.5.2 allows no downloaded native code). On iOS the module ships in the app and Versimo switches it on.

The Kotlin package has the part with no Android dependency: `FeatureBinding`, `FeatureInstaller` and `OnDemandFeatures`. You write about 30 lines that wrap Play Core.

## 1. Make the module a dynamic feature

In `video_editor/build.gradle.kts`:

```kotlin
plugins { id("com.android.dynamic-feature") }
android { namespace = "com.example.videoeditor" }
dependencies { implementation(project(":app")) }
```

In `video_editor/src/main/AndroidManifest.xml`:

```xml
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:dist="http://schemas.android.com/apk/distribution">
    <dist:module dist:instant="false" dist:title="@string/title_video_editor">
        <dist:delivery>
            <dist:on-demand />
        </dist:delivery>
        <dist:fusing dist:include="true" />
    </dist:module>
</manifest>
```

In `app/build.gradle.kts` add `android { dynamicFeatures += ":video_editor" }` and `implementation("com.google.android.play:feature-delivery-ktx:2.1.0")`.

The feature name is letters, digits and underscores, starting with a letter (the rule bundletool checks), so `video_editor` and `videoEditor` both work. `FeatureBinding` rejects anything else.

## 2. Wrap Play Core

`startInstall` succeeds as soon as Play accepts the request, while the module may still be downloading. The adapter therefore waits for the session's own state updates and answers only when the session ends.

```kotlin
import android.content.Context
import com.google.android.play.core.splitinstall.SplitInstallManagerFactory
import com.google.android.play.core.splitinstall.SplitInstallRequest
import com.google.android.play.core.splitinstall.SplitInstallSessionState
import com.google.android.play.core.splitinstall.SplitInstallStateUpdatedListener
import com.google.android.play.core.splitinstall.model.SplitInstallSessionStatus
import dev.versimo.*

class PlayInstaller(context: Context) : FeatureInstaller {
    private val manager = SplitInstallManagerFactory.create(context)

    override fun isInstalled(feature: String) = feature in manager.installedModules

    override fun install(feature: String, listener: FeatureInstallListener) {
        var sessionId = -1
        val updates = object : SplitInstallStateUpdatedListener {
            override fun onStateUpdate(state: SplitInstallSessionState) {
                if (state.sessionId() != sessionId) return
                val result = when (state.status()) {
                    SplitInstallSessionStatus.INSTALLED -> FeatureInstallResult.Installed
                    SplitInstallSessionStatus.FAILED -> FeatureInstallResult.Failed("install failed, error ${state.errorCode()}")
                    SplitInstallSessionStatus.CANCELED -> FeatureInstallResult.Failed("install cancelled")
                    else -> return // PENDING, DOWNLOADING, INSTALLING and the rest: keep waiting
                }
                manager.unregisterListener(this)
                listener.onResult(result)
            }
        }
        manager.registerListener(updates)
        val request = SplitInstallRequest.newBuilder().addModule(feature).build()
        manager.startInstall(request)
            .addOnSuccessListener { id ->
                sessionId = id
                if (id == 0) { // already installed, no session runs
                    manager.unregisterListener(updates)
                    listener.onResult(FeatureInstallResult.Installed)
                }
            }
            .addOnFailureListener { e ->
                manager.unregisterListener(updates)
                listener.onResult(FeatureInstallResult.Failed(e.message ?: "install failed"))
            }
    }
}
```

- Play calls the task listeners and the state listener on the main thread, so `sessionId` is set before the session's updates are read.
- Only `INSTALLED`, `FAILED` and `CANCELED` for this session end it, and the listener is unregistered each time, so nothing leaks.
- A large module can stop at `REQUIRES_USER_CONFIRMATION`. Handle it with `manager.startConfirmationDialogForResult(state, activity, requestCode)` from a screen that has an activity, or the session never ends.
- `OnDemandFeatures` still checks `isInstalled` after `Installed`, and reports `Unavailable` when the module is not there, so a wrong answer never loads missing code.

The app also needs SplitCompat so it can load the module's code and resources straight after the install, without a restart: extend `SplitCompatApplication`, or call `SplitCompat.install(this)` in your `Application.attachBaseContext`. An activity that lives in the feature module calls `SplitCompat.installActivity(this)` in its own `attachBaseContext`.

## 3. Use it

```kotlin
val features = OnDemandFeatures(
    bindings = listOf(FeatureBinding(module = "video-editor", feature = "video_editor")),
    installer = PlayInstaller(applicationContext),
) { module, user -> versimo.version(module, user) }

features.ensure("video-editor", userId) { state ->
    when (state) {
        is FeatureState.Ready -> openEditor(state.version) // load that version's code
        is FeatureState.NeedsInstall -> Unit              // not returned by ensure
        is FeatureState.Unavailable -> showFallback(state.reason)
    }
}
```

- `state(module, user)` only reads. Use it to show a download badge.
- `ensure` starts an install when the feature is missing. Calls made while an install runs share one request. A failure is not remembered, so the next call retries.
- The callback may run on any thread. Move to the main thread before touching views.
- The version comes from the same Versimo lookup as any module, so rollout, `last` and the unhealthy fallback apply. A module with no known version is `Unavailable` and nothing is installed.
- Play requires the app to be in the foreground to install a module that is not yet downloaded.

## Test it on a device

Play serves modules only from the store, so use bundletool local testing:

```sh
./gradlew :app:bundleDebug
bundletool build-apks --local-testing --bundle app/build/outputs/bundle/debug/app-debug.aab --output app.apks
bundletool install-apks --apks app.apks
```

Open the app and call `ensure`. With local testing, Play Core emulates the install through SplitCompat, so check it from the app: `SplitInstallManager.installedModules` contains `video_editor` and the callback gets `Ready`. For an install from Play (internal app sharing or an internal test track) also check the device:

```sh
adb shell pm path com.example.app
```

The output lists `split_video_editor.apk` next to `base.apk` once the module is installed.

## What is tested

`gradle test` in `packages/kotlin` covers `OnDemandFeatures` with a fake installer: ready, needs install, one request for many callers with each caller keeping its own version (per user and per module in one feature), failure then retry, a false Installed, an install check that throws, a late answer from an old request, a caller whose callback throws, no version, an installer that throws, and the name rules. The Play adapter and the Gradle files above are not built in this repository's CI, because the library has no Android Gradle Plugin dependency. Run the steps above in your app to prove the install on a device.
