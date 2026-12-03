// The wapa-box app for Android phones and Android/Google TV: the wapa-box web app in a WebView.
// Built by .github/workflows/android.yml with Gradle 9.6.1 (there is no Gradle wrapper here).
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "wapa-box"
include(":app")
