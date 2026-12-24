import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// Push (T-373): the Firebase config file is never committed (README "Push (FCM)"). The Google services plugin turns it into
// resources, so it is applied only when such a file exists in this module (app/ or a variant folder under src/). Without it the
// app builds, Firebase stays uninitialised, and the app receives no pushes.
val firebaseConfigName = "google-services.json"
val hasFirebaseConfig = file(firebaseConfigName).exists() ||
    fileTree("src") { include("**/$firebaseConfigName") }.files.isNotEmpty()
if (hasFirebaseConfig) {
    apply(plugin = libs.plugins.google.services.get().pluginId)
    // A config for one flavor only (e.g. src/live) must not break the build of the other one: that variant just gets no push.
    extensions.configure<com.google.gms.googleservices.GoogleServicesPlugin.GoogleServicesPluginConfig> {
        missingGoogleServicesStrategy = com.google.gms.googleservices.GoogleServicesPlugin.MissingGoogleServicesStrategy.WARN
    }
}

// Debug builds talk ONLY to the local backend. 10.0.2.2 is the emulator's alias of the host machine, and the debug
// network_security_config allows cleartext for exactly that host. Override the port in gradle.properties if needed.
val debugApiBaseUrl: String = (project.findProperty("dozor.debugApiBaseUrl") as String?) ?: "http://10.0.2.2:3000"
check(Regex("""^https?://10\.0\.2\.2(:\d{1,5})?/?$""").matches(debugApiBaseUrl)) {
    "dozor.debugApiBaseUrl must be http://10.0.2.2[:port] (the local backend as seen from the emulator), got: $debugApiBaseUrl"
}

// An installer may pin a single self-hosted DNS name. Never accept a URL or a value from a QR as configuration.
val productionHost = providers.gradleProperty("dozor.releaseHost").orElse("app.dozor.run").get()
check(productionHost.length <= 253 && productionHost.contains('.') && productionHost.split('.').all {
    Regex("[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?").matches(it)
}) { "dozor.releaseHost must be a lowercase DNS name without a scheme, port or path" }

android {
    namespace = "dev.dozor"
    // 36 (T-373): the SDK of the build machine has platform 36 and build tools 36.0.0, not 35. targetSdk stays 35 (behaviour).
    compileSdk = 36
    buildToolsVersion = "36.0.0"

    defaultConfig {
        buildConfigField("String", "PRODUCTION_HOST", "\"$productionHost\"")
        applicationId = "dev.dozor.app"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }

    // "live" talks to the backend, "demo" runs on FakeAuthSource: no network, no Keystore (previews, screenshots, QA).
    // Demo-only code lives in src/demo and src/live holds the real wiring (SourceFactory): the live flavor ships no fake.
    flavorDimensions += "mode"
    productFlavors {
        create("live") {
            dimension = "mode"
        }
        create("demo") {
            dimension = "mode"
            applicationIdSuffix = ".demo"
            versionNameSuffix = "-demo"
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            buildConfigField("String", "API_BASE_URL", "\"$debugApiBaseUrl\"")
            buildConfigField("boolean", "LOCAL_BACKEND", "true")
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Release uses HTTPS and the host pinned at build time, never the debug URL.
            buildConfigField("String", "API_BASE_URL", "\"\"")
            buildConfigField("boolean", "LOCAL_BACKEND", "false")
            // No signing config: signing keys never live in the repository.
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }

    packaging {
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
}

// The demo flavor (fake backend) must never be built as release.
androidComponents {
    beforeVariants { variant ->
        if (variant.buildType == "release" && variant.productFlavors.any { it.second == "demo" }) {
            variant.enable = false
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)

    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.text)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.compose.material3)
    debugImplementation(libs.androidx.compose.ui.tooling)

    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.okhttp)

    implementation(libs.androidx.datastore.preferences)
    implementation(libs.tink.android)

    // FCM (T-373, Q-115). Only DozorMessagingService touches it; everything it decides is in FcmBridge (JVM-tested).
    implementation(platform(libs.firebase.bom))
    implementation(libs.firebase.messaging)

    // QR sign-in (T-403, Q-126). Only auth/QrScanner.kt touches it; the payload rules are in auth/Pairing.kt (JVM-tested).
    implementation(libs.play.services.code.scanner)

    testImplementation(libs.junit)
}
