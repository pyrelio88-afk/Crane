// 黑盒性能驱动：独立的自测 APK，用 UiAutomator 从外部操作「被测的 Crane」（新版 Compose 或老版 Java），
// 两边用同一套测法；被测应用不在 instrumentation 进程里，不被测试框架拖慢。
plugins {
    id("com.android.application")
}

android {
    namespace = "ai.crane.perfdriver"
    compileSdk { version = release(37) { minorApiLevel = 1 } }
    defaultConfig {
        applicationId = "ai.crane.perfdriver"
        minSdk = 29
        targetSdk = 34
        versionCode = 1
        versionName = "1"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.4.1")
    androidTestImplementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
}
