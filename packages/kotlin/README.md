# Versimo for Kotlin

Resolve the last, current and next version of a module for each user. No dependencies beyond the Kotlin standard library. It needs Kotlin 2.2 or newer and runs on the JVM and on Android (Java 8 bytecode, `HttpURLConnection` for fetching).

Versimo is a release model with no staging. See the [main README](../../README.md) for the idea.

## Install

Releases from 0.6.0 are published to GitHub Packages. It is not on Maven Central yet. GitHub Packages needs a token for every download, even though this repository is public. Create a [personal access token (classic)](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-gradle-registry) with the `read:packages` scope, and keep it out of your repository, for example as `gpr.user` and `gpr.key` in `~/.gradle/gradle.properties`.

```kotlin
repositories {
    mavenCentral()
    maven {
        url = uri("https://maven.pkg.github.com/luca-sia/versimo")
        credentials {
            username = providers.gradleProperty("gpr.user").orNull ?: System.getenv("GITHUB_ACTOR")
            password = providers.gradleProperty("gpr.key").orNull ?: System.getenv("GITHUB_TOKEN")
        }
    }
}

dependencies { implementation("dev.versimo:versimo:0.6.0") }
```

To use a checkout instead, run `gradle publishToMavenLocal` in `packages/kotlin` and add `mavenLocal()` to your repositories.

## Quick start

```kotlin
import dev.versimo.VersimoClient

val versimo = VersimoClient.fromUrl("https://config.example.com/versimo") // fetches /versimo/billing.json

val version = versimo.version("billing", userId = "user-42")
// "2.4.0" for most users, "2.5.0" for the share of users on next
```

The client blocks. On Android, call it from a background thread or a coroutine dispatcher such as `Dispatchers.IO`, and declare the `INTERNET` permission.

To load records from your own store, pass a `RecordSource`. Return null when a module does not exist.

```kotlin
val versimo = VersimoClient(source = { module -> store.find(module) }, ttlMs = 15_000)
```

Records are validated when fetched and cached for `ttlMs` (30 seconds by default). If the source fails after the cache expires, the stale record is served. Errors are thrown as `VersimoException` with a `code`.

To use OkHttp or another HTTP stack, pass your own `HttpFetcher` to `VersimoClient.fromUrl`.

## One runtime file per app

`VersimoRuntime` loads every module of an app from one file, `/api/runtime/<key>.json`. It keeps the file in memory and checks for a new one every 30 seconds with `If-None-Match`, so most checks get a 304.

```kotlin
val defaults = javaClass.getResource("/versimo.defaults.json")?.readText()
val runtime = VersimoRuntime(key = "vrk_...", defaults = defaults)
val version = runtime.version("billing", "user-42")
```

It reads in this order: memory, the saved copy on disk, the network, then the bundled defaults. The saved copy is written to a temporary file and renamed into place, in `$XDG_CACHE_HOME/versimo` or `~/.cache/versimo` as `rtc-<name>.json`, readable only by you. On Android pass `storage = FileStorage(File(context.cacheDir, "rtc-app.json"))`. `FileStorage` needs Android 8 (API 26) or later, below that pass your own `RuntimeStorage` or `noStorage = true`. Evaluations never throw. When nothing is known the answer is null.

Refreshes run on a background thread. Set `background = false` to fetch on the caller, or call `refresh(force = true)` yourself. `refreshMs` and `jitterMs` set the interval. `versimo defaults` in the TypeScript CLI writes a defaults file.

## Working with records

```kotlin
import dev.versimo.*

var record = versimo.record("billing")
record = draftNext(record, "2.6.0", TransitionOptions(by = "alex"))
record = setRollout(record, 10, TransitionOptions(by = "alex"))
record = promote(record, TransitionOptions(by = "alex"))

resolve(record, "user-42") // Resolution(version, channel, reason, bucket)
record.toJson()
```

Records are immutable data classes. Transitions return a new one and never change the input. Saving it is your job. Set `nowMillis` in `TransitionOptions` to fix the time in tests. `ModuleRecord.fromJson` parses and validates, and `validateRecord` checks any parsed JSON value. `planRelease(ReleaseInput(...))` dry runs a native release. See [docs/release-flow.md](../../docs/release-flow.md).

## On demand feature modules

`OnDemandFeatures` installs a large optional module with Play Feature Delivery the first time it is needed, and Versimo still picks the version. It has no Android dependency: you pass a small `FeatureInstaller` that wraps `SplitInstallManager`. See [docs/android-feature-delivery.md](../../docs/android-feature-delivery.md).

## Tests

```sh
cd packages/kotlin
gradle test
```

The tests read the shared vectors in [spec/vectors.json](../../spec/vectors.json).
