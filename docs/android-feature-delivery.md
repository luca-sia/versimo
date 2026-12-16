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

The feature name must be lower case letters, digits and underscores, starting with a letter. `FeatureBinding` rejects anything else.

## 2. Wrap Play Core

```kotlin
import com.google.android.play.core.splitinstall.SplitInstallManagerFactory
import com.google.android.play.core.splitinstall.SplitInstallRequest
import dev.versimo.*

class PlayInstaller(context: Context) : FeatureInstaller {
    private val manager = SplitInstallManagerFactory.create(context)

    override fun isInstalled(feature: String) = feature in manager.installedModules

    override fun install(feature: String, listener: FeatureInstallListener) {
        val request = SplitInstallRequest.newBuilder().addModule(feature).build()
        manager.startInstall(request)
            .addOnSuccessListener { listener.onResult(FeatureInstallResult.Installed) }
            .addOnFailureListener { listener.onResult(FeatureInstallResult.Failed(it.message ?: "install failed")) }
    }
}
```

`startInstall` succeeds once the request is accepted, and the module may still be downloading. If you need the real end, register a `SplitInstallStateUpdatedListener` and call the listener on `INSTALLED` and `FAILED`. `OnDemandFeatures` checks `isInstalled` again after `Installed`, and reports `Unavailable` if the module is not there yet, so an early answer never loads missing code.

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

Open the app, call `ensure`, and check that `adb shell pm list packages` and the split list gain `video_editor`.

## What is tested

`gradle test` in `packages/kotlin` covers `OnDemandFeatures` with a fake installer: ready, needs install, one request for many callers, failure then retry, a false Installed, no version, an installer that throws, and the name rules. The Play adapter and the Gradle files above are not built in this repository's CI, because the library has no Android Gradle Plugin dependency. Run the steps above in your app to prove the install on a device.
