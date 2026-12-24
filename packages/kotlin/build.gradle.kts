import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion

plugins {
    kotlin("jvm") version "2.5.0"
    `maven-publish`
}

group = "dev.versimo"
version = "0.6.0"

repositories {
    mavenCentral()
}

dependencies {
    testImplementation(kotlin("test"))
}

// Java 8 bytecode level keeps the library usable on Android.
java {
    sourceCompatibility = JavaVersion.VERSION_1_8
    targetCompatibility = JavaVersion.VERSION_1_8
    withSourcesJar()
}

// Apps on Kotlin 2.2 and newer can use the library, whatever compiler builds it. These three
// hold that floor: without them it would need the compiler's own version or one below.
// consumer-check proves it in CI.
kotlin {
    coreLibrariesVersion = "2.2.0"
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_1_8)
        languageVersion.set(KotlinVersion.KOTLIN_2_2)
        apiVersion.set(KotlinVersion.KOTLIN_2_2)
    }
}

tasks.test {
    useJUnitPlatform()
    testLogging {
        events("passed", "skipped", "failed")
        showStandardStreams = false
    }
}

publishing {
    publications {
        create<MavenPublication>("maven") {
            artifactId = "versimo"
            from(components["java"])
        }
    }
    // GitHub Packages takes the release workflow's own token. Maven Central needs a signing key
    // and a Central Portal account, which are not set up yet.
    repositories {
        maven {
            name = "GitHubPackages"
            url = uri("https://maven.pkg.github.com/luca-sia/versimo")
            credentials {
                username = System.getenv("GITHUB_ACTOR")
                password = System.getenv("GITHUB_TOKEN")
            }
        }
    }
}
