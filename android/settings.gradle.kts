pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "CraneAndroid"
// 连接层是纯 Kotlin/JVM 模块，不依赖 Android SDK；沙箱（aarch64，没有 aapt2）用 -PcraneJvmOnly=true 只编 :core 跑单测
include(":core")
if (providers.gradleProperty("craneJvmOnly").orNull != "true") {
    include(":app")
    include(":perfdriver")
}
