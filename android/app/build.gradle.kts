import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
}

// Server URL and upload token come from android/local.properties (git-ignored):
//   drivelog.ingestUrl=https://drivelog.example.com/api/points
//   drivelog.ingestToken=<same value as INGEST_TOKEN on the server>
val local = Properties().apply {
    rootProject.file("local.properties").takeIf { it.exists() }?.inputStream()?.use { load(it) }
}
fun localProp(key: String) = (local.getProperty(key) ?: "").replace("\"", "")

android {
    namespace = "com.github.alex40144.drivelog"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.volvo_drivelog"
        minSdk = 29
        targetSdk = 36
        versionCode = 2
        versionName = "0.2.0"
        buildConfigField("String", "INGEST_URL", "\"${localProp("drivelog.ingestUrl")}\"")
        buildConfigField("String", "INGEST_TOKEN", "\"${localProp("drivelog.ingestToken")}\"")
    }

    buildFeatures { buildConfig = true }

    // android.car (CarPropertyManager) is provided by the car at runtime.
    useLibrary("android.car")

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) }
}

dependencies {
    implementation(libs.car.app)
    implementation(libs.car.app.automotive)
    implementation(libs.core.ktx)
}
