// Versions are pinned so a build today and a build next month use the same tools.
//   Android Gradle plugin 9.5.3: needs Gradle 9.6 or newer and JDK 17; builds for Android 17 (API 37).
//   Kotlin 2.2.10: AGP 9 compiles Kotlin itself ("built-in Kotlin", no kotlin-android plugin) and
//   asks for this version; naming it here keeps it from changing with a newer AGP.
buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.2.10")
    }
}

plugins {
    id("com.android.application") version "9.5.3" apply false
}
