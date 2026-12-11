plugins {
    id("com.android.application") version "9.5.3" apply false
    // AGP 9 内置 Kotlin；这里声明的 KGP 版本即 Android 模块与 :core 共用的 Kotlin 版本
    id("org.jetbrains.kotlin.jvm") version "2.4.21" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.4.21" apply false
}
