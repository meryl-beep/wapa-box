plugins {
    id("com.android.application")
}

// The build number from GitHub's workflow (its run number), so each APK is newer than the one
// before and Android installs it over the last. 1 for a build by hand.
val build = providers.environmentVariable("GITHUB_RUN_NUMBER").orNull?.toIntOrNull() ?: 1

// Release signing. The workflow writes the keystore from the repository's secrets to a file and
// passes its path and passwords here; without them only the debug build is made. The key itself
// is never in the repository.
val keystore = providers.environmentVariable("WAPA_KEYSTORE").orNull

android {
    namespace = "box.wapa.app"
    compileSdk = 37

    defaultConfig {
        applicationId = "box.wapa.app"
        // Android 8.0: Android TV boxes from 2017 on, every Google TV, and adaptive icons.
        minSdk = 26
        // Android 16. Targeting 17 (API 37) would put the home network behind a new runtime
        // permission (ACCESS_LOCAL_NETWORK), which the app would need whenever the server's name
        // points at a home address.
        targetSdk = 36
        versionCode = build
        versionName = "0.1.$build"
    }

    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = file(keystore)
                storePassword = providers.environmentVariable("WAPA_KEYSTORE_PASSWORD").get()
                keyAlias = providers.environmentVariable("WAPA_KEY_ALIAS").get()
                keyPassword = providers.environmentVariable("WAPA_KEY_PASSWORD").get()
            }
        }
    }

    buildTypes {
        // The debug build installs beside the release one ("wapa-box debug"), since the two are
        // signed with different keys and Android won't put one over the other.
        getByName("debug") {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
        getByName("release") {
            signingConfig = signingConfigs.findByName("release")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        // Report, don't fail, while the app is new.
        abortOnError = false
        checkReleaseBuilds = false
    }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.core:core-ktx:1.19.1")
    testImplementation("junit:junit:4.13.2")
}
