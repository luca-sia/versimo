// An app on the oldest Kotlin that Versimo supports. It compiles against the published
// library, so CI fails if the library or its standard library needs a newer Kotlin.
// Publish first: gradle publishToMavenLocal in packages/kotlin.
plugins {
    kotlin("jvm") version "2.2.0"
}

repositories {
    exclusiveContent {
        forRepository { mavenLocal() }
        filter { includeGroup("dev.versimo") }
    }
    mavenCentral()
}

dependencies {
    implementation("dev.versimo:versimo:+")
}
